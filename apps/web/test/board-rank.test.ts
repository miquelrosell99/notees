/**
 * boardRank engine tests — the pure rank contract: the deterministic sort
 * key, midpoint allocation with the documented initial step, precision-
 * exhaustion detection, and the full-column rebalance spacing.
 */

import { describe, expect, it } from "vitest";

import {
  assertWritableRank,
  compareBoardCards,
  finiteRankOf,
  midpointRank,
  rebalancedRanks,
  BOARD_RANK_STEP,
  type BoardCardSortKey,
} from "../src/features/collection/boardRank.js";

const key = (nodeId: string, rank: number | null, createdAt: string | null = null): BoardCardSortKey => ({
  nodeId,
  rank,
  createdAt,
});

describe("finiteRankOf — the defensive read", () => {
  it("accepts finite numbers (negatives and very large values included)", () => {
    expect(finiteRankOf(0)).toBe(0);
    expect(finiteRankOf(-1024)).toBe(-1024);
    expect(finiteRankOf(1.5)).toBe(1.5);
    expect(finiteRankOf(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("treats NaN, infinities, and non-numbers as missing", () => {
    expect(finiteRankOf(Number.NaN)).toBeNull();
    expect(finiteRankOf(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteRankOf(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(finiteRankOf("1024")).toBeNull();
    expect(finiteRankOf(null)).toBeNull();
    expect(finiteRankOf(undefined)).toBeNull();
    expect(finiteRankOf({ rank: 1 })).toBeNull();
  });
});

describe("assertWritableRank — the write-side guard", () => {
  it("passes finite ranks through", () => {
    expect(assertWritableRank(0.5)).toBe(0.5);
    expect(assertWritableRank(-7)).toBe(-7);
  });

  it("rejects NaN and infinities loud", () => {
    expect(() => assertWritableRank(Number.NaN)).toThrow(/finite/);
    expect(() => assertWritableRank(Number.POSITIVE_INFINITY)).toThrow(/finite/);
    expect(() => assertWritableRank(Number.NEGATIVE_INFINITY)).toThrow(/finite/);
  });
});

describe("compareBoardCards — the deterministic sort key", () => {
  it("orders ranked cards by rank ASC with the nodeId tiebreak on equal ranks", () => {
    const cards = [key("b", 2048), key("a", 2048), key("c", 1024)];
    const sorted = [...cards].sort(compareBoardCards).map((card) => card.nodeId);
    // Equal ranks (a concurrent-move collision) converge to the same order
    // on every device: nodeId ASC.
    expect(sorted).toEqual(["c", "a", "b"]);
  });

  it("sorts missing ranks after ranked cards by (createdAt, nodeId)", () => {
    const cards = [
      key("z", null, "2026-01-02T00:00:00Z"),
      key("ranked", 4096),
      key("y", null, "2026-01-01T00:00:00Z"),
      key("x", null, "2026-01-01T00:00:00Z"),
    ];
    const sorted = [...cards].sort(compareBoardCards).map((card) => card.nodeId);
    expect(sorted).toEqual(["ranked", "x", "y", "z"]);
  });

  it("orders negative and very large ranks deterministically", () => {
    const cards = [key("big", Number.MAX_SAFE_INTEGER), key("neg", -4096), key("zero", 0)];
    const sorted = [...cards].sort(compareBoardCards).map((card) => card.nodeId);
    expect(sorted).toEqual(["neg", "zero", "big"]);
  });
});

describe("midpointRank — allocation", () => {
  it("an empty column takes the documented initial step", () => {
    expect(midpointRank(null, null)).toBe(BOARD_RANK_STEP);
  });

  it("an open end steps off the neighbor", () => {
    expect(midpointRank(null, 4096)).toBe(4096 - BOARD_RANK_STEP);
    expect(midpointRank(4096, null)).toBe(4096 + BOARD_RANK_STEP);
  });

  it("steps into negative ranks at the top without complaint", () => {
    expect(midpointRank(null, 0)).toBe(-BOARD_RANK_STEP);
  });

  it("takes the midpoint of two ranked neighbors", () => {
    expect(midpointRank(1024, 2048)).toBe(1536);
    expect(midpointRank(1024, 1025)).toBe(1024.5);
  });

  it("reports exhaustion on equal or inverted neighbors", () => {
    expect(midpointRank(2048, 2048)).toBeNull();
    expect(midpointRank(4096, 1024)).toBeNull();
  });

  it("reports exhaustion when no distinct finite midpoint exists", () => {
    // Adjacent doubles: no representable value strictly between.
    const a = 1;
    const b = 1 + Number.EPSILON;
    expect(midpointRank(a, b)).toBeNull();
    // A step that floating point cannot represent at a huge neighbor.
    expect(midpointRank(Number.MAX_VALUE, null)).toBeNull();
    expect(midpointRank(null, -Number.MAX_VALUE)).toBeNull();
  });
});

describe("rebalancedRanks — the full-column rewrite", () => {
  it("assigns evenly spaced finite distinct ranks in order", () => {
    const ranks = rebalancedRanks(4);
    expect(ranks).toEqual([BOARD_RANK_STEP, 2 * BOARD_RANK_STEP, 3 * BOARD_RANK_STEP, 4 * BOARD_RANK_STEP]);
    expect(new Set(ranks).size).toBe(4);
    expect(ranks.every((rank) => Number.isFinite(rank))).toBe(true);
  });

  it("handles the empty column", () => {
    expect(rebalancedRanks(0)).toEqual([]);
  });
});
