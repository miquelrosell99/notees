- **feat(web): the calendar reads times + ranges; blocks and the day agenda
  wear the clock prefix; the Day zoom becomes the day agenda; a cell
  dblclick creates an event.** (1) The read
  model: `scheduledIsoOf` resolves RANGE values (the start slot's day, the
  end's when the start side is open — strict day precision as before), with
  new slot helpers (`slotTimeOf`, `timeOfValue`, `timePrefixOfValue`,
  `rangeEndIsoOf`); `spannedRowsOf` expands canonical range values across
  their covered days (the `metadata.endDate` drag-create register still
  reads — those spans live in workspaces; the range shape is canonical
  going forward); `eventRowsForDays` sorts TIMED events first by start
  time ("HH:MM" lexicographic = chronological), untimed alphabetically, and
  each row carries its clock time. (2) The grid blocks and the new day
  agenda prefix the label with the driving value's time (`14:30 Title`;
  `14:30–16:00 Title` for a same-day timed range). (3) The Day zoom
  re-scopes from the old day-view body (the filter Tabs, the daily-note
  embed, the Tasks/Dated/Created sections, the create-with-template flow —
  all dead with it) to the Google day-cards register: the selected day's
  events as one full-width column of large colored cards (`DayAgenda`), an
  honest "No events this day." empty line; the day PAGE keeps the
  aggregations (DayPageSections), the Tasks hub keeps the buckets. (4)
  Dblclick a grid cell's empty area (Week/Month, or a day in Year — never
  on blocks/day numbers, never mid drag-create) opens the new
  `EventCreateModal`: Name, Start day (prefilled), optional Start/End
  times and End day, fail-loud inline HH:MM/inverted-range validation; the
  create lands an `event`-classed named node with the unified date union on
  the system event class's first datetime binding (point / timed point /
  cross-day range / same-day timed range — the drag-create register) and
  opens it.
  - **Verification**: web typecheck green; the calendar-family suites
    rewritten to the new register (the agenda specs, the dblclick +
    modal specs incl. point-vs-range writes, the timed-block/range-span
    grid specs, the picker-level template specs, the recurrence specs
    moved to the agenda/month grid and the day page's Tasks section) —
    11 files / 122 tests green, full web suite below.
