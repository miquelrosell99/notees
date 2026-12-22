- **feat(web): the table's Open button — the name cell's inline open-arrow
  retires in favor of a pinned navigate button.** the
  hover-revealed `↗` that trailed the name text is replaced by a
  ghost/sm/`mdi-arrow-right` button — the same register as the workspace
  card's "Open workspace" action — absolutely pinned to the right edge of
  the name cell regardless of the text content (the td anchors it and
  reserves a right padding lane of `button-icon-only-visible-sm + spacing`
  so the label ellipsizes clear of it; centered via `top/bottom + margin-
  block` so the press-scale utility keeps the transform). Click opens the
  node; **shift+click peeks it in the sidebar card** (`onNodeShiftClick`).
  The quiet `↗` open-arrow survives only where it navigates to a *different*
  node — the date cell's day-page jump and the node-typed cell's link
  target. `TableView.tsx` (`OpenButton`, `NameCell`) + `TableView.css`;
  the web suite stays green (one unrelated apps/server snapshot test
  flaked at 5s under full-suite load, passes in isolation).
