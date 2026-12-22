- **fix(web): the single-value selection cell names its value with ONE
  compact pill (effective-colored, no subtree), multi-value object pills
  cover every resolved value, and the date cell's repeat picker stops
  overlapping the value.** The morning redraw shipped the single-value
  dropdown's content as a read-only block row — which rendered the linked
  node's WHOLE subtree (children, collapse chevrons, backlink gutter) inside
  the field; the owner asked for "a pill and that's it". The cell's content
  is now the shared `NodePill` element tinted with the linked node's
  effective color (`NodePill` renders a non-interactive label span when the
  host carries the click — the dropdown does); the multi-value branch drops
  its inline-block special case the same way, so every resolved object value
  rides one compact pill (the editable-block treatment stays the TEXT
  property row's contract, not object values'). The date cell's trailing
  repeat picker (the kit Dropdown) defaulted to `width: 100%` of the flex
  row and drew over the trigger text — inside `.nt-property-select` the
  trailing dropdown now hugs its icon (`width: auto; flex-shrink: 0`), and
  the trigger content truncates honestly. The ⟳ control itself is the
  recurrence picker (None/Daily/Weekly/Weekdays/Monthly/Yearly, written as
  the RRULE-lite `metadata.repeat` — SCHEMA.md "Recurrence"), preserved
  from the pill era. Display-state only; the web suites around the panel
  re-run green with the pill-content assertion updated. Docs:
  `docs/ux.md`'s "Single values select" bullet now says one compact pill.
