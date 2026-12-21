/**
 * Change-info classification: the incremental-invalidation
 * vocabulary — which op types are listing-affecting (structural), the
 * isEmbedded/active carrier exception, envelope summarization, and the
 * coalescing merge.
 */

import { describe, expect, it } from "vitest";

import {
  isListingAffectingEnvelope,
  isListingAffectingOp,
  mergeChangeInfo,
  summarizeAppliedChanges,
  summarizeEnvelopes,
} from "../src/change-info.js";

describe("isListingAffectingOp", () => {
  it("classifies placement/membership/schema ops as structural", () => {
    for (const opType of [
      "object.create",
      "object.delete",
      "object.move",
      "object.restore",
      "tag.unassign",
      "class.create",
      "class.update",
      "class.setExtends",
      "class.property.set",
      "class.reorder",
      "class.unassign",
      "propertySchema.create",
      "workspace.feature.set",
    ]) {
      expect(isListingAffectingOp(opType), opType).toBe(true);
    }
  });

  it("classifies content/payload ops as non-structural", () => {
    for (const opType of ["object.update", "property.set", "property.unset", "asset.attach"]) {
      expect(isListingAffectingOp(opType), opType).toBe(false);
    }
  });
});

describe("isListingAffectingEnvelope", () => {
  it("treats isEmbedded / active toggles riding object.update as structural", () => {
    expect(
      isListingAffectingEnvelope({
        opType: "object.update",
        payload: { objectId: "n1", isEmbedded: false },
      }),
    ).toBe(true);
    expect(
      isListingAffectingEnvelope({
        opType: "object.update",
        payload: { objectId: "n1", active: false },
      }),
    ).toBe(true);
    expect(
      isListingAffectingEnvelope({
        opType: "object.update",
        payload: { objectId: "n1", aliasedNodeId: "n2" },
      }),
    ).toBe(true);
  });

  it("treats icon / color writes riding object.update as structural", () => {
    // A class icon/color write must invalidate the web client's
    // structure-classed icon/color map reads (row bullets, class pills,
    // galleries).
    expect(
      isListingAffectingEnvelope({
        opType: "object.update",
        payload: { objectId: "n1", icon: "mdi-star" },
      }),
    ).toBe(true);
    expect(
      isListingAffectingEnvelope({
        opType: "object.update",
        payload: { objectId: "n1", color: "#ff0000" },
      }),
    ).toBe(true);
  });

  it("keeps a pure content object.update non-structural", () => {
    expect(
      isListingAffectingEnvelope({
        opType: "object.update",
        payload: { objectId: "n1", contentAst: [{ type: "text", text: "hi" }] },
      }),
    ).toBe(false);
  });
});

describe("summarizeEnvelopes", () => {
  it("flattens and dedupes affected ids and ORs structural", () => {
    const info = summarizeEnvelopes([
      { opType: "object.update", affectedNodeIds: ["a", "b"] },
      { opType: "property.set", affectedNodeIds: ["b", "c"] },
    ]);
    expect(info.affectedNodeIds.sort()).toEqual(["a", "b", "c"]);
    expect(info.structural).toBe(false);
  });

  it("marks the batch structural when any carrier is listing-affecting", () => {
    const info = summarizeEnvelopes([
      { opType: "object.update", affectedNodeIds: ["a"] },
      { opType: "object.move", affectedNodeIds: ["a"] },
    ]);
    expect(info.structural).toBe(true);
    expect(info.affectedNodeIds).toEqual(["a"]);
  });
});

describe("mergeChangeInfo", () => {
  it("unions ids and ORs structural", () => {
    const merged = mergeChangeInfo(
      { affectedNodeIds: ["a"], structural: false },
      { affectedNodeIds: ["b"], structural: true },
    );
    expect(merged.affectedNodeIds.sort()).toEqual(["a", "b"]);
    expect(merged.structural).toBe(true);
  });

  it("returns the other side when one is undefined", () => {
    expect(mergeChangeInfo(undefined, { affectedNodeIds: ["a"], structural: false })).toEqual({
      affectedNodeIds: ["a"],
      structural: false,
    });
  });
});

describe("summarizeAppliedChanges stateChanged and scopeComplete", () => {
  it("includes re-create OR-Set membership changes flagged stateChanged even with ignored=true", () => {
    const info = summarizeAppliedChanges([
      {
        envelope: { opType: "object.create", payload: { objectId: "n1", classIds: ["c1"] } },
        summary: { affectedNodeIds: ["n1", "c1"], ignored: true, stateChanged: true },
      },
    ]);
    expect(info.structural).toBe(true);
    expect(info.affectedNodeIds).toEqual(expect.arrayContaining(["n1", "c1"]));
    expect(info.scopeComplete).toBe(true);
  });

  it("still skips pure LWW losers and idempotent replays", () => {
    const info = summarizeAppliedChanges([
      {
        envelope: { opType: "object.update", payload: { objectId: "n1", isEmbedded: false } },
        summary: { affectedNodeIds: ["n1"], ignored: true },
      },
    ]);
    expect(info).toEqual({ affectedNodeIds: [], structural: false });
  });

  it("marks scopeComplete only when every applied structural op has a complete scope", () => {
    const create = {
      envelope: { opType: "object.create", payload: { objectId: "b1" } },
      summary: { affectedNodeIds: ["b1"], ignored: false },
    };
    const move = {
      envelope: { opType: "object.move", payload: { objectId: "b1", parentId: "p2" } },
      summary: { affectedNodeIds: ["b1", "p1", "p2"], ignored: false },
    };
    const update = {
      envelope: { opType: "object.update", payload: { objectId: "b1", isEmbedded: false } },
      summary: { affectedNodeIds: ["b1"], ignored: false },
    };
    const del = {
      envelope: { opType: "object.delete", payload: { objectId: "b1" } },
      summary: { affectedNodeIds: ["b1", "p1"], ignored: false },
    };
    const aliasUpdate = {
      envelope: { opType: "object.update", payload: { objectId: "b1", aliasedNodeId: "a1" } },
      summary: { affectedNodeIds: ["b1"], ignored: false },
    };

    expect(summarizeAppliedChanges([create, update]).scopeComplete).toBe(true);
    expect(summarizeAppliedChanges([move]).scopeComplete).toBe(true);
    expect(summarizeAppliedChanges([create, del]).scopeComplete ?? false).toBe(false);
    expect(summarizeAppliedChanges([aliasUpdate]).scopeComplete ?? false).toBe(false);
    expect(
      mergeChangeInfo(summarizeAppliedChanges([create]), summarizeAppliedChanges([move])).scopeComplete,
    ).toBe(true);
    expect(
      mergeChangeInfo(summarizeAppliedChanges([create]), summarizeAppliedChanges([del])).scopeComplete ?? false,
    ).toBe(false);
  });
});
