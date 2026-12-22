- **feat(web): Ctrl/Cmd+L over a selection opens the node-link picker in the
  @-replace mode (selection prefilled as the search query, pick swaps the
  selection for the link); Ctrl/Cmd+Shift+L opens it with an empty query and
  keeps the selection as the inserted link's custom label; the picker banners
  the mode under a faint one-liner above the search field.**
  `openMentionFromSelection` grows a `query | label` mode (label mode stashes
  the selection as `capture.fixedLabel`, which wins over the query-based
  Ctrl/Cmd+Enter label in `commitNodePick`); the anchored `NodeSelector` gains
  a `hint` prop (`node-selector__mode-hint`). The @-over-selection gesture and
  the selection toolbar's @ button ride the same banner ("Replacing selection
  with link"), and the toolbar button now names the chord. The Ctrl+L chord
  keeps the typed-`@` word-boundary rule (mid-word selections don't open);
  Ctrl+Shift+L opens anywhere a selection exists. Without a selection neither
  chord intercepts (the browser keeps Ctrl+L). Verified: `pnpm typecheck` +
  `pnpm test` green; `capture.test.tsx` gains three chord specs.
