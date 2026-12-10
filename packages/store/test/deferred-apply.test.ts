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
