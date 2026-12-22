# Changelog

The record of shipped work. One source file per change lives in `entries/<YYYY-MM>/`, and this index plus the monthly pages (`YYYY-MM.md`) are generated from those files by `pnpm changelog:build`.

Record boundaries:

- **App changes only.** Never record operations on a personal workspace or its specifics (workspace names or ids, data sizes, per-workspace counts, personal node samples).
- **State rules and facts directly.** No internal proposal or task numbers (`plan-07`, `slice 3 task 2`), no internal `.plans/` or `.audits/` pointers, and no narrative calendar dates inside prose — the date rides the entry filename and generated date heading. Version identifiers (`v4`, CLI `4.7.11`) are data.
- **What shipped and why.** Lead with `- **type(scope): what changed.**`, then mechanism and user impact; include a `  - Verification:` sub-bullet for test/gate evidence.
- Anything before 2026-10-06 lives in git history.

## Adding an entry

1. Create one file in `docs/changelog/entries/YYYY-MM/` named `YYYY-MM-DD-NNNN-short-slug.md` (for example `2026-12-22-0001-fix-sync-cursor.md`). Use the next unused number for today (one above the day's current highest `NNNN`, or `0001` for the day's first entry); higher `NNNN` sorts higher within the day.
2. Write the entry as a single top-level `- ` bullet (continuation lines and `  - Verification:` sub-bullets indented by two spaces). Do not put `#` or `##` headings in a fragment.
3. Run `pnpm changelog:build` and stage your fragment together with the regenerated month page and index.
4. `node scripts/gates/check-changelog.mjs` fails CI when a fragment is malformed or the generated pages drift from the fragments.

## Months

- [2026-12](2026-12.md) — 338 entries across 15 days
- [2026-11](2026-11.md) — 217 entries across 19 days
- [2026-10](2026-10.md) — 689 entries across 22 days

## Latest 15 entries

- 2026-12-22 — [chore(release,compose): cut stable tag v4.9.0 — moving Docker :latest onto Envelope v4 — and restore example…](entries/2026-12/2026-12-22-0018-release-v4-9-0-envelope-v4-stable-latest-and-compose-default-restore.md)
- 2026-12-22 — [fix(cli,ci,docs): make notees update tests hermetic, default example compose images to Envelope-v4 :nightly,…](entries/2026-12/2026-12-22-0017-fix-preexisting-hermetic-update-tests-compose-defaults-release-workflows.md)
- 2026-12-22 — [feat(docs,scripts,ci): front-door docs schema, per-change fragment changelog in docs/changelog/, and CI link/…](entries/2026-12/2026-12-22-0016-feat-docs-scripts-ci-front-door-docs-schema-per-change-fragm.md)
- 2026-12-22 — [feat(cli): signed release channel — minisign signatures, a release index on the releases branch, manifest-fir…](entries/2026-12/2026-12-22-0015-feat-cli-signed-release-channel-minisign-signatures-a-releas.md)
- 2026-12-22 — [fix(cli): release resolution picks the maximum version, not API order (4.7.11).](entries/2026-12/2026-12-22-0014-fix-cli-release-resolution-picks-the-maximum-version-not-api.md)
- 2026-12-22 — [fix(sync,cli,flutter): non-canonical checkpoints no longer block their own supersede at an equal watermark (4…](entries/2026-12/2026-12-22-0013-fix-sync-cli-flutter-non-canonical-checkpoints-no-longer-blo.md)
- 2026-12-22 — [fix(sync,web): pruned-log rebuild refusals and checkpoint size-cap skips never surface as sync errors.](entries/2026-12/2026-12-22-0012-fix-sync-web-pruned-log-rebuild-refusals-and-checkpoint-size.md)
- 2026-12-22 — [fix(cli): MCP mutating tools pass the freshness barrier before planning (4.7.9).](entries/2026-12/2026-12-22-0011-fix-cli-mcp-mutating-tools-pass-the-freshness-barrier-before.md)
- 2026-12-22 — [fix(sync,cli,flutter): checkpoint-refusal fallback covers pruned logs + honest prune reporting (4.7.9).](entries/2026-12/2026-12-22-0010-fix-sync-cli-flutter-checkpoint-refusal-fallback-covers-prun.md)
- 2026-12-22 — [fix(cli): MCP stdio framing tolerance + startup beacon (4.7.8).](entries/2026-12/2026-12-22-0009-fix-cli-mcp-stdio-framing-tolerance-startup-beacon-4-7-8.md)
- 2026-12-22 — [fix(sync,cli): checkpoint refusals fall back to full log replay on complete logs (4.7.7).](entries/2026-12/2026-12-22-0008-fix-sync-cli-checkpoint-refusals-fall-back-to-full-log-repla.md)
- 2026-12-22 — [refactor(sync,domain,web,cli): shared-space mirroring gets a single TS owner — packages/sync.](entries/2026-12/2026-12-22-0007-refactor-sync-domain-web-cli-shared-space-mirroring-gets-a-s.md)
- 2026-12-22 — [refactor(domain): the source-library family becomes an internal module — the src/sources/ extraction seam.](entries/2026-12/2026-12-22-0006-refactor-domain-the-source-library-family-becomes-an-interna.md)
- 2026-12-22 — [chore(scripts,ci): split scripts/ into gates/ and migrations/ lifecycles.](entries/2026-12/2026-12-22-0005-chore-scripts-ci-split-scripts-into-gates-and-migrations-lif.md)
- 2026-12-22 — [feat(web,scripts,ci): module-boundary gate for the web client's feature surface.](entries/2026-12/2026-12-22-0004-feat-web-scripts-ci-module-boundary-gate-for-the-web-client.md)
