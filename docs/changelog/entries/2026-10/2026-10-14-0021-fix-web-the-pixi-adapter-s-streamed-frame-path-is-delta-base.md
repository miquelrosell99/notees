- **fix(web): the Pixi adapter's streamed-frame path is delta-based — the
  50k left-drag hang is fixed (go/no-go Stage 3 blocker resolved).** Root
  cause, proven in an isolated harness (esbuild bundle + real Pixi under
  headless SwiftShader, same GL flags as the load-test probe, 50k nodes /
  25k edges, drag frames driven exactly like GraphView's pointer handlers):
  every engine frame during a node drag called `updatePositions`, which
  flagged the full dirty gates — so each rAF frame rewrote all 50k sprites
  AND cleared+rebuilt all ~25k stroked edges + 5k arrowheads in one
  Graphics, while a middle-drag pan only moves the GPU camera transform
  (the asymmetry). Harness numbers: ~260–290 ms/frame at every zoom level
  INCLUDING unchanged "settled tick" frames. The fix is three layers.
  (1) Identity gate: `updatePositions` diffs incoming frames against the
  last accepted positions — unchanged content dirties nothing.
  (2) Culled sprite sync: moved nodes get sprite position/scale writes
  only inside the view cull rect (`viewCullRect`/`syncIndicesForView` pure
  helpers; a node moved outside the rect stays pending and syncs when it
  re-enters — a plain pan never re-dirties; zoom still forces the full
  min-radius pass).
  (3) Edges incident to moved nodes draw in a small dynamic overlay
  re-stroked per frame, bounded by the moved set; the full-E bucket
  geometry redraws only on overlay membership transitions, and wide motion
  (a settling graph) takes throttled (150 ms) full rebuilds — because the
  bisect showed sustained per-frame clear+rebuild of stroked Graphics is
  what melted software GL (variant with the edge redraw disabled: no stall;
  sprite sync alone: stall). Plus sprite/bucket culling via Pixi's Culler,
  which both removed the residual multi-minute SwiftShader stalls and cut
  every frame ~2× (off-screen sprites and empty buckets skip GPU
  emission). After: ~7.5 ms steady drag frames at 50k at every LOD
  (~35–38× faster than the hang), ~88 ms only while a 3k-node-wide
  reheat jiggles per frame, identity frames ~8 ms. Hover/selection/mask/
  time-lapse/structural changes still force full passes; the WebGL adapter
  is untouched. **Verification:** new specs in graph-pixi.test.ts — the
  culled-sync helpers, the identity gate (no sprite/bucket writes on
  unchanged frames), one-node drag writes exactly one sprite with zero
  steady bucket churn (overlay only), quiet stream returns overlay edges to
  their buckets, out-of-view moves stay pending until panned into view,
  zoom still full-syncs; graph-pixi suite green (24); full gate green.
  **Follow-up (owner regression report, same day): panning did nothing —
  the graph never moved.** Not a regression from the streamed-frame work
  (the world-transform lines are byte-identical before and after that
  commit): the adapter's world container was positioned at the canvas
  centre with the camera translation NEVER applied — `worldToScreen`/
  `screenToWorld`/picking/labels all honour the camera, so pan worked in
  every contract except the pixels, and the load test's "pan 11.6 fps"
  only counted rAF callbacks without verifying movement. The same porting
  bug mirrored the graph vertically: the GL shader's NDC y-flip was copied
  into Pixi's y-down canvas space, painting nodes at `-worldToScreen.y`
  (labels and hover highlights sat at the unmirrored positions). The fix
  makes the world transform EXACTLY `worldToScreen` for both axes —
  `position = canvas/2 − camera×zoom`, `scale = (zoom, zoom)` — so pan
  moves the graph, cursor-anchored zoom anchors correctly, and rendering
  matches picking/labels (parity with the WebGL visuals). The cull pass
  already ran on every render with fresh transforms, so cull re-entry
  needed no change. **Verification:** harness pixel probes (real Pixi +
  SwiftShader) — pre-fix a node painted at its mirrored position and the
  view was identical at every pan stop; post-fix all nodes land at
  `worldToScreen` before and after a pure pan, the mirrored position is
  empty, and panning across the 50k field re-renders newly visible sprites
  every stop at ~10–15 ms/frame with no melt. New specs: pan-only camera
  change moves the world transform while scale stays, the culler runs on
  pan-only renders, `viewCullRect` follows the camera; graph-pixi suite
  green (27); full gate green.
  **Second the released node "stays pinned" —
  investigated, not reproduced, regression-locked.** The suspected
  baseline/identity-gate interaction cannot produce a pin: the gate diffs
  exact float equality, so the first post-release frame that differs from
  the drop-point baseline re-marks the node changed, and any full sync
  reads live positions. A high-fidelity harness (the real EngineController
  in BOTH main-thread and physics-worker modes, 400 and 50k nodes,
  GraphView's exact call sequence — overridePosition + dragMove per
  pointermove, dragEnd on release, post-release hover + selection) shows
  the released node's sprite equal to the engine frame on every one of
  120+ settling frames (0 mismatches, node swings ~200 world units); a
  node dragged past the view+margin goes pending and flushes when its true
  position re-enters the cull rect (sprite parked at its last in-view
  spot meanwhile — correct). New spec: drag release → streamed settling
  frames move the sprite (identity first frame correctly a no-op). Live
  re-verification against the deployed stack was attempted and blocked by
  an ops finding: the test workspace's op log still carries ~126k
  envelopes (Stage-3 churn; its snapshot is stale by ~50k ops), so a fresh
  browser spends 30+ minutes applying catch-up before the shell renders —
  compacting the test workspace log restores fast boots (ops follow-up,
  not a renderer defect); graph-pixi suite green (28); full gate green.
  **Addenda (same batch): minimap zoom verified, tab title owned.**
  Cursor-anchored zoom on the minimap (GraphView's `zoomAtWorldPoint` on the
  world point under the cursor) verified working on the Pixi path in the
  harness: the anchored node's screen position drifts 0 px through a ×1.6
  anchored zoom (2 ms frame), and a control center-anchored zoom moves it
  exactly as `worldToScreen` predicts — no fix needed (the handler is
  renderer-agnostic GraphView camera math; it became correct when the world
  transform started applying the camera). And the tab title: the
  full-surface GraphView now sets `document.title` to "Graph - Notees" on
  mount and restores the previous title on unmount (the same string the app
  shell's one-writer tabTitle rule emits for the graph hub); the embedded
  local-graph card never touches it. New specs: full-surface title set +
  restored, embedded card's hands-off.
