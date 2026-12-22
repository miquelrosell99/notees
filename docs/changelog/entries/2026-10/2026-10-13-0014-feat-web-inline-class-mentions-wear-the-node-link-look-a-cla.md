- **feat(web): inline class mentions wear the node-link look — a class-colored
  wavy underline, no pill — and their name reads in every flattened surface
.** Read mode renders a `class_chip` as a link styled
  like a mention (`.nt-link--class`) but with a wavy underline instead of
  the dashed one, tinted by the class's effective color (the extends-chain
  `effectiveClassColor` walk) via the new `resolveClassColor` prop on
  `InlineTokens`; the old read-mode pill chrome (`.nt-chip
  .nt-class-chip`) is gone, and clicking the chip opens the class exactly
  like a mention opens its target (read-only projections degrade to the
  styled non-interactive span). Edit mode keeps the atomic chip but tints
  its wavy underline at build time (`buildEditableDom` gains an optional
  `ClassColorResolver`; `OutlinerClient` exposes `effectiveClassColor`),
  and the arrow-selected state now hides the wavy underline like the
  mention's dashed border so the focus ring reads as one clean shape.
  Flattened surfaces include the chip's resolved class name instead of
  dropping it: `plainTextExcerpt`/`deriveDisplayName` take an optional
  class-name resolver (a chip's one-off `displayText` still wins), and the
  browser tab title plus the table view's name cell — its CSV projection
  and sort key riding the same `nameCellText` — pass it, so a page titled
  "␣contrato␣ entre GMI…" (chip first) reads complete everywhere.
  **Verification:** `pnpm typecheck` + `pnpm test` green; `VERIFY-PASS`
  from the verify-min smoke after the scoped web redeploy.
