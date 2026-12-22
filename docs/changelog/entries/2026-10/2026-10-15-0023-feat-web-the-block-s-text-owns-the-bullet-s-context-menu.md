- **feat(web): the block's text owns the bullet's context menu.** Right-clicking anywhere on a block's prose — the rendered
  tokens or the condensed excerpt — now opens the same node context menu the
  bullet grip carries (BlockRow's `.nt-block-content` mirrors the grip
  handler). Two carve-outs: while editing, the session keeps its own
  context-menu flow (mention pills, typed links, browser menu on plain
  text) — the guard returns before `preventDefault` so that path is
  untouched; and an inner element that already claimed the menu (the
  mention pill preventDefaults on its own `onContextMenu`) wins through
  `defaultPrevented`, so the read-mode node-link menu is not overridden.
  Read-only projections suppress the native menu without opening anything,
  exactly like the grip. Gate: `pnpm typecheck` + `pnpm test` green;
  `apps/web/test/block-context-menu.test.tsx` covers text / grip parity,
  the pill carve-out, the editing guard, and the read-only suppression.
