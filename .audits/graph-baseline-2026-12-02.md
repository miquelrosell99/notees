# Graph view — performance baseline (2026-12-02)

Slice 0 of the graph-view refactor portfolio: the reference numbers a later
renderer/engine replacement compares against. Fixtures are deterministic
(seed 42, `scripts/graph-baseline.mts` — synthetic topology only, no
workspace data); a replacement re-runs the identical command and compares.

## Environment

- Host: the development workstation — AMD Ryzen 7 5800X (16 threads), 32 GB
  RAM, Linux 7.3.6 (x64)
- Runtime: Node v22.23.5, `NODE_OPTIONS=--expose-gc`
- Command: `pnpm --filter @notees/server exec tsx scripts/graph-baseline.mts --sizes 7000,10000 --seed 42`
- Raw report: `.audits/graph-baseline-2026-12-02.json`
- Determinism pins: `scripts/graph-baseline.test.mts` (same seed → same
  ticks + positions hash)

## Measured (this environment — no browser)

| Metric | 7,000 nodes | 10,000 nodes |
|---|---|---|
| Edges (full topology) | 35,336 | 50,427 |
| Display edges (default settings) | 29,736 | 42,427 |
| Display shaping, default settings | 18.3 ms | 17.9 ms |
| Display shaping, family-complete | 15.8 ms | 15.7 ms |
| Engine init (seed placement + Louvain) | 220 ms | 225 ms |
| Ticks to settled | 1,110 | 1,112 |
| Physics tick mean / p50 / p95 / max | 3.4 / 3.2 / 4.2 / 16.1 ms | 4.9 / 4.7 / 5.5 / 15.2 ms |
| Settle simulation total (Σ ticks) | 3.81 s | 5.42 s |
| Heap after settling (post-GC) | 28.9 MB | 36.8 MB |
| RSS after settling | 145 MB | 152 MB |
| Positions hash (determinism handle) | `8a98737844f73f04` | `a26e73c5be7df62f` |

Notes on interpretation:

- The physics tick is the worker's per-frame cost; the graph opens on the
  seeded layout and settles in front of the user at ~60 fps, so
  ticks-to-settled × tick cost is the settle wall-clock (~3.8 s / ~5.4 s of
  simulation on this host).
- Family-toggle GL/worker recreation counts are pinned by TEST, not by this
  harness: `apps/web/test/graph-interactions.test.tsx` ("display-only
  updates") asserts zero renderer/engine reconstructions across a family
  toggle, the quiet-vs-reheat rule, and the family-complete renderer edge
  set. Baseline value: **0 reconstructions**.

## Deferred (needs a real browser — not measurable in this environment)

The following baseline artifacts require the live-stack probe path
(`scripts/screenshots/`, the method runbook `docs/developers/ui-debugging.md`)
against a throwaway stack seeded to the same 7k/10k shapes; they were NOT
captured here and remain owed before any renderer-replacement decision:

- browser + version identification for the probe runs;
- cold settled first paint in-page (topology read → first real pixels);
- pan/zoom p95 frame time (targets from the portfolio: p95 ≤ 16.7 ms at
  7,000 nodes, ≤ 33 ms at 10,000 nodes on the recorded reference machine);
- family-toggle p95 frame time in-page;
- WebGL context-loss recovery behavior;
- screenshots/picking agreement at DPR 1 and 2.

Capture path when needed: boot the throwaway capture pair from local images,
seed the deterministic shapes through the object API (the generator in
`scripts/graph-baseline.mts` is importable for exactly this), and probe with
the `scripts/screenshots/` harness per the ui-debugging runbook.
