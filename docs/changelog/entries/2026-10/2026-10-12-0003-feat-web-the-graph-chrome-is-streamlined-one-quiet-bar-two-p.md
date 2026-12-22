- **feat(web): the graph chrome is streamlined — one quiet bar, two popovers,
  and a transparent overlay layout.** The toolbar
  carried ~14 same-weight controls in mixed registers; now: (1) The **top
  bar is a transparent overlay** — no background, no rule, floating on the
  canvas — holding only the canvas controls: recenter, pause, the Filters
  and settings popovers, the counts (inline), colors, search, and the
  selection chip. (2) A **mode bar centered at the bottom edge** (the v1
  position) carries the layout switcher, also transparent.
  (3) A new **Filters popover** decides what is drawn: the six link-family
  chips, Class nodes, Orphans, the journal Visibility levels (migrated out
  of the settings popover), and — deleted from its lonely bottom bar — the
  two Semantic detail sliders now ride next to the families they bound. The
  chip lights when anything is filtered. (4) The **settings popover is
  physics + sizing only** and the physics preset is a named **dropdown**
  (the icon-radio guesswork is gone); the size-by-metric cycling button is
  retired (it duplicated the popover's Node sizing control — one pref, one
  control). Verified: `pnpm typecheck` + `pnpm test` green; the
  toolbar-composition spec re-pins the new chrome contract (Filters
  popover, preset dropdown, bottom mode bar); `docs/usage.md`'s graph
  section rewords the chrome paragraphs.
