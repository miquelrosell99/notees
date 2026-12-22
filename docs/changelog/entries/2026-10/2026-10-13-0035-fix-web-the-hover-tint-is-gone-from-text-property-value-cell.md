- **fix(web): the hover tint is gone from text property value cells.** `.nt-property-value:hover` (the super-clean field's hover
  surface) is removed — the text rides the row with no hover feedback, on the
  card's table and the properties panel alike (one component, one rule); focus
  keeps its surface + the accent ring as the editing signal. **Verification:**
  CSS-only change; the properties suites green (`block-metadata`,
  `table-polish`).
