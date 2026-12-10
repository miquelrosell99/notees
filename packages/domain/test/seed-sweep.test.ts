/**
 * Seed-sweep pins (the seed-convergence hardening): the missing-only sweep is
 * the platform seed, filtered — the everything-missing plan must stamp the
 * EXACT buildSystemSeedEnvelopes sequence (opTypes + payloads + affected ids),
 * a converged state must plan nothing (the re-run no-op guarantee), and the
 * declareOnly/adopted-title/archive arms must shape payloads so a re-issued
 * create never clobbers fleet state (the conflict-preserving law).
 */

import { describe, expect, it } from "vitest";

import type { Envelope } from "@notees/protocol";

import {
  SEEDED_SYSTEM_CLASSES,
  SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES,
  SYSTEM_CLASS_UUIDS,
  buildSystemSeedEnvelopes,
  buildSeedSweepEnvelopes,
  planSeedSweep,
  seedParityManifest,
  adoptedTitlesFromQuarantine,
  readSeedSweepStateSqlite,
  type SeedSweepState,
} from "../src/index.js";

/** A deterministic stamp: both builders receive the SAME callback. */
function makeStamp() {
  let n = 0;
  return (opType: string, payload: Record<string, unknown>, affectedNodeIds?: string[]): Envelope => {
    n += 1;
    return {
      id: `stamp-${n}`,
      workspaceId: "ws",
      opType,
      payload,
      affectedNodeIds: affectedNodeIds ?? [],
      actorId: "actor",
      deviceId: "device",
      hlc: { physical: n, logical: 0 },
      protocolVersion: 3,
      timestamp: new Date(n).toISOString(),
      client: "test",
    } as unknown as Envelope;
  };
}

function shape(envelopes: Envelope[]) {
  return envelopes.map((e) => ({
    opType: e.opType,
    payload: e.payload,
    affected: e.affectedNodeIds,
  }));
}

/** The empty state: nothing present, nothing derived. */
const EMPTY_STATE: SeedSweepState = {
  nodeIds: new Set(),
  classNodeIds: new Set(),
  extendsPairs: new Set(),
  schemaIds: new Set(),
  bindingPairs: new Set(),
};

/** A fully converged state: every manifest relation present (mutable Sets —
 * the tests remove entries to model a gap). */
function convergedState(): {
  nodeIds: Set<string>;
  classNodeIds: Set<string>;
  extendsPairs: Set<string>;
  schemaIds: Set<string>;
  bindingPairs: Set<string>;
} {
  const manifest = seedParityManifest();
  return {
    nodeIds: new Set([...manifest.classIds, ...manifest.pageIds]),
    classNodeIds: new Set(manifest.classIds),
    extendsPairs: new Set(manifest.extendsPairs.map((p) => `${p.childId}|${p.parentId}`)),
    schemaIds: new Set(manifest.schemaIds),
    bindingPairs: new Set(manifest.bindingPairs.map((p) => `${p.classId}|${p.schemaId}`)),
  };
}

