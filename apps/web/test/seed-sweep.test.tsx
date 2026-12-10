/**
 * The client-side seed sweep (the seed-convergence hardening, Pillar 2): a
 * workspace whose log lacks the seed envelopes heals through the normal
 * write path — `sweepMissingSystemClasses` deploys exactly the missing
 * roster classes + system pages, and a converged workspace is a complete
 * no-op (zero writes — the re-run guarantee that keeps every connect cheap).
 *
 * Pins:
 *  - an unseeded workspace (fresh client over an empty relay — the incident's
 *    fresh-projection shape) sweeps the FULL roster: every SEEDED_SYSTEM_CLASSES
 *    node + every SYSTEM_PAGE_UUIDS page exists afterwards;
 *  - the second sweep returns 0 (converged) — re-runs never re-author.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { SEEDED_SYSTEM_CLASSES, SYSTEM_CLASS_UUIDS, SYSTEM_PAGE_UUIDS } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { sweepMissingSystemClasses } from "../src/features/classview/seedSweep.js";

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

describe("sweepMissingSystemClasses", () => {
  it("an unseeded workspace sweeps the full roster — every class node and system page exists afterwards", async () => {
    const client = await seedClient();
    // Sanity: the fresh workspace carries NO seeded classes (the incident's
    // fresh-projection shape).
    expect((await client.listClasses()).length).toBe(0);

    const deployed = await sweepMissingSystemClasses(client);
    await flushSync();

    expect(deployed).toBe(SEEDED_SYSTEM_CLASSES.length + Object.keys(SYSTEM_PAGE_UUIDS).length);
    const present = new Set((await client.listClasses()).map((node) => node.id));
    for (const key of SEEDED_SYSTEM_CLASSES) {
      expect(present.has(SYSTEM_CLASS_UUIDS[key])).toBe(true);
    }
    for (const pageId of Object.values(SYSTEM_PAGE_UUIDS)) {
      expect(client.getNodeRaw(pageId)).not.toBeUndefined();
    }
  });

  it("the second sweep is a complete no-op (converged — zero deployed)", async () => {
    const client = await seedClient();
    await sweepMissingSystemClasses(client);
    await flushSync();

    expect(await sweepMissingSystemClasses(client)).toBe(0);
    // And the projection is unchanged.
    expect((await client.listClasses()).length).toBe(SEEDED_SYSTEM_CLASSES.length);
  });
});
