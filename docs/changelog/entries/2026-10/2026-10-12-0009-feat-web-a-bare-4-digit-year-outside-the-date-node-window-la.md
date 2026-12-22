- **feat(web): a bare 4-digit year outside the date-node window labels the
  create row "Create year \"1711\"" instead of "Create \"1711\"" — in the
  `@`-mention picker and the command palette alike.**
  `dateParser.ts` gains `isPlainYearQuery` (bare `\d{4}` outside the domain's
  1900..2200 `DATE_UUID_*` window — inside the window the date suggestion row
  already owns the year affordance, so the plain create row stays generic
  there). Verified: `pnpm typecheck` + `pnpm test` green; `pickers.test.tsx`
  and `search-palette.test.tsx` gain year specs.
