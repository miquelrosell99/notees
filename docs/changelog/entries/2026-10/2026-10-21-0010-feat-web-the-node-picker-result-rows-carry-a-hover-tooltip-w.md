- **feat(web): the node-picker result rows carry a hover tooltip with the
  full node title.** The rows crop long names (CSS ellipsis); resting the
  pointer on a row now raises the native `title` tooltip — the same idiom
  the row's own breadcrumb crumbs and the rest of the chrome already ride —
  showing the SAME string uncropped: the UNCAPPED full title
  (`fullTitleForSettings`, the read-mode link derivation; byte-identical to
  the capped display name inside the 80-char budget, past it the whole
  title instead of a cut). The create/date rows (label-only pseudo-nodes)
  tooltip their label.
  - **Files**: `apps/web/src/features/pickers/NodeResultItem.tsx` (the
    `title` on `.node-result-item__name`), `apps/web/test/suggestion-popup.test.tsx`
    (two tests: a 105-char title — the capped line + the full-title tooltip
    — and the create row's label tooltip).
  - **Verification**: the suggestion-popup suite (18 tests) green.
