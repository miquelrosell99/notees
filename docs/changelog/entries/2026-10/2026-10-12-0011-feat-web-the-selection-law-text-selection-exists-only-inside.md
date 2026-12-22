- **feat(web): the selection law — text selection exists only inside the block
  being edited; a press-drag outside edit mode is the block-range gesture, and
  it arms only when the pointer exits the pressed block's borders.** Read-mode block content becomes `user-select: none`
  (restored under `.nt-block--editing`), so the native cross-block text
  selection — drag starting in an edited block, extending across read blocks —
  is impossible by construction. `useBlockSelectionSurface` re-arms on the
  border exit instead of the retired 4 px vertical threshold: a press inside
  the editing block keeps its in-block text selection (the press is recorded,
  never preventDefaulted) until the pointer leaves the contentEditable's
  borders — then the native selection is dropped and the same drag continues
  as a block-range selection from that block. Verified: `pnpm typecheck` +
  `pnpm test` green; `block-selection.test.tsx` gains a read-mode border-exit
  spec and an edit-mode hand-over spec.
