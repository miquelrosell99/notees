- **fix(web): class pills answer edits from read-only reference rows, and
  the whole clickable pill wears one cursor.** Two (1) hovering a row's class pill
  showed nothing — no ×, no "+", no response. The block row rendered the
  classes column with the row's `readOnly` flag (the "edit/read alignment"
  ruling), so backlinks/unlinked/child-page rows projected STATIC pills.
  class membership is a working surface on reference rows —
  the column now rides its own lock, the date-chain rule, and answers × /
  "+" / drag-sort on every row (the content, tags row, and properties stay
  read-only; the date-lock is new for the inline column too — date blocks
  in editable pages were mutably wrong before). (2) the hover cursor split
  across a clickable pill — hand over the label, arrow over the colored
  padding. The fleet Pill now carries `.pill:has(button.pill__text) {
  cursor: pointer }`: a pill whose label is a button reads as ONE surface
  (the same ruling the `.pill--add` label already had); non-clickable chips
  (`span.pill__text`) keep the default arrow.
  - **Files**: `apps/web/src/ui/BlockRow.tsx` (the `classesLocked` date
    rule + the column's new contract comment + `parseDateNodeId` import),
    `apps/web/src/components/ui/fleet/Pill.css` (the `:has()` cursor rule),
    `apps/web/src/features/collection/types.ts` (the `readOnly` contract
    doc), `docs/features/pages.md` (the class-pills clause).
  - **Verification**: `pnpm typecheck` + the apps/web suite green.
