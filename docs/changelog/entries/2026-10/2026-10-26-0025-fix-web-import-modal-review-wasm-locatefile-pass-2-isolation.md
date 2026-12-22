- **fix(web): import modal review — wasm locateFile, pass-2 isolation, dump
  tests, skip-info surfacing (review verdict: not mergeable until
  landed).** The Logseq DB decode gets the sql.js `locateFile` wasm URL (a
  bare `initSqlJs()` 404s the wasm bundle in the browser — tests passed
  only because vitest resolves it from node_modules); pass 2 of the
  reconcile wraps every property-value write in per-item isolation (a store
  throw lands in the report and the run continues, the pass-1-create
  pattern — one bad value no longer aborts a run that already created
  hundreds of nodes); the Notees Dump flow's pure halves gain specs
  (`notees-dump-flow`: zip traversal guard / dump.json-at-root / json
  branch / asset counting, and the envelope replay ordering); a dump
  restore with bundled assets or skipped values now shows a summary phase
  ("Open workspace") instead of switching silently; the command palette's
  "Import…" row gains a spec (palette + ImportHost: the row opens the hub
  through the module-level queue). Web gate: `import-options-modal` (9),
  `markdown-file-flow` (7), `logseq-folder-flow` (7),
  `import-logseq-db-flow` (7), `notees-dump-flow` (10),
  `import-table-modal` (10), `progress` (6) — 56 green — and `tsc --noEmit`
  clean.
