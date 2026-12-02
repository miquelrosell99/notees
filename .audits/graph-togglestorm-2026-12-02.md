# Graph family-toggle settling storm — diagnosis + fix (2026-12-02)

The sibling slice the zoom-tail audit deferred (`.audits/graph-zoomtail-2026-12-02.md`
"Deferred / honest gaps"): toggling an edge family back ON at 10,000 nodes cost
p95 216–283 ms frames through the engine-reheat settling window. This audit
names the mechanism with in-page phase profiling, fixes it behind the
GraphRenderer seam plus an engine-side reheat scoping, and re-measures with
the identical committed probe. Raw data: `.audits/graph-togglestorm-2026-12-02.json`.

## Environment

- Host: the development workstation — AMD Ryzen 7 5800X (16 threads), 32 GB
  RAM, Linux x64, NVIDIA GeForce RTX 3080
- Worktree: `.worktrees/gf3-togglestorm` (branch `gf3-togglestorm`, off
  origin/main `65d85ef4e` — the zoom-tail fix included)
- Stack: THROWAWAY compose project `togglestorm` (ports 127.0.0.1:8395/8396,
  data dir /tmp/togglestorm/data wiped per size, torn down after): sync image
  `notees-sync:dev`, web images `togglestorm-web:base` (built from the
  worktree before the fix) / `togglestorm-web:fix2` (after) — the dev/prod
  stacks were never touched (`docker ps` verified before and after)
- Browser: chromium 153.0.8010.12 (playwright), headless,
  `--enable-gpu --use-angle=gl-egl` → hardware WebGL2 (ANGLE, RTX 3080)
- Seed: the committed `graph-baseline-seed.mts` generator (seed 42) —
  realized histograms identical to the baseline's (10k: parent 4,808 / class
  12,747 / tag 7,371 / mention 11,000 / property 2,500 / semantic 8,366 /
  temporal 366; 7k: 3,373 / 8,944 / 5,168 / 7,700 / 1,750 / 5,966 / 366)
- Probes: the committed `graph-baseline-probe.mjs` (unchanged; its toggle
  windows are 1.5 s), the new committed `graph-togglestorm-probe.mjs`
  (samples each toggle from click to label-quiet — the whole storm), and two
  uncommitted diagnostics (a phase-timing build of the renderer; a
  settled-screenshot pixel differ)

## Diagnosis (phase profiling, 10k, before the fix)

A throwaway instrumented build (per-frame ms split into
syncNodes/syncPos/plan/rebuild/streamed/cull/appRender, plus per-frame
moved-edge counts) attributes the storm precisely. During a family-toggle-ON
settle, EVERY rendered frame was 150–270 ms (mean ~169 ms, 21 of 22 sampled
frames > 33 ms on mentions-on), split:

| Phase (per storm frame) | ms | what it was |
|---|---|---|
| `streamed` (syncStreamedEdges) | 67–85 | building the **38,307-entry moved-edge Set** (76k `Set.add`s from 10k changed nodes) — used only for a `> keep/8` size comparison and then thrown away |
| `cull` | 28–35 | the Culler recomputing all ~10k dirty sprite bounds, every frame |
| `appRender` | 50–62 | Pixi re-tessellation + upload of the full-rebuild geometry (see below) |
| `syncPos` | ~2 | the culled sprite position sync (already cheap) |

Two structural defects compounded:

