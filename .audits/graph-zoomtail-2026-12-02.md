# Graph zoom tail at 10k — diagnosis + Pixi-seam fix (2026-12-02)

Follow-up to `.audits/graph-baseline-browser-2026-12-02.md`, which measured
the one failing portfolio target: **zoom p95 166.7 ms at 10,000 nodes**
(pan vsync-locked at both sizes). This audit names the mechanism with
in-page profiling, fixes it behind the GraphRenderer seam (Pixi stays the
renderer), and re-measures with the identical committed probe. Raw data:
`.audits/graph-zoomtail-2026-12-02.json`.

## Environment

- Host: the development workstation — AMD Ryzen 7 5800X (16 threads), 32 GB
  RAM, Linux 7.3.6 (x64), NVIDIA GeForce RTX 3080
- Worktree: `.worktrees/gf3-zoomtail` (branch `gf3-zoomtail`, off origin/main
  `24ae23c08`); zero graph-pipeline diff to the baseline's source (`a2146eddd`)
- Stack: THROWAWAY compose project `zoomtail` (ports 127.0.0.1:8393/8394,
  data dir /tmp/zoomtail/data wiped per size, torn down after): sync image
  `notees-sync:dev`, web images `zoomtail-web:base` / `zoomtail-web:fix`
  built from the worktree before/after the fix — the dev/prod stacks were
  never touched (verified before and after)
- Browser: chromium 153.0.8010.12 (playwright), headless,
  `--enable-gpu --use-angle=gl-egl` → hardware WebGL2 (ANGLE, RTX 3080)
- Seed: the committed `graph-baseline-seed.mts` generator (seed 42) —
  realized histograms identical to the baseline's (10k: 10,379 nodes /
  37,941 displayed edges; 7k: 7,379 / 26,481)
