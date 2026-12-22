- **fix(web): the panel/sidebar toggles get honest icons and a visible
  register , recorded in the design system.** The icon
  depicts WHAT the panel is: the app top bar's left sidebar and right cards
  rail wear the dock family (`mdi-dock-left` / `mdi-dock-right` — a content
  area with the panel docked at the edge, the pair one family, replacing
  today's earlier `mdi-menu` hamburger and `mdi-card-multiple-outline`
  experiments); the nodeview bar's properties toggle is a dotted list
  (`mdi-format-list-bulleted`, the panel's row-per-property shape) and its
  context toggle an info mark (`mdi-information-outline`). Both nodeview
  toggles also move from the borderless `nt-icon-btn` to the kit `Button
  variant="outline"` (size sm) — a persistent panel toggle is visible chrome,
  so the border stays; the `active` state carries the open/pressed signal
  (`aria-pressed` unchanged). The rules land in the `rosellramos-design-system`
  skill (`references/dos-donts.md`: the what-the-panel-is icon rule + the
  outline register for persistent toggles, and the rejected
  hamburger/layout-diagram/cards icons). Verified: `pnpm typecheck`; the web
  vitest panel/context suites green. Display-state only — no model/wire
  change.
