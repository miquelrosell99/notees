/**
 * Materialized node counts (port of `frontend/src/core/derived/nodeStats.ts`).
 * child_count from node_child_order; backlink/reference counts from
 * the derived edge index (the unified reference index — mentions,
 * typed_link marks, node-typed property values); descendant_count via a
 * recursive CTE over node_child_order.
 *
 * `updated_at` mirrors the node row's own updated_at (the LWW-winning op),
 * so the table is order-invariant: different envelope orders that produce
 * the same semantic state produce the same rows, not just the same counts.
 *
 * MAINTENANCE MODEL (the replay-quadratic fix): child/backlink/reference
 * counts are cheap (indexed GROUP BYs over an IN-list) and are recomputed
 * exactly on every rebuild. descendant_count is NOT — a full-subtree
 * recursive CTE per rebuilt id measured 93% of replay SQL time and grew
 * with tree size (every keystroke recomputed the journal root's whole
 * subtree: O(ops × tree) total). Instead:
 *  - FIRST TOUCH computes it exactly, once per node ever (the UPSERT's
 *    insert arm runs the subtree CTE only for ids with no stats row yet);
 *  - STRUCTURAL mutations keep it exact incrementally: the appliers call
 *    adjustAncestorStats with ±subtree-weight on the affected ancestor
 *    chain BEFORE the node_child_order mutation (pre-adjustment, so a
 *    first-touch inside the helper still reads the pre-mutation state);
 *  - the bulk tail (rebuildAllNodeStats) recomputes everything exactly,
 *    healing any order-sensitive drift exactly like before.
 * The pin suite (store.test.ts, an independent JS BFS oracle) asserts the
 * exactness contract this model must preserve.
 */

import { inListChunks } from "./db.js";
import type { StoreDatabase } from "./types.js";

/**
 * Bulk-replay deferral seam: while a connection is deferred (Store's
 * beginBulk window), rebuildNodeStats and adjustAncestorStats return
 * immediately — no ancestor walk, no UPSERT. The window's endBulk then runs
 * rebuildAllNodeStats over the whole table. Nothing in the appliers reads
 * node_stats, so deferring is invisible inside the window.
 *
 * Keyed BY CONNECTION (WeakSet), not process-global: two overlapping
 * windows in one process — two Store instances — defer independently, so
 * neither can silently defer the other's applies.
 *
 * The bulk tail's table differs from the online incremental path in
 * reader-visible but benign ways (verified: the only reader, the web
 * client's getBacklinkCount, reads backlink_count with a ?? 0 fallback and
 * never touches class nodes or stats.updated_at):
 *  - ROWS: the tail writes a row for EVERY node (classes included); the
 *    online path only writes rows for nodes a stats-touching op reached —
 *    class nodes usually have none.
 *  - FIXED POINT: the tail is a pure read of the final node/edge/child-order
 *    state. The online path can carry rows it never revisited: a stale
 *    updated_at (an icon/color-only object.update changes node.updated_at
 *    without triggering a stats rebuild). An order-sensitive incremental
 *    artifact; the tail heals it, which matches the documented invariant
 *    ("mirrors the node row's own updated_at"). The COUNT columns the tail
 *    writes are exactly what a direct query over the final derived tables
 *    returns.
 *
 * VISIBILITY OF THE DEFERRED STATE: while a window is open, node_stats reads
 * as stale/empty. On the server that is unobservable — hydration runs the
 * window synchronously start-to-finish before any route serves a read. The
 * sync engine's resync window is different: it spans awaited network
 * fetches, so a mid-resync reader in the browser worker CAN observe the
 * deferred tables (a backlink badge reading 0 mid-resync). Accepted: a full
 * resync already invalidates the UI wholesale, and the window closes before
 * the engine reports "synced".
 *
 * TORN-WINDOW SAFETY: a window interrupted by process death leaves the
 * BULK_WINDOW_META_KEY marker on disk (beginBulk commits it before any bulk
 * work); the next Store.open runs the total tail before serving reads. So
 * the tables are never permanently unmaintained — in-process failure heals
 * via endBulk's tail, process death heals at open.
 */
const deferredConnections = new WeakSet<StoreDatabase>();

/** Install (or clear) the node-stats deferral for ONE connection. */
export function setNodeStatsDeferral(db: StoreDatabase, deferred: boolean): void {
  if (deferred) {
    deferredConnections.add(db);
  } else {
    deferredConnections.delete(db);
  }
}

