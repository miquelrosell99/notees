/**
 * The derived citekey authority (SCHEMA.md "Citations — citekey authority";
 * the sources management program's cutover slice):
 *
 *  - under `citekeyAuthority: "derived"` an unpinned citekey computes on
 *    READ — a metadata edit changes the key on the next read with NO
 *    semantic writes (no authored citekey row ever appears);
 *  - the rewrite watcher + the open-backfill guard retire (the engine
 *    no-ops);
 *  - pinning preserves the override through metadata edits; unpinning
 *    recomputes;
 *  - the memo invalidates on every derivation-input change (a metadata
 *    edit, a pin flip, a membership/collision-set change) and wiping it
 *    recomputes byte-identical output;
 *  - the collision order is the stable node-id tie-break;
 *  - the "@{{citekey}}" display template reads the computed value for an
 *    unpinned source;
 *  - the LEGACY authority (the default) is byte-identical to before:
 *    derivedCitekeysFor answers null and the stored values rule.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import {
  SYSTEM_CLASS_DISPLAY_NAMES,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
} from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { syncSourceCitekey } from "../src/features/sources/citekeyTrack.js";
import {
  citekeyTitleOverrideFor,
  derivedCitekeyFor,
  derivedCitekeysFor,
  ensureDerivedCitekeyTitleOverride,
  resetDerivedCitekeyCache,
} from "../src/features/sources/derivedCitekey.js";
import { registerCitekeyTitleOverride } from "../src/ui/displayTemplateTitle.js";
import { runSourcesQuery } from "../src/features/sources/sourcesQuery.js";
import { templatedTitleOf } from "../src/ui/displayTemplateTitle.js";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  resetDerivedCitekeyCache();
  registerCitekeyTitleOverride(null);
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

const flushWrites = (): Promise<void> => act(async () => {});

/** The source base class + the scoped bibliographic schemas + base bindings. */
async function seedSourceFamily(client: WorkspaceClient): Promise<void> {
  await client.createClass(SYSTEM_CLASS_DISPLAY_NAMES.source, { id: SYSTEM_CLASS_UUIDS.source });
  const SOURCE = SYSTEM_CLASS_UUIDS.source;
  const P = SYSTEM_PROPERTY_UUIDS;
  await client.createPropertySchema({
    id: P.citekey,
    name: "Citekey",
    type: "text",
    scopeClassIds: [SOURCE],
    defaultValue: "",
  });
  await client.createPropertySchema({
    id: P.authors,
    name: "Authors",
    type: "text",
    multi: true,
    scopeClassIds: [SOURCE],
  });
  await client.createPropertySchema({
    id: P.publicationDate,
    name: "Publication date",
    type: "datetime",
    scopeClassIds: [SOURCE],
  });
  for (const key of ["citekey", "authors", "publicationDate"] as const) {
    await client.setClassProperty(SOURCE, P[key], {});
  }
}

/** A source node with the Lovelace metadata (derives lovelace1843notesonthe). */
async function seedLovelaceSource(client: WorkspaceClient): Promise<string> {
  const sourceId = await client.createObject({
    isEmbedded: false,
    name: "Notes on the Analytical Engine",
    classIds: [SYSTEM_CLASS_UUIDS.source],
  });
  await client.setProperty(sourceId, SYSTEM_PROPERTY_UUIDS.authors, "Lovelace, Ada", 0);
  const { year } = await client.ensureDateChain("1843-01-01");
  await client.setProperty(sourceId, SYSTEM_PROPERTY_UUIDS.publicationDate, { nodeId: year }, 0);
  return sourceId;
}

async function enableDerivedAuthority(client: WorkspaceClient): Promise<void> {
  await client.setFeatureSettings("sources", { citekeyAuthority: "derived" });
  await flushWrites();
}

