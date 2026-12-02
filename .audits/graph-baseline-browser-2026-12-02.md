# Graph view — browser performance baseline (2026-12-02)

The deferred browser half of `.audits/graph-baseline-2026-12-02.md` (slice 0
of the graph-view refactor portfolio): the in-page numbers a renderer
replacement compares against, captured against the same deterministic
seed-42 shapes at 7,000 and 10,000 nodes. Synthetic data only — the seed
script imports the engine baseline's generator; no workspace data is read
anywhere (repo law).

## Environment

- Host: the development workstation — AMD Ryzen 7 5800X (16 threads), 32 GB
  RAM, Linux 7.3.6 (x64), NVIDIA GeForce RTX 3080
- Stack: THROWAWAY compose project `graphbase` (own containers, ports
  127.0.0.1:8391/8392, temp data dir — the dev/prod stacks untouched, torn
  down after the capture): `notees-sync:dev` (1f7f16faf925) +
  `notees-web:dev` (fade71c21c86), built 2026-12-02 from main `a2146eddd`;
  zero graph-pipeline diff to `e9ecbad55` (the later commits are docs + the
  sync-panel OPFS probe)
- Browser: chromium 153.0.8010.12 (playwright 1.64.1), headless,
  `--enable-gpu --use-angle=gl-egl` → **hardware WebGL2**: ANGLE (NVIDIA
  GeForce RTX 3080/PCIe/SSE2, OpenGL ES 3.2)
- Store mode: the shipped worker store over OPFS (only the documented
  fetch-bind shim; the OPFS neutralization the older probes use was removed —
  it forces the in-process store and pollutes every frame measurement)
- Command:
  `GRAPH_SIZE=<size> pnpm --filter @notees/server exec tsx <repo>/scripts/screenshots/graph-baseline-seed.mts`
  then `cd scripts/screenshots && GRAPH_SIZE=<size> GRAPH_BROWSER=chromium node graph-baseline-probe.mjs`
- Raw report: `.audits/graph-baseline-browser-2026-12-02.json` (probe JSON +
  seed histograms verbatim)

## Seeded shape (generator → lawful ops)

The seed script translates `generateGraphTopology(size, 42)` into relay
`/batch` envelopes: classes/tags → `class.create`; pages → `object.create`
(parent/class/tag families exact); mentions → single-mention blocks;
property → one node-typed schema + `property.set {nodeId}` per edge;
semantic → one 2-mention block per edge (the co-occurrence projection
derives it); temporal → one day page per edge over a one-year 2024 chain.
Realized histograms (seed JSON, quoted in the raw report):

| Family | 7k seeded | 7k generator | 10k seeded | 10k generator |
|---|---|---|---|---|
| parent | 3,373 | 3,373 | 4,808 | 4,808 |
| class | 8,944 | 8,944 | 12,747 | 12,747 |
| tag | 5,168 | 5,168 | 7,371 | 7,371 |
| mention | 7,700 | 7,700 | 11,000 | 11,000 |
| property | 1,750 | 1,750 | 2,500 | 2,500 |
| semantic | 5,966 | 5,600 | 8,366 | 8,000 |
| temporal | 366 | 2,800 | 366 | 4,000 |
| **nodes** | **7,379** | 7,000 | **10,379** | 10,000 |

Deviations from the generator (all recorded in the seed JSON): temporal
capped at one year of day pages (the chain stays ~5% of nodes); semantic
edges realize at weight 1 (no 1–6 spread); node createdAt stamps are seed
wall-clock; the generator's first-page self-parent (a wire-illegal shape the
projection drops anyway) seeds parentless. The UI counts line reads the
display set under default settings (journal nodes hidden — hence 7,000 /
10,000 nodes shown; semantic family off): **"7000 nodes · 26481 edges"** /
**"10000 nodes · 37941 edges"**.

## Measured (chromium, hardware WebGL2, cold runs against a fresh server)

| Metric | 7,000 nodes | 10,000 nodes |
|---|---|---|
| Shell ready (navigation → `.nt-app`, incl. full log replay + one-click keying) | 28.0 s | 38.2 s |
| **Cold settled first paint** (navigation → warm-up overlay clears) | **37.4 s** | **52.6 s** |
| Graph counts visible | 38.8 s | 54.5 s |
| Label-quiet after first paint | 5.0 s | 5.1 s |
| **Pan p95 frame time** (6 s middle-drag sweep) | **16.8 ms** (p50 16.7, max 183) | **16.8 ms** (p50 16.7, max 233) |
| **Zoom p95 frame time** (6 s wheel bursts) | **16.8 ms** (p50 16.7, max 133) | **166.7 ms** (p50 16.7, max 200, mean 58) |
| Family toggle p95 — Mentions off | 16.8 ms | 16.8 ms |
| Family toggle p95 — Mentions on | 116.7 ms | 233.3 ms |
| Family toggle p95 — Semantic on | 133.3 ms | 250 ms |
| Family toggle p95 — Semantic off | 116.7 ms | 266.7 ms |
| **GL/worker recreation across toggles** | **0** (getContext 4→4, Worker 2→2, canvas element stable) | **0** (same) |
| **Heap after settling** (performance.memory) | **159 MB** | **225 MB** |
| Console/page errors during the whole run | 0 | 0 |

Portfolio targets (from the engine baseline): pan/zoom p95 ≤ 16.7 ms at
7,000 nodes, ≤ 33 ms at 10,000. Reading: **pan meets the target at both
sizes** (vsync-locked 60 fps; 16.8 ms is the 60 Hz timer quantum). **Zoom at
10k misses it in this capture** — a long-frame tail (130–270 ms) during
wheel bursts; the 7k zoom and one warm-server 7k rerun ranged 16.8–250 ms
p95 across runs, so the zoom tail is real but variable. Family toggles cost
one 100–270 ms frame per re-shape (edge re-tessellation), with **zero GL or
worker recreation** — the shipped display-only update path holds in the
browser exactly as the interaction tests pin it.

## Context-loss recovery (WEBGL_lose_context force-lose + restore)

Both sizes: no `.nt-graph--error` state, no page errors during loss, frames
keep landing after `restoreContext()` (38–93 rAF frames in the 2 s sample),
rendering continues (Pixi's context restore path; the app adds no handling
of its own). At 10k the label canvas visibly redrew (checksum changed); at
7k the post-restore checksum was identical (redrawn-identical or deferred
until the next camera move — not distinguished).

## Firefox (second pass — NOT captured)

firefox 155.0 headless on this host cannot create ANY WebGL context
(`AllowWebgl2:false`; `webgl.force-enabled` + `webgl.software-render` prefs
still exhaust GL drivers), and the graph renderer requires WebGL2 — the
graph view never renders. No firefox frame/heap numbers exist; capturing
them needs a host/display where headless firefox gets a GL stack.

## Deferred / honest gaps

- firefox numbers (above); heap is chromium-only (`performance.memory`).
- The 10k zoom p95 is a single cold run; the tail's run-to-run variance
  (16.8–250 ms at 7k across two runs) means a replacement should compare
  distributions, not one p95.
- Screenshots/picking agreement at DPR 1 and 2 (engine-baseline deferred
  list) not captured.
- Time-lapse not measured (seed stamps are wall-clock).
- Cold-boot wall-clock includes the one-click workspace keying (the current
  build refuses unkeyed workspaces); a replacement comparing boot times
  should drive the same login-form flow (the probe does).
