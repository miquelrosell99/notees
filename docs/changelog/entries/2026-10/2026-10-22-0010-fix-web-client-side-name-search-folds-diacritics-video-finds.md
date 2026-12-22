- **fix(web): client-side name search folds diacritics — `video` finds the
  class "Vídeo".** The ranked FTS index has folded diacritics since store
  schema v19, but the pickers' client-side name filters compared raw
  lowercased strings, so an unaccented query missed accented names wherever
  a picker filters by name instead of riding the FTS index: the node
  picker's classes tab, the `class:` refine prefix resolution, the
  classes-picker exact-name create-row suppression, the template gallery
  and template list popups, the bind-property popovers (class view +
  metadata row, including their exact-name duplicate checks), and the
  outliner context's mention-candidate filter. Every comparison now folds
  both sides through the store's exported `foldSearchText` (NFD + combining-
  mark strip — the same mirror pair the index uses), so picker name matching
  behaves exactly like full-text search. The `class:` refine slices the raw
  query by the class's RAW name length (folded length can differ — the DŽ
  canonical decompositions). Verification: new jsdom tests (classes tab,
  create suppression, `class:` refine, bind-property popover, template
  gallery — unaccented query vs accented name, both directions) plus the
  full `pnpm typecheck` + `pnpm test` gate green. Docs: `docs/features/
  links.md`'s picker paragraph states the folding rule. Web-only slice —
  redeploy `notees-web`.
