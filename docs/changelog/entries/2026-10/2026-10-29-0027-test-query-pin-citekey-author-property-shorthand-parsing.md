- **test(query): pin citekey/author property-shorthand parsing.** The
  property-schema shorthand (`<schema>:<op>val`) resolves ANY schema name —
  `citekey:doe2024` and `author:doe` now ride it as ordinary property
  conditions, the citekey-centric search path's query-language arm. Pinned in
  `packages/query/test/dsl.test.ts`; the README's DSL table and the Deferred
  list updated to say so (dedicated relation-based `author:` semantics remain
  deferred — until then the shorthand answers). Verified: the query suite
  green.
