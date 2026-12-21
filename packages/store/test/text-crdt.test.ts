import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { applyTextMerge, buildTextMergeEdits, materializeText, seedTextState } from "@notees/domain";
import { envelopeSchema, newEnvelope, type ContentAst, type Envelope, type OpPayload } from "@notees/protocol";

import { Store, SubtreeScopeError } from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "../../protocol/fixtures/object-text-merge.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  envelopes: Record<string, unknown>[];
  expectedContent: Record<string, ContentAst>;
};
const markFixturePath = join(dirname(fileURLToPath(import.meta.url)), "../../protocol/fixtures/object-text-mark-merge.json");
const markFixture = JSON.parse(readFileSync(markFixturePath, "utf8")) as {
  envelopes: Record<string, unknown>[];
  expectedContent: Record<string, ContentAst>;
};

function dumpTextCrdt(store: Store, nodeId: string): string {
  const header = store.database
    .prepare("SELECT lamport, base_ast, base_anchors, pending_marks FROM node_text_crdt_state WHERE node_id = ?")
    .get(nodeId);
  const elements = store.database
    .prepare(
      "SELECT elem_key, origin_key, atom_json, deleted, origin_known, mark_regs FROM node_text_crdt WHERE node_id = ? ORDER BY elem_key",
    )
    .all(nodeId);
  return JSON.stringify({ header, elements });
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i]!, ...tail]);
  }
  return out;
}

