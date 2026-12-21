/**
 * Deferred-apply pins (the reindex-observability follow-up): within one
 * remote batch, an op whose target node does not exist yet is PARKED and
 * retried after the batch — a create later in the SAME batch heals the
 * pre-create history (the repaired-log shape: pre-repair renames precede
 * the repair creates). Ops whose target never appears still quarantine
 * (bounded scar tissue), and the arm is opt-in (local authoring unchanged).
 */

import { describe, expect, it } from "vitest";

import { newEnvelope, type Envelope } from "@notees/protocol";
import { Store } from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";
import { NotFoundError } from "../src/errors.js";

const WS = "11111111-2222-4333-8444-555555555555";
let clock = 1_700_000_000_000;

function env(opType: string, payload: Record<string, unknown>): Envelope {
  clock += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: "99999999-8888-4777-8666-555555555555",
    deviceId: "deferred-apply-test",
    client: "test",
    hlc: { physical: clock, logical: 0 },
    affectedNodeIds: [],
    opType,
    payload,
  });
}

function openStore(): Store {
  return Store.open(betterSqlite3Backend(":memory:"));
}

describe("deferred apply (deferNotFoundOps)", () => {
  it("the live incident shape: a property.set with a dangling node-ref value quarantines as poison (NotFoundError, not a shape error) — and heals once the target's create lands", () => {
    const store = openStore();
    try {
      const nodeId = "22222222-3333-4444-8555-666666666661";
      const targetId = "22222222-3333-4444-8555-666666666662";
      const schemaId = "22222222-3333-4444-8555-666666666663";
      const classId = "22222222-3333-4444-8555-666666666664";
      // Node-ref values ride a text schema with a targetClassFilter; the
      // carrier node exists so the REFERENCE check is what fails.
      store.applyMany([
        env("class.create", { classId, contentAst: [{ type: "text", text: "target" }] }),
        // The incident shape exactly: a datetime schema at year precision —
        // the {nodeId} value IS the date ref the applier's existence check
        // guards (the year-2024 publication-date ref).
        env("propertySchema.create", {
          propertySchemaId: schemaId,
          name: "ref",
          type: "datetime",
          datePrecision: "year",
          targetClassFilter: [classId],
        }),
        env("object.create", {
          objectId: nodeId,
          isEmbedded: false,
          contentAst: [{ type: "text", text: "carrier" }],
        }),
      ]);
      const dangling = env("property.set", {
        objectId: nodeId,
        propertySchemaId: schemaId,
        value: { nodeId: targetId },
      });
      const summaries = store.applyMany([dangling], {
        quarantinePoisonOps: true,
        deferNotFoundOps: true,
      });
      // Quarantined, not thrown — a missing target is poison (the target's
      // create may ride a later page / a repair append), never a shape error.
      expect(summaries[0]!.quarantined).toBe(true);
      expect(store.quarantinedEnvelopes()).toHaveLength(1);
      expect(store.quarantinedEnvelopes()[0]!.error).toContain("does not exist");

      // The repair: the target's create lands (same batch or a later one) —
      // the drain retries the quarantined op and it applies.
      store.applyMany([
        env("object.create", {
          objectId: targetId,
          isEmbedded: false,
          classIds: [classId],
          contentAst: [{ type: "text", text: "t" }],
        }),
      ]);
      const recovered = store.retryQuarantinedEnvelopes();
      expect(recovered).toBe(1);
      expect(store.quarantinedEnvelopes()).toHaveLength(0);
      const row = store
        .getEffectiveProperties(nodeId)
        .find((r) => r.propertySchemaId === schemaId);
      expect(row?.value).toEqual({ nodeId: targetId });
    } finally {
      store.close();
    }
  });


  it("an update preceding its target's create in the SAME batch applies — no quarantine", () => {
    const store = openStore();
    try {
      const nodeId = "22222222-3333-4444-8555-666666666666";
      const rename = env("object.update", {
        objectId: nodeId,
        contentAst: [{ type: "text", text: "renamed" }],
      });
      const create = env("object.create", {
        objectId: nodeId,
        isEmbedded: false,
        contentAst: [{ type: "text", text: "created" }],
      });
      const summaries = store.applyMany([rename, create], {
        quarantinePoisonOps: true,
        deferNotFoundOps: true,
      });
      expect(summaries.filter((s) => s.quarantined === true)).toEqual([]);
      expect(store.quarantinedEnvelopes().length).toBe(0);
      expect(store.getNode(nodeId)).toBeDefined();
      // LWW: the create rides a NEWER hlc than the pre-create rename, so the
      // create's content wins — the rename applied (no scar) but lost LWW.
      const content = store.getNode(nodeId)!.content;
      expect(JSON.stringify(content)).toContain("created");
    } finally {
      store.close();
    }
  });

  it("an update whose target NEVER appears still quarantines (the bounded-history arm)", () => {
    const store = openStore();
    try {
      const missing = env("object.update", {
        objectId: "33333333-4444-4555-8666-777777777777",
        contentAst: [{ type: "text", text: "orphan" }],
      });
      const summaries = store.applyMany([missing], {
        quarantinePoisonOps: true,
        deferNotFoundOps: true,
      });
      expect(summaries.filter((s) => s.quarantined === true)).toHaveLength(1);
      expect(store.quarantinedEnvelopes().length).toBe(1);
    } finally {
      store.close();
    }
  });

  it("without the flag the update quarantines immediately (the default is unchanged)", () => {
    const store = openStore();
    try {
      const nodeId = "44444444-5555-4666-8777-888888888888";
      const rename = env("object.update", {
        objectId: nodeId,
        contentAst: [{ type: "text", text: "renamed" }],
      });
      const create = env("object.create", {
        objectId: nodeId,
        isEmbedded: false,
        contentAst: [{ type: "text", text: "created" }],
      });
      const summaries = store.applyMany([rename, create], { quarantinePoisonOps: true });
      expect(summaries.filter((s) => s.quarantined === true)).toHaveLength(1);
      expect(store.quarantinedEnvelopes().length).toBe(1);
    } finally {
      store.close();
    }
  });

  it("data-quality failures still throw with the flag (fail loud, never parked)", () => {
    const store = openStore();
    try {
      const nodeId = "55555555-6666-4777-8888-999999999999";
      store.applyMany(
        [env("object.create", { objectId: nodeId, isEmbedded: false, contentAst: [] })],
        { quarantinePoisonOps: true },
      );
      const bad = env("object.update", { objectId: nodeId, isEmbedded: "yes" as never });
      expect(() =>
        store.applyMany([bad], { quarantinePoisonOps: true, deferNotFoundOps: true }),
      ).toThrow();
      expect(store.quarantinedEnvelopes().length).toBe(0);
    } finally {
      store.close();
    }
  });

});

