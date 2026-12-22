- **fix(web): the close/remove hover washes go back to the rounded square
  — the view-mode switcher's shape.** the
  corner-full circle from the last round is reverted to `shape-medium`
  (the `SelectionButton` option radius) on the eleven remove-button
  classes. Careful net-diff sweep while reverting: six PRE-EXISTING
  `shape-full` values the blanket replace had clobbered are restored
  (`.pill--add`, `::-webkit-scrollbar-thumb`, `.nt-selection-bar` (+ its
  buttons), `.nt-propdef-chip`, `.nt-property-hint`, `.nt-property-link`)
  — the net tree diff now touches only the intended radius-sm/
  shape-small→shape-medium flips. Verified live: the panel cluster nav +
  clear computed radii equal the switcher option's (6px), screenshot
  confirms the rounded-square wash. CSS-only; drift gate green.