describe("object.text.merge — RGA sequence CRDT", () => {
  it("converges to the exact golden contentAst AND identical CRDT state across every delivery permutation", () => {
    const byNode = new Map<string, Envelope[]>();
    for (const raw of fixture.envelopes) {
      const env = envelopeSchema.parse(raw);
      const list = byNode.get(env.payload.objectId as string) ?? [];
      list.push(env);
      byNode.set(env.payload.objectId as string, list);
    }
    for (const [nodeId, envelopes] of byNode) {
      const [create, ...merges] = envelopes;
      const expected = fixture.expectedContent[nodeId]!;
      const createdAst = (create!.payload as { contentAst?: ContentAst }).contentAst ?? [];
      let referenceState: string | null = null;
      for (const order of permutations(merges)) {
        const store = Store.open(betterSqlite3Backend());
        store.apply(create!);
        store.applyMany(order);
        const row = store.getNode(nodeId)!;
        expect(JSON.parse(row.content)).toEqual(expected);
        const stateJson = dumpTextCrdt(store, nodeId);
        referenceState ??= stateJson;
        expect(stateJson).toBe(referenceState);
        store.close();

        const pure = order.reduce(
          (acc, env) => applyTextMerge(acc, materializeText(acc), env.payload as OpPayload<"object.text.merge">, env.id, env.hlc),
          seedTextState(createdAst),
        );
        expect(materializeText(pure)).toEqual(expected);
      }
    }
  });

  it("object-text-mark-merge: concurrent overlapping mark/insert/delete and out-of-order mark edits converge without re-minting characters", () => {
    const byNode = new Map<string, Envelope[]>();
    for (const raw of markFixture.envelopes) {
      const env = envelopeSchema.parse(raw);
      const list = byNode.get(env.payload.objectId as string) ?? [];
      list.push(env);
      byNode.set(env.payload.objectId as string, list);
    }
    for (const [nodeId, envelopes] of byNode) {
      const [create, ...merges] = envelopes;
      const expected = markFixture.expectedContent[nodeId]!;
      const createdAst = (create!.payload as { contentAst?: ContentAst }).contentAst ?? [];
      let referenceState: string | null = null;
      for (const order of permutations(merges)) {
        const store = Store.open(betterSqlite3Backend());
        store.apply(create!);
        store.applyMany(order);
        expect(JSON.parse(store.getNode(nodeId)!.content)).toEqual(expected);
        const stateJson = dumpTextCrdt(store, nodeId);
        referenceState ??= stateJson;
        expect(stateJson).toBe(referenceState);

        const liveKeys = (store.database.prepare("SELECT elem_key FROM node_text_crdt WHERE node_id = ? AND deleted = 0").all(nodeId) as Array<{ elem_key: string }>).map((r) => r.elem_key);
        expect(liveKeys).toEqual([
          "0:00000000-0000-0000-0000-000000000000:2",
          "0:00000000-0000-0000-0000-000000000000:3",
          "0:00000000-0000-0000-0000-000000000000:4",
          "0:00000000-0000-0000-0000-000000000000:5",
          "0:00000000-0000-0000-0000-000000000000:6",
          "0:00000000-0000-0000-0000-000000000000:7",
          "0:00000000-0000-0000-0000-000000000000:8",
          "0:00000000-0000-0000-0000-000000000000:9",
          "2:0192a000-0000-7000-8000-000000000f14:0",
        ]);
        store.close();

        const pure = order.reduce(
          (acc, env) => applyTextMerge(acc, materializeText(acc), env.payload as OpPayload<"object.text.merge">, env.id, env.hlc),
          seedTextState(createdAst),
        );
        expect(materializeText(pure)).toEqual(expected);
      }
    }
  });

  it("buildStoredTextMergeEdits emits mark edits (not delete+insert) when only marks change", async () => {
    const { buildStoredTextMergeEdits } = await import("../src/text-crdt-store.js");
    const store = Store.open(betterSqlite3Backend());
    const nodeId = "0192a000-0000-7000-8000-000000000f21";
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 1000, logical: 0 }, opType: "object.create",
      payload: { objectId: nodeId, isEmbedded: true, contentAst: [{ type: "text", text: "hello world" }] },
    }));
    const beforeKeys = (store.database.prepare("SELECT elem_key FROM node_text_crdt WHERE node_id = ?").all(nodeId) as Array<{ elem_key: string }>).map((r) => r.elem_key);
    const nextAst: ContentAst = [
      { type: "text", text: "hello", marks: ["bold", { type: "link", href: "https://example.com" }] },
      { type: "text", text: " world" },
    ];
    const { lamport, edits } = buildStoredTextMergeEdits(store.database, nodeId, [{ type: "text", text: "hello world" }], nextAst);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ type: "mark" });
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 2000, logical: 0 }, opType: "object.text.merge",
      payload: { objectId: nodeId, lamport, edits },
    }));
    expect(JSON.parse(store.getNode(nodeId)!.content)).toEqual(nextAst);
    const afterKeys = (store.database.prepare("SELECT elem_key FROM node_text_crdt WHERE node_id = ?").all(nodeId) as Array<{ elem_key: string }>).map((r) => r.elem_key);
    expect(afterKeys).toEqual(beforeKeys);

    // Second merge removes bold on part of the range — diffing must read effective marks, not atom_json insert-time marks.
    const roundTwoAst: ContentAst = [
      { type: "text", text: "he" },
      { type: "text", text: "llo", marks: ["bold", { type: "link", href: "https://example.com" }] },
      { type: "text", text: " world" },
    ];
    const second = buildStoredTextMergeEdits(store.database, nodeId, nextAst, roundTwoAst);
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 3000, logical: 0 }, opType: "object.text.merge",
      payload: { objectId: nodeId, lamport: second.lamport, edits: second.edits },
    }));
    expect(JSON.parse(store.getNode(nodeId)!.content)).toEqual(roundTwoAst);
    const thirdAst: ContentAst = [{ type: "text", text: "hello world" }];
    const third = buildStoredTextMergeEdits(store.database, nodeId, roundTwoAst, thirdAst);
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 4000, logical: 0 }, opType: "object.text.merge",
      payload: { objectId: nodeId, lamport: third.lamport, edits: third.edits },
    }));
    expect(JSON.parse(store.getNode(nodeId)!.content)).toEqual(thirdAst);
    store.close();
  });

  it("commutes a structural object.update splice with a concurrent merge in either arrival order", () => {
    const pageId = "0192a000-0000-7000-8000-000000000e10";
    const create = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 1000, logical: 0 }, opType: "object.create",
      payload: { objectId: pageId, isEmbedded: true, contentAst: [{ type: "text", text: "abc" }] },
    });
    const update = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 2000, logical: 0 }, opType: "object.update",
      payload: { objectId: pageId, contentAst: [{ type: "text", text: "abd" }] },
    });
    const merge = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "b",
      hlc: { physical: 2001, logical: 0 }, opType: "object.text.merge",
      payload: { objectId: pageId, lamport: 1, edits: [{ type: "insert", after: [0, "00000000-0000-0000-0000-000000000000", 1], atoms: [{ kind: "text", char: "!" }] }] },
    });
    const forward = Store.open(betterSqlite3Backend());
    forward.applyMany([create, update, merge]);
    const backward = Store.open(betterSqlite3Backend());
    backward.applyMany([create, merge, update]);
    expect(JSON.parse(forward.getNode(pageId)!.content)).toEqual([{ type: "text", text: "abd!" }]);
    expect(forward.getNode(pageId)!.content).toBe(backward.getNode(pageId)!.content);
    const stateOf = (s: Store) => dumpTextCrdt(s, pageId);
    expect(stateOf(forward)).toBe(stateOf(backward));
    forward.close();
    backward.close();
  });

  it("splices typed merges on Enter split and no-op updates without duplication, and commutes textSplice", () => {
    const pageId = "0192a000-0000-7000-8000-000000000e30";
    const create = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 1000, logical: 0 }, opType: "object.create",
      payload: { objectId: pageId, isEmbedded: true, contentAst: [] },
    });
    const typed = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 1001, logical: 0 }, opType: "object.text.merge",
      payload: {
        objectId: pageId, lamport: 1,
        edits: [{ type: "insert", after: null, atoms: [..."hello world"].map((char) => ({ kind: "text" as const, char })) }],
      },
    });
    const author = Store.open(betterSqlite3Backend());
    author.applyMany([create, typed]);
    const splitSplice = author.getTextSplice(pageId, [{ type: "text", text: "hello " }])!;
    const noOpSplice = author.getTextSplice(pageId, [{ type: "text", text: "hello world" }])!;
    const winnerSplice = author.getTextSplice(pageId, [{ type: "text", text: "winner" }])!;
    author.close();

    const split = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 1002, logical: 0 }, opType: "object.update",
      payload: { objectId: pageId, contentAst: [{ type: "text", text: "hello " }], textSplice: splitSplice },
    });
    const noOp = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a",
      hlc: { physical: 1003, logical: 0 }, opType: "object.update",
      payload: { objectId: pageId, contentAst: [{ type: "text", text: "hello world" }], textSplice: noOpSplice },
    });
    const store = Store.open(betterSqlite3Backend());
    store.applyMany([create, typed, split]);
    expect(JSON.parse(store.getNode(pageId)!.content)).toEqual([{ type: "text", text: "hello " }]);
    store.close();
    const noOpStore = Store.open(betterSqlite3Backend());
    noOpStore.applyMany([create, typed, noOp]);
    expect(JSON.parse(noOpStore.getNode(pageId)!.content)).toEqual([{ type: "text", text: "hello world" }]);
    noOpStore.close();

    // Observed merge: `update` carries the merge's atoms in textSplice.delete → superseded in either order.
    const supersedingUpdate = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "b",
      hlc: { physical: 2000, logical: 0 }, opType: "object.update",
      payload: { objectId: pageId, contentAst: [{ type: "text", text: "winner" }], textSplice: winnerSplice },
    });
    const seenFirst = Store.open(betterSqlite3Backend());
    seenFirst.applyMany([create, typed, supersedingUpdate]);
    const seenSecond = Store.open(betterSqlite3Backend());
    seenSecond.applyMany([create, supersedingUpdate, typed]);
    expect(JSON.parse(seenFirst.getNode(pageId)!.content)).toEqual([{ type: "text", text: "winner" }]);
    expect(seenSecond.getNode(pageId)!.content).toBe(seenFirst.getNode(pageId)!.content);
    seenFirst.close();
    seenSecond.close();

    // Unseen offline merge: `update` was authored from the empty base → both survive deterministically.
    const concurrentUpdate = newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "b",
      hlc: { physical: 2001, logical: 0 }, opType: "object.update",
      payload: {
        objectId: pageId,
        contentAst: [{ type: "text", text: "winner" }],
        textSplice: { prefixAnchors: [], delete: [], after: null, atoms: [..."winner"].map((char) => ({ kind: "text" as const, char })), suffixAnchors: [] },
      },
    });
    const concurrentA = Store.open(betterSqlite3Backend());
    concurrentA.applyMany([create, typed, concurrentUpdate]);
    const concurrentB = Store.open(betterSqlite3Backend());
    concurrentB.applyMany([create, concurrentUpdate, typed]);
    expect(concurrentA.getNode(pageId)!.content).toBe(concurrentB.getNode(pageId)!.content);
    expect(JSON.parse(concurrentA.getNode(pageId)!.content)).toEqual([{ type: "text", text: "winnerhello world" }]);
    concurrentA.close();
    concurrentB.close();
  });

  it("authors minimal merge edits via buildTextMergeEdits and enforces subtree write scope", () => {
    const base: ContentAst = [{ type: "text", text: "hello world" }];
    const next: ContentAst = [{ type: "text", text: "hello brave world!" }];
    const { lamport, edits } = buildTextMergeEdits(seedTextState(base), next);
    expect(lamport).toBe(1);
    expect(edits).toHaveLength(2);
    expect(edits[0]?.type).toBe("delete");
    expect(edits[1]?.type).toBe("insert");

    const store = Store.open(betterSqlite3Backend());
    const pageId = "0192a000-0000-7000-8000-000000000e20";
    const outsideId = "0192a000-0000-7000-8000-000000000e21";
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a", hlc: { physical: 1, logical: 0 }, opType: "object.create",
      payload: { objectId: pageId, isEmbedded: false, contentAst: [] },
    }));
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a", hlc: { physical: 2, logical: 0 }, opType: "object.create",
      payload: { objectId: outsideId, isEmbedded: false, contentAst: [{ type: "text", text: "private" }] },
    }));
    store.apply(newEnvelope({
      workspaceId: WS, actorId: ACTOR, deviceId: "a", hlc: { physical: 3, logical: 0 }, opType: "workspace.capability.set",
      payload: { keyId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", rootNodeId: pageId, role: "edit" },
    }));
    expect(() =>
      store.apply(newEnvelope({
        workspaceId: WS, actorId: ACTOR, deviceId: "b", keyId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        hlc: { physical: 4, logical: 0 }, opType: "object.text.merge",
        payload: { objectId: outsideId, lamport: 1, edits: [{ type: "insert", after: null, atoms: [{ kind: "text", char: "x" }] }] },
      })),
    ).toThrow(SubtreeScopeError);
    store.close();
  });
});
