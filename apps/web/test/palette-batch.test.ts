// @vitest-environment node
/**
 * palette-batch model tests:
 *
 *  - candidate derivation keeps node-group rows only, dedupes across
 *    groups, drops stale rows, and never admits a date-chain node (the
 *    parent-locked platform structure is never a bulk-write subject);
 *  - op building emits one op per subject node for each verb;
 *  - the confirmed gesture applies through the client's batch primitive as
 *    ONE undo entry over exactly the candidate set (one undo restores the
 *    whole batch — the regression this guards: a batch op leaking partial
 *    application or the wrong set).
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import {
  BATCH_VERBS,
  batchCandidateIds,
  buildBatchOps,
} from "../src/features/palette-batch/batchModel.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(async () => {
  while (clients.length > 0) clients.pop()!.close();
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

describe("batchCandidateIds", () => {
  it("keeps node-group rows, dedupes across groups, and excludes date-chain nodes and non-node rows", async () => {
    const client = await seedClient();
    const pageA = await client.createObject({ isEmbedded: false, name: "Alpha" });
    const pageB = await client.createObject({ isEmbedded: false, name: "Beta" });
    const chain = await client.ensureDateChain("2026-03-04");

    const items = [
      { key: `Pages:${pageA}`, group: "Pages" },
      { key: `Content:${pageA}`, group: "Content" },
      { key: `Pages:${pageB}`, group: "Pages" },
      { key: `Date Pages:${chain.day}`, group: "Date Pages" },
      { key: `Commands:new-page`, group: "Commands" },
      { key: `Classes:${pageA}`, group: "Classes" },
      { key: `Pages:0192a000-0000-7000-8000-0000000000ff`, group: "Pages" },
    ];

    expect(batchCandidateIds(client, items)).toEqual([pageA, pageB]);
  });
});

describe("buildBatchOps", () => {
  it("emits one op per subject node, addressed at the picked argument", () => {
    const ids = ["a", "b", "c"];
    for (const meta of BATCH_VERBS) {
      const ops = buildBatchOps(meta.verb, ids, "arg-1");
      expect(ops).toHaveLength(3);
      for (let i = 0; i < ops.length; i += 1) {
        expect(ops[i]).toMatchObject({ kind: expect.any(String) });
        expect(JSON.stringify(ops[i])).toContain(ids[i]!);
        expect(JSON.stringify(ops[i])).toContain("arg-1");
      }
    }
    expect(buildBatchOps("assign-class", ids, "k")).toEqual([
      { kind: "assignClass", id: "a", classId: "k" },
      { kind: "assignClass", id: "b", classId: "k" },
      { kind: "assignClass", id: "c", classId: "k" },
    ]);
    expect(buildBatchOps("move-to", ids, "dest")).toEqual([
      { kind: "move", id: "a", parentId: "dest" },
      { kind: "move", id: "b", parentId: "dest" },
      { kind: "move", id: "c", parentId: "dest" },
    ]);
  });
});

describe("the confirmed batch gesture (via the client's batch primitive)", () => {
  it("assigns the class to exactly the candidate set as ONE undo entry", async () => {
    const client = await seedClient();
    const classId = await client.createClass("Person");
    const pageA = await client.createObject({ isEmbedded: false, name: "Alpha" });
    const pageB = await client.createObject({ isEmbedded: false, name: "Beta" });
    const other = await client.createObject({ isEmbedded: false, name: "Other" });
    const candidates = batchCandidateIds(client, [
      { key: `Pages:${pageA}`, group: "Pages" },
      { key: `Pages:${pageB}`, group: "Pages" },
    ]);
    expect(candidates).toEqual([pageA, pageB]);

    await client.applyOps(buildBatchOps("assign-class", candidates, classId), {
      verb: "assign class",
    });

    expect(client.getNode(pageA)!.classIds).toContain(classId);
    expect(client.getNode(pageB)!.classIds).toContain(classId);
    expect(client.getNode(other)!.classIds).not.toContain(classId);

    const state = await client.undoState();
    expect(state.undoLabel).toBe("Undo assign class");
    await client.undo();
    expect(client.getNode(pageA)!.classIds).not.toContain(classId);
    expect(client.getNode(pageB)!.classIds).not.toContain(classId);
  });

  it("moves the candidate set under the picked destination as ONE undo entry", async () => {
    const client = await seedClient();
    const dest = await client.createObject({ isEmbedded: false, name: "Dest" });
    const pageA = await client.createObject({ isEmbedded: false, name: "Alpha" });
    const pageB = await client.createObject({ isEmbedded: false, name: "Beta" });

    await client.applyOps(buildBatchOps("move-to", [pageA, pageB], dest), {
      verb: "move pages",
    });

    expect(client.getNode(pageA)!.parentId).toBe(dest);
    expect(client.getNode(pageB)!.parentId).toBe(dest);

    const state = await client.undoState();
    expect(state.undoLabel).toBe("Undo move pages");
    await client.undo();
    expect(client.getNode(pageA)!.parentId).not.toBe(dest);
    expect(client.getNode(pageB)!.parentId).not.toBe(dest);
  });
});
