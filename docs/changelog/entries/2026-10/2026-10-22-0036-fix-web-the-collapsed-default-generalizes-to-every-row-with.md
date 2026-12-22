- **fix(web): the collapsed default generalizes to every row with children
  — blocks included — and reaches the backlinks-style reference rows.**
  the backlinks section still
  showed rows uncollapsed — its rows render through `ReferenceSubtree` (the
  section renderItem), not the flat list's BlockRow, and they are blocks,
  outside the first slice's pages-only predicate. Two changes: the flat
  list's default-collapse set now collects EVERY rendered row with children
  (the `rendersWithDocumentChrome` predicate is gone — the tasks hub's
  subtask rows fold like everything else), and `ReferenceSubtree` hands its
  own context a `defaultCollapsed` set holding the root id when the root
  has children — the backlinks/unlinked-mentions rows and the property
  carrier cell read one row per reference, the subtree behind the chevron,
  same session-local override. The editable outliner tree (page body,
  focused-block zoom) and the read-only child-page tree stay expanded by
  design — they are documents/trees, not item lists. Docs: the
  `docs/features/views.md` ruling reworded to rows-with-children.
  - **Files**: `apps/web/src/features/collection/OutlineView.tsx` (the
    predicate dropped — children > 0 is the whole condition), `apps/web/
    src/features/block-editor/ReferenceSubtree.tsx` (the root-row default,
    the file header records the ruling), `apps/web/test/view-modes.test.tsx`
    (the block carve-out spec inverts to the generalized ruling; a new spec
    covers the reference subtree's folded root).
  - **Verification**: `pnpm --filter @notees/web typecheck` and the FULL
    `pnpm --filter @notees/web test` — 1937 passed (167 files).
