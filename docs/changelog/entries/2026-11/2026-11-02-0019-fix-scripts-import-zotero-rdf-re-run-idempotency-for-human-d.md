- **fix(scripts): import-zotero-rdf re-run idempotency for human dates.**
  The planner's diff compared the node side's date read-back (ISO truncated
  at the ref's precision — "2016-06") against the RDF side's verbatim
  Zotero string ("June 2016"), so every newly-accepted human date conflicted
  and re-wrote on every `--apply`. Datetime-typed pool keys
  (`publicationDate`, `accessDate`) now compare through `parseRdfDate` on
  BOTH sides — equal ISOs at the claimed precision plan nothing; genuinely
  different dates still conflict and plan the set. Pins:
  `apps/server/test/import-zotero-rdf-plan.test.ts` (g)/(h).
