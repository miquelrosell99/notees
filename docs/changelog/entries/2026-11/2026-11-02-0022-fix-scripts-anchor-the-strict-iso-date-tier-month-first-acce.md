- **fix(scripts): anchor the strict ISO date tier; month-first accepts
  EN+ES deliberately.** `parseRdfDate`'s strict ISO regex was not
  end-anchored, so a year prefix with trailing garbage silently read as
  year-only ("2022 (repr.)", "2023/09/07"). The tier now rejects any
  trailing content; the accepted shapes are unchanged ("2022",
  "2022-03", "2022-03-15" still parse at their precisions). Also a
  wording correction on the month-first tier: the bilingual month table
  makes ES month-first ("marzo 13 2013") parse alongside EN — deliberate,
  harmless, unambiguous; comments and docs now say "EN or ES month names"
  instead of "EN month-first". Pin:
  `apps/server/test/import-zotero-rdf-date.test.ts`.
