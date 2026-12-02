/**
 * The merge planner golden harness (the sources parity corpus —
 * packages/store/fixtures/merge-plan.json): setup envelopes replay through
 * Store.apply on the better-sqlite3 backend, then planMerge's op-type
 * sequence, summary, and pinned payload subsets compare against the
 * language-independent vectors. Multi-value element ids are minted per plan
 * and never asserted; guards fail loud with the pinned message.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { newEnvelope } from "@notees/protocol";

import {
  MergeGuardError,
  MergeStalePreviewError,
  Store,
  assertMergePlanCurrent,
  mergePlanFingerprint,
  planMerge,
} from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

interface MergeVector {
  name: string;
  setup: Array<{ op: string; payload: Record<string, unknown> }>;
  source: string;
  target: string;
  expect: {
    opTypes: string[];
    opPayloads?: Array<{ index: number; subset: Record<string, unknown> }>;
    summary: Record<string, number>;
  };
}

interface MergeGuardVector {
  name: string;
  setup: Array<{ op: string; payload: Record<string, unknown> }>;
  source: string;
  target: string;
  expectError: string;
}

const corpus = JSON.parse(
  readFileSync(join(__dirname, "../fixtures/merge-plan.json"), "utf8"),
) as { vectors: MergeVector[]; guardVectors: MergeGuardVector[] };

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function openStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "notees-merge-golden-"));
  tmpDirs.push(dir);
  return Store.open(betterSqlite3Backend(join(dir, "store.db")));
}

function replay(store: Store, setup: MergeVector["setup"]): void {
  let clock = 1_000;
  for (const entry of setup) {
    const physical = clock++;
    store.apply(
      newEnvelope({
        workspaceId: WS,
        actorId: ACTOR,
        deviceId: "test-device-merge-golden",
        hlc: { physical, logical: 0 },
        opType: entry.op,
        payload: entry.payload,
        timestamp: new Date(physical).toISOString(),
      }),
    );
  }
}

/** Recursive subset match (objects subset-wise, arrays/ scalars exact). */
function expectSubset(actual: unknown, subset: unknown): void {
  if (typeof subset === "object" && subset !== null && !Array.isArray(subset)) {
    expect(typeof actual === "object" && actual !== null).toBe(true);
    for (const [key, value] of Object.entries(subset as Record<string, unknown>)) {
      expectSubset((actual as Record<string, unknown>)[key], value);
    }
    return;
  }
  expect(actual).toEqual(subset);
}

describe("golden: the merge planner", () => {
  for (const vector of corpus.vectors) {
    it(vector.name, () => {
      const store = openStore();
      replay(store, vector.setup);
      const plan = planMerge(store.database, vector.source, vector.target);
      expect(plan.ops.map((op) => op.opType)).toEqual(vector.expect.opTypes);
      for (const [key, value] of Object.entries(vector.expect.summary)) {
        expect(plan.summary[key as keyof typeof plan.summary], `summary.${key}`).toBe(value);
      }
      for (const pinned of vector.expect.opPayloads ?? []) {
        expectSubset(plan.ops[pinned.index]!.payload, pinned.subset);
      }
      store.close();
    });
  }

  for (const vector of corpus.guardVectors) {
    it(`guard: ${vector.name}`, () => {
      const store = openStore();
      replay(store, vector.setup);
      let thrown: unknown = null;
      try {
        planMerge(store.database, vector.source, vector.target);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(MergeGuardError);
      expect((thrown as Error).message).toContain(vector.expectError);
      store.close();
    });
  }

  it("the fingerprint is stable across re-plans of the SAME state (minted element ids stripped)", () => {
    const vector = corpus.vectors[0]!;
    const store = openStore();
    replay(store, vector.setup);
    const first = planMerge(store.database, vector.source, vector.target);
    const second = planMerge(store.database, vector.source, vector.target);
    // The plans differ in minted multi-value element ids…
    expect(JSON.stringify(first.ops)).not.toBe(JSON.stringify(second.ops));
    // …but the fingerprint — the preview/apply contract — is identical.
    expect(mergePlanFingerprint(first)).toBe(mergePlanFingerprint(second));
    assertMergePlanCurrent(second, mergePlanFingerprint(first));
    store.close();
  });

  it("a state change between preview and apply is the stale-state conflict, failing loud", () => {
    const vector = corpus.vectors[0]!;
    const store = openStore();
    replay(store, vector.setup);
    const previewed = mergePlanFingerprint(planMerge(store.database, vector.source, vector.target));
    // The library moves: a new child lands under the source.
    replay(store, [
      {
        op: "object.create",
        payload: {
          objectId: "0192a000-0000-7000-8000-0000000000c9",
          parentId: vector.source,
          isEmbedded: true,
          contentAst: [{ type: "text", text: "late child" }],
        },
      },
    ]);
    const replanned = planMerge(store.database, vector.source, vector.target);
    expect(mergePlanFingerprint(replanned)).not.toBe(previewed);
    expect(() => assertMergePlanCurrent(replanned, previewed)).toThrow(MergeStalePreviewError);
    store.close();
  });
});
