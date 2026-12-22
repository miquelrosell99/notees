- **feat(web): the calendar view mode — the collection's items on a month
  grid, with an agenda strip.** A new registered collection view
  (`calendar`, label "Calendar", icon `mdi-calendar-month`, **secondary
  tier**) — the complement to the gantt (gantt is duration, calendar is
  point-in-time). (1) The shared date seam: the gantt's date-value
  resolution moved OUT of `ganttModel.ts` into `collection/dateValue.ts`
  (`dateValueDay` — point refs / v1 bare uuids / ranges with side fallback;
  ordinals ↔ dates ↔ local ISO) and the gantt imports it re-exported — its
  public names and behavior stand (its 14 specs are the regression net).
  The calendar adds a `dayPrecisionOnly` strictness: a year/month ref is
  not a point in time and stays off the grid. (2) The pure model
  (`calendar/calendarModel.ts`, the TDD core): items → weekday-aligned
  month cells (the `firstDayOfWeek` device setting's vocabulary), the
  dated items' month span as the navigation bounds, and
  `clampCalendarMonth` — outside the span the NEAREST bound month stands (a
  dead page never renders, the same fail-soft ruling as the persisted-mode
  sanitize). (3) The view: the toolbar row (the date-property picker + the
  month title with ‹ › navigation, disabled at the bounds), the planner
  grid reusing the calendar surface's visual vocabulary (weekday header,
  today-filled day, selected outline) at planner scale, items as compact
  chips in their day cell (node-color tint), overflow folded behind a "+N"
  affordance whose agenda lists the FULL set (counts never window), and the
  agenda strip below — the selected day's items (today preselected; click a
  day to select). Read-only navigation: chip click opens, shift+click
  peeks. One page per month — a collection lens, not the journal's infinite
  feed. The property pick and the visible month are view-local transient
  state. (4) **No Unscheduled lane**: an item with no date value stays off
  the grid entirely — a point in time IS the calendar's unit; the lane is
  the gantt's concern. (5) **Availability**: `availability: (ctx) =>
  ctx.datePropertyCount >= 1`; the mode joins `VIEW_MODES` (persists
  device-locally) and every host pivot/graph/gantt reached — all hubs, the
  classed-nodes section, the Created section, the page child-blocks triad,
  and the query results' registry switcher. (6) **Recurring events:
  skipped** — occurrence expansion is the calendar feature's machinery
  (`eventRowsForDays` scans the workspace's event set, not a collection);
  this lens places items by their property values only.
  - **Files**: `apps/web/src/features/collection/dateValue.ts` (NEW — the
    shared date seam), `gantt/ganttModel.ts` (imports the shared seam;
    public API unchanged), `collection/calendar/calendarModel.ts` (NEW —
    the pure model), `collection/calendar/CalendarView.{tsx,css}` (NEW —
    the registry view), `types.ts` (`ViewMode` + `calendar`), `index.ts`
    (barrel), `ui/viewPrefs.ts` (`VIEW_MODES`), `ui/app/HubView.tsx` +
    `classview/lassedNodesSection.tsx` + `page-sections/CreatedSection.tsx`
    + `ui/PageView.tsx` (the mode lists), `ui/QueryNodeSection.tsx` +
    `ui/queryResults.tsx` (the query switcher + the mapping). Tests:
    `test/calendar-collection-view.test.tsx` (NEW, 13 specs: the value
    strictness, grid placement, the no-lane ruling, the
    window/today/bounds/clamp units, the rendered grid, the agenda,
    navigation, gating + persistence; named apart from the calendar
    feature's own `calendar-view.test.tsx`),
    `test/query-node.test.tsx` (the query-results offer + render). Verified:
    web typecheck; web suite 212 files / 2450 tests green.
  - **Docs**: `docs/features/views.md` (calendar in the registered set; the
    gate named; a "The calendar view" mechanics section beside the gantt's).
