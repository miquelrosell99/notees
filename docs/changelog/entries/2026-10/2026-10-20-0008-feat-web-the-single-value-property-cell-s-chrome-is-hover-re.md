- **feat(web): the single-value property cell's chrome is hover-revealed —
  navigate button, dropdown chevron, and × clear.**
  the panel half of the pinned-button idiom: at rest the
  `PropertySelectCell` reads as pure value text (the pill label, nothing
  else); hovering the cell (or focusing in) expands the → navigate
  button, the dropdown chevron, and the × clear out of the collapsed
  state — the pill × `max-width` idiom, `motion-duration-short` — and the
  value content flexes out of their way. The always-visible round
  shipped minutes earlier and read as chrome noise. Supersedes the
  "visible at rest" note in the navigate-button entry below.
  `MetadataSection.css` only.
