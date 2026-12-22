- **fix(web): the Created/Edited stamp never overflows into the hover-
  revealed Open button.** on hover
  the day-stamp's Open button overlapped the date text. The stamp cells
  carry `white-space: nowrap`, and the hover state reserves the button lane
  by growing the td padding — a bare nowrap text child overflows its shrunk
  box into the lane instead of moving (the name-cell idiom works because
  that text wraps). The stamp now rides a `.nt-table-stamp` span (flex
  lane, `min-width: 0`, `overflow: hidden`, ellipsis): on hover a stamp too
  long for the remaining width ellipsizes — never overlaps.
  - **Files**: `apps/web/src/features/collection/TableView.tsx` (the
    Created/Edited markup wraps the stamp), `apps/web/src/features/collection/TableView.css`
    (the `.nt-table-stamp` rules), `scripts/screenshots/datebtn-probe.mjs`
    (the live geometry probe: rest = absolute + hidden, hover = lane
    reserved + visible + no overlap, screenshot).
  - **Verification**: live probe against the deployed stack (test
    workspace): rest opacity 0 / absolute, hover padding 12px → 40px,
    no overlap; screenshot `datebtn-probe.jpg`.