- Probes: the committed `graph-baseline-probe.mjs` (unchanged), plus two
  diagnostic harnesses (not committed): a phase-timing build of the
  renderer (per-frame ms split into syncNodes / planEdgeRender /
  rebuildEdges / cull / appRender / labels / minimap) and a
  continuous-gesture probe (one wheel tick per 50 ms for 6 s — the
  committed probe's ticks are 500 ms apart, i.e. isolated gestures)

## Diagnosis (profiling evidence, 10k, before the fix)

Every camera zoom change invalidated ALL geometry in
`pixiRenderer.render()`: `syncNodes()` (O(N) sprite pass),
`planEdgeRender()` (O(E) — although the plan is zoom-independent), and
`rebuildEdges()` (O(E) re-stroke; the 1px min-width clamp `1/zoom` and the
class-link sine amplitude `2/zoom` make the geometry genuinely
zoom-dependent). At the 10k fit zoom (≈0.014) every edge is width-clamped,
so every wheel tick re-stroked all ~26k kept edges. The instrumented zoom
sweep (12 ticks, 284 frames) attributes the 13 long frames (one per tick,
155–205 ms each) exactly:

| Phase (per long frame) | ms |
|---|---|
| `planEdgeRender` (zoom-independent — pure waste per tick) | 12–17 |
| `rebuildEdges` (JS re-stroke of ~26k edges) | 57–81 |
| `Culler.shared.cull` (bounds recompute over fresh geometry) | 28–51 |
| `app.render` (Pixi re-tessellation + GPU upload) | 50–62 |
| `syncNodes` | 2–5 |
| labels / minimap | 0 / ~1 per frame |

Sweep totals: rebuild 848 ms, cull 777 ms, appRender 808 ms, plan 175 ms,
syncNodes 26 ms. Between ticks the frames are vsync-locked (16.7 ms) — the
tail IS the per-tick rebuild plus its tessellation/upload, exactly
hypotheses (a)+(b) of the task; hypotheses (c) sprite batching, (d) label
layout, and (e) LOD thrash are measured and excluded (labels cost 0 at the
fit zoom — below the label floor; the LOD mask is constant every-zoom).

The committed probe's wheel ticks are 500 ms apart (isolated gestures), so
each tick's rebuild lands in its own frame: ~12–13 long frames per
~280-frame sweep. Whether p95 catches them is host-state-dependent — the
baseline's cold run measured 166.7 ms; this audit's quiet warm runs measure
16.8 ms p95 BEFORE the fix too (max 183 ms, mean 23.2 ms — the rebuilds are
present but fewer than 5% of frames). A first cold run on a contended host
(the shared-host reality: another session was landing work) measured pan
p95 300 ms / zoom 216.7 ms — discarded as contaminated, and itself evidence
that the tail's fatness is load-amplified. The honest before/after
comparison is therefore three-legged: the quiet-host committed probe, the
continuous-gesture probe (the case the fix targets), and the phase
profile.

## The fix (behind the GraphRenderer seam — Pixi stays)

`apps/web/src/features/collection/graph/renderer/pixiRenderer.ts` only:

1. **Zoom-geometry hysteresis.** A camera-only zoom now rides the GPU world
   transform exactly like a pan. The zoom-dependent geometry (min-width
   clamp, sine amplitude, min-radius node clamp) rebuilds only when the
   zoom has drifted past `ZOOM_GEOMETRY_EXIT_RATIO` (1.125) from the built
   zoom, or when the gesture settles (`ZOOM_GEOMETRY_SETTLE_MS` = 150 ms) —
   always at the EXACT current zoom, so the resting frame is
   pixel-identical to the pre-fix renderer. The ratio sits just above the
   v1 wheel factor (1.12): one tick never rebuilds, an alternating in/out
   oscillation never ping-pongs, two same-direction ticks (×1.2544) always
   do. (A first draft used hard geometric bands — the gesture probe showed
   an oscillation straddling a band boundary rebuilds every tick, 121/345
   frames > 33 ms; the exit-ratio form replaced it before landing.)
2. **`planEdgeRender` cache.** The edge/arrow plan is recomputed only when
   the edge set or node order changes (`edgePlanDirty`), never on
   zoom/hover/selection/mask re-strokes — −12–17 ms on every rebuild frame,
   toggles included.

Zero wire/store/topology changes; the GraphRenderer contract is untouched.

## Measured (chromium, hardware WebGL2, quiet host, same seed + probe)

### Committed probe — 10,000 nodes

| Metric | Before | After |
|---|---|---|
| Pan p95 | 16.8 ms (max 16.8) | 16.7 ms (max 16.8) |
| Zoom p95 | 16.8 ms (max 183.3, mean 23.19) | 16.8 ms (max 183.4, mean 22.69) |
| Family toggle p95 (mOff/mOn/sOn/sOff) | 16.8 / 216.6 / 283.3 / 233.4 | 16.8 / 216.7 / 266.7 / 233.3 |
| Zero GL/worker recreation | ✓ | ✓ |
| Context-loss recovery | ✓ | ✓ |

Quiet-host p95 was already 16.8 before the fix (the baseline's 166.7 was a
cold run) — the isolated-tick pattern keeps one settle rebuild per tick by
design (exact-at-rest geometry). The differentiators:

### Continuous zoom gesture — 10,000 nodes (one tick / 50 ms × 6 s)

| Metric | Before | After |
|---|---|---|
| p95 frame time | **166.7 ms** | **16.8 ms** |
| Mean | 64.26 ms | 16.78 ms |
| Frames > 33 ms | 119 / 346 | **1 / 597** |
| Max | 200 ms | 83.3 ms |

The before number reproduces the baseline's 166.7 ms tail exactly; after
the fix a continuous gesture is vsync-locked (the rAF rate itself recovers:
346 → 597 frames in the same 6 s).

### Committed probe — 7,000 nodes

| Metric | Before | After |
|---|---|---|
| Pan p95 | 16.7 ms (max 200) | 16.7 ms (max 16.8) |
| Zoom p95 | 16.8 ms (max 150, mean 21.21) | 16.8 ms (max 116.8, mean 19.94) |
| Family toggle p95 (mOn/sOn) | 133.3 / 150 | 149.9 / 116.7 |
| Continuous gesture p95 (mean, >33 ms) | 116.6 ms (mean 46.67, 119/351) | 16.7 ms (mean 16.67, 0/600) |

### Visual parity (the zero-visual-change bar)

Settled screenshots at five zoom levels (fit, +2, +5, −3, −6 wheel ticks
from the fit camera, 1.5 s settle) at DPR 1, base vs fix image, pixel
diffed: **10k: 0 differing pixels of 1,238,484 at every level; 7k: 0
differing pixels at every level.** The only behavioral difference is
mid-gesture: clamped stroke widths / sine amplitudes / node min-radius may
drift up to the exit ratio (±12.5%) from exact for the duration of a zoom
gesture, then snap to exact on settle — the same class of transient the
streamed-edge overlay already documents.

## Tests

`pnpm vitest run` over the graph suites (graph-pixi, graph-renderer,
graph-interactions, graph-view, graph-followups, graph-minimap): **all
green, pre-existing tests unchanged** — including "a zoom change still
forces the full sprite sync and edge rebuild" (zoom 1→2 drifts past the
exit ratio, so the rebuild stays synchronous). New pins in
`graph-pixi.test.ts`:

- `zoomGeometryExitDue`: one wheel tick (×1.12) never rebuilds, two
  (×1.2544) always do, an alternating oscillation never ping-pongs.
- A within-ratio zoom change rewrites no sprites and no edge buckets (the
  world transform carries it) — the new hot-path invariant.
- A settled within-ratio gesture rebuilds at the exact zoom.
- The edge render plan survives hover and zoom re-strokes (identity), and
  invalidates on `setEdges`.

## Deferred / honest gaps

- The committed probe's isolated-tick pattern keeps one settle rebuild per
  tick (~150–180 ms frame) by design; p95 stays 16.8 ms on a quiet host
  before AND after. Hosts under load will still see those frames in the
  tail — the fix shrinks their number (continuous gestures) and cost
  (plan cache), it does not make a 26k-edge re-stroke free.
- Family-toggle p95 (216–283 ms) is the engine-reheat settling storm
  (streamed position frames + throttled full rebuilds), not the zoom
  path; the plan cache shaves the rebuild frames but the storm is its own
  slice (the big-motion path), out of scope here. **CLOSED 2026-12-02 by
  `.audits/graph-togglestorm-2026-12-02.md`** — toggle p95 16.8 ms at 10k
  through the whole settle window.
- 7k numbers are quiet-host single runs per image, same discipline as the
  baseline.
