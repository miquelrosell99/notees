- **refine(web): the block row's "+ Add class" pill moves to the start of
  the classes cluster — hover-reveal no longer shifts the pills.**, the follow-up to the no-permanent-gap fix: with the
  add pill at the END of the chips, the hover reveal grew the right-pinned
  row-end group rightward-bound — the class pills and the backlink toggle
  slid sideways on every hover. `NodePills` gains `addAtStart`: the block
  row renders the "+" picker FIRST (left of the pills, DOM order matching
  visual order so tab/screen-reader order stays honest), so the reveal
  grows the group leftward over the flexible text column and the pills
  never move. The pill LIST order is deliberately untouched — the pills
  carry the user-defined drag-sort order, and inverting their display
  would flip that semantics (the owner's "invert the list" idea proved
  unnecessary once the add button rides at the start). Every other surface
  (page header, tags, aliases, property cells, the extends row) keeps the
  end-of-list add position.
  - **Files**: `apps/web/src/features/metadata/NodePills.tsx` (the
    `addAtStart` prop + the add-anchor extraction shared by both
    positions), `apps/web/src/ui/BlockRow.tsx` (the block classes column
    passes it), `docs/features/pages.md` (the block-row column contract
    clause).
  - **Verification**: `pnpm typecheck` + the apps/web suite green.
