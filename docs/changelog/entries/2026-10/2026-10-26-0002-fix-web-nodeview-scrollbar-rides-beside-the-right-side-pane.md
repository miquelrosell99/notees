- **fix(web): nodeview scrollbar rides beside the right side pane.** The
  panelled node view's scroll box was the capped content column
  (`.nt-nodeview-body` inside the centered 46rem `.nt-page-content`), so
  the scrollbar floated at the text column's right edge — mid-gap between
  the content and the Properties panel — and visually read as a stray
  border. The ownership swaps: `.nt-page-content` (the
  middle cell wrapper) is now the SCROLL box at full cell width, so the
  scrollbar sits at the cell's right edge directly beside the right side
  pane; the journal-measure cap (46rem, centered, spacing-6 inline
  padding) moved one level down onto `.nt-nodeview-body`, so the text
  measure is unchanged — toggling a panel still never re-measures the
  text, and with a panel closed the cap still holds the centered journal
  width. The find-in-page bar stays the capped column's first child and
  still sticks directly below the node top bar (sticky now resolves
  against the wrapper's scrollport — same visual). The compact (≤768px)
  stacked adaptation is unaffected (the cell flows at content height and
  the frame body scrolls). No JS reads the scroll box's identity, so the
  change is pure CSS-register ownership + comment updates
  (`app.css`, `PageView.tsx`, `MainContentFrame.tsx/css` seam notes); the
  focus-mode suite's CSS-source pin re-pins the cap on its new home (+ the
  scroll-box rule, still cap-free). Verified: `frame-body-inset`,
  `focus-mode`, `context-column` suites green; live probe against the test
  workspace (tall probe page created, photographed, trashed) — the scroll
  box overflows at full cell width, its right edge 16px (spacing-4) left of
  the Properties panel, while the centered 46rem text cap floats ~211px
  slack a side inside it.
