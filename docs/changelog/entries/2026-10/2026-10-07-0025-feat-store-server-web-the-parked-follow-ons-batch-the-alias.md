- **feat(store,server,web): the parked follow-ons batch — the alias
  resolved-target materialization, the REST wire-field projection, and the
  query-builder-guard coalescing-test stabilization.** Three small slices,
  one verification pass.
  **(1) The alias resolved-target materialization** (the documented later
  optimization, store schema v16 → v17): the derived `edge` index gains
  `resolved_target_id`, the alias-terminal of each edge's target,
  materialized BY THE APPLIER — `resolveEdgeTarget` walks `aliased_node_id`
  chains with the `resolveAlias` cycle rule (a revisit yields the starting
  id unchanged) and a deliberate liveness gate (trashed/deleted rows never
  resolve through; a missing/inactive row is its own terminal — so a
  trashed alias's edges stay inert on the alias, exactly the live-only
  semantics the recursive read gave the roll-up). Written at edge-derivation
  time (`rebuildEdges`) and re-resolved by `reresolveEdgeTargets` wherever
  chains can shift: `object.update {aliasedNodeId}` (the reverse closure —
  pointer-based, invariant under the seed's own write), `object.delete`
  (soft + permanent), `object.restore`, `class.delete`, the PB2
  orphan-carrier trash, and the family-archival feature toggles. The
  guarded migration (`PRAGMA table_info` column check + the
  ladder-gated `idx_edge_resolved_target` index, the LIST_READS_INDEX_DDL
  precedent, re-asserted on the snapshot-repair path) backfills pre-v17
  databases through the SAME walk, so a migrated database is byte-identical
  to a wipe → replay at v17. **The read switch:** `backlinksWithRollup`
  answers the alias family from the column (one indexed probe replacing the
  recursive alias-set walk + per-alias client union; `kind: "alias"` rows
  carry the raw target; the carrier filter mirrors the SCHEMA.md page
  restriction so non-page carriers still don't act as aliases; containment
  tests the resolved target — an intra-subtree link via an alias is
  content, not an outward link); `graphTopology`'s structural families read
  it too; `backlinks()` and the `node_stats` badge stay raw-direct (the
  alias page's own view + the badge contract, SCHEMA.md). No wire change
  (derived-only) — the GTK/Flutter stores carry their own derived schemas;
  their v17 follow-on (same column, same write-time semantics) is recorded
  in SCHEMA.md "Node aliases" and does not gate this slice.
  **(2) The REST `ApiObject` exposes the three wire node fields:**
  `coverAssetId` / `bannerAssetId` / `aliasedNodeId` ride `nodeToApi` on
  every object projection (get/list/children/PATCH response; null = unset,
  present-null clears exactly like `color`); the OpenAPI object reads
  document them (the PATCH body schema already carried them). The web
  client's `getLinkedReferences` consumes the store's three-family read in
  one pass — the client-side alias union dissolves into the store's `kind`
  label plus the same both-ends own-subtree exclusion.
  **(3) The query-builder-guard coalescing test is deterministic:** the
  "a synchronous notification burst costs exactly one re-run" assertion
  raced the seeding writes' floating push-ack notifications under
  parallel-suite load (a settle-phase notification landing after the
  baseline capture merged with or added to the burst's trailing run); the
  baseline is now captured after the repo-standard six-tick `flushSync`
  drain, so no notification or re-run is in flight when the burst fires.
  **Verification:** the store suites pin the materialization on BOTH
  adapters (write-time resolution, re-point/clear re-resolution, stale-LWW
  no-op, trash/restore/permanent-delete, the v16 → v17 backfill against a
  fresh v17 replay, wipe → replay byte-identity, the roll-up's
  direct/alias/containment kinds, the page-carrier restriction) — store
  457 (was 437); the server suite pins the wire-field projection (218,
  +1 for the new test); the web alias suites re-green unchanged (the
  roll-up semantics hold through the store read); the guard suite ran 3×
  green, 3× more concurrently with the full gate (the load condition that
  used to flake it). `pnpm -r build`, `pnpm typecheck`, and the full
  `pnpm test` gate green — 2,818 tests across 184 files (protocol 301,
  domain 72, export 219, store 457, sync 25, query 175, server 218,
  web 1,351).
