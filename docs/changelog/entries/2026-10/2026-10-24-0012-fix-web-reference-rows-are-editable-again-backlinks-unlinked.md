- **fix(web): reference rows are editable again — Backlinks / Unlinked
  mentions rows answer content clicks with the block editor, and a class icon/color write propagates without a page
  refresh.** Two owner reports. (1) The reference sections' outline rows
  rendered the read-only INERT twin (content click dead, the bullet the only
  open gesture) — the 2026-10-21 "like any other section" slice rendered them
  inert while the table view's name cells went editable, so outline mode (the
  default) could not edit. `ReferenceList` now passes `readOnly={false}` —
  not `editable`: these sections are not drag-ordered editing surfaces, so
  the read-time sort button must stay (an `editable` surface hides it); the
  bullet still owns opening, and `ProseView` learns the same `readOnly`
  escape hatch for prose-pinned section tabs. An edit that removes the
  mention honestly moves the row to the other section or out of it. (2)
  Assigning an icon (or color) to a class needed a full reload to show on
  member bullets, class pills, and galleries: the derived icon/color maps
  (`effectiveClassIcons` etc.) are `"structure"`-classed cached reads, but an
  `object.update {icon}` / `{color}` classified as content-only (scoped,
  non-structural), so no cache key dirtied. The envelope predicate now
  classifies the `icon`/`color` carriers listing-affecting, like the
  `isEmbedded`/`active`/`aliasedNodeId` toggles — a rare discrete gesture, so
  the full refresh it triggers is cheap (the per-keystroke paths stay
  scoped). Verification: `pnpm --filter @notees/sync test` (new icon/color
  carrier cases), web `system-sections` suite (new test: a content click on
  Backlinks and Unlinked-mentions rows swaps in `.nt-editor-root`, the
  bullet still opens), `worker-client` structural-invalidation suite
  unchanged; full gate below. Docs: `links.md` / `views.md` reference-row
  contract, the stale 2026-10-21 "content stays read-only" ruling comments
  (`BlockRow`, collection `types.ts`, `SystemSections`).
