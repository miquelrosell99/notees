- **fix(web): the page header title row enters edit on a click anywhere in
  the row — the whole row is the click target, like a block.**
 "make page header enter edit mode when clicking
  anywhere in its row, like blocks do". The title is a bullet-less BlockRow
  whose click handler already rides `.nt-title-content` (its own `flex: 1`),
  but that content sat inside `.nt-page-title-wrap` — a bare inline span with
  no CSS rule — which shrink-wraps the title text, so the `flex: 1` filled
  only the text width and the row's empty space (a wide title row's free
  width) was a dead click zone. The CSS now stretches
  `.page-header__title-row > .nt-page-title-wrap` (`flex: 1; min-width: 0`),
  which stretches the title BlockRow beneath it, so a click anywhere in the
  row — the words or the space beside them — swaps in the block editor. The
  header icon keeps its own click (the icon+color picker), the block-bullet
  analog; the embedded render (the static open-page link) and day pages (the
  static date header) are untouched.
  - **Files**: `apps/web/src/ui/app.css` (the wrap-stretch rule),
    `apps/web/src/ui/PageChrome.tsx` (the title-row comment records the
    contract), `apps/web/test/title-editor.test.tsx` (CSS spec: the rule
    pins `flex: 1` + `min-width: 0`), `docs/features/pages.md` (the header
    paragraph names the whole-row click target).
  - **Verification**: `pnpm --filter @notees/web test` (title-editor suite
    green, the new CSS-spec test included) and `pnpm --filter @notees/web
    typecheck`.
