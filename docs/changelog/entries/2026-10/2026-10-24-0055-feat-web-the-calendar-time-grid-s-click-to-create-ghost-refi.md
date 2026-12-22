- **feat(web): the calendar time grid's click-to-create ghost (refining the Google click-to-create register).** The Day/Week
  time grid (`apps/web/src/features/calendar/TimeGrid.tsx`) spawns an inline
  GHOST card on a plain click over an empty hour area: the outline register
  (a dashed primary border on the base surface), positioned exactly like a
  timed event card — top = start minutes, height = the provisional span. The
  clicked hour row anchors a 1-hour span (`HH:00 – HH+1:00`); a click inside
  the small divider hit zone around an hour boundary (±3px) anchors the
  half-hour offset (`HH:30 – HH+1:30`). The ghost carries an autofocused
  title field (the fleet Input), a small button into the detailed
  EventCreateModal, and TOP/BOTTOM resize handles dragging at the
  30-minute snap (guards: start < end with a 30-minute floor, the day
  bounds 00:00–24:00). **Enter confirms** — the EventCreateModal write
  register mirrored: an `event`-classed standalone node named by its content
  (title-is-content), `ensureDateChain` for the day, the system event
  class's first datetime binding carrying the same-day timed range
  `{start: {nodeId, time}, end: {nodeId, time}}` — and the new event opens.
  An empty-text Enter cancels (the text IS the content; nothing is
  created); **Escape or clicking elsewhere on the grid dismisses** (a click
  in another hour re-anchors the ghost there). The ghost's button (or a
  click on the ghost shell — the dblclick second-click register) dismisses
  the ghost and opens the modal prefilled with the ghost's day + span (the
  modal gains the optional `endTime` prefill). **Grid-body clicks no longer
  select the day column** (the "selects the whole column" reading made no
  sense) — the header day-number button now owns selection alongside
  opening the day page. Dblclick-at-hour still opens the modal as today;
  block drag-move/delete, drag-create, and the band ride untouched. Tests:
  `apps/web/test/calendar-ghost-create.test.tsx` (the snap math, the
  divider hit zone, Enter/Escape/empty confirms, the modal prefill, the
  resize drags, the selection move).