/** Ancestor closure of ``nodeIds`` (including the ids themselves). */
export function getAncestorClosure(db: StoreDatabase, nodeIds: string[]): string[] {
  // Padded canonical chunks (inListChunks) — one cache key per ladder rung
  // instead of one per distinct op's affected-set size.
  const out = new Set<string>();
  for (const chunk of inListChunks(nodeIds)) {
    const ph = chunk.map(() => "?").join(",");
    const rows = db
      .prepare(
        `WITH RECURSIVE
        starting(id) AS (SELECT id FROM node WHERE id IN (${ph})),
        ancestors(id) AS (
          SELECT parent_id FROM node
          WHERE id IN (SELECT id FROM starting) AND parent_id IS NOT NULL
          UNION
          SELECT n.parent_id FROM ancestors a JOIN node n ON n.id = a.id
          WHERE n.parent_id IS NOT NULL
        )
       SELECT id FROM starting UNION SELECT id FROM ancestors`,
      )
      .all(...chunk) as { id: string }[];
    for (const row of rows) out.add(row.id);
  }
  return [...out];
}

/**
 * The subtree weight of a node: itself plus every descendant reachable via
 * node_child_order — the amount an ancestor's descendant_count changes when
 * the node attaches to or detaches from a chain. Reads the maintained
 * counter (exact by the module invariant); falls back to one subtree CTE
 * when the node has no stats row yet.
 */
