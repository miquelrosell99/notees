- **feat(store,web): graph time-lapse stage A — creation timestamps through the
  graph projection, first-appearance edge stamps, renderer time cutoff + hover
  neighborhood.** (1) The store's graph projection (`graphTopology`) now
  surfaces `createdAt` on every node (the node row's true create-time stamp)
  and on edges: the earliest contributing row's stamp across a merged weighted
  group (synthesized parent/class and co-occurrence semantic/temporal families
  carry none — null). (2) The derived edge index's `created_at` becomes a
  first-appearance stamp: the re-derivation conflict path keeps the EARLIEST
  stamp (`COALESCE(MIN(...))` — a NULL never wins), and property edges are
  stamped from the value row's `hlc_physical` in the envelope ISO shape —
  deterministic, so wipe → replay converges across independent-write orders.
  Downstream consumers are unaffected: `backlinksWithRollup`/
  `referencesWithRollup` pass the stamp through without ordering on it, and
  the query compiler's date arms read `node.created_at` only. (3) The WebGL2
  graph renderer gains per-node/per-edge creation-time attributes (seconds
  since epoch, `-Infinity` = none), `setNodeTimes`/`setTimeLapse` backed by
  `u_timeLapse`/`u_timeCutoff` (anything created after the cutoff renders
  fully hidden; with the mode off the shaders take the exact pre-existing
  path), and a lightweight `setHoverNeighborhood` that rewrites per-node/
  per-edge/per-arrow Uint8 highlight flag buffers once per hover CHANGE
  (O(N)/O(E), never per frame — deliberately not the setSelectedNodes repack);
  arrowheads follow their edges for both features. `GraphNode`/`GraphEdge`
  shape changes are additive; `GraphView` wiring (feeding the times, the
  time-lapse controls) lands in a later stage.
  **Verification:** `pnpm --filter @notees/store test` (489 green, incl. the
  new first-appearance stamp specs + graph createdAt specs); the web graph
  suites (`graph-renderer` 18, `graph-view`/`graph-sizing`/`graph-followups`/
  `graph-engine`/`graph-controller` 40 — 58 total) green; `pnpm --filter
  @notees/web typecheck` green.
