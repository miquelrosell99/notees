- **feat(web): ONE top bar per surface — the day page's stacked second bar
  merges into the nodeview bar; the DayStepper injects through
  `topBarActionsExtra` (the chrome ruling: every
  surface gets exactly ONE top bar and that bar is the SurfaceTopBar).** The
  day page was the violation: AppBody's `.day-page-surface` wrapper pinned its
  own `SurfaceTopBar` (the calendar-today icon + the DayStepper) ABOVE the
  NodeView, whose panelled chrome renders the nodeview top bar (the
  context-panel toggle, the classes pills, the blocks view switcher, the
  properties toggle, the "…" node menu) underneath — two stacked bars. Now
  the wrapper carries no chrome: the stepper is INJECTED into NodeView's own
  bar through the new optional `topBarActionsExtra` seam (AppBody → NodeView
  → PageView → NodeTopbar, first in the bar's actions cluster; the compact
  sections layout rides it in the corner cluster beside the switcher), and
  the wrapper stays only for the full-bleed flex fill. NodeView's chrome row
  needed no conversion — `NodeTopbar` already composes the fleet
  `SurfaceTopBar` — and the hub audit verified every hub
  on the register: Journal, Calendar, Tasks/Pages/Classes/Inbox/
  Whiteboards/Assets (CollectionHub), Trash, Archived, Shares, Search, and
  Queries all compose `SurfaceTopBar`; Settings rides a nav rail (no chrome
  row); the graph surface is canvas-only by design. Embedded (journal feed,
  calendar embed) and hover-preview PageViews still grow no bar — the
  `cornerMenu && !preview` gate suppresses the injection with the rest of the
  chrome row. All aria-labels unchanged (Previous day / Next day / Jump to
  today / Blocks view / Node actions).
  - **Verification**: new `day-page-topbar.test.tsx` spec (4 specs: one bar
    with the stepper + switcher + menu sharing it, no injection → no
    stepper, the compact corner rides it, embedded/preview grow nothing)
    plus the chrome-adjacent suites (focus-mode, context-column, embeds,
    app-smoke, deck-view, view-modes, whiteboard-canvas, css-token-drift)
    all green; zero typecheck errors in this slice's files. Docs:
    `docs/features/calendar.md`'s stepper sentence follows the move.