function authoredCitekeyRows(client: WorkspaceClient, nodeId: string) {
  return client
    .getEffectiveProperties(nodeId)
    .filter(
      (row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.citekey && row.source === "authored",
    );
}

describe("the derived citekey authority", () => {
  it("the legacy authority (default) answers null and the stored values rule", async () => {
    const client = await seedClient();
    await seedSourceFamily(client);
    const sourceId = await seedLovelaceSource(client);
    await client.setProperty(sourceId, SYSTEM_PROPERTY_UUIDS.citekey, "storedkey", 0);
    await flushWrites();

    expect(derivedCitekeysFor(client)).toBeNull();
    expect(derivedCitekeyFor(client, sourceId)).toBeNull();
    const rows = await runSourcesQuery(client, {}, null);
    expect(rows.find((row) => row.id === sourceId)?.citekey).toBe("storedkey");
  });

  it("a metadata edit changes an unpinned citekey on the next read with NO semantic writes", async () => {
    const client = await seedClient();
    await seedSourceFamily(client);
    await enableDerivedAuthority(client);
    const sourceId = await seedLovelaceSource(client);
    await flushWrites();

    const before = await runSourcesQuery(client, {}, null);
    expect(before.find((row) => row.id === sourceId)?.citekey).toBe("lovelace1843notesonthe");
    // No authored citekey row exists — the key is computed, never written.
    expect(authoredCitekeyRows(client, sourceId)).toHaveLength(0);

    await client.updateObject(sourceId, {
      contentAst: [{ type: "text", text: "The Difference Engine" }],
    });
    await flushWrites();
    const after = await runSourcesQuery(client, {}, null);
    expect(after.find((row) => row.id === sourceId)?.citekey).toBe("lovelace1843thedifferenceengine");
    expect(authoredCitekeyRows(client, sourceId)).toHaveLength(0);
  });

  it("the rewrite watcher and the open-backfill guard retire under the derived authority", async () => {
    const client = await seedClient();
    await seedSourceFamily(client);
    await enableDerivedAuthority(client);
    const sourceId = await seedLovelaceSource(client);
    await flushWrites();

    await expect(syncSourceCitekey(client, sourceId)).resolves.toBe(false);
    expect(authoredCitekeyRows(client, sourceId)).toHaveLength(0);
  });

  it("pinning preserves the override through metadata edits; unpinning recomputes", async () => {
    const client = await seedClient();
    await seedSourceFamily(client);
    await enableDerivedAuthority(client);
    const sourceId = await seedLovelaceSource(client);
    await client.setProperty(sourceId, SYSTEM_PROPERTY_UUIDS.citekey, "handpicked", 0, {
      pinned: true,
    });
    await flushWrites();

    await client.updateObject(sourceId, {
      contentAst: [{ type: "text", text: "A Retitled Work" }],
    });
    await flushWrites();
    expect(derivedCitekeyFor(client, sourceId)).toBe("handpicked");
    const rows = await runSourcesQuery(client, {}, null);
    expect(rows.find((row) => row.id === sourceId)?.citekey).toBe("handpicked");

    // Unpin (the explicit pinned:false write): the derivation takes over.
    await client.setProperty(sourceId, SYSTEM_PROPERTY_UUIDS.citekey, "handpicked", 0, {
      pinned: false,
    });
    await flushWrites();
    expect(derivedCitekeyFor(client, sourceId)).toBe("lovelace1843aretitledwork");
  });

  it("the memo invalidates on collision-set changes; wiping it recomputes identical output", async () => {
    const client = await seedClient();
    await seedSourceFamily(client);
    await enableDerivedAuthority(client);
    const first = await seedLovelaceSource(client);
    await flushWrites();

    const initial = derivedCitekeysFor(client)!;
    expect(initial.get(first)).toBe("lovelace1843notesonthe");
    // A memo hit: the same map instance while no input moved.
    expect(derivedCitekeysFor(client)).toBe(initial);

    // A colliding sibling joins: the node-id tie-break assigns the suffix
    // (uuidv7 creation order = id order, so the FIRST source keeps the base).
    const second = await seedLovelaceSource(client);
    await flushWrites();
    const grown = derivedCitekeysFor(client)!;
    expect(grown).not.toBe(initial);
    expect(grown.get(first)).toBe("lovelace1843notesonthe");
    expect(grown.get(second)).toBe("lovelace1843notesonthea");

    // Wiping the cache recomputes byte-identical output.
    resetDerivedCitekeyCache();
    const recomputed = derivedCitekeysFor(client)!;
    expect(Object.fromEntries(recomputed)).toEqual(Object.fromEntries(grown));
  });

  it("the @{{citekey}} display template reads the computed value for an unpinned source", async () => {
    const client = await seedClient();
    // Schemas first (global — the template's write-time validation resolves
    // placeholders against the schemas available to the class).
    const P = SYSTEM_PROPERTY_UUIDS;
    await client.createPropertySchema({ id: P.citekey, name: "Citekey", type: "text" });
    await client.createPropertySchema({ id: P.authors, name: "Authors", type: "text", multi: true });
    await client.createClass(SYSTEM_CLASS_DISPLAY_NAMES.source, {
      id: SYSTEM_CLASS_UUIDS.source,
      displayTemplate: "@{{citekey}}",
    });
    const SOURCE = SYSTEM_CLASS_UUIDS.source;
    await client.setClassProperty(SOURCE, P.citekey, {});
    await client.setClassProperty(SOURCE, P.authors, {});
    await enableDerivedAuthority(client);
    const sourceId = await client.createObject({
      isEmbedded: false,
      name: "Notes on the Analytical Engine",
      classIds: [SOURCE],
    });
    await client.setProperty(sourceId, P.authors, "Lovelace, Ada", 0);
    await flushWrites();

    expect(citekeyTitleOverrideFor(client, sourceId)).toBe("lovelacenotesonthe");
    ensureDerivedCitekeyTitleOverride();
    const node = client.getNode(sourceId)!;
    expect(templatedTitleOf(node, client)).toBe("@lovelacenotesonthe");
    // No stored citekey row exists — the template read the derivation.
    expect(authoredCitekeyRows(client, sourceId)).toHaveLength(0);
  });
});