1. **The 150 ms rebuild throttle was self-defeating.** A full 38k-edge
   rebuild costs more than the throttle window, so the window had always
   expired by the next frame — and any frame-less rAF during `bigMotion`
   fell into the "stream went quiet" branch, which ran ANOTHER full rebuild
   (`settleAll`). Measured: 63 rebuild calls in 63 frames on semantic-on
   (2.41M edge re-strokes in one toggle's storm). Every storm frame rebuilt
   everything.
2. **The moved-edge set was materialized per frame** purely to decide the
   wide/small tier — the single biggest per-frame cost, spent on a value the
   wide path never used.

The engine side fed it: `setTopology` reheated GLOBALLY (every node's alpha
→ 1) for any edge-adding display update, so all ~10k nodes moved every
streamed frame even though a family toggle's new edges only disturb their
own neighborhoods.

## The fix

Renderer (`apps/web/src/features/collection/graph/renderer/pixiRenderer.ts`),
behind the GraphRenderer seam:

1. **Count-gated tier decision.** An edge has at most two endpoints, so the
   incidence sum over the changed nodes bounds the unique moved-edge count
   within 2×. The wide/small tier is decided from the sum alone (exact set
   built only in the narrow middle band, bounded ≤ 2×keep/8) — the 67–85 ms
   per-frame Set construction is gone.
2. **Rolling wide-motion rebuild** (`STREAMED_REBUILD_BUCKET_BUDGET` = 6).
   During wide motion the buckets re-stroke a few per frame through the ring
   instead of one full rebuild per throttle tick: ~3–4 ms per frame, a full
   cycle in ~22 streamed frames (~360 ms at 60 fps — the staleness bound
   during visible motion, the same envelope the 150 ms throttle nominally
   gave before it collapsed). A frame-less rAF mid-stream
   (`STREAM_QUIET_MS` = 250 of silence = the stream ended) keeps rolling
   instead of triggering a full rebuild.
3. **Exact rest, always.** A `bucketsStale` flag (set by any roll, cleared
   only by a full rebuild) makes the genuine stream-end pass run ONE full
   rebuild even when the storm calmed through the small-motion path — the
   resting geometry is exact, pixel-identical to the pre-fix renderer.
4. **Culled cull** (`BIG_MOTION_CULL_INTERVAL` = 6). During wide motion the
   Culler pass (all bounds dirty every frame) runs every 6th frame; a sprite
   entering the view mid-storm pops in at most 5 frames late, and the first
   calm frame culls exactly again.

Engine (`apps/web/src/features/collection/graph/engine/engine.ts`) — the
task's candidate (c), the node-drag precedent:

5. **Scoped topology reheat.** `setTopology` diffs the incoming topology
   against the old one. A node-set change (or the first layout) reheats
   globally, exactly as before. Same node set with edges ADDED (a family
   switched on) reheats only the added edges' neighborhoods — the drag
   reheat's radius/alpha (`influenceRadius`/`reheatAlpha`), batched through
   a grid so it stays O(N + endpoints). An unchanged topology reheats
   NOTHING (the surviving web is already at rest — previously a same-count
   display push re-animated the whole map). Adding most of the web at once
   (> ½ of the new edge set) falls back to the global reheat.

No wire/store/topology-op changes; the GraphRenderer contract is untouched;
GTK/Flutter keep their own engines (layout physics is client-internal, the
fixture gate is unaffected). Honest trade, called out: the post-toggle
resting LAYOUT now differs from the old global-reheat layout by design —
the added edges relax their own neighborhoods while the rest of the map
stays put (the same semantics a node drag has). Settle behavior stays
honest: the alpha-decay + residual-balance gate is unchanged, woken
neighborhoods settle to a true equilibrium, and determinism pins hold.

## Measured (chromium, hardware WebGL2, quiet host, same seed + probe)

### Committed probe — 10,000 nodes (toggle p95, 1.5 s windows)

| Toggle | Before | After |
|---|---|---|
| Mentions off | 16.8 ms | 16.8 ms |
| Mentions on | **266.8 ms** (mean 185.2, 9 frames) | **16.8 ms** (mean 19.3, 90 frames) |
| Semantic on | **250.1 ms** (mean 178.6, 14 frames) | **16.8 ms** (mean 18.8, 93 frames) |
| Semantic off | **283.4 ms** (mean 182.1, 14 frames) | **16.8 ms** (mean 19.4, 91 frames) |
| Pan p95 | 16.8 ms | 16.8 ms (max 16.8) |
| Zoom p95 | 166.6 ms (isolated-tick settle rebuilds, by design) | 16.8 ms (max 150.1 — same designed rebuild; quiet-host variance per the zoom-tail audit) |
| Zero GL/worker recreation | ✓ | ✓ |
| Context-loss recovery | ✓ | ✓ |

The remaining per-toggle max (~200–250 ms) is the ONE full edge rebuild the
edge-set change itself requires (`setEdges` → plan + rebuild + tessellate)
plus the storm-end exact rebuild — 1–2 frames per toggle, by design, under
the p95 radar. The rAF rate itself recovers (9–14 → 90–93 sampled frames per
window).

### Storm window (click → label-quiet, ~184 frames per toggle) — 10k, fix build

| Toggle | p95 | mean | frames > 33 ms | max |
|---|---|---|---|---|
| Mentions off | 16.7 | 17.9 | 1/184 | 250 |
| Mentions on | 16.8 | 18.1 | 3/184 | 250 |
| Semantic on | 16.8 | 17.9 | 3/183 | 216.6 |
| Semantic off | 16.8 | 18.0 | 4/183 | 216.6 |

### Committed probe — 7,000 nodes

| Toggle | Before | After |
|---|---|---|
| Mentions on | 133.3 ms (mean 47.5) | 16.8 ms (mean 18.1) |
| Semantic on | 133.4 ms (mean 56.6) | 16.8 ms (mean 17.9) |
| Semantic off | 133.3 ms (mean 56.4) | 16.8 ms (mean 18.1) |
| Pan / zoom p95 | 16.7 / 16.8 | 16.8 / 16.8 |

### Visual parity (the zero-visual-change bar)

Settled screenshots (boot → initial settle → Recenter, deterministic camera)
base vs fix, pixel-diffed at DPR 1: **10k: 0 differing pixels of 1,600,000;
7k: 66 differing pixels — all inside an 11×13 px box at (1463,15), the
top-bar redo button's enabled state** (undo-journal chrome reflecting the
two probe runs' session history; the graph canvas area is pixel-identical).
The initial settle is the parity state because both builds run the identical
engine init path (global reheat on first topology); post-toggle resting
layouts differ BY DESIGN (the scoped reheat, above) and were visually
verified sane (communities intact, no hairball, minimap agrees).

## Tests

`pnpm vitest run` over the graph suites (graph-pixi, graph-engine,
graph-renderer, graph-interactions, graph-view, graph-followups,
graph-minimap): **135 green — all 126 pre-existing tests unchanged**. New
pins:

Renderer (`graph-pixi.test.ts`, "wide-motion rolling rebuild"):
- Wide motion rolls the bucket ring within the per-frame budget — never a
  full rebuild; one cycle covers all 128 buckets; no overlay, no moved-edge
  set, drawn totals exact throughout.
- A frame-less rAF mid-storm keeps rolling (not stream-end).
- Stream end runs ONE exact full rebuild (settle exactness).
- A storm that calms through the small-motion path still gets its exact
  resting rebuild (`bucketsStale`).
- The cull strides during wide motion and returns to every-frame when calm.

Engine (`graph-engine.test.ts`, "topology-change reheat scoping"):
- Added edges on an unchanged node set reheat only their neighborhoods —
  distant nodes stay at alpha 0 and don't move a bit.
- An unchanged re-sent topology reheats nothing (settled stays settled,
  positions bit-identical).
- A node-set change reheats globally.
- Adding most of the web falls back to the global reheat.

## Deferred / honest gaps

- The post-toggle resting layout differs from the old global-reheat layout
  by design (scoped reheat). The seeded 10k/7k shapes wake ~96% of nodes
  even scoped (11k mention edges touch nearly every node at this density —
  measured: 9,899 of 10,379 nodes moving per streamed frame), so the scoped
  reheat's win at this shape is settle DURATION and honesty, not the moved
  set; the frame-cost win comes from the renderer mechanisms (1–4). On
  sparser real-world families the scoped reheat also shrinks the moved set.
- During wide motion an edge's bucket geometry can be up to one rolling
  cycle (~22 streamed frames ≈ 360 ms) stale — the same envelope the old
  150 ms throttle nominally documented (and in practice blew through with
  per-frame full rebuilds). At the 10k fit zoom the fastest nodes drift
  ~0.07 screen px per tick, so a cycle of drift is sub-pixel; zoomed-in wide
  motion can show edges trailing nodes transiently. The stream-end pass
  always restores exact geometry.
- The two builds' console shows one benign pre-existing sync error
  (snapshot-upload skip on the throwaway stack) — unrelated to the graph.
- The probe workspace reads "10001 nodes" after the first probe run: the
  one-click keying flow writes one node into the throwaway workspace.
  Counts otherwise matched the baseline histograms exactly.
- The phase-timing build, the parity screenshot probe, and the pixel
  differ are uncommitted diagnostics (the zoom-tail audit's precedent);
  the committed `graph-togglestorm-probe.mjs` reproduces the storm-window
  numbers.
