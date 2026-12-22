- **fix(web): "Convert to heading" (and its "Convert to plain text" inverse)
  appear only on block nodes.** The gate lived solely on
  content shape, so the option leaked onto every context-menu surface whose
  content is a single text run — class pills, page-title chrome, promoted
  rows. `headingConversionOf` now returns null unless the node renders as an
  inline block (`rendersAsInlineBlock` — parented, non-class,
  `presentAsMain = 0`), matching the gesture's documented block-menu home;
  `docs/usage.md` already scoped it to blocks, no doc change needed. The
  unit stubs grow the render-state fields, plus a case asserting class and
  main-node shapes offer neither direction. Gate: `pnpm test` green.
