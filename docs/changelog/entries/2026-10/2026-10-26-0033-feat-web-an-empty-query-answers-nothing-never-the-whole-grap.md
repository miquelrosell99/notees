- **feat(web): an empty query answers nothing — never the whole graph.** A query AST that specifies nothing (workspace scope,
  bare AND group, no aggregation — the `/query` starter shape) now renders
  "Set a query to see results." without running: `useQueryRun` gains an
  `enabled` gate (a stale result clears when a query is emptied), the shared
  `isUnspecifiedQueryAst` predicate carries the definition (a scope-only AST
  is a deliberate choice and still runs; unparseable ASTs stay the invalid-
  query placeholder), and the block section + the hub both ride it — no
  count badge, export disabled. Verified: new spec in the query-node suite
  (empty state, zero rows, disabled export); query-node / queries-hub /
  slash-breadth suites green.
