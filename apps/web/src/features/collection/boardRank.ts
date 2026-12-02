/**
 * boardRank — the kanban board's persisted card-order engine (pure).
 *
 * A board's card order is an ORDINARY finite-number property value (the
 * board's order schema — a runtime-created, global-scope, unpinned,
 * unpreviewed number property; never a seed, never a new op type). This
 * module owns the three pure concerns:
 *
 *  - the SORT KEY: within a column, (rank ASC, nodeId ASC); cards with a
 *    missing rank sort AFTER ranked cards by (createdAt, nodeId). Invalid
 *    or non-finite stored values are treated as missing on read (defensive —
 *    the write path only ever emits finite ranks);
 *  - ALLOCATION: an inserted card takes the midpoint of its immediate
 *    neighbors, or a documented initial step at an end. When no distinct
 *    finite midpoint exists (equal neighbors, an inverted pair, or floating
 *    point cannot represent a distinct value), allocation reports exhaustion
 *    and the caller rebalances;
 *  - REBALANCE: a full-column rewrite with evenly spaced ranks, preserving
 *    the previous relative order (the deterministic sort key), so ranks stay
 *    finite and distinct.
 *
 * Per-card LWW convergence is the accepted conflict model: concurrent moves
 * of DIFFERENT cards may produce equal ranks — the nodeId tiebreak keeps the
 * order deterministic on every device; concurrent moves of ONE card resolve
 * by ordinary property LWW. No merge is claimed.
 */

/** The initial step at a column end (and the rebalance spacing). */
export const BOARD_RANK_STEP = 1024;

/** The defensive read: a stored rank is a finite number or missing. */
export function finiteRankOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The write-side guard: a rank the board emits is finite — fail loud otherwise. */
export function assertWritableRank(rank: number): number {
  if (!Number.isFinite(rank)) {
    throw new Error(`board rank must be a finite number, got ${String(rank)}`);
  }
  return rank;
}

/** One card's position facts for the column sort. */
export interface BoardCardSortKey {
  /** The stored rank (finiteRankOf — null = missing/invalid). */
  rank: number | null;
  /** The node's creation stamp (the unranked fallback's first key). */
  createdAt: string | null;
  nodeId: string;
}

/**
 * The column comparator: ranked cards first by (rank ASC, nodeId ASC);
 * unranked cards after them by (createdAt, nodeId). Total and deterministic —
 * every device derives the same order from the same values.
 */
export function compareBoardCards(a: BoardCardSortKey, b: BoardCardSortKey): number {
  if (a.rank !== null && b.rank !== null) {
    if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
    return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
  }
  if (a.rank !== null) return -1;
  if (b.rank !== null) return 1;
  const aCreated = a.createdAt ?? "";
  const bCreated = b.createdAt ?? "";
  if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1;
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

/**
 * The rank for a card landing between two neighbors (null = that end is
 * open). Returns null when no distinct finite midpoint exists — the caller
 * rebalances the column and retries against the fresh ranks:
 *
 *  - both ends open (an empty column): the initial step;
 *  - one end open: the neighbor ± the initial step (a step that floating
 *    point cannot represent — a huge neighbor whose ±step is itself — is
 *    exhaustion, never a silent same-rank write);
 *  - both neighbors ranked: the midpoint, provided it is finite, distinct
 *    from both, and the pair is ordered (an equal or inverted pair is
 *    exhaustion).
 */
export function midpointRank(afterRank: number | null, beforeRank: number | null): number | null {
  if (afterRank === null && beforeRank === null) return BOARD_RANK_STEP;
  if (afterRank === null) {
    const rank = beforeRank! - BOARD_RANK_STEP;
    return Number.isFinite(rank) && rank !== beforeRank ? rank : null;
  }
  if (beforeRank === null) {
    const rank = afterRank + BOARD_RANK_STEP;
    return Number.isFinite(rank) && rank !== afterRank ? rank : null;
  }
  if (beforeRank <= afterRank) return null;
  const mid = afterRank + (beforeRank - afterRank) / 2;
  if (!Number.isFinite(mid) || mid === afterRank || mid === beforeRank) return null;
  return mid;
}

/**
 * The full-column rebalance: `count` evenly spaced finite ranks in display
 * order (the caller assigns them over the column sorted by the deterministic
 * key, preserving the previous relative order).
 */
export function rebalancedRanks(count: number): number[] {
  return Array.from({ length: count }, (_, index) => assertWritableRank((index + 1) * BOARD_RANK_STEP));
}