describe("seed sweep", () => {
  it("the everything-missing plan stamps byte-identically to the platform seed", () => {
    // Regression: a drift between the sweep builder and buildSystemSeedEnvelopes
    // would heal workspaces with a DIFFERENT sequence than new workspaces get —
    // the parity with the pinned seed is the whole contract.
    const plan = planSeedSweep(EMPTY_STATE);
    expect(plan.converged).toBe(false);
    const sweep = buildSeedSweepEnvelopes(makeStamp(), plan);
    const seed = buildSystemSeedEnvelopes(makeStamp());
    expect(shape(sweep)).toEqual(shape(seed));
  });

  it("a converged state plans nothing (the re-run no-op guarantee)", () => {
    // Regression: any non-idempotent plan would make every bootstrap sweep
    // write junk envelopes into converged workspaces.
    const plan = planSeedSweep(convergedState());
    expect(plan.converged).toBe(true);
    expect(buildSeedSweepEnvelopes(makeStamp(), plan)).toEqual([]);
  });

  it("a single missing class plans exactly its create + extends + family", () => {
    // Regression: over-emitting (whole-roster re-seed) or under-emitting
    // (missing extends) both break convergence.
    const state = convergedState();
    const personId = SYSTEM_CLASS_UUIDS.person;
    const agentId = SYSTEM_CLASS_UUIDS.agent;
    state.nodeIds.delete(personId);
    state.classNodeIds.delete(personId);
    state.extendsPairs.delete(`${personId}|${agentId}`);
    const plan = planSeedSweep(state);
    expect(plan.classCreates.map((c) => c.name)).toEqual(["person"]);
    expect(plan.extendsCreates).toEqual([{ classId: personId, parentClassIds: [agentId] }]);
    expect(plan.pageCreates).toEqual([]);
    expect(plan.schemaCreates).toEqual([]);
    expect(plan.bindingCreates).toEqual([]);
    expect(plan.classCreates[0]!.archiveAfterCreate).toBe(false);
    const envelopes = buildSeedSweepEnvelopes(makeStamp(), plan);
    expect(envelopes.map((e) => e.opType)).toEqual(["class.create", "class.setExtends"]);
    const create = envelopes[0]!.payload as { contentAst: Array<{ text: string }>; icon: string };
    expect(create.contentAst[0]!.text).toBe("Person");
    expect(create.icon).toBeTruthy();
  });

  it("declareOnly carries no icon and no seeded title; the adopted title rides verbatim", () => {
    // Regression: a re-issued create with a seeded title/icon would clobber
    // fleet-side state on the applier's conflict arm (the 2026-12-10 incident
    // — the owner's renamed classes must survive the repair).
    const state = convergedState();
    const personId = SYSTEM_CLASS_UUIDS.person;
    state.classNodeIds.delete(personId); // node row exists, declaration missing
    const plan = planSeedSweep(state, new Map([[personId, "persona"]]));
    expect(plan.classCreates[0]!.declareOnly).toBe(true);
    const envelopes = buildSeedSweepEnvelopes(makeStamp(), plan);
    const payload = envelopes[0]!.payload as Record<string, unknown>;
    expect(payload.contentAst).toEqual([{ type: "text", text: "persona" }]);
    expect(payload.icon).toBeUndefined();
    expect(payload.parentlessRole).toBeUndefined();
    expect(payload.displayTemplate).toBeUndefined();

    const bare = planSeedSweep(state);
    const barePayload = buildSeedSweepEnvelopes(makeStamp(), bare)[0]!.payload as Record<
      string,
      unknown
    >;
    expect(barePayload.contentAst).toBeUndefined();
    expect(barePayload.icon).toBeUndefined();
  });

  it("archived-by-default classes archive only on a full fresh create", () => {
    // Regression: re-archiving a declareOnly class would hide classes the
    // owner actively uses (the sweep must preserve the fleet's active state).
    const archived = new Set(SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES);
    expect(archived.size).toBeGreaterThan(0);
    const fullState = convergedState();
    const anyArchived = SEEDED_SYSTEM_CLASSES.find((n) => archived.has(n))!;
    const archivedId = SYSTEM_CLASS_UUIDS[anyArchived];
    fullState.nodeIds.delete(archivedId);
    fullState.classNodeIds.delete(archivedId);
    const fullPlan = planSeedSweep(fullState);
    const fullEntry = fullPlan.classCreates.find((c) => c.classId === archivedId)!;
    expect(fullEntry.declareOnly).toBe(false);
    expect(fullEntry.archiveAfterCreate).toBe(true);
    const tail = buildSeedSweepEnvelopes(makeStamp(), fullPlan).at(-1)!;
    expect(tail.opType).toBe("object.update");
    expect(tail.payload).toEqual({ objectId: archivedId, active: false });

    const declareState = convergedState();
    declareState.classNodeIds.delete(archivedId); // node exists, declaration missing
    const declarePlan = planSeedSweep(declareState);
    expect(declarePlan.classCreates.find((c) => c.classId === archivedId)!.archiveAfterCreate).toBe(
      false,
    );
  });

  it("adoptedTitlesFromQuarantine takes the last rename per node and ignores other ops", () => {
    // Regression: title adoption from quarantine history must be last-write-
    // wins and must skip malformed/non-update rows.
    const rows = [
      { opType: "object.update", payload: JSON.stringify({ objectId: "a", contentAst: [{ type: "text", text: "old" }] }) },
      { opType: "object.delete", payload: JSON.stringify({ objectId: "a" }) },
      { opType: "object.update", payload: "{not json" },
      { opType: "object.update", payload: JSON.stringify({ objectId: "a", contentAst: [{ type: "text", text: "new" }] }) },
      { opType: "object.update", payload: JSON.stringify({ objectId: "b", contentAst: [{ type: "text", text: "x" }, { type: "text", text: "y" }] }) },
    ];
    const titles = adoptedTitlesFromQuarantine(rows);
    expect(titles.get("a")).toBe("new");
    expect(titles.get("b")).toBe("xy");
  });

  it("readSeedSweepStateSqlite reads the five relation sets from a derived store shape", () => {
    // Regression: the state reader must classify is_class and encode pairs
    // exactly as the planner consumes them.
    const tables: Record<string, Array<Record<string, unknown>>> = {
      node: [
        { id: "n1", isClass: 1 },
        { id: "n2", isClass: 0 },
      ],
      class_extends: [{ a: "n1", b: "n2" }],
      property_schema: [{ id: "s1" }],
      class_property: [{ a: "n1", b: "s1" }],
    };
    const db = {
      prepare(sql: string) {
        const table = sql.includes("FROM node")
          ? "node"
          : sql.includes("FROM class_extends")
            ? "class_extends"
            : sql.includes("FROM property_schema")
              ? "property_schema"
              : "class_property";
        return {
          all: (): unknown[] => tables[table] ?? [],
          get: (): unknown => undefined,
        };
      },
    };
    const state = readSeedSweepStateSqlite(db);
    expect(state.nodeIds.has("n1")).toBe(true);
    expect(state.classNodeIds.has("n1")).toBe(true);
    expect(state.classNodeIds.has("n2")).toBe(false);
    expect(state.extendsPairs.has("n1|n2")).toBe(true);
    expect(state.schemaIds.has("s1")).toBe(true);
    expect(state.bindingPairs.has("n1|s1")).toBe(true);
  });
});
