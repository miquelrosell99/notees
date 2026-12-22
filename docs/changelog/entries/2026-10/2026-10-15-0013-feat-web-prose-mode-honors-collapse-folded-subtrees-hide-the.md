- **feat(web): prose mode honors collapse — folded subtrees hide, the
  chevron start-anchors the prose row, and the persistent chevron IS the
  collapsed indicator.** Shipped until today:
  prose ignored the collapse set — every subtree rendered and no chevron
  mounted. The ruling: collapse is read, not ignored, making the two view
  layers (collapse, condensed) consistent across modes — flipping back to
  outline shows the same folds, and the `Ctrl+.` / `Ctrl+Alt+←/→` fold
  chords now act on the honored state in prose too (they already rode the
  shared collapse set — no chord change needed). The chevron start-anchors
  the prose row (prose has no bullet gutter): hover-revealed like the
  outline gutter idiom and PERSISTENT at rest while the block is collapsed
  — nothing silently hidden. The v1 indent-line fold gesture stays
  outline-only (prose flattens the indents — there is no line to ride;
  `ignoreCollapse` became `proseMode`, which hides only the rail).
  Collapsed and condensed compose on the same row: the chevron speaks for
  the children, the "…"/back-arrow for the block's own prose. Specs: the
  prose-fold spec in `apps/web/test/condensed.test.tsx` (subtree hidden,
  persistent `aria-expanded=false` chevron, rail absent, click unfolds);
  `docs/ux.md`'s outliner table and editor entries rewritten.
  **Verification:** `pnpm typecheck` + `pnpm test` green; web-only — no
  wire touch.
