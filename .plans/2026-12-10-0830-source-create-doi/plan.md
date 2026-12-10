# Source create from DOI — web · CLI · Flutter (idempotent, with update-existing)

Date: 2026-12-10. Proposal + corrections verified against the code:

- The server endpoint ALREADY exists: `GET /api/resolve?doi=` (apps/server/src/resolve-source.ts) —
  unified record `{classKey, title, authors[], editors[], fields{}, doi?, url?, year?, publisher?}`,
  24 h cache, pref gate, single egress contract. Clients call it; NO CrossRef direct in any client,
  NO server change.
- The CLI is local-first (plan-07): local derived store + sync-engine outbox. Dedupe check runs
  against the local store.
- Shared pieces that already exist: `planSourceFill` (packages/domain/src/source-fill.ts, the
  unified fill planner web + CLI already share), citekey generation with collision suffix
  (packages/domain/src/citekey.ts), `notees source fetch-metadata` (CLI), the web AddSourceDialog
  duplicate warning.

## Semantics (shared across clients)

Resolve DOI → normalize (lowercase, strip doi.org prefix/whitespace) → match against existing
sources by DOI property (exact, case-insensitive on the normalized form) →

- No match: create the source (class from the record's classKey, citekey generated with the domain
  generator + collision suffix, properties per the fill planner, `--parent` if given).
- Match: warn, never silently duplicate. Offer: Cancel / Open existing / Update existing
  (Notees-wins fill of empty properties only — exactly `planSourceFill` semantics) / Create anyway.

## Slices

1. **Web** — AddSourceDialog duplicate warning gains the "Update existing" action
   (composes planFetchMetadataFill + applyFetchMetadataFill on the matched node).
2. **CLI** — `notees source create --doi <doi> [--parent <id>] [--dry-run] [--yes]
   [--update-existing|--create-anyway] [--json]`, plus `--doi-list <file>` and `--batch`
   (JSON array of {doi, parent?} on stdin) with `--jobs <n>` (default 8) and `--stop-on-error`.
   Idempotent: second run reports the existing id, writes nothing (Notees-wins fill only with
   `--update-existing`). Exit codes per src/exit-codes.ts (not_found → 1 domain, network → 5,
   resolver 502 → 5, 403 → 3 auth). Human table + stable `--json`. Tests: unit (citekey
   collision, DOI normalization) + integration (double-run no-dupe) in test/cli.test.ts.
   Docs: README + help in the same pass.
3. **Flutter** — the library grows "Add by DOI": dialog → server resolve → local-store dedupe →
   Cancel / Open existing / Update existing / Create anyway; writes through sync.emitLocal.
   Tests in clients/flutter/test; changelog entries in both trees.

No wire/model/seed change → no fixture gate. GTK out of scope (web/CLI/Flutter only, per the ask).

## Verification

- Web: the sources/add-source suites + new pin green; tsc clean; CSS token gate clean.
- CLI: `pnpm typecheck && pnpm test` in clients/cli (scoped first, full at the end).
- Flutter: `flutter analyze` + `flutter test` in clients/flutter.
- End-to-end: `notees source create --doi 10.1111/jcpe.13823 --dry-run` shows the plan; run twice →
  the second answers `existing` with the same id. (Test workspace only — never the live one.)
