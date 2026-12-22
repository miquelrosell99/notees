- **test(web): the 50k-node graph load test runs — Pixi at parity-plus, one
  blocker before any default-flip (go/no-go Stage 3 of the renderer
  migration).** The test workspace seeded 50,000 main pages + 25,000 mention
  edges through the relay batch ingest (~6 min; edges ride on parented
  blocks — title-is-content flattens mentions in a page's own content), both
  renderers measured from one persistent profile, all probe data deleted and
  verified gone afterward (permanent delete took 34 min at ~24/s). Headless
  SwiftShader floors the absolute numbers, but paired and identical:
  Pixi 2× WebGL's pan/zoom throughput (11.6 vs 5.6 fps; 9.6 vs 4.4 — the
  pan figure counted rAF callbacks only; actual pan movement was broken
  until the world-transform fix in the streamed-frame entry above), 5×
  hover latency (0.39s vs 2.17s), clean console vs the WebGL path's texture-
  upload overflow at 50k (its RG32F position texture exceeds the 16k max,
  breaking edges — a genuine WebGL scalability wall Pixi doesn't have).
  **Blocker found (fixed the same day — see the streamed-frame delta fix
  entry above):** a left-button drag at 50k nodes pegged the Pixi renderer
  at ~195% CPU and never recovered (middle-drag pan was fine; WebGL
  unaffected) — every engine frame rewrote all N sprites and rebuilt all E
  edges. The delta-based streamed-frame path (identity gate + culled sprite
  sync + dynamic edge overlay + culling) removed it: harness drag frames at
  50k went from ~260–290 ms to ~7.5 ms. Also noted: first paint is a
  stacked blob until physics spreads it (shared engine, both renderers), and
  the settle metric is uninformative at overview LOD. Verdict: conditional GO
  — fix the left-drag hang, then re-measure on real GPU hardware before
  considering Pixi as default. Tooling: `graph-loadtest-seed.mjs`
  (count|seed|edges|delete), `graph-loadtest-probe.mjs` (paired probe), two
  diagnostics.
