- **feat(web): the experimental PixiJS graph renderer lands behind a device
  flag — Stage 2 of the renderer migration (adapter-first, flagged,
  load-test-gated).** `GraphPixiRenderer` implements the landed
  `GraphRenderer` contract (Stage 1) as a PixiJS v8 adapter: one pre-rendered
  white-circle texture + one Sprite per node (color = tint, the
  multiply semantics the GL fragment shader computed per-pixel), a world
  `Container` carrying the camera as a GPU transform (the GL NDC y-flip is
  the container's negative Y scale), one Graphics for edges and one for
  arrowheads rebuilt only on dirty gates (edges / position frames / hover /
  selection / time-lapse / mask / zoom), selection rings as a ring Graphics
  pass under the nodes. The visual semantics are ported from the WebGL
  adapter: the  hover recolor (hovered = accent fill, neighbors
  unchanged, everything else 20% darker, color only never alpha), selection
  dim (alpha × 0.55), edge-hover alpha 0.35, LOD link-type mask, time-lapse
  discard, min screen radius, min 1px edge width, the shared
  `planEdgeRender` arrow eligibility, and the same camera/pick/fit math.
  Documented simplifications: edge color gradient and width taper collapse
  to source color / average width, dashes (no current producer sets them)
  render as sampled 2-on/4-off screen-space dots, and edge geometry is
  CPU-rebuilt on position frames instead of the GL adapter's position
  texture — the 50k load test (Stage 3) decides if edge batching needs the
  same trick. Selection: the graph settings popover gains a **Renderer**
  row (WebGL / Pixi beta, persisted per device in `graphPrefs.renderer`,
  default WebGL); switching rebuilds the renderer+engine like a display
  change. Labels stay on the untouched canvas2d overlay. New dependency:
  `pixi.js` v8 (~560 kB parsed added to the web bundle, one-time — the
  priced-in trade for batched GPU rendering without shader/context-loss
  maintenance). Verified: `pnpm typecheck && pnpm test` green (16 new specs
  in `apps/web/test/graph-pixi.test.ts` — pure hover/mask/LOD/time-lapse/
  curve/camera specs plus a mocked-Application smoke spec), and a live
  probe (`scripts/screenshots/graph-pixi-probe.mjs`) against a local
  preview build with the flag seeded: the graph paints under Pixi (nodes,
  edges, arrowheads, selection ring, hover accent, selection dim), labels
  draw, console clean (only headless-swiftshader ReadPixels perf warnings
  from the one-time texture extraction). Bundle: +258 kB minified (+80 kB gzip) on the index
  chunk, plus Pixi's lazily-loaded renderer backend chunks (~75 kB more on
  first graph mount) — the priced-in one-time trade for batched GPU
  rendering without shader/context-loss maintenance.