describe("quarantine drain (retryQuarantinedEnvelopes)", () => {
  it("a cross-batch gap heals on drain — the quarantined op applies and leaves the table", () => {
    // Regression: the test workspace's pre-repair renames sit in an EARLIER
    // catch-up page than the repair creates, so deferred-apply (within one
    // batch) cannot heal them and every fresh projection scars. The drain
    // retries the table after the whole pull: the target now exists.
    const store = openStore();
    try {
      const nodeId = "66666666-7777-4888-8999-000000000000";
      const rename = env("object.update", {
        objectId: nodeId,
        contentAst: [{ type: "text", text: "renamed" }],
      });
      // Batch 1 (a catch-up page): the rename's target does not exist yet.
      store.applyMany([rename], { quarantinePoisonOps: true, deferNotFoundOps: true });
      expect(store.quarantinedEnvelopes().length).toBe(1);
      // Batch 2 (a LATER page): the create lands — too late for the defer arm.
      store.applyMany(
        [env("object.create", { objectId: nodeId, isEmbedded: false, contentAst: [{ type: "text", text: "created" }] })],
        { quarantinePoisonOps: true, deferNotFoundOps: true },
      );
      expect(store.quarantinedEnvelopes().length).toBe(1);
      // Drain: the healed target lets the rename apply; the row leaves.
      expect(store.retryQuarantinedEnvelopes()).toBe(1);
      expect(store.quarantinedEnvelopes().length).toBe(0);
      expect(store.getNode(nodeId)).toBeDefined();
      // The drain re-applied with the rename's ORIGINAL stamps, so LWW holds:
      // the newer create still wins — no clobbered content.
      expect(JSON.stringify(store.getNode(nodeId)!.content)).toContain("created");
    } finally {
      store.close();
    }
  });

  it("an op whose target never appears keeps its row — drains are idempotent no-ops", () => {
    const store = openStore();
    try {
      const missing = env("object.update", {
        objectId: "77777777-8888-4999-8000-111111111111",
        contentAst: [{ type: "text", text: "orphan" }],
      });
      store.applyMany([missing], { quarantinePoisonOps: true, deferNotFoundOps: true });
      expect(store.retryQuarantinedEnvelopes()).toBe(0);
      expect(store.quarantinedEnvelopes().length).toBe(1);
      // A later drain with the target still missing changes nothing.
      expect(store.retryQuarantinedEnvelopes()).toBe(0);
      expect(store.quarantinedEnvelopes().length).toBe(1);
    } finally {
      store.close();
    }
  });

  it("bounds each drain attempt batch while preserving later recovery", () => {
    const store = openStore();
    const first = "22222222-3333-4444-8555-6666666666a1";
    const second = "22222222-3333-4444-8555-6666666666a2";
    try {
      store.applyMany([
        env("object.update", { objectId: first, contentAst: [{ type: "text", text: "first rename" }] }),
        env("object.update", { objectId: second, contentAst: [{ type: "text", text: "second rename" }] }),
      ], { quarantinePoisonOps: true, deferNotFoundOps: true });
      expect(store.quarantinedEnvelopes()).toHaveLength(2);
      store.applyMany([
        env("object.create", { objectId: first, contentAst: [{ type: "text", text: "first" }] }),
        env("object.create", { objectId: second, contentAst: [{ type: "text", text: "second" }] }),
      ]);

      expect(store.retryQuarantinedEnvelopes(1)).toBe(1);
      expect(store.quarantinedEnvelopes()).toHaveLength(1);
      expect(store.retryQuarantinedEnvelopes()).toBe(1);
      expect(store.quarantinedEnvelopes()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("an empty table drains as zero (the common steady-state path)", () => {
    const store = openStore();
    try {
      expect(store.retryQuarantinedEnvelopes()).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe("applyMany ChangeSummary positional contract", () => {
  it("keeps summaries 1:1 with input positions when an ignored summary precedes a parked op that heals", () => {
    const store = openStore();
    try {
      const pageId = "22222222-3333-4444-8555-6666666666a1";
      const healedId = "22222222-3333-4444-8555-6666666666a2";
      store.apply(env("object.create", {
        objectId: pageId,
        isEmbedded: false,
        contentAst: [{ type: "text", text: "Original" }],
      }));

      const staleMove = env("object.move", { objectId: pageId, parentId: null });
      staleMove.hlc = { physical: 1, logical: 0 };
      const orphanUpdate = env("object.update", {
        objectId: healedId,
        contentAst: [{ type: "text", text: "Pre-create rename" }],
      });
      const healedCreate = env("object.create", {
        objectId: healedId,
        isEmbedded: true,
        contentAst: [{ type: "text", text: "Healed target" }],
      });
      const inputs = [staleMove, orphanUpdate, healedCreate];

      const summaries = store.applyMany(inputs, {
        quarantinePoisonOps: true,
        deferNotFoundOps: true,
      });

      expect(summaries).toHaveLength(inputs.length);
      expect(summaries.map((s) => s.opType)).toEqual(inputs.map((input) => input.opType));
      expect(summaries[0]!.ignored).toBe(true);
      expect(summaries[1]!.affectedNodeIds).toContain(healedId);
      expect(summaries[2]!.affectedNodeIds).toContain(healedId);
      expect(store.quarantinedEnvelopes()).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
