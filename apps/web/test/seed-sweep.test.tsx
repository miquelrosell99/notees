/**
 * The client-side seed reconcile (the seed-convergence hardening, Pillar 2):
 * a workspace whose log lacks the seed envelopes heals through the normal
 * write path — `reconcileWorkspaceSeeds` plans the FULL manifest (classes,
 * extends, property schemas, binding rows, system pages) against the local
 * projection via the shared `planSeedSweep` planner and authors exactly the
 * missing pieces; a converged workspace is a complete no-op (zero writes —
 * the re-run guarantee that keeps every connect cheap).
 *
 * Pins:
 *  - an unseeded workspace (fresh client over an empty relay — the incident's
 *    fresh-projection shape) reconciles the FULL manifest: every
 *    SEEDED_SYSTEM_CLASSES node, every SYSTEM_PAGE_UUIDS page, every seeded
 *    property schema, and every seeded binding row exists afterwards;
 *  - the second reconcile returns 0 authored (converged) — re-runs never
 *    re-author;
 *  - the incident shape: with the roster present, deleting a bound schema
 *    (its binding rows cascade) re-plans exactly that schema + its bindings —
 *    the sweep heals schema/binding gaps, not just missing classes.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import {
  SEEDED_SYSTEM_CLASSES,
  SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PAGE_UUIDS,
  SYSTEM_PROPERTY_SPECS,
  SYSTEM_PROPERTY_UUIDS,
  seedParityManifest,
} from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { reconcileWorkspaceSeeds } from "../src/features/classview/seedSweep.js";

const WS = "0192a000-0000-7000-8000-0000000000e1";
const ACTOR = "0192a000-0000-7000-8000-0000000000e2";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(async () => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
});

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(new MemoryRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

/** Drain the microtasks a write's floating push+ack chain runs on. */
async function flushSync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

/** Assert the whole seed manifest is present in the projection (raw reads —
 *  the archived-by-default roster classes are archived, not absent). */
async function expectManifestComplete(client: WorkspaceClient): Promise<void> {
  for (const key of SEEDED_SYSTEM_CLASSES) {
    const node = client.getNodeRaw(SYSTEM_CLASS_UUIDS[key]);
    expect(node).not.toBeUndefined();
    if (SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES.includes(key as (typeof SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES)[number])) {
      expect(node!.isActive).toBe(false);
    }
  }
  for (const pageId of Object.values(SYSTEM_PAGE_UUIDS)) {
    expect(client.getNodeRaw(pageId)).not.toBeUndefined();
  }
  const manifest = seedParityManifest();
  const schemaIds = new Set(client.listPropertySchemas().map((schema) => schema.id));
  for (const schemaId of manifest.schemaIds) {
    expect(schemaIds.has(schemaId)).toBe(true);
  }
  const bindings = new Set<string>();
  for (const key of SEEDED_SYSTEM_CLASSES) {
    const classId = SYSTEM_CLASS_UUIDS[key];
    for (const binding of client.getRegistryBindings(classId)) {
      bindings.add(`${classId}|${binding.propertySchemaId}`);
    }
  }
  for (const pair of manifest.bindingPairs) {
    expect(bindings.has(`${pair.classId}|${pair.schemaId}`)).toBe(true);
  }
}

describe("reconcileWorkspaceSeeds", () => {
  it("an unseeded workspace reconciles the FULL manifest — classes, pages, schemas, binding rows", async () => {
    const client = await seedClient();
    // Sanity: the fresh workspace carries NO seeded classes (the incident's
    // fresh-projection shape).
    expect((await client.listClasses()).length).toBe(0);

    const result = await reconcileWorkspaceSeeds(client);
    await flushSync();

    expect(result.converged).toBe(false);
    expect(result.authored).toBeGreaterThan(0);
    await expectManifestComplete(client);
  });

  it("the second reconcile is a complete no-op (converged — zero authored)", async () => {
    const client = await seedClient();
    await reconcileWorkspaceSeeds(client);
    await flushSync();

    const again = await reconcileWorkspaceSeeds(client);
    expect(again.converged).toBe(true);
    expect(again.authored).toBe(0);
    // listClasses is active-only: the archived-by-default roster reads 52,
    // every class exists (the raw-presence pin above).
    expect((await client.listClasses()).length).toBe(
      SEEDED_SYSTEM_CLASSES.length - SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES.length,
    );
  });

  it("the incident shape: a bound schema lost re-plans exactly that schema; the orphaned binding row resurrects with it", async () => {
    const client = await seedClient();
    await reconcileWorkspaceSeeds(client);
    await flushSync();

    // The volume schema rides the source library's journal_article bindings —
    // deleting it tombstones the schema while the binding row survives (the
    // live incident's shape: the schema gap with the classes present).
    const volumeId = SYSTEM_PROPERTY_UUIDS.volume;
    const journalArticleId = SYSTEM_CLASS_UUIDS.journal_article;
    expect(SYSTEM_PROPERTY_SPECS.volume).toBeDefined();
    await client.deletePropertySchema(volumeId);
    await flushSync();
    expect(client.listPropertySchemas().some((schema) => schema.id === volumeId)).toBe(false);

    const healed = await reconcileWorkspaceSeeds(client);
    await flushSync();
    expect(healed.converged).toBe(false);
    expect(healed.plan.schemaCreates).toHaveLength(1);
    expect(healed.plan.schemaCreates[0]!.schemaId).toBe(volumeId);
    await expectManifestComplete(client);

    // And the heal converges — the next open writes nothing.
    expect((await reconcileWorkspaceSeeds(client)).authored).toBe(0);
  });
});
