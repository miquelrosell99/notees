- **feat(web): the peek gesture extends to the page header title, the command
  palette, and the property-carrier cells.** The
  right-rail peek (Shift+click → sidebar card) already rode block bullets and
  favorites/recents rows; four more surfaces join the contract. **(1) The
  page header title** — Shift+click on the title row (a bullet-less BlockRow)
  peeks the page instead of entering edit (`BlockRow.enterEdit`'s title
  branch; body rows keep their selection semantics for the chord). **(2) The
  command palette** — **Shift+Enter** on a node row (pages, classes, date
  pages, recents, random picks, content hits) peeks instead of opening;
  action/create rows stay Enter-only; the footer gains the hint
  (`PaletteItem.peek`, threaded `App.openInSidebar → AppModals →
  CommandPalette`). **(3) The favorites/recents rows** were already wired —
  a guard spec now locks the contract. **(4) The property value cells** — a
  carrier block's bullet (text-property cells render the carrier as a
  blocks list) peeks too: `TextPropertyRow`'s per-carrier outliner
  (`CarrierRowHost`) gains `openInSidebar`, threaded PropertiesTable /
  PropertiesSidebar → GroupedPropertyRow → TextPropertyRow from PageView; the
  metadata panel's `ScalarPropertyValue` carrier branch and the
  `ReferenceSubtree` host gain the same pass-through. Every surface owns the
  same OutlinerContext contract — the callback threads, nothing new on the
  wire, no client applier impact. Docs: `pages.md` (title + rail surfaces),
  `search.md` (the Shift+Enter chord). Verified: `bullet-peek.test.tsx`
  grows to nine specs (four new surfaces, failing before the fix); the
  favorites/recents guard passes unchanged; `pnpm typecheck` + `pnpm test`
  green; live-stack probe after deploy.
