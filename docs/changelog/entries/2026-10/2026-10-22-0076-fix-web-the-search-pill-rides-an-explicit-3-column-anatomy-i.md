- **fix(web): the search pill rides an explicit 3-column anatomy — icon
  lane | input | clear lane — and the class picker's footer row says
  "Browse all classes…".** the lens and ×
  read as glued to the pill borders with the text floating off the
  row-label grid. Two stacked causes, one component-level fix: the pill
  was a loose flex row, and the catalog input's own `px-3` indented the
  text a second time past the icon lane (in anchored pickers the wrapper
  padding is zeroed so the panel margin is the padding — the double
  indent pushed the placeholder 12px right of the result-row labels the
  zeroing was meant to join). Now `SearchField` rides a 3-column grid
  (`auto | minmax(0,1fr) | auto`, column-gap spacing-2) with the input's
  catalog padding stripped: the md pill keeps its px-3 lanes (lens at
  12px, text at 38px — the old double indent read as a 20px lens-text
  gap), and in anchored pickers the lens rides the same rail as the
  row icons with the text landing exactly on the label grid. The v1
  wording "Browse all types…" becomes "Browse all classes…" (v2
  vocabulary) in the class picker's footer row + its comment references.
  - **Verification**: `pnpm typecheck` and `pnpm test` clean for this
    slice (the full-repo gate's only red items sat outside these files —
    a transient scratch test and one timing-flaky dnd case that passes in
    isolation); live probe of the class picker dialog + command palette —
    geometry measured (lanes, grid alignment) and screenshots reviewed.
