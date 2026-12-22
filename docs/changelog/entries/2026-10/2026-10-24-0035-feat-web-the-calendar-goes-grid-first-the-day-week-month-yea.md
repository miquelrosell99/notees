- **feat(web): the calendar goes grid-first — the Day/Week/Month/Year zoom
  ladder with colored event blocks, drag-and-drop, and the recurring scope
  sheet (google-calendar proposal slices 2-4).** The
  calendar lands on the MONTH GRID (the `calendarZoom` device setting;
  month is the default): the events element's exact membership
  (`eventRowsForDays` — event-family nodes dated into the day or embedded
  in the day page) renders as blocks colored by `effectiveNodeColor`
  (own color, else the first class's; `colorPresets.cssColorFor` for the
  on-color text). The top bar carries the ladder — Day is the existing
  day view (sections + the right panel unchanged), Week is the selected
  day's week as seven day-columns, Month is the grid (neighbor-month days
  dimmed, three blocks per cell then an honest "+N more" that jumps to
  the day), Year is twelve compact months with event dots (a month name
  jumps to it). The day NUMBER opens the day page (the
  chain is ensured on demand); a cell click selects. **Drag-and-drop**:
  a block dropped on another day moves it — plain events rewrite the
  authored date value (metadata preserved, chain ensured before the new
  day-node ref); recurring events open the **scope sheet** — Only this
  event / This and following events / All events — routing to slice 1's
  `editOccurrence`. Press-drag across empty cells creates a plain
  `event`-classed object with one date value per dragged day (the
  multi-day register: PG5 multi-value, so the same node blocks on every
  dragged day; a painted span awaits the deferred datetime-range
  ruling). Right-clicking a block offers Open / Delete — deleting a
  recurring event asks the same three scopes via
  `deleteOccurrence`. The recurring dialog is the `RecurrenceScopeSheet`
  (radio register, plain-language hints per scope).
  - **Verification**: calendar-view specs (grid-first landing with the
    class-colored block, day-number → day page, week/year zooms, the
    plain drop rewrite, the recurring drop through the scope sheet to a
    detached exception) — full gate below.