export function subtreeWeight(db: StoreDatabase, nodeId: string): number {
  const row = db
    .prepare("SELECT descendant_count FROM node_stats WHERE node_id = ?")
    .get(nodeId) as { descendant_count: number } | undefined;
  if (row !== undefined) return row.descendant_count + 1;
  const counted = db
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT ?
         UNION ALL
         SELECT nco.child_id FROM sub JOIN node_child_order nco ON nco.parent_id = sub.id
       )
       SELECT COUNT(*) AS n FROM sub`,
    )
    .get(nodeId) as { n: number };
  return counted.n;
}

/**
 * Apply ±subtree-weight to a precomputed ancestor chain's descendant_count
 * — the incremental half of the maintenance model. Call BEFORE the
 * node_child_order mutation with the PRE-mutation chain, so a first-touch
 * inside this call (an ancestor with no stats row yet gets an exact row
 * first) still reads the pre-mutation state and the delta lands on top of
 * it exactly once. No-ops inside a bulk window (the tail recomputes) and
 * for non-positive chains.
 */
export function adjustAncestorStats(db: StoreDatabase, chainIds: string[], delta: number): void {
  const ids = Array.from(new Set(chainIds)).filter((id) => id.length > 0);
  if (ids.length === 0 || delta === 0) return;
  if (deferredConnections.has(db)) return;
  // First touch: ancestors with no stats row yet get the exact pre-mutation
  // row (replaceStatsRows computes descendant_count exactly for new rows).
  const missing: string[] = [];
  for (const chunk of inListChunks(ids)) {
    const ph = chunk.map(() => "?").join(",");
    const present = new Set(
      (
        db
          .prepare(`SELECT node_id FROM node_stats WHERE node_id IN (${ph})`)
          .all(...chunk) as { node_id: string }[]
      ).map((r) => r.node_id),
    );
    for (const id of chunk) {
      if (!present.has(id)) missing.push(id);
    }
  }
  if (missing.length > 0) replaceStatsRows(db, missing);
  for (const chunk of inListChunks(ids)) {
    const ph = chunk.map(() => "?").join(",");
    db.prepare(
      `UPDATE node_stats
       SET descendant_count = descendant_count + ?,
           updated_at = (SELECT updated_at FROM node WHERE id = node_stats.node_id)
       WHERE node_id IN (${ph})`,
    ).run(delta, ...chunk);
  }
}

/**
 * Recompute node_stats rows for exactly the given ids: child/backlink/
 * reference counts always exactly (indexed, cheap); descendant_count exactly
 * on first touch and PRESERVED on conflict (structural mutations maintain it
 * incrementally through adjustAncestorStats — recomputing subtrees here is
 * the retired quadratic). Ids without a live node row (e.g. just
 * hard-deleted) lose their ghost rows.
 */
export function rebuildNodeStats(db: StoreDatabase, nodeIds: string[]): void {
  const ids = Array.from(new Set(nodeIds)).filter((id) => id.length > 0);
  if (ids.length === 0) return;
  if (deferredConnections.has(db)) return;
  replaceStatsRows(db, ids);
}

/**
 * The bulk-replay tail: recompute the WHOLE node_stats table in one pass
 * (the beginBulk window's deferred maintenance). Rows are a pure function
 * of the final node/edge/child-order state, so this converges to the same
 * table the per-op incremental path produces — the exactness heal for the
 * incremental descendant_count model. After the DELETE every id is a first
 * touch, so the shared UPSERT computes every count exactly.
 */
export function rebuildAllNodeStats(db: StoreDatabase): void {
  db.exec("DELETE FROM node_stats");
  // Every node row gets a stats row — the incremental path's node JOIN has
  // no liveness filter (trashed/archived rows keep their counts), and the
  // full rebuild must converge to the same table.
  const rows = db.prepare("SELECT id FROM node ORDER BY id").all() as {
    id: string;
  }[];
  replaceStatsRows(
    db,
    rows.map((r) => r.id),
  );
}

/**
 * UPSERT the stats rows for exactly `ids` (chunked — the placeholder count
 * stays under conservative SQLite variable limits on every backend). The
 * subtree CTE runs ONLY for first-touch ids (no stats row yet) — once per
 * node ever — while conflicting rows keep their incrementally-maintained
 * descendant_count and refresh the cheap counts. Ghost rows (targeted ids
 * with no live node row) are removed, mirroring the retired DELETE+INSERT
 * semantics.
 */
function replaceStatsRows(db: StoreDatabase, ids: string[]): void {
  if (ids.length === 0) return;
  const CHUNK = 900;
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    // Ghost cleanup: previously the DELETE removed these; the UPSERT never
    // touches them (the node JOIN excludes dead ids from the insert arm).
    db.prepare(
      `DELETE FROM node_stats
       WHERE node_id IN (${placeholders})
         AND node_id NOT IN (SELECT id FROM node WHERE id IN (${placeholders}))`,
    ).run(...chunk, ...chunk);

    const targetedValues = chunk.map((_, index) => `(?, ${index})`).join(",");
    db.prepare(
      `WITH RECURSIVE targeted(id, ord) AS (VALUES ${targetedValues}),
        fresh(id) AS (
          SELECT id FROM targeted
          WHERE id NOT IN (SELECT node_id FROM node_stats WHERE node_id IN (SELECT id FROM targeted))
        ),
        descendants(ancestor_id, descendant_id) AS (
          SELECT f.id, nco.child_id
          FROM fresh f JOIN node_child_order nco ON nco.parent_id = f.id
          UNION ALL
          SELECT d.ancestor_id, nco.child_id
          FROM descendants d JOIN node_child_order nco ON nco.parent_id = d.descendant_id
        ),
        descendant_counts AS (
          SELECT ancestor_id, COUNT(*) AS descendant_count FROM descendants GROUP BY ancestor_id
        ),
        child_counts AS (
          SELECT parent_id, COUNT(*) AS child_count FROM node_child_order
          WHERE parent_id IN (SELECT id FROM targeted) GROUP BY parent_id
        ),
        backlink_counts AS (
          SELECT target_id, COUNT(DISTINCT source_id) AS backlink_count FROM edge
          WHERE target_id IN (SELECT id FROM targeted) GROUP BY target_id
        ),
        reference_counts AS (
          SELECT source_id, COUNT(*) AS reference_count FROM edge
          WHERE source_id IN (SELECT id FROM targeted) GROUP BY source_id
        )
       INSERT INTO node_stats
         (node_id, child_count, backlink_count, reference_count, descendant_count, updated_at)
       SELECT
         t.id AS node_id,
         COALESCE(cc.child_count, 0) AS child_count,
         COALESCE(bc.backlink_count, 0) AS backlink_count,
         COALESCE(rc.reference_count, 0) AS reference_count,
         COALESCE(dc.descendant_count, 0) AS descendant_count,
         n.updated_at AS updated_at
       FROM targeted t
       JOIN node n ON n.id = t.id
       LEFT JOIN child_counts cc ON cc.parent_id = t.id
       LEFT JOIN backlink_counts bc ON bc.target_id = t.id
       LEFT JOIN reference_counts rc ON rc.source_id = t.id
       LEFT JOIN descendant_counts dc ON dc.ancestor_id = t.id
       ORDER BY t.ord
       ON CONFLICT(node_id) DO UPDATE SET
         child_count = excluded.child_count,
         backlink_count = excluded.backlink_count,
         reference_count = excluded.reference_count,
         updated_at = excluded.updated_at`,
    ).run(...chunk);
  }
}
