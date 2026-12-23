# 2. Graph view

[Portfolio](plan.md) · **Status:** PARKED (owner-gated; no trigger) ·
**Priority:** refactor only when measured

**Reconciliation 2026-12-23:** No refactor has landed; Pixi remains the
renderer (`apps/web/src/features/collection/graph/renderer/pixiRenderer.ts`).
Parked in `.agents/parked-decisions.md` — un-park requires a measured Pixi
limitation that cannot be fixed behind the `GraphRenderer` adapter, per the
proposal's 5%/10% performance gates.

## Goal and current-state evidence

Separate topology, stage lifecycle, interactions, and chrome while preserving
the shipped graph register. A hand-rolled renderer is an optional later
replacement, not an assumed benefit.

Port corpus: `packages/store/src/graph.ts`,
`apps/web/src/features/collection/graph/`, and `docs/features/graph.md`. The
original proposal records the derived topology, worker physics, Pixi renderer,
Canvas2D labels, seven families, deterministic layouts, and the large
`GraphView.tsx`; slice 0 verifies the current seams and suite coverage.

## Preserved behavior

- Topology lives in the store; display masks never rewrite it and renderers
  never derive it. Blocks roll up to their page and appear only as evidence.
- Seeded layout is deterministic; positions and manual arrangements are
  session-local. The first paint is settled and camera fit happens once.
- Node-set signature owns the GL stack. Family and edge-only display changes
  update the live stage without teardown or re-layout.
- QueryAST groups are the only painting mechanism, first match wins.
- The existing pointer, keyboard, physics, clustering, minimap, time-lapse,
  empty, filtered, WebGL-missing, and shader-failure behavior is the parity
  register.

## Decisions and tradeoff

- Land module boundaries and `{version, prefs}` migrations before considering a
  renderer change. Keep `GraphRenderer` as a supported seam with the Pixi
  adapter available for immediate rollback.
- The renderer swap requires a written owner decision based on a measured Pixi
  limitation that cannot be fixed behind the existing adapter. “Fewer
  dependencies” or “two primitives” alone is not a trigger.
- A full rewrite remains a separate proposal. No framework, topology, family,
  or physics redesign is smuggled into the refactor.
- Canvas is not the only access path: the graph keeps keyboard operation and a
  semantic node/edge list alternative. Reduced motion disables animated settling
  without changing final topology or positions.

## Non-goals

- No new edge family, persisted positions, layout retuning, or store projection
  change. Discovering such a need stops the web-only slice and opens the shared
  core path.

## Slices and acceptance gates

### 0. Characterization and performance baseline

Add interaction and lifecycle tests for every register item. Capture baseline
artifacts for 7,000- and 10,000-node deterministic workspaces on named hardware,
including browser/version, edge counts, cold settled first paint, pan/zoom and
family-toggle p95 frame time, heap after settling, and context-loss recovery.
Later replacements compare identical fixtures and warmup rules.

### 1. Module split

Topology, stage, interactions, and chrome become real modules with one-way
dependencies. Existing tests pass unchanged; the visual probe register shows
no behavior change. No topology edit occurs on a family toggle.

### 2. Versioned preferences

- Marker-key bags migrate exactly once into `{version, prefs}`.
- Unknown future versions fail closed without overwriting stored prefs; corrupt
  values fall back per key and report a non-blocking diagnostic.
- Migration is idempotent and device-local; no op or sync surface appears.

### 3. Owner-gated renderer replacement

- Every interaction and lifecycle characterization test passes against both
  adapters; screenshots and picking agree at DPR 1 and 2.
- On the baseline fixtures, cold settled first paint and p95 pan/zoom frame time
  regress by no more than 5%, steady-state heap by no more than 10%, and family
  toggles cause zero GL/worker recreation.
- Pan/zoom targets p95 ≤16.7 ms at 7,000 nodes and ≤33 ms at 10,000 nodes on
  the recorded reference machine; failure blocks promotion rather than being
  explained away.
- No-WebGL2, shader failure, context loss, empty, fully filtered, keyboard, and
  reduced-motion states pass end to end. Pixi remains selectable until parity
  is verified in production-shaped probes; removal is a separate slice.

## Verification and rollback

Run web graph, renderer, label, interaction, and screenshot suites plus the full
repo gate before landing. Each adapter can be selected without data migration;
rolling back restores Pixi without touching topology or prefs. Update graph
docs and the changelog per shipped slice.
