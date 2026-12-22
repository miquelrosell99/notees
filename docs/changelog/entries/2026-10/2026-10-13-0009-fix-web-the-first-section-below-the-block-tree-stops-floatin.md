- **fix(web): the first section below the block tree stops floating — the
  Created section on date pages and Classed nodes on class pages.** Both wear the shared `NodeViewSection` chrome, whose
  `padding-top` steps down `spacing-3`→`spacing-2`: the hairline already
  sits directly at the child-blocks ghost row (0px above it — measured), so
  the 12px below it read as a void between the blocks and the section
  header. The sidebar-panel and `.nt-page-sections` overrides (both 0) are
  untouched; the gap below every section hairline in the content flow
  tightens with it, one step, in line with the chrome passes above.
  **Verification:** `pnpm typecheck` + `pnpm test` green (single-test flakes
  under the concurrent session's load, green on immediate re-runs);
  `VERIFY-PASS` from the verify-min smoke after the scoped web redeploy;
  live measure-probe diff on a fixture day page in the test workspace
  (ghost row→section header 34→30px; section `padding-top` 12→8px), fixture
  trashed after.
