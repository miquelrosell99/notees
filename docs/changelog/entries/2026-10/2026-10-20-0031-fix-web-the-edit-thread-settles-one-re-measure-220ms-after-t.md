- **fix(web): the edit thread settles — one re-measure 220ms after the
  last change lets transition-driven geometry settle into the path.**
  Found by the live focused-view probe: the editing block's class icon
  scales 1.2 over 120ms, a mutation-driven recompute measures the glyph
  MID-TRANSITION, and the transform settles without touching the DOM — so
  the arm could freeze ~2px off the settled glyph (borderline in the page
  body, visible in the focused view). The overlay now schedules a single
  settling pass 220ms after the last change (re-armed by any new change,
  quiet afterwards) — same technique as the layout-settle probes.
