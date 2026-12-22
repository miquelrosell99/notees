- **feat(web)!: the Pixi renderer graduates — the default AND the only
  graph renderer; the WebGL adapter is deleted for good (go/no-go Stage 3 complete).** The 50k load test made the call: Pixi at
  parity-plus (2× pan/zoom, 5× hover, clean console vs the WebGL
  position-texture 16k wall), the left-drag hang fixed by the
  delta-based streamed-frame path. What changed: `webglRenderer.ts`
  (2,086 lines) is gone — its shared, adapter-agnostic pieces moved to a
  neutral `renderer/edgePlan.ts` (the `CameraState`/`NodeVisual`/
  `RendererEdge`/`RendererOptions`/`EdgeRenderPlan` types, the pure
  `planEdgeRender`, the theme-reactive `getCssEdgeColor`; the three
  GL-only color helpers died with zero consumers); `graphRenderer.ts`
  (the contract) stays, now retargeted at edgePlan. GraphView constructs
  the Pixi adapter unconditionally and the `graphPrefs.renderer` device
  pref is retired — field, load coercion, lifecycle dep, and the
  settings-popover "Renderer" row (WebGL / Pixi beta) all removed; the
  popover opens on the physics preset. The error register is one honest
  empty state: "Graph renderer failed" (shader-link failures keep their
  specific description; the missing-backend case no longer brands "WebGL
  2 required" — Pixi's init throws "no WebGL2 backend for the graph
  renderer"). Specs: `graph-renderer.test.ts` keeps the label-overlay
  contract, the idle-skip signature, the edge/arrow planning, the LOD
  contract, and a retargeted adapter camera-math spec (19 kept, plus the
  Pixi suite's 28); the two WebGL-only describes (honest-error via the GL
  adapter, and the time-lapse/hover uniform contract, ~9 specs) delete
  with the file; `graph-view.test.tsx`'s renderer stub re-points at the
  Pixi module and its fallback specs expect the new register. Docs:
  `docs/usage.md` drops the beta-flag sentence and names the single
  PixiJS renderer. **Verification:** `pnpm typecheck` + `pnpm test`
  green from the repo root; no wire/store/sync touch (web-only).
