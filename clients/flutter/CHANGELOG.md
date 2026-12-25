# Changelog

The record of shipped work for the Notees Flutter mobile client. One entry
per shipped slice, newest first. This file — not `AGENTS.md`, not `docs/` —
is where history goes; those stay static guidance. Before implementing a
change, skim this file for recent related work. Anything before 2026-10-06
lives in git history.

## 2026-12-25

- **fix(sharing): render shared images offline and preserve cold-start intake.** Local asset metadata is now saved before node creation and attachment, so shared images render immediately without waiting for a server round trip. Failed writes restore the previous metadata and remove orphaned bytes. Incoming shares also wait for authentication loading and onboarding redirects before opening the capture sheet.
  - Verification: `flutter analyze` clean; full `flutter test` green (2,061 tests, including metadata-ordering and startup-redirect regressions); Android 15 emulator run 51691462802 verified overlay capture, all four widget bindings, two-way sharing, TalkBack, 1.3× text, dark mode, and system Back, including two distinct shared assets rendered without offline errors.
  - Files: `lib/{app,domain/services/local_asset_store}.dart`, `test/{local_asset_store,share_listener}_test.dart`, `scripts/android_native_audit.sh`, `CHANGELOG.md`, root `CHANGELOG.md`.

## 2026-12-23

- **feat(editor): undo RGA text merges.** `object.text.merge` now restores the pre-merge AST through a freshly computed RGA splice, replays correctly, and coalesces with ordinary text updates. This completes the web-backed operation-inverse family register.

- **feat(editor): undo collections and external references.** Collection add/remove now round-trips membership, and external-reference create/remap/delete restores the exact prior carrier. Redundant membership and mapping writes stay unjournaled.

- **feat(editor): undo class and feature administration.** Fresh class creation restores through the correct user/system/family route, class updates restore all editable fields, and feature toggles restore the whole enabled/settings row while excluding redundant writes. Workspace-level history entries remain available without a node destination.

- **feat(editor): undo property schema lifecycle.** Create, update, and delete now round-trip every registry field, including options, scopes, target filters, defaults, validation rules, number formats, and explicit null clears. Only fresh creates invert to deletion; re-declared schemas stay unjournaled.

- **feat(editor): undo class property bindings.** First-time bind inverts to unset, flag edits restore only the touched active/pinned/node-row preview fields, and removal restores the complete binding. Fieldless patches and redundant unsets stay unjournaled.

- **feat(editor): undo asset attachments.** Attach and Detach now restore exact hash, MIME type, size, and original filename in both directions. First-time attach inverts to detach, metadata replacement restores the prior attachment, and redundant detach stays unjournaled.

- **feat(editor): undo class ordering and inheritance.** Class reorder now restores the captured effective order, and extends edits restore the full parent set in both directions through ordinary outbox writes.

- **feat(editor): undo property declaration lifecycle.** Assign and Unassign now restore the declaration without touching authored values, and Empty restores every cleared element with its metadata. Redundant writes stay out of history, and the live undo sheet exposes all three actions.

- **feat(editor): drag ordered multi-block selections.** Selection rows now expose a dedicated long-press handle with an N-block preview and before/after/child drop targets. Moves deduplicate nested selections, preserve document order and descendants, reject self/descendant drops, keep the drag lifecycle stable while indicators appear, and persist the new order across save and reopen.

- **feat(workflows): add native rule evaluation.** Fresh state-changing remote envelopes evaluate enabled rules against the local QueryAST projection and write sealed `rules-engine` actions through the durable outbox. Acknowledged-id run uploads, loop/depth/failure outcomes, serialized workspace custody, duplicate-delivery suppression, historical-replay exclusion, and session trigger identity dedupe match the web execution contract without duplicate actions across checkpoint restores. The offline banner also wraps by available width and hides below 40 px, removing its collapse-time overflow.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (2,032 tests, including evaluator, sealed sync/replay, narrow-layout, and banner-collapse regressions); strict real rule create/edit/pause/execute/audit/delete walk with one action and one run, reviewed responsive captures, and `stepFailed=false`.
  - Files: `lib/{data/repositories/workflow_rule_repository,domain/services/{sync_v2_service,workflow_evaluator},features/settings/screens/settings_screen,shared/widgets/{offline_banner,responsive_banner_content,sync_status}}.dart`, `test/{offline_banner,workflow_evaluator,workflow_rule_repository,workflow_rules_section,workflow_sync}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/{features,developers}/workflows.md`, `.agents/skills/notees-development/references/flutter-client.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **fix(theme): align curated accent ids, warm-paper neutral surfaces, and five AA-checked accents with web.** Fixes a picker crash where `_AccentRow` called `AppAccent.values.byName(id)` for `fleetAccentIds()` ids absent from `AppAccent` (`margin`/`brown`/`teal` vs `moss`/`coffee`/`sea`), throwing on Moss/Coffee/Sea taps and silently falling back stored accents to Monochrome. `AppAccent` now names `moss` (default), `monochrome`, `coffee`, `sea`, `azure`, and `dynamicColor`; surfaces resolve accent-neutrally from shared `identity/palette.json` (`#f7f4ec`/`#ffffff` light paper, warm matte dark, pure-black OLED) via regenerated `fleet_theme.g.dart` and `parity_matrix.json`, and `accents.json` deepens light Coffee/Sea for AA link contrast and adds Azure as the fifth curated swatch.
  - Verification: `flutter analyze` clean; full `flutter test` green (2,008 tests, including five new `theme_parity_test.dart` regressions for picker `byName` resolution, cross-accent `ThemeData` surface equality, `SharedPreferences` migration, and accent-neutral surfaces).
  - Files: `identity/{palette.json,accents.json}`, `lib/core/theme/{generated/fleet_theme.g.dart,theme_builder.dart,theme_provider.dart}`, `test/{theme_parity_test.dart,fixtures/parity_matrix.json}`, `{AGENTS.md,CHANGELOG.md}`.

- **feat(workspaces): add checkpoint-gated old-key retirement.** Native workspace security now syncs first, requires an active-epoch sealed checkpoint, and confirms before pruning covered relay history with zero retention. Missing or stale checkpoints fail without a prune request, and both the security sheet and confirmation remain scrollable on short screens.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (2,018 tests, including retirement success/refusal/confirmation regressions); strict real zero-retention prune and workspace lifecycle walk with reviewed responsive captures and `stepFailed=false`.
  - Files: `lib/{data/repositories/relay_client,domain/services/workspace_rotation,features/auth/widgets/workspace_sharing_sheet}.dart`, `test/{workspace_retirement,workspace_sharing_sheet}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/e2ee.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(workspaces): add per-device envelope padding.** Workspace owners can choose exact-size or 256 B / 1 KiB / 4 KiB / 16 KiB sealed-envelope buckets from the native security sheet. The preference persists per workspace, adopts into the active keyring without dropping epochs or subtree capabilities, survives rotations, and applies to new envelopes on this device.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (2,014 tests, including padding persistence/custody regressions); strict real selection and two-epoch walk with reviewed responsive captures, persistent 4 KiB adoption, and `stepFailed=false`.
  - Files: `lib/{core/crypto/crypto_custody,features/auth/widgets/workspace_sharing_sheet,features/auth/screens/workspace_management_screen}.dart`, `test/{workspace_rotation,workspace_sharing_sheet}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/e2ee.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(workspaces): add confirmed workspace deletion.** Owners can permanently delete a workspace and all of its data from the native workspace manager, with an explicit irreversible-action warning. Successful deletion clears local key custody and the active sync key, refreshes the workspace list, and distinguishes refresh failures from deletion failures. Rename and Delete share one actions menu so phone-width workspace names stay readable. Workspace switches await the previous pull before replacing key custody.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (2,011 tests, including deletion/custody/switch regressions); strict real two-user and workspace lifecycle walk with reviewed responsive captures, confirmed removal and permanent deletion, server-list verification, and `stepFailed=false`.
  - Files: `lib/{core/crypto/crypto_custody,data/repositories/workspace_repository,domain/services/sync_v2_service,features/auth/screens/workspace_management_screen}.dart`, `test/{workspace_management_screen,workspace_rotation,workspace_switch_sync}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/e2ee.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(workspaces): make active-workspace key rotation live and safe.** Member removal now requires confirmation, failed member loads stay retryable, and only the open workspace exposes member/key administration. Rotation preserves padding and subtree capabilities, adopts the fresh epoch into the running sync engine, and authors the canonical rotation marker through the outbox without writing into another workspace's log.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (2,003 tests, including five workspace-security regressions); strict real two-user walk with reviewed 390x844, 768x1024, and 1440x900 captures, live epoch-1 adoption, sealed marker sync, confirmed invitation/removal, epoch-2 revocation, and `stepFailed=false`.
  - Files: `lib/{core/crypto/crypto_custody,domain/services/workspace_rotation,features/auth/widgets/workspace_sharing_sheet,features/auth/screens/workspace_management_screen}.dart`, `test/{workspace_rotation,workspace_sharing_sheet,workspace_management_screen}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/e2ee.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(settings): add native automation-rule administration.** Settings → Automation now creates and edits rules with strict QueryAST v2 and action validation, pauses/resumes them without reactivating paused rules during edits, shows newest-run outcomes, refreshes the audit, and confirms deletion. Offline rule rows stay visible with an honest sync notice; the surface does not claim on-device rule evaluation.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (1,998 tests, including four automation regressions); strict real admin-server walk with reviewed 390x844, 768x1024, and 1440x900 captures, verified rule lifecycle and run audit, and `stepFailed=false`.
  - Files: `lib/{data/models/workflow_rule,data/repositories/workflow_rule_repository,domain/services/workflow_rule_validation,features/settings/widgets/workflow_rule_editor_sheet,features/settings/widgets/workflow_rules_section,features/settings/screens/settings_screen}.dart`, `test/{workflow_rule_validation,workflow_rule_repository,workflow_rules_section}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/workflows.md`, `.audits/2026-12-19-flutter-full-parity/`.


- **feat(settings): add native plugin registry administration.** Server administrators can list installed manifests with capability summaries, validate and install manifest JSON, toggle the inert enable flag, and confirm uninstall from native Settings. The surface preserves idempotent-install feedback and states explicitly that no plugin runtime executes yet.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (1,994 tests, including four plugin regressions); strict real admin-server walk with reviewed 390x844, 768x1024, and 1440x900 captures, verified registry lifecycle, and `stepFailed=false`.
  - Files: `lib/{data/models/plugin_manifest,data/repositories/plugin_repository,features/settings/widgets/plugins_settings_section,features/settings/screens/settings_screen}.dart`, `test/{plugin_manifest,plugin_repository,plugins_settings_section}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/plugins.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(settings): add native Research workflow administration.** Settings → Workflows now derives Available/Installed/Disabled from the workflow anchor and drives the existing deterministic materializer through Enable, Disable, and Re-enable. Disable excludes starter templates from its user-instance count, confirms how many nodes retain the vocabulary, and preserves user nodes and class memberships.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (1,990 tests, including three workflow-settings regressions); strict real workflow-settings walk with reviewed 390x844, 768x1024, and 1440x900 captures, verified membership preservation, and `stepFailed=false`.
  - Files: `lib/domain/services/workflow_service.dart`, `lib/features/settings/{screens/settings_screen,widgets/workflows_settings_section}.dart`, `test/workflows_settings_section_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/workflows/research-workflow.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add native page Backlinks and Unlinked mentions.** Page editors now read direct, containment, and alias-chain backlinks offline, search literal page-title and text-alias mentions, open source nodes, promote exact unlinked text spans into links, and persist device-local ignores. Unlinked rows load lazily, independent count/list request generations keep refreshed results visible, and journal pages skip reference reads.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (1,987 tests, including seven reference regressions); strict real reference walk with reviewed 390x844, 768x1024, and 1440x900 captures, verified Promote and persisted Ignore, and `stepFailed=false`.
  - Files: `lib/{core/constants/system,data/repositories/node_cache_repository,data/repositories/node_repository,domain/services/unlinked_references,features/editor/widgets/page_reference_sections,features/editor/screens/node_editor_screen}.dart`, `test/{reference_reads,unlinked_references,page_reference_sections}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/pages.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(collections): add native Pivot and Gantt views.** Pivot groups effective values on two axes with count/sum/average measures and an Other overflow bucket. Gantt resolves start/end effective dates over a responsive month timeline with colored bars, direct node opening, and an Unscheduled lane. Search merges class/task schema fallbacks with effective metadata and ignores stale async reads; the expanded view sheet scrolls on short screens.
  - Verification: full monorepo build, typecheck, docs checks, gate self-tests, and workspace tests green; `flutter analyze` clean; full `flutter test` green (1,980 tests, including 12 advanced-view regressions); strict real Pivot/Gantt walk with reviewed 390x844, 768x1024, and 1440x900 captures and `stepFailed=false`.
  - Files: `lib/domain/services/{pivot_model,gantt_model}.dart`, `lib/shared/{views/node_pivot_view,views/node_gantt_view,views/node_collection,views/node_view_mode,widgets/view_mode_sheet}.dart`, `lib/features/search/screens/search_screen.dart`, `test/advanced_collection_{models,views}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/views.md`, `.audits/2026-12-19-flutter-full-parity/`.

## 2026-12-22

- **feat(calendar): add day, week, month, and year occurrence surfaces.** `/calendar` and the Journal Calendar action open native period navigation over the existing RRULE/range projection. Day opens source events, Week groups occurrence cards, Month shows per-day counts and drills into Day, and Year shows twelve months with event counts and drills into Month. Today controls, loading/retry/empty states, compact phone titles, and point-time labels are included. Occurrences remain virtual; no occurrence nodes are created.
  - Verification: `flutter analyze` clean; full `flutter test` green (1,966 tests); strict real month/week/day/year walk with reviewed 390x844, 768x1024, and 1440x900 captures and `stepFailed=false`.
  - Files: `lib/features/calendar/screens/occurrence_calendar_screen.dart`, `lib/features/editor/screens/journal_continuous_screen.dart`, `lib/domain/services/agenda_service.dart`, `lib/core/routing/router.dart`, `test/{occurrence_calendar_screen,agenda_service}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/calendar.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(shares): add the unified Shares hub and audit trail.** `/shares` now lists outgoing links, per-node grants, and confidential shares with local titles, lifecycle metadata, revisions, and view counters. Open, confirmed Delete copy, and Revoke use the unified digest-only API. The aggregated inbox opens grants and password-sealed snapshots, while Activity loads the privacy-safe audit on demand. Server rows render before local title resolution, and confirmation sheets scroll on short screens.
  - Verification: `flutter analyze` clean; full `flutter test` green (1,960 tests); strict real hub/activity/revoke walk with reviewed 390x844, 768x1024, and 1440x900 captures and `stepFailed=false`.
  - Files: `lib/data/repositories/share_repository.dart`, `lib/features/shares/screens/shares_screen.dart`, `test/{share_repository,shares_screen}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add current-workspace Markdown file import.** The command palette opens a native picker/report flow for one `.md` file. Frontmatter preserves title precedence, UUID conflict behavior, classes, tags, page/block role, icon/color, and typed properties; one undo batch creates tag stubs, the page, property carriers, and a rich body child. Unknown classes and UUID conflicts fail before writing, while skipped values surface as warnings. Literal icons are also constrained to their glyph box after the imported page exposed a shelve overflow.
  - Verification: `flutter analyze` clean; full `flutter test` green (1,947 tests); strict real command-palette pick/import/open walk with reviewed 390x844, 768x1024, and 1440x900 captures, one reported skipped property, and `stepFailed=false`.
  - Files: `lib/domain/services/{markdown_ast,markdown_import}.dart`, `lib/features/import/widgets/markdown_import_sheet.dart`, `lib/features/{home,search}/`, `lib/core/utils/node_icon.dart`, `test/{markdown_import,open_node_shelve}_test.dart`, `integration_test/visual_audit_test.dart`, `{pubspec.yaml,pubspec.lock,README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/import.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **fix(flutter): non-canonical checkpoints no longer block their own supersede at an equal watermark (TS lockstep).** The upload gate compared only seqs; a pre-canonical checkpoint at the head made the watermark comparison false forever. Not-canonical = not covering — a fresh replay supersedes it in the same pull.

## 2026-12-22

- **fix(flutter): checkpoint-refusal fallback covers pruned logs (TS lockstep).** The fatal-on-pruned rule only made sense for readable checkpoints; a refused (pre-canonical/unsupported/image-rejected) checkpoint now downgrades to a contiguous replay of whatever the log serves on pruned logs too — honestly tail-only, with an explicit debugPrint naming the prune floor and the unrecoverable pre-prune history. Fresh installs replay the served window, verify through the head, and re-publish a canonical checkpoint in the same pull.

## 2026-12-22

- **feat(editor): add table XLSX export and dry-run import.** Editable node tables now export real SpreadsheetML workbooks with a leading UUID column, visible labels, and schema-typed numeric cells through native sharing. CSV and XLSX imports share one dry-run mapping preview and one-batch typed write path; the XLSX reader follows workbook relationships and handles inline/shared strings, sparse cells, booleans, numbers, empty cells, and Unicode. The import sheet's duplicate drag handle is removed.
  - Verification: `flutter analyze` clean; full `flutter test` green (1,958 tests); strict real Search-table CSV/XLSX round trips with reviewed 390x844, 768x1024, and 1440x900 captures, UUID updates with zero failures, and `stepFailed=false`.
  - Files: `lib/domain/services/{table_xlsx,table_import_service}.dart`, `lib/shared/{views/node_table_view,views/node_collection,views/collection_grouped_view,widgets/table_import_sheet}.dart`, `test/{table_xlsx,table_csv}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add table CSV export and dry-run import.** Editable node tables now export visible columns as RFC-4180 CSV with a UTF-8 BOM and native sharing. CSV import previews mappings and create/update/skip counts, then applies one undo batch with UUID updates, new title/class/property rows, typed values, and per-cell failures. XLSX and broader imports remain open.
  - Verification: full `flutter test` green (1,952 tests, including codec and real serverless-database create/update regressions); `flutter analyze` clean; strict isolated Search-table round trip with exact reviewed 390x844, 768x1024, and 1440x900 captures, a short-frame layout fix, and `stepFailed=false`.
  - Files: `lib/domain/services/{table_csv,table_import_service}.dart`, `lib/shared/{views/node_table_view,widgets/table_import_sheet}.dart`, `test/table_csv_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add Markdown ZIP bundle export.** The Export sheet now packages one Markdown file per page with relative links, identity-anchored slug/hash filenames, whiteboard sidecars, and a v2 manifest with live preview/copy. Optional decrypted assets use content-hash paths and rewritten references; native sharing delivers the ZIP. Broader import/export remains open.
  - Verification: full `flutter test` green (1,950 tests, including real-database archive structure, page links, sidecars, and exact asset bytes); `flutter analyze` clean; strict six-format Xvfb walk with exact reviewed 390x844, 768x1024, and 1440x900 captures and manifest equality, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/export_{service,bundle,document,markdown}.dart`, `lib/features/editor/widgets/export_bottom_sheet.dart`, `test/export_service_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add native PDF export and live page preview.** The Export sheet now generates real multi-page PDFs with Notes/Essay/Academic layouts, A4/Letter pages, bundled Gentium/MDI fonts, rich properties/outlines, class pills, and decrypted images. An explicit raster preview displays the same document with loading/error/stale-update handling; native sharing delivers `%PDF-` bytes. Batch/zip and broader import/export remain open.
  - Verification: full `flutter test` green (1,949 tests, including all-theme real renders and a real-graph image regression); `flutter analyze` clean; strict five-format Xvfb walk with exact reviewed 390x844, 768x1024, and 1440x900 captures, valid shared PDF and native raster output, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/export_{service,pdf,docx}.dart`, `lib/features/editor/widgets/{export_bottom_sheet,pdf_document_preview}.dart`, `test/export_{service,pdf}_test.dart`, `integration_test/visual_audit_test.dart`, `{pubspec.yaml,pubspec.lock,README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `{linux,macos,windows}/`, `assets/fonts`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add native DOCX export.** The Export sheet now emits a structured Word OOXML package with native rich-text marks, borderless properties, plain-text links, bullet outlines, visible cuts, A4 sections, and Notes/Essay/Academic font and spacing layouts. Binary `ExportedDocument` delivery shares real `.docx` bytes with the Word MIME type; the sheet explains the unavailable text preview and removes inapplicable preview/copy controls. Batch/zip, PDF, and broader import/export remain open.
  - Verification: `flutter analyze` clean; full `flutter test` green (1,945 tests); strict real Word/LaTeX/JSON export walk on an isolated Xvfb display with exact reviewed 390x844, 768x1024, and 1440x900 captures and decoded shared OOXML, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/export_{service,docx}.dart`, `lib/features/editor/widgets/export_bottom_sheet.dart`, `test/export_{service,docx,bottom_sheet}_test.dart`, `integration_test/visual_audit_test.dart`, `{pubspec.yaml,pubspec.lock,README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **fix(flutter): checkpoint refusals fall back to full log replay on complete logs (TS lockstep).** `storeSchemaVersion` refusals (pre-canonical/unsupported) and post-download image rejections were fatal with no fallback, bricking fresh devices (cursor zero) on workspaces whose relay checkpoint predates the canonical format while devices with a warm store sailed past. Sync-engine parity: on a complete log (`isServerLogComplete`) the refusal downgrades to a contiguous catch-up replay (the checkpoint is a disposable shortcut; the log is the authority); a pruned log keeps the loud refusal before any wipe. Reuses the existing `LatestSnapshotResponse.isServerLogComplete`; containment test rewritten to pin both arms (phantom checkpoint-only content stays excluded, local rows/outbox intact, no blob download on the meta-stage refusal).

## 2026-12-21

- **feat(flutter): S5 foreground/background sync mutual exclusion (`sync_lease`, DB v54).** The foreground isolate and the Workmanager background isolate share one SQLite database, so a lease table arbitrates: `SyncLeaseRepository.refreshForeground` preempts from `SyncV2Service.syncCycle` (monotonic fencing token — user-facing sync always wins), `runPeriodicSync` defers its ENTIRE sequence while a fresh foreign lease holds, re-checks the fence after the flush (a racing foreground refresh stops the run before the asset drain + pull), and releases only on an exact owner+token match; a stale lease (holder died) is stolen after a 90 s TTL. `AppDatabase` bumps to v54 with guarded idempotent `createSyncLeaseV54` (crash re-entry tested). New `test/sync_lease_test.dart` (7 specs) pins token monotonicity, the fresh-lease defer, the TTL steal, fence invalidation, the guarded release, the runPeriodicSync gate/fence, and migration idempotence. `pending_asset_test` passes the new leases seam.
- **feat(flutter): fail-loud interactive write guards and relay-ordered archive replay (S4 companions).** `_applyAndRecordLocal` no longer swallows `StoreError`: a local applier guard rejection records the durable outbox row `failed` / `local_guard` (new `RelayOutboxRepository.markLocalGuardFailed` — a transient class that retries on the next flush and never quarantines, since the guard is often a not-yet-arrived dependency) and then RETHROWS to the interactive caller, so a local echo failure is never reported as a silently unapplied successful write. `rebuildLocalDerivedState` replays the durable archive in relay-materialization order — `server_seq` ASC with `NULLS LAST` (local-authored and `legacy_unknown` rows replay after every seq-ordered row), then HLC/rowid — so cross-device clock skew cannot apply a dependent op ahead of the op it depends on (the old pure-HLC order lost a lower-HLC property.set applied before its higher-HLC create target existed). Intent-mapping specs (`task_completion_sync_test`, `sync_v2_flush_test`, `sync_v2_pull_test`) seed their target node via the new shared `test/seed_cached_node.dart` helper. New `test/sync_local_guard_and_replay_order_test.dart` pins the guard contract, the skewed-clock replay order, and the v53 migration's crash-safe re-entry (a crash between the column additions finishes idempotently without touching the existing column or re-backfilling). `enqueue` doc comment synced with the fail-loud contract.
- **feat(sync): deterministic remote apply, `pending_dependency` parking, full-envelope remote dispositions, `ProjectionHealth`, default-on purity-gated checkpoint publishing, and shared cross-client conformance vectors (DB v53).** `AppDatabase` bumps to v53 with guarded idempotent `migrateRemoteMaterializationV53` (crash-rollback and re-entry tested): `pending_dependency` (durable `NodeNotFoundError` parks with full envelope JSON and exact relay `seq`, excluded from canonical snapshots and from `relay_operations` dedupe until applied), a local 16-column `quarantined_envelope` table (full `envelope_json`, `relay_seq`, snake_case `error_class` = `disposition_kind`, `error_message`, deterministic `quarantined_at`/`created_at`, `legacy_partial`; canonical exports still always emit an empty table and canonical snapshot import resets local dispositions/parks and `is_local = 0` `relay_operations` rows so tail replay matches TS), and nullable `relay_operations.server_seq` + `seq_source` (`'relay'`/`'local'`/`'legacy_unknown'` backfill). New `RemoteDeterministicApplier` + `disposition_policy.dart` mirror TS `Store.applyRemoteDeterministic`/`dispositions.ts`: whole-page preflight decrypt + `validateRemoteEnvelopePreflight` (`isKnownOpType` + strict `validatePayload`) halts decrypt (`RemotePullHaltException` `'decrypt_failed'`) and schema/unknown-op failures before any page write with cursor unchanged; `(seq, id)` apply order with event-driven fixpoint drain after EVERY clean apply; immediate non-`NotFound` `StoreError` dispositions (with `_applyApplier` SQLite `DatabaseException` translation matching TS `translateSqliteError`); generation-end `finalizeRemoteGeneration()` atomically terminalizes unresolved parks to `not_found_unresolved` before WS drain and upload; `SyncEngine` counterpart never runs opportunistic `retryQuarantinedEnvelopes`. Per-envelope rollback runs each envelope inside its own root `db.transaction` bound via zone-scoped `AppDatabase.executor` (`runWithDatabaseExecutor`) and `runExecutorTransaction`, with `NodeCacheRepository` reads/writes routed through `executor` (empirically verified: root `database` locks inside transactions and `db.batch()` issues `BEGIN IMMEDIATE`). `projectionHealth()` implements TS `getProjectionHealth` derivation; `SyncStatusProvider` adds `projectionHealth`/`remoteQuarantinedCount`/`remoteDeferredCount` and `SyncPhase.degraded` with explicit non-"Up to date" headlines and badge/sheet states, refreshed in `AuthProvider` on pull completion and store-change debounce. Checkpoint publishing defaults ON (`snapshotUploadEnabled: true`) under strict purity gates (`fresh` health + `verifiedSeq >= cursorSeq` + zero `relay_outbox` rows on both auto and manual upload; manual `uploadSnapshot()` returns `false` honestly on skip); `snapshotUploadEnabled: false` still disables only uploads while push/pull run normally. `CatchUpResponse.seqs` and `SyncV2Service` `catchUpLimit`/`applySubBatchSize` constructor options + `pull({ignoreSnapshot})` added. **Cross-client lockstep fixes found by the shared corpus:** `property.set`/`property.unset`/`property.empty` now run `rebuildEdges` (property ref edges were previously never materialized on remote/local applier writes); `rebuildEdges` ports TS `pushRefEdge` value-shape + range + date-chain ancestor fan-out and causal `property_value.hlc_physical` ISO `created_at` with `COALESCE(MIN(...))` merge semantics; missing property-ref targets throw `NodeNotFoundError` (remote park) matching TS `NotFoundError`; own local echoes confirmed from relay flip `is_local` → 0 with exact `server_seq`/`seq_source` without re-applying. Sync chrome/settings copy updated from paused-by-default to verified-freshness publishing.
  - Verification: `flutter analyze` 0 issues and full `flutter test` **1,931 passed** (incl. new `test/sync_conformance_test.dart` manifest sha256/sibling checks + all 19 shared `packages/protocol/conformance/sync/` vectors producing byte-identical `projectionSemanticDigest` digests, dispositions, health, cursors and upload counts with TS `SyncEngine`, and new `test/remote_materialization_test.dart` migration crash rollback, per-envelope transaction rollback, park-before-dedupe, and degraded chrome specs). Root TS gate also green (**8,627 passed / 2 skipped**).
  - Files: `lib/data/local/{app_database,canonical_snapshot,canonical_manifest_v1}.dart`, `lib/data/repositories/node_cache_repository.dart`, `lib/domain/models/relay/{relay_requests,store_errors}.dart`, `lib/domain/services/{sync_v2_service,remote_deterministic_apply,disposition_policy,relay_appliers}.dart`, `lib/features/{auth/providers/auth_provider,home/providers/sync_status_provider,home/widgets/sync_badges,settings/screens/settings_screen}.dart`, `lib/shared/widgets/sync_status.dart`, `test/{app_database_desktop,property_value_validation,fixture_replay,sync_snapshot_containment,sync_v2_legacy_import,sync_v2_verified_rebuild,sync_v2_e2ee,sync_v2_realtime,remote_materialization,sync_conformance}_test.dart`, `README.md`, `CHANGELOG.md` (plus shared TS store/sync/server packages and `packages/protocol/conformance/`).

- **feat(sync): durable outbox state machine parity (DB v52), 4xx bisection, and independent push/pull cycles.** `relay_outbox` gains nullable `envelope_id` and `error_class` columns via guarded idempotent `migrateRelayOutboxV52` (Dart JSON backfill, non-unique index safe on duplicates, transactional rollback tested) and persists `error_class` on rows; local outbox quarantine stays strictly separate from remote materialization quarantine. `in_flight` is a lease reset to `pending` on service open (`recoverInFlightLeases`). `RelayOutboxRepository.markRetry` retries `network`/`timeout`/`server_5xx`/`rate_limited`/`auth`/`custody_unavailable` forever with capped jittered ladder backoff (429 honors `Retry-After` without budget consumption) and never quarantines; ack rows delete in one SQLite commit; `removeByEnvelopeIds` uses an indexed `envelope_id` batch transaction. `SyncV2Service.flushDetailed()` coalesces concurrent callers onto one flight with `pushAgain` passes, chunks contiguous `keyId` runs in causal insertion order, stops the round on first transient failure and releases unsent leases (never pushing chunk N+1 past failed N), recursively bisects deterministic 4xx chunks preserving order to quarantine only individually rejected singletons, removes outbox rows on whole-chunk 200 before best-effort local record, and returns real `acknowledgedIds`/`pendingIds`/`quarantinedIds`/`errors` (`flush()` still returns `List<String>` error strings). `syncCycle()` runs `flushDetailed` and `pull` independently (`pullSuccess`/`pullError`/`push`/`cursorSeq`); Home pull-to-refresh uses it, `runPeriodicSync`, `OfflineSync`, and `AuthProvider` post-adoption sync isolate push/asset/pull failures so push failure never skips pull. `remapWorkspace` preserves `validation` 4xx quarantines and resets transient/custody/failed rows to `pending`. `snapshotUploadEnabled` stays default `false` until deterministic replay-health (`ProjectionHealth`) gates land.
  - Verification: `flutter analyze` clean (0 issues) and full `flutter test` green (**1,907 passed**), including new `test/sync_outbox_durability_test.dart` (8 specs: lease reset on open, 15-attempt transient matrix + ladder/Retry-After math, 2/9 poison 4xx bisection order and singleton quarantine, contiguous `keyId` runs + stop-on-transient lease release, interleaved keyId run chunking, 8-round 429 `Retry-After` non-quarantine, `syncCycle` push-fail/pull-ok and push-ok/pull-fail matrix, `remapWorkspace` preservation rules, `migrateRelayOutboxV52` idempotency + transaction crash rollback) and all existing flush/containment/e2ee/asset/desktop-db suites; `fixture-drift` sha256 identical.
  - Files: `lib/data/local/app_database.dart`, `lib/data/repositories/relay_outbox_repository.dart`, `lib/domain/services/sync_v2_service.dart`, `lib/native/{background_sync,offline_sync}.dart`, `lib/features/{auth/providers/auth_provider,home/screens/home_screen}.dart`, `test/{sync_outbox_durability_test,app_database_desktop_test}.dart`, `README.md`, `CHANGELOG.md` (plus root `docs/` runbooks and `packages/sync` TS lockstep).

- **feat(sync): canonical snapshot format (`storeSchemaVersion = 1`) + C11 TS↔Flutter round-trip + applier parity fixes.** Replaced the partial hand-maintained snapshot builder (`_createV2SnapshotSchema` / `_populateV2Snapshot`, which still carried the retired `property_schema.scope` column and missed wire node fields) with `lib/data/local/canonical_snapshot.dart` (`lib/data/local/canonical_manifest_v1.dart` pinned byte-for-byte to `packages/protocol/conformance/snapshot/manifest-v1.json` via `scripts/generate-canonical-snapshot-manifest.mts`): all 28 canonical semantic tables at `PRAGMA user_version = 43`, `app_meta` restricted to `workspace:<id>:activeKeyEpoch` (full rotation marker JSON preserved across restore→re-export via `sync_state['workspace_key_epoch_marker.<ws>']`), zero device bookkeeping, `quarantined_envelope` empty. `importCanonicalSnapshot` / `_restoreFromSnapshotPath` verifies the exact manifest before any local mutation and imports every canonical table in one transaction with zero post-adopt backfill (`canonicalSemanticDigest` matches `@notees/store`'s `canonicalSemanticDigest` — rich 29-op fixture digest `d95c8bc7…452a`). `SyncV2Service` refuses `storeSchemaVersion == null || != 1` **before blob download**, verifies the header + full manifest after decrypt before restore, and passes `storeSchemaVersion = 1` on upload (`RelayClient` PUT/file/commit + `LatestSnapshotResponse.storeSchemaVersion`); checkpoint publishing remains default-off until deterministic remote-purity health lands. **Applier bugs caught and fixed by the C11 cross-client diff:** (1) `projectNodeProperties` rebuilt `Node` dropping `coverAssetId`/`bannerAssetId`/`aliasedNodeId`/`description` on every property write; (2) soft `object.delete` wrote wall-clock `DateTime.now()` to `trash_root.deleted_at` instead of `envelope.timestamp` and deleted `class_cache` rows on user-class trash instead of deactivating `active = 0` (restore now mirrors `active = 1` and stamps `updated_at` on reactivated rows per `applyObjectRestore`); (3) `propertySchema.create` left `workspace_id = ''` and null `created_at`/`updated_at`, and `propertySchema.update` dropped timestamps; (4) `class.setExtends` didn't stamp `class_cache.updated_at`; (5) `rebuildEdges` left `workspace_id = ''` and overwrote `created_at` instead of keeping the earliest.
  - Verification: `test/canonical_snapshot_test.dart` (4 specs: manifest pin, Flutter replay→canonical export digest + table counts, TS golden restore→re-export digest with zero backfill, non-canonical refusals leaving local rows/outbox untouched); updated S0 containment/E2EE/verified-rebuild/legacy-import fakes for `storeSchemaVersion`; full `flutter analyze` clean and `flutter test` green (1,896 passed, verified both pre- and post-rebase onto `a1f7a8cd8`).
  - Files: `lib/data/local/{canonical_snapshot,canonical_manifest_v1}.dart`, `lib/data/repositories/{node_cache_repository,relay_client}.dart`, `lib/domain/services/{sync_v2_service,relay_appliers}.dart`, `lib/domain/models/relay/relay_requests.dart`, `test/{canonical_snapshot,sync_snapshot_containment,sync_v2_e2ee,sync_v2_legacy_import,sync_v2_verified_rebuild,schema_v42}_test.dart`, `{README.md,CHANGELOG.md}`, `packages/store/src/{canonical-snapshot,store,db,index}.ts`, `packages/sync/src/{types,transport,sync-engine}.ts`, `apps/server/src/{relay-schema,relay-storage,routes-relay}.ts`, `packages/protocol/{WIRE.md,conformance/snapshot/*}`, `scripts/generate-canonical-snapshot-manifest.mts`, `docs/{developers/architecture.md,features/offline-and-sync.md}`, root `CHANGELOG.md`.
- **docs: retire GTK lockstep references from the client guide and test docstrings.** With the GTK client retired and removed from the monorepo, updated `AGENTS.md`, the root lockstep skills/runbooks, and the fixture/crypto/citekey/HLC test docstrings that pointed at the deleted `clients/gtk` tree. Comment- and doc-only change; no Dart behavior changed.
  - Verification: `flutter analyze` + the touched test files green; root `fixture-drift` sha256 check (`packages/protocol/fixtures` == `test/fixtures/wire`).
  - Files: `AGENTS.md`, `CHANGELOG.md`, `test/{fixture_replay,citekey_vectors,fixtures,payload_crypto,hlc_clock}_test.dart`.
- **fix(sync): contain non-canonical checkpoint uploads & fail closed on unversioned snapshot restore without blocking normal sync.** Client snapshot publishing (automatic after pull and manual Settings → Sync → Upload workspace snapshot) is now gated off by default (`SyncV2Service(snapshotUploadEnabled: false)`) while the local snapshot exporter remains a partial non-canonical image — outbox flush, catch-up pull, realtime apply, and manual local rebuild-from-relay run identically with publishing off. `uploadSnapshot()` now returns `Future<bool>` (true only when an image was uploaded and `uploadedSnapshotSeq` advanced — previously manual upload set the watermark even when the pipeline skipped/failed), and the Settings Sync tile/subtitle and snackbar report paused/skipped states honestly instead of always showing "Snapshot uploaded". Decrypted snapshot images are preflighted before restore (SQLite header magic + non-zero `PRAGMA user_version`); a refused image throws `SyncV2Exception` with local store, cursor, and outbox untouched (no silent catch-up fallback — pre-v4 history may live only in a checkpoint after `legacy_envelope_v3` clears). Also added the missing `property_value_element_tombstone` DDL to temporary snapshot builds so any element tombstone no longer made `buildV2SnapshotFile` throw into a silent `null`.
  - Verification: new `test/sync_snapshot_containment_test.dart` (7 specs: zero PUT/part/commit on default pull/manual upload while push/pull work; restoreEpoch recovery preserves and re-pushes outbox with uploads off; builder stays `user_version=0` and is refused fail-loud with state/cursor/outbox untouched followed by explicit `rebuildFromServer()` recovery with zero uploads; element-tombstone snapshot build/restore rows; versioned snapshot still restores through snapshot path); existing upload/restore specs opt in explicitly and mark synthetic valid fixtures with a non-zero schema version; full `flutter analyze` + `flutter test` green (1,892 passed).
  - Files: `lib/domain/services/sync_v2_service.dart`, `lib/data/repositories/node_cache_repository.dart`, `lib/features/settings/screens/settings_screen.dart`, `test/{sync_snapshot_containment,sync_snapshot_auto_upload,sync_v2_e2ee,sync_v2_legacy_import,sync_v2_realtime,sync_v2_verified_rebuild}_test.dart`, `{README.md,CHANGELOG.md}`.

- **feat(editor): add LaTeX export.** The native Export sheet now emits a complete LaTeX article with live preview, copy, native `.tex` sharing, Notes/Essay one-column and Academic two-column layouts. Web-compatible escaping, rich spans, properties, outlines, embeds, assets, queries, whiteboards, and a deduplicated source bibliography with text/linked authors ride the shared export IR. Batch/zip, PDF, DOCX, and broader import/export remain open.
  - Verification: full `flutter test` green (1,886 tests, including escaping, bibliography, real-graph, and sheet regressions); `flutter analyze` clean; strict real Academic LaTeX selection/share walk with reviewed 390/768/1440 captures and byte-identical preview/shared file, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/export_{service,latex}.dart`, `lib/features/editor/widgets/export_bottom_sheet.dart`, `test/export_{service,latex,bottom_sheet}_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add JSON archive export.** The native Export sheet now writes a versioned `notees-json-archive` v2 document with live preview, copy, and native file sharing. The archive preserves raw rich text, class memberships, typed property values and metadata, ordered children, wire node fields, and mention/embed/class/typed-link/asset/property edges across embedded blocks and direct children. Batch/zip, PDF, DOCX, LaTeX, and broader import/export remain open.
  - Verification: full `flutter test` green (1,882 tests, including the real-graph archive regression); `flutter analyze` clean; strict real JSON selection/share walk with reviewed 390/768/1440 captures, valid decoded nodes, and preview/shared graph equality, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/export_{service,json_archive}.dart`, `lib/features/editor/widgets/export_bottom_sheet.dart`, `test/export_service_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add rich Markdown and HTML export.** The editor's page menu now opens a native export sheet with live format-specific preview, copy, and native file sharing. One shared IR resolves fresh subtrees, child pages, effective properties and qualifiers, class labels, embeds, asset refs, queries, whiteboards, and reference gates; Markdown and HTML preserve outlines, escaping, and format options. Batch/zip delivery, PDF, DOCX, LaTeX, JSON archive, and broader import/export remain open.
  - Verification: full `flutter test` green (1,881 tests, including real-graph and export-sheet regressions); `flutter analyze` clean; strict real Markdown/HTML export walk with reviewed 390/768/1440 captures and byte-identical preview/shared file, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/export_*.dart`, `lib/features/editor/{screens,widgets}`, `test/export_*_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/exporting.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(shares): ship isolated shared spaces.** The native Share sheet now creates Reader or Editor spaces in independently keyed target workspaces, re-encrypts referenced assets, bootstraps the complete authored graph, renews a single leader, opens the target, and revokes without deleting it. Durable creation/runner state resumes from encrypted `sync_state` after interruption; target databases stay independent and runners close on workspace/server/account changes. TS, GTK, and Flutter converters now accept reserved date-chain UUIDs.
  - Verification: full `flutter test` green (1,877 tests, including transport, lifecycle, reserved-ID, and Share-sheet regressions); `flutter analyze` clean; strict real create/open/revoke walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`; TS shared-space suite 22 tests and full GTK gate green.
  - Files: `lib/{data,domain,features}`, `test/`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sync): project complete authored shared spaces.** The native projection now reads ordered subtree content and node fields, property assignments/elements, inherited class definitions and bindings, collections, and referenced assets from the real derived store. Flutter now persists `node_asset` attachment metadata through apply, delete, clear, snapshot, and restore paths; missing roots or asset metadata fail before copying.
  - Verification: full `flutter test` green (1,869 tests, including 3 real-database projection regressions); `flutter analyze` clean.
  - Files: `lib/{data,domain}`, `test/{shared_space_projection_test.dart,relay_appliers_test.dart}`, `{AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sync): add the durable shared-space mirror runner.** The single-leader runner now persists mirror state, scope, cursors, queues, rejected inputs, and mode after every mutation. Bootstrap converts before independently keyed submission and is idempotent; live edits flow both directions without reflection, offline work reconnects, reader mode restores, rejected inputs retry, and subscriptions flush automatically. Opening and revocation UI remain open.
  - Verification: full `flutter test` green (1,866 tests, including 6 runner integration regressions); `flutter analyze` clean.
  - Files: `lib/domain/services/shared_space_runner.dart`, `test/shared_space_runner_test.dart`, `{AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sync): add the shared-space bootstrap planner.** Serializable projections now validate duplicate, outside, missing, and parent-order constraints before converting schemas, inheritance/bindings, collections, the ordered subtree and operations, with memberships last. The planner detaches the root, copies destination CAS metadata, replays from JSON, and maps historical input ids to converted snapshots. The durable runner and opening UI remain open.
  - Verification: full `flutter test` green (1,860 tests, including 3 bootstrap regressions); `flutter analyze` clean.
  - Files: `lib/domain/services/shared_space_bootstrap.dart`, `test/shared_space_bootstrap_test.dart`, `{AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sync): port shared-space mirror conversion.** The complete forward/reverse converter now carries JSON-durable state, stable private-reference placeholders, support definitions, copied CAS metadata, recursive QueryAST/whiteboards, property lifecycles, duplicate/reflection suppression, source-authoritative deletion, and textSplice/object.text.merge anchors. Rejected input allocates no id and leaves state untouched. Bootstrap, the durable runner, and opening UI remain open.
  - Verification: full `flutter test` green (1,857 tests, including 10 mirror conversion regressions); `flutter analyze` clean.
  - Files: `lib/domain/services/shared_space_mirror.dart`, `test/shared_space_mirror_test.dart`, `{AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(shares): add live public links.** The Share sheet now offers Snapshot and Live with shared lifecycle controls. Live publication reuses or registers X25519-wrapped subtree keys, installs their write capabilities, authors and flushes `workspace.capability.set`, seals deterministic live bundles, and sends one-time fragment-key URLs through native sharing. Existing keys are reused without another registration, and links retain history and revocation.
  - Verification: full `flutter test` green (1,847 tests, including the live publisher regression); `flutter analyze` clean; strict real live creation, native-share, bundle-decryption, and revocation walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data/repositories,domain/services,features/shares}`, `test/{live_share_publisher_test.dart,shares_bottom_sheet_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(shares): add confidential native publishing and recipient opening.** The editor Share sheet now seals static snapshots for recipient accounts with generated 130-bit passphrases, web-compatible scrypt/AES-256-GCM, and shared expiry/view policies. A deep-linked `/shares` inbox rejects wrong passwords and tampering before rendering inert native HTML; open attempts use the tap-time password through delayed fetches, and owners can revoke each sealed row. Requests carry ciphertext and KDF metadata only.
  - Verification: full `flutter test` green (1,846 tests, including 6 confidential-sharing regressions); `flutter analyze` clean; strict real password-free mint, direct artifact, wrong/right-password, and revocation walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/routing,data/repositories,domain/services,features/{home,shares}}`, `test/{confidential_share_test.dart,share_repository_test.dart,shares_bottom_sheet_test.dart,shares_screen_test.dart,cards_navigation_test.dart}`, `integration_test/visual_audit_test.dart`, `{pubspec.yaml,pubspec.lock,README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add ephemeral collaborator presence.** The native editor now publishes debounced block caret/selection frames over the existing authenticated WebSocket channel. Online peers appear as named inline chips and a compact app-bar count, with self-filtering, stale-peer expiry, and immediate blur/background/dispose cleanup. Presence stays memory-only and never enters the operation log, snapshots, derived database, or offline outbox.
  - Verification: full `flutter test` green (1,840 tests, including 7 presence regressions); `flutter analyze` clean; strict real peer/caret/removal/blur walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data/repositories,domain/services,features/editor}`, `test/{relay_ws_client_test.dart,realtime_lifecycle_test.dart,presence_indicator_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/{feature-status.md,features/outliner.md}`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(calendar): add the 14-day occurrence Agenda.** Journal now opens a native grouped agenda that expands RRULE occurrences and timed ranges on read, honors exdates/until and per-day completion metadata, sorts timed items before all-day titles, and opens the source event. No occurrence nodes are materialized.
  - Verification: full `flutter test` green (1,833 tests, including 2 agenda regressions); `flutter analyze` clean; strict real grouped occurrence, exclusion, completion-style, and event-open walk with reviewed phone capture, finishing with `stepFailed=false`.
  - Files: `lib/{domain/services,features/editor}`, `test/agenda_service_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/calendar.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(tasks): add scoped recurring occurrence moves.** Recurring task date gestures now offer Only this event / This and following events / All events. A one-day move creates a detached ordinary node without Repeat and excludes the original day; following splits into a continuation carrying the rule and future exdates, with the old series ending at the previous occurrence. Anchor cases and All move the series date directly. Undo restores metadata and permanently removes created copies.
  - Verification: full `flutter test` green (1,831 tests, including 7 occurrence regressions); `flutter analyze` clean; strict real detach/following/all gestures and journal-undo checks with reviewed phone capture, finishing with `stepFailed=false`.
  - Files: `lib/{domain/services,features/tasks}`, `test/occurrence_service_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/{tasks.md,calendar.md}`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(tasks): add scoped recurring occurrence deletion.** Day-context recurring deletion now asks Only this event / This and following events / All events. One-day exclusions write `exdates`, following truncates at the previous occurrence's `until`, and all moves the series to soft trash. Canonical `{nodeId}` Scheduled values now derive correctly for Today filters and reminders. Other task contexts retain whole-series deletion; every scope offers undo and reconciles occurrence reminders without materializing nodes.
  - Verification: full `flutter test` green (1,828 tests, including 4 occurrence regressions); `flutter analyze` clean; strict real Today swipe dialog covering all three scopes and undo with reviewed phone capture, finishing with `stepFailed=false`.
  - Files: `lib/{domain/services,features/tasks}`, `test/occurrence_service_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/{tasks.md,calendar.md}`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): import BibTeX and CSL-JSON bibliographies.** Native file import parses tolerant BibTeX with LaTeX decoding and CSL arrays or Zotero `items` envelopes. A dry-run sheet previews create/update/adopt actions, class repairs, and fills without writes. Apply reconciles by stored citekey or exact `@citekey` title adoption, writes entry-authoritative scalar and author values, replaces stale list tails, deduplicates same-file keys, and makes repeated imports no-ops.
  - Verification: full `flutter test` green (1,823 tests, including 3 parser and 3 reconciliation regressions); `flutter analyze` clean; strict real dry-run-zero-writes, BibTeX create, and CSL update walk with reviewed phone capture, finishing with `stepFailed=false`.
  - Files: `lib/{domain/services,features/sources}`, `test/{source_import_parser_test.dart,source_import_service_test.dart,source_bibliography_test.dart,sources_screen_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): export BibTeX and CSL-JSON bibliographies.** The filtered native library now shares one BibTeX or CSL-JSON document through a phone menu or wide app-bar action. The projection covers all 39 canonical type mappings, dual-track authors, editors, years, identifiers, publishers, and class-bound venue/volume/issue/page fields, with stable BibTeX ordering and escaping.
  - Verification: full `flutter test` green (1,817 tests, including 3 bibliography regressions); `flutter analyze` clean; 200%-text compact layout; strict real BibTeX and filtered one-source CSL-JSON exports with reviewed phone format-sheet capture, finishing with `stepFailed=false`.
  - Files: `lib/{domain/{models,services},features/sources}`, `test/{source_bibliography_test.dart,sources_screen_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

## 2026-12-20

- **feat(sources): resolve and attach PDF files.** Add source now offers native PDF selection with automatic multipart metadata resolution, selected-file review/removal, and sealed CAS upload before any source write. Create and Create-anyway emit the canonical `asset.attach` onto the new source; duplicate Update-existing stays metadata-only, and failed uploads create no half-source.
  - Verification: full `flutter test` green (1,814 tests, including 4 PDF regressions); `flutter analyze` clean; strict real PDF pick/resolve/sealed-upload/attach and complete Sources walk with reviewed phone capture, finishing with `stepFailed=false`.
  - Files: `lib/{domain/services,features/library/widgets}`, `test/{source_resolver_service_test.dart,add_source_sheet_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): accept every shared identifier.** Add source now uses the golden-vector DOI/ISBN/PMID/ADS/arXiv grammar and server-side PDF-link resolution, with the direct PDF URL retained on creation. DOI/ISBN/PMID duplicates normalize presentation differences before offering the existing-source actions; saved citekey patterns and all 39 canonical source-type mappings apply to resolved creates.
  - Verification: full `flutter test` green (1,810 tests, including 24 shared input vectors and 5 resolver regressions); `flutter analyze` clean; strict real ISBN/arXiv create, saved-citekey, normalized duplicate-open, and Sources walk with reviewed phone captures, finishing with `stepFailed=false`.
  - Files: `lib/{data/repositories,domain/services,features/library/widgets}`, `test/{source_input_test.dart,source_resolver_service_test.dart,add_source_sheet_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): add detail editing and settings.** Source rows now open a type-aware detail sheet with title and typed-property editing, DOI/PMID Notees-wins metadata refresh, and confirmed trash. Sources settings add live citekey-pattern preview, resolver and reading-tracker toggles, and all 39 type switches. Reading completion, resume, and abandon reasons share the canonical first/last/abandon date semantics.
  - Verification: full `flutter test` green (1,782 tests, including 4 detail/settings tests); `flutter analyze` clean; strict real title/fetch/settings/reading walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/constants,domain/{models,services},features/{sources,settings}}`, `test/source_detail_settings_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): add Literature Matrix and comparison nodes.** Sources now deep-links picked matrix rows, compares live bound/authored fields with shared display values, and exports RFC-4180 CSV through native sharing. New comparison enables the complete Research vocabulary (classes, 15 schemas, bindings, and both templates) in one convergent undo batch, then opens a classed comparison with ordered live source embeds. Editor autosave now preserves unchanged structural tokens instead of flattening them to text.
  - Verification: full `flutter test` green (1,778 tests, including 2 matrix and 3 Research tests); `flutter analyze` clean; strict real matrix/CSV/Research-enable/comparison walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/{source_matrix,workflow,display_template}.dart`, `lib/features/sources/`, `lib/core/routing/router.dart`, `test/{source_matrix_test.dart,research_workflow_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): add duplicate merging.** Duplicates mode now clusters shared DOI/ISBN/citekeys and fuzzy title/year/author matches over the filtered library. A target picker and dry-run summary preview every merge leg; stale previews refuse before writes. Children, classes/tags, properties, content links, aliases, property references, collections, and wire fields consolidate before the discarded source trashes, with one undo batch per source.
  - Verification: full `flutter test` green (1,773 tests, including 6 duplicate tests); `flutter analyze` clean; strict real duplicate cluster/preview/merge/trash/undo walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/domain/services/{source_duplicates,node_merge,sync_v2_service}.dart`, `lib/features/sources/`, `test/source_duplicates_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(sources): add the Sources library hub.** The deep-linked `/sources` surface now reads the extends-aware family with live type facets/counts, title/author/citekey search, linkable type/sort state, responsive cards and sortable desktop columns, dual-track authors, derived citekeys, year/venue projection, attachment counts, and hidden-type enablement. DOI creation now declares missing offline source classes and inheritance before metadata writes and re-enables archived resolved types.
  - Verification: full `flutter test` green (1,767 tests, including 5 Sources tests); `flutter analyze` clean; strict real deep-link/filter/search/open/hidden-type walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core,data/repositories,domain/{models,services},features/{sources,home,library}}`, `test/{sources_screen_test.dart,cards_navigation_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/sources.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(contacts): add dry-run vCard import.** Contacts now imports vCard 3.x/4.0 with folded parameters, quoted-printable values, and reported losses. A native preview lists creates, fills, conflicts, duplicates, vanished cards, and malformed input before one undo batch. UID/fingerprint and native-UUID reconciliation make repeat imports idempotent, while source-wins explicitly replaces displayed conflicts.
  - Verification: full `flutter test` green (1,762 tests, including 5 planner and 2 preview tests); `flutter analyze` clean; strict real create/no-op/source-wins/vanished walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data/repositories,domain/services,features/contacts}`, `test/{vcard_import_test.dart,vcard_import_sheet_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/contacts.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(contacts): add the Contacts hub and vCard export.** Agent, person, and organization classes and contact schemas now seed locally. A deep-linked native hub adds kind badges, name/channel search, kind filters, native creation, and stable email/phone editing with preserved metadata. Filtered exports produce vCard 4.0 with organization relations, qualifiers, stable UIDs, CRLF, and UTF-8-safe folding.
  - Verification: full `flutter test` green (1,755 tests, including 4 contact tests); `flutter analyze` clean; strict real person/organization creation, employment link, mobile channel edit, and filtered export with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/constants,core/routing,data/repositories,domain/{models,services},features/{contacts,home,library}}`, `test/{contacts_screen_test.dart,cards_navigation_test.dart,seed_parity_test.dart,local_mode_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/contacts.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(assets): add the native Assets hub.** A deep-linked responsive gallery/list now browses asset nodes with search, type filters, sorting, local previews, arbitrary multi-file uploads, native file sharing, and offline queue links. Standalone uploads create their asset node before sealed attachment. Trash and Undo now use soft `object.delete` and `object.restore`, fixing permanent deletion and the retired restore intent for assets and existing task actions.
  - Verification: full `flutter test` green (1,751 tests, including 5 asset-hub tests); `flutter analyze` clean; strict real image/audio/document upload, filter/layout, production share payload, and soft-delete/restore walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/routing,data/repositories,domain/services,features/{assets,home,library}}`, `test/{assets_screen_test.dart,pending_asset_test.dart,property_lifecycle_test.dart}`, `integration_test/visual_audit_test.dart`, `{pubspec.yaml,pubspec.lock,README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/assets.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(tasks): add RR5 recurring tasks and events.** The seeded Repeat property now has a native every-N daily/weekly/monthly/yearly editor with weekday/month-day and end controls, strict canonical RRULE reads/writes, live summaries, and a driving-date guard. Occurrence expansion honors COUNT, UNTIL, and exdates; rule edits preserve completion and exception metadata, carrier text resolves through its target node, and task reminders schedule upcoming occurrences without materializing nodes.
  - Verification: full `flutter test` green (1,744 tests, including 9 RR5 domain tests); `flutter analyze` clean; strict real weekly bounded-rule edit, metadata-preservation, and clear walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/constants,data/repositories,domain/services,features/editor,shared/widgets}`, `test/{recurrence_rr5_test.dart,property_value_cell_wire_test.dart,property_lifecycle_test.dart,review_session_test.dart,seed_parity_test.dart,local_mode_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/{tasks.md,properties.md}`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(collections): add board column chrome and WIP limits.** Column actions now move select options left/right through the synced schema editor and set per-surface WIP limits. Count/limit badges warn on excess without blocking moves, and the limit editor clears cleanly after the dialog closes.
  - Verification: full `flutter test` green (1,731 tests, including 13 ranked-board tests); `flutter analyze` clean; strict real 2/1 warning, non-blocking move, and select-column reorder with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{features/search,shared}`, `test/node_kanban_view_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/views.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(collections): add ranked boards and batched card moves.** Kanban now supports device-local Ranked order through an ordinary Board rank schema, deterministic rank/created/UUID ordering, midpoint and full-column rebalancing, drag and Alt-arrow moves, multi-select merges, None clearing, and one-entry undo. Effective/default select membership and persistent collapsed columns complete the flow.
  - Verification: full `flutter test` green (1,729 tests, including 11 ranked-board tests); `flutter analyze` clean; strict real expense move to Doing with status/rank/one-entry-history assertions and reviewed 390/768/1440 before/after captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,domain,features/search,shared}`, `test/{board_rank_test.dart,node_kanban_view_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/views.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(collections): add generic grouping.** Search's list/card/table collections now group by structural and carried non-text property axes with a searchable native picker. Date axes support year/month/week/day zoom, including ISO weeks. Groups follow select option, numeric, chronological, or referenced-title order, support multi-membership and no-value buckets, and render as sorted collapsible sections with counts.
  - Verification: full `flutter test` green (1,718 tests, including 7 collection-group tests); `flutter analyze` clean; strict real Class-grouping walk with grouped list/cards/table assertions and reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{domain/services,shared}`, `test/collection_group_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/views.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(collections): add multi-level sorting.** Search's shared list/card/table/calendar dispatcher now offers a native sort sheet with ordered levels, direction toggles, priority editing, removal/reset, and searchable structural/property fields. Comparisons use schema option order, typed values, referenced titles, natural case-folding, empty-last semantics, and stable ties; rows preserve node identity during reorders.
  - Verification: full `flutter test` green (1,711 tests, including 6 collection-sort tests); `flutter analyze` clean; strict real Search sort walk with level editing and order assertions plus reviewed 390/768/1440 sheet/result captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,domain/services,features/search,shared}`, `test/{collection_sort_test.dart,search_screen_local_test.dart,search_query_language_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/views.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add native table grid editing.** The Table command now scaffolds one row of 1–20 ordinary cell nodes through local-first operations, replacing Markdown-table text insertion. A responsive native grid reuses block identity, autosave, rich content, and keyboard handling, with blank ragged-row slots, full-width blank-cell focus targets, horizontal narrow-screen scrolling, and confirmed row/column structure controls.
  - Verification: full `flutter test` green (1,705 tests, including 12 table-grid tests); `flutter analyze` clean; strict real create/edit/add/delete walk with derived-tree assertions and reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,domain/services,features/editor}`, `test/{table_grid_test.dart,table_grid_editor_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/tables.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add template creation and slash instantiation.** Library's New page now offers From template with variables and immediate navigation. The editor's Template command creates a fresh instance and inserts its mention at the caret. Both share the class-page picker, variable handling, ordered clone engine, and generated-from provenance.
  - Verification: full `flutter test` green (1,693 tests, including 8 focused template tests); `flutter analyze` clean; strict real Library creation and caret-link walk with provenance/source restoration plus reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,domain/services,features/editor,features/library,shared/widgets}`, `test/template_service_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/templates.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add class template binding and application.** Class pages now bind/open/unbind templates and apply them to existing nodes with static and local dynamic variables. The clone engine preserves target content, copies authored metadata and ordered subtrees with fresh identities, strips the template marker, re-keys whiteboard cards, and writes generated-from provenance. An idempotent family ensure supports fresh offline workspaces.
  - Verification: full `flutter test` green (1,692 tests, including 7 focused template tests); `flutter analyze` clean; strict real bind/apply/unbind walk with cloned-content and provenance assertions plus reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/constants,data,domain/services,features/editor}`, `test/{template_service_test.dart,template_widgets_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/templates.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add the Extended by class tree.** Class pages now nest direct extenders beneath their own parents with alphabetical siblings, collapsible branches, and read-only class navigation. The section hides when empty, retains archived identities and diamond branches, and guards against malformed cycles.
  - Verification: full `flutter test` green (1,685 tests, including 13 focused hierarchy/binding tests); `flutter analyze` clean; strict real three-level hierarchy and grandchild-navigation walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,features/editor}`, `test/{class_extender_test.dart,extended_by_section_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/classes.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add class binding management.** Class pages now bind scope-eligible schemas or create-and-bind new ones, with direct active/pinned/node-row preview controls, shared schema settings, and confirmed user-schema removal. Inherited rows identify the nearest supplying ancestor without binding toggles. Both groups derive pinned-first alphabetical order; phones use a shelve-safe options sheet and wider layouts expose inline actions.
  - Verification: full `flutter test` green (1,680 tests, including 21 focused binding/property tests); `flutter analyze` clean; strict real bind/toggle/inheritance/removal walk with reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,features/editor}`, `test/{class_binding_definitions_test.dart,class_bindings_section_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/classes.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add class inheritance controls and full-width desktop routes.** The class editor now replaces the full parent set through `class.setExtends`, with navigable parent pills, a searchable class picker, scroll-safe actions, and read-only seeded system mappings. Cycle and system-lock enforcement remain applier-side. Desktop routes now fill the window instead of leaving black margins, while tablet columns stay constrained.
  - Verification: full `flutter test` green (1,672 tests, including 28 focused inheritance/layout tests); `flutter analyze` clean; strict real parent-edit walk with stored-id assertion and reviewed full-width 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{core/routing,data/repositories,features/editor,shared/widgets/wide_constrained.dart}`, `test/{property_lifecycle_test.dart,add_property_row_test.dart,wide_constrained_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/classes.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add gated property type conversion.** Property actions now convert value-free schemas through a fresh id, preserving compatible options, scope, defaults, render metadata, and class-binding flags before deleting the old schema. Authored usage anywhere blocks conversion with guidance to create and migrate manually; incompatible defaults are dropped.
  - Verification: full `flutter test` green (1,668 tests, including 20 focused conversion tests); `flutter analyze` clean; strict real blocked/successful conversion walk with fresh-id, binding, and zero-copy assertions plus reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,features/editor}`, `test/{property_lifecycle_test.dart,add_property_row_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add typed property schema defaults.** Property creation and settings now edit schema-global text, finite-number, boolean, and select defaults with explicit clearing. Select defaults use a native option sheet with large tap targets. Bound nodes derive defaults without materialized property writes, authored values shadow them, and emptying restores the derived value.
  - Verification: full `flutter test` green (1,664 tests, including 16 focused defaults tests); `flutter analyze` clean; strict real select-default walk proving derived reads with no materialized value and reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data,features/editor}`, `test/{property_lifecycle_test.dart,add_property_row_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add property scope and target-class controls.** Property settings now scopes eligibility to a required non-empty class set and its extends-ancestors, restores global access with null, and constrains object/asset/datetime targets through class multi-pickers. Scope narrowing changes future eligibility without deleting authored values.
  - Verification: full `flutter test` green (1,660 tests, including 12 focused scope/settings tests); `flutter analyze` clean; strict real scope-class walk with long-roster selection and reviewed 390/768/1440 captures, finishing with `stepFailed=false`.
  - Files: `lib/{data/repositories,features/editor}`, `test/{property_lifecycle_test.dart,add_property_row_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add property schema settings.** Custom property rows now rename schemas and edit select/multi-select options through `propertySchema.update`, preserving option ids and rejecting duplicate names. Retired option ids render as disabled unavailable values instead of crashing the dropdown. Type conversion, target scopes/defaults, icons, and option styling remain separate work.
  - Verification: full `flutter test` green (1,659 tests, including 3 settings regressions); `flutter analyze` clean; strict real rename/add-option/select walk with scrollable actions and reviewed 390/768/1440 captures, with no layout exceptions.
  - Files: `lib/{data/repositories,features/editor}`, `test/{property_lifecycle_test.dart,add_property_row_test.dart,property_value_cell_wire_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add offline per-property value history.** Property actions now open a lazy native sheet over the current workspace's operation archive. Newest-first set/unset/empty/assign/unassign rows carry timestamps, JSON value previews, nonzero slots, and short actor ids; local writes remain readable offline, with explicit empty/error states and retry.
  - Verification: full `flutter test` green (1,656 tests, including 2 property-history regressions); `flutter analyze` clean; strict real history-sheet walk with exact UUID preview and reviewed 390/768/1440 captures.
  - Files: `lib/{domain/services,features/editor}`, `test/property_history_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): create and assign property schemas natively.** Unknown Add property searches open a typed-name creation sheet covering all nine wire types, legal cardinality, option add/remove, and datetime precision/qualifiers. New schemas default to global scope, reject duplicate names case-insensitively, and assign immediately to the open node. Target-class filters, local scopes, defaults, icons, option styling/order, and schema editing remain separate work.
  - Verification: full `flutter test` green (1,654 tests, including 4 picker/creation and 4 SQLite lifecycle regressions); `flutter analyze` clean; strict real create/assign/value/remove walk with reviewed 390/768/1440 captures.
  - Files: `lib/{data/repositories,features/editor}`, `test/{add_property_row_test.dart,property_lifecycle_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): write canonical values from typed property cells.** Object and datetime editors now emit `{nodeId}` references, select emits option UUID strings, and multi-select edits the complete UUID array. The cells recognize current wire types alongside legacy aliases, resolve canonical refs to readable names, and render/write datetime range slots. Wire `{id, label}` options now decode their labels correctly.
  - Verification: full `flutter test` green (1,650 tests, including 6 typed-cell/wire and 4 lifecycle/picker regressions); `flutter analyze` clean; strict real object/select/multi-select walk with SQLite value assertions and 390/768/1440 captures.
  - Files: `lib/{data/repositories,features/editor}`, `test/{property_value_cell_wire_test.dart,property_lifecycle_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add the native property assignment lifecycle.** Page properties now read assigned, bound-empty, default, and authored rows through the normative effective projection. A searchable scope-filtered picker assigns global schemas and realizes class-bound virtual rows with from-class context. Row actions empty values while preserving the declaration or remove every authored value before unassigning; class-bound and read-only removal stays disabled. Both positional and UUID element addressing are preserved.
  - Verification: full `flutter test` green (1,644 tests, including 4 focused lifecycle/picker regressions); `flutter analyze` clean; strict real-app assign/edit/empty/remove walk green with 390/768/1440 captures.
  - Files: `lib/{data,domain,features/editor}`, `test/{property_lifecycle_test.dart,add_property_row_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,CHANGELOG.md,docs/feature-parity.md}`, `docs/features/properties.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add session undo/redo with live history.** A bounded operation-inverse journal coalesces typing and restores content, structure, class/tag membership, and property values through ordinary outbox writes. Replay recomputes text splices, fresh-create redo restores soft-trashed nodes, and permanent deletes stay excluded. App-bar availability, text-safe keyboard chords, and a live history sheet with node jumps are included.
  - Verification: full `flutter test` green (1,640 tests, including 6 focused inverse/journal regressions); `flutter analyze` clean; strict real-app editor walk green with app-bar/keyboard undo-redo, History node navigation, and 390/768/1440 captures.
  - Files: `lib/{data,domain,features/editor}`, `test/undo_journal_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/undo.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add a lazy interactive local graph.** Page context now resolves the open node's alias terminal and breadth-first searches one to three levels over mention, property, tag, and structural-parent edges. The disclosure performs no topology read while collapsed, reloads depth changes and store notifications only while expanded, and renders the deterministic interactive canvas with node opening plus isolated/error states.
  - Verification: 5 focused BFS/alias/lazy-refresh/resize regressions green; `flutter analyze` clean; full `flutter test` 1,634 green; real isolated and connected graph captures at 390/768/1440.
  - Files: `lib/{data/repositories/graph_repository.dart,features/editor,features/graph/widgets/graph_canvas.dart}`, `test/local_graph_section_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/pages.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add heading navigation and node-scoped activity.** A native Table of content derives only explicit heading tokens, preserves child order and one-level heading ancestry, reveals collapsed ancestors, and scrolls the selected block into view. Activity shows the node's own Created stamp and conditionally its later Edited stamp. Heading tokens now round-trip through the editor's Markdown representation with their text and inline marks intact.
  - Verification: 9 focused TOC/activity/heading regressions green; `flutter analyze` clean; full `flutter test` 1,629 green; strict real TOC-jump and Activity compositor walk.
  - Files: `lib/{core/utils/ast_builder.dart,data,features/editor}`, `test/page_context_sections_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/pages.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add native comment threads and offline version-history restore.** Comments now render in a dedicated disclosure section with direct-child threads, nested replies and non-comment children, composers, open-node actions, and confirmed deletion; comment-classed nodes no longer leak into the block body. Version history reads the current workspace's local operation archive only after expansion, summarizes edits and relations, previews content snapshots, and restores them through ordinary local-first updates after saving pending drafts. Both surfaces work offline.
  - Verification: 11 focused SQLite/widget regressions green; `flutter analyze` clean; full `flutter test` 1,620 green; real comments/history compositor captures at 390/768/1440.
  - Files: `lib/{data/repositories/node_repository.dart,domain/models/node_history_entry.dart,domain/services/sync_v2_service.dart,features/editor}`, `test/{comments_section_test.dart,version_history_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/pages.md`, `.audits/2026-12-19-flutter-full-parity/`.

- **feat(editor): add prose and condensed reading modes with persistent stretch state.** The page app bar now switches among outline, flattened prose with live editing, and one-line condensed excerpts. A dedicated 48dp ellipsis stretches/re-condenses in place with a filled active state; text keeps normal full editing, collapse retains an explicit chevron, and per-page view/stretch state persists locally without entering the operation log.
  - Verification: 16 focused embed/editor tests green including prose, excerpt stretch, and collapsed expansion; `flutter analyze` clean; full `flutter test` 1,609 green; real prose/condensed/stretched compositor captures.
  - Files: `lib/features/editor/{screens/node_editor_screen.dart,widgets/block_tree_editor.dart}`, `test/editor_block_tree_regression_test.dart`, `integration_test/visual_audit_test.dart`, `{README.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/outliner.md`, `.audits/2026-12-19-flutter-full-parity/`.

## 2026-12-20

- **feat(editor): render live embed subtrees and bounded identity cards.** Lone embed blocks now mount a read-only recursive projection from the derived store instead of a placeholder. Small and wide cards resolve target identity (plus the wide excerpt) without transcluding, open on tap, and work offline. Ancestry is checked before loading so cycles cannot trigger background failures; missing targets render an unavailable notice.
  - Verification: 16 focused embed/editor tests green; `flutter analyze` clean; full `flutter test` 1,606 green.
  - Files: `lib/features/editor/widgets/{embed_ref_view.dart,block_tree_editor.dart}`, `test/embed_ref_view_test.dart`, `{README.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/links.md`, `.audits/2026-12-19-flutter-full-parity/audit.md`.

## 2026-12-20

- **feat(titles): resolve class displayTemplate and derived citekeys across reference chrome.** One repository-backed resolver covers dual display-name/system-wire-key placeholders, effective properties, select options, multi values, node/date refs, and deterministic derived-citekey collisions. List, card, table, search, picker, and breadcrumb titles consume it through one async widget with immediate content-title fallback; offline rows and the node's own editable title stay unchanged.
  - Verification: 4 in-memory resolver acceptances + 2 title widget states + 6 offline/search regressions green; `flutter analyze` clean; post-rebase full `flutter test` 1,603 green.
  - Files: `lib/{domain/services/display_template.dart,shared/widgets/templated_node_title.dart,shared/views,shared/widgets/node_picker.dart,features/search,features/editor,data}`, `test/{display_template_test.dart,templated_node_title_test.dart}`, `{README.md,AGENTS.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/sources.md`.

## 2026-12-19

- **feat(capture): add Android overlay capture and a Quick capture home-screen widget.** An explicit opt-in opens Android's overlay-permission flow and starts a draggable 56dp foreground bubble that opens Quick note over any app. Launch restores the enabled overlay, disabling stops it, unsupported platforms retain the in-app bubble, and live recording keeps its separate status face. The new 1×1 home-screen widget joins Tasks, Favorites, and Inbox with the same `notees://shortcut/note` capture deep link and Notees widget palette.
  - Verification: 3 bubble channel regressions green; `flutter analyze` clean; Android debug APK builds green; Android 15 emulator run 51691462802 verified exact overlay text capture into Inbox and launcher bindings for Quick capture, Inbox, today's tasks, and Favorites.
  - Files: `android/app/src/main/`, `lib/{app.dart,native/bubble_service.dart,features/capture,features/settings}`, `test/bubble_service_test.dart`, `CHANGELOG.md`.

## 2026-12-19

- **fix(shell,library): separate create actions and center raw detail routes.** The global Capture FAB now appears only on Home and Journal, leaving Tasks' Create task and Library's New page actions unobscured. Raw Navigator pages/classes routes share the router's 600px wide constraint instead of hugging the left edge at desktop widths. The strict compositor walk fails on any incomplete step and proves the real New task sheet, Cards, Graph, quick capture, and public-share surfaces.
  - Verification: 18 navigation tests + 4 wide-layout tests green; `flutter analyze` clean; full strict visual walk `stepFailed=false` at 390/768/1440, with valid task, Cards, Graph, quick-capture, and share-sheet captures.
  - Files: `lib/features/{home,library}/`, `lib/core/routing/router.dart`, `test/{cards_navigation_test.dart,wide_constrained_test.dart}`, `integration_test/visual_audit_test.dart`, `.audits/2026-12-19-flutter-full-parity/`, `CHANGELOG.md`.

## 2026-12-19

- **feat(sharing): publish client-sealed static public snapshots.** The editor flushes pending edits and renders a self-contained HTML subtree with rich text and out-of-subtree redaction. A fresh AES-256-GCM key seals the versioned, AAD-authenticated web-viewer artifact; only ciphertext and a token digest reach the server. Expiry/view caps, native sharing, full-link copy at mint time, digest-only history, and confirmed revocation ride the unified sharing API. Retired plaintext share endpoints are removed.
  - Verification: 5 focused publisher/API/widget tests (8 including the share-intake regressions) green; `flutter analyze` clean; real share-sheet compositor capture and corrected full visual walk recorded in the completion note; Android debug build green.
  - Files: `lib/domain/services/{share_publisher.dart,sync_v2_service.dart}`, `lib/data/repositories/share_repository.dart`, `lib/features/{editor/screens/node_editor_screen.dart,shares/widgets/shares_bottom_sheet.dart}`, `test/{share_publisher_test.dart,share_repository_test.dart,shares_bottom_sheet_test.dart}`, `integration_test/visual_audit_test.dart`, `{README.md,AGENTS.md,docs/feature-parity.md,CHANGELOG.md}`, `docs/features/sharing.md`, `.audits/2026-12-19-flutter-full-parity/`.

## 2026-12-19

- **fix(capture): make Android share intake reliable and multi-image.** Empty cold-start pending-share answers no longer open a blank capture; incoming text/photos remain pending until an authenticated listener presents them, with one sheet at a time. `ACTION_SEND_MULTIPLE` preserves every image, and Inbox/journal/page capture attaches the full selection instead of only the first photo. Pending deep links are consumed once. The visual-audit harness now asserts the real task sheet and cleans up pushed routes instead of cascading stale captures.
  - Verification: new intent-receiver regressions cover empty native answers, pre-authentication custody, legacy single-image payloads, and multi-image retention; `flutter analyze` clean; 3 focused intent regressions green; Android debug APK build green.
  - Files: `lib/{app.dart,native/intent_receiver.dart,features/capture/widgets/quick_capture_sheet.dart}`, `android/app/src/main/{AndroidManifest.xml,kotlin/com/notees/notees/MainActivity.kt}`, `test/intent_receiver_test.dart`, `integration_test/visual_audit_test.dart`, `README.md`, `CHANGELOG.md`.

## 2026-12-19

- **feat(editor): block joins, structural multi-line paste, and one-tap focus.** Backspace/Delete joins at collapsed caret boundaries merge adjacent blocks and preserve children on the survivor. Multi-line paste replaces the selection with its first line and creates real sibling blocks for the rest. Read-only content now focuses its editor on the first tap. Live paste/join/save/readback leaves exactly the merged block.
  - Verification: `flutter analyze` clean; full `flutter test` 1,584 green; focused keyboard and child-preservation tests plus compositor store readback.
  - Files: `lib/features/editor/`, `test/editor_block_tree_regression_test.dart`, `integration_test/visual_audit_test.dart`, `docs/feature-parity.md`, `CHANGELOG.md`.

## 2026-12-19

- **feat(editor,theme): live query previews, shared class-pill management, and reliable light-mode chrome.** Structured and raw query drafts preview locally without losing scope/sort/aggregation; Revert and dismissal restore stored results, invalid JSON renders explicitly, and only Apply writes. Page/block class pills share complete membership actions, inline-link deduplication/dissolution, overflow management, and journal locks. Editor snapshots preserve class/tag relations and wire fields. One resolved theme drives both app layers with readable icon foregrounds; block add-class chrome stays hidden until focus, and the query header adapts to phones.
  - Verification: `flutter analyze` clean; full `flutter test` 1,580 green; strict editor walk with live preview/revert, class overflow, 390/768 captures, and a light-theme assertion.
  - Files: `lib/{app.dart,core,features}/`, `test/`, `integration_test/visual_audit_test.dart`, `docs/feature-parity.md`, `CHANGELOG.md`.

## 2026-12-19

- **feat(editor): reliable local-first saves, durable structure, and a focused accessible editor.** The save service diffs the previous tree, emitting only changed content, creates, deletes, and structural moves with `beforeId`/`afterId` anchors (including first-position moves); unchanged trees emit nothing and unchanged sibling order skips reorder analysis. Same-parent drag order and nested duplication persist, collapse no longer marks the document dirty, and revision tracking keeps edits made during an in-flight save dirty for the next pass. Back, editor navigation, refresh, and app backgrounding flush pending edits locally; Back intercepts the route until the save and a confirming frame complete, closing the same-frame draft-loss race. The phone header drops the zero-count alias chip and wraps journal titles; the focused toolbar keeps eight primary actions with the full sheet behind More. Formatting caret/selection and bullet toggles are repaired, images insert positioned asset blocks through the offline queue, audio shares the recorder, and template/property aliases that opened an ordinary node picker retire. Secondary property reads move behind the first paint. Ghost/collapse/task/property controls gain 48dp targets and accessible labels; unfocused block text follows the active color scheme; shell/task/recording FABs opt out of Hero transitions.
  - Verification: `flutter analyze` clean; 53 focused editor/recording tests; strict editor-only live walk proves immediate-Back content and drag order through derived-store readback and reopen, with settled 390/768/1440, light, selection, and 200%-text captures. Full `flutter test`: 1,555 green.
  - Files: `lib/domain/{models,services}/`, `lib/features/{editor,record,home,tasks,capture}/`, `test/`, `integration_test/visual_audit_test.dart`, `README.md`, `docs/features/outliner.md`, `CHANGELOG.md`.

## 2026-12-19

- **feat(editor,navigation): open-node shelve, hosted query tabs, class reorder, list styles, and Enter splitting.** The web right-rail peek becomes a persistent bottom shelve with recency, active state, close/close others/close all, stale pruning, and per-workspace device-local state. Query nodes gain hosted custom tabs with full lifecycle, outline/table switching, Markdown export, in-flight deduplication, and honest offline reads. Class pills persist drag order through `class.reorder` with rollback; blocks gain numbered/alphabetical/Roman list styles and Enter splitting with Shift+Enter hard breaks and Tab indentation. Isolated provider-free harnesses and serverless local workspaces are supported.
  - Verification: `flutter analyze` clean; 39 focused editor/navigation tests plus compatibility pins; strict live walk with query results and a two-node shelve at 390/768; full `flutter test` 1,569 green.
  - Files: `lib/{app.dart,data,features}/`, `test/`, `integration_test/visual_audit_test.dart`, `{AGENTS.md,README.md,docs/}`, `docs/features/outliner.md`, `.audits/2026-12-19-flutter-parity/`, `CHANGELOG.md`.

## 2026-12-18

- **docs(lockstep): clear the retired `customLabel` mention and GTK asset-UI entries.** Both slices are already converged: `MentionToken` / `AstBuilder.nodeLink` / `plainTextExcerpt` / `AstRichText` render and round-trip `customLabel` (tolerating legacy `text`/`displayText` on read, never re-emitting them), and GTK now wires its E2EE asset channel into its page UI (`clients/gtk` attach + `asset_ref` preview/download). `content_lockstep_test.dart` + `content_tokens_test.dart` 59 green; `docs/lockstep-debt.md` carries no open entries.

- **feat(sync,data): verifiedSeq snapshot-upload gate + client verified-rebuild self-heal — DB schema v49 (`@notees/sync` parity).** `sync_watermark` gains durable `verified_seq` and `rebuild_pending` columns (`_migrateV49`). Catch-up pages, legacy-archive imports, and contiguous WS frames advance `verified_seq` only as an extension of an already-verified base; a snapshot restore pins it at 0 (upstream trust). `_maybeAutoUploadSnapshot` refuses to re-upload restored bytes; when the server checkpoint trails the cursor by more than `snapshotSelfHealBehindOps` (default 10,000), `runVerifiedRebuild` wipes the projection while preserving the outbox, replays from seq 0 with `ignoreSnapshot: true`, re-pushes pending ops, and publishes a fresh sealed checkpoint. A pruned relay log (`LatestSnapshotResponse.isServerLogComplete` false) never triggers a destructive wipe — it reports `PrunedRebuildSkippedException` once per session via `onDiagnostic`, and a manual `rebuildFromServer()` throws it.
  - Verification: new `test/sync_v2_verified_rebuild_test.dart` (restore gates upload; self-heal refreshes the checkpoint with the tail; pruned log refuses without wiping); `app_database_desktop_test.dart` pins DB v49; `flutter analyze` clean; sync suites green.
  - Files: `lib/data/local/app_database.dart`, `lib/data/repositories/sync_watermark_repository.dart`, `lib/domain/services/sync_v2_service.dart`, `test/{sync_v2_verified_rebuild_test.dart,app_database_desktop_test.dart}`, `CHANGELOG.md`.

- **fix(data,sync): the date-chain journal role is platform-fixed at birth and at the projection boundary — DB schema v48 normalizes legacy embedded chain rows (lockstep with TS store v42 and GTK store v34).** `_applyCreate` computes `effectiveEmbedded = parseDateNodeId(objectId) != null ? false : …` ahead of content-asserted class links, text-only flattening, the parent-chrome check, `isPage`, and the `node_cache` write — an omitted `isEmbedded` under a parent or an explicit `isEmbedded: true` claim now births every year/month/day node standalone. `AppDatabase` v48 re-derives `is_embedded = 0, is_page = 1` for every row in the reserved date namespace (`00000000-0000-0000-00{aa,bb,dd}-…`), healing pre-guard corrupted rows without moving HLC/actor stamps; ordinary embedded blocks are untouched.
  - Verification: new `relay_appliers_test.dart` pins (born standalone for omitted and explicit-demote payloads; v48 repair heals corrupted month/day rows and flips `is_page` while ordinary blocks keep `is_embedded = 1`); `app_database_desktop_test.dart` pins DB v48; `flutter analyze` clean; `relay_appliers_test.dart` + `app_database_desktop_test.dart` + `fixture_replay_test.dart` 121 green.
  - Files: `lib/domain/services/relay_appliers.dart`, `lib/data/local/app_database.dart`, `test/{relay_appliers_test.dart,app_database_desktop_test.dart}`, `CHANGELOG.md`.

## 2026-12-17

- **fix(sync): accept `latestSeq` on `LatestSnapshotResponse` and fail loud on a rewound relay head (lockstep with TS and GTK).** Mirrors `@notees/sync`'s `SnapshotMeta.latestSeq` (nullable — an older relay omitting it never triggers a false rewind); `SyncV2Service._pullGeneration` throws `SyncV2Exception` when a reported `latestSeq < cursorSeq` with an unchanged `restoreEpoch` rather than silently reporting synced against a rewound log.
  - Verification: `flutter analyze` clean; `flutter test test/sync_v2_legacy_import_test.dart test/relay_models_test.dart` green (including the rewound-head regression).
  - Files: `lib/domain/models/relay/relay_requests.dart`, `lib/domain/services/sync_v2_service.dart`, `test/sync_v2_legacy_import_test.dart`, `CHANGELOG.md`.

## 2026-12-16

- **feat(crypto,api,sync): automatic pre-v4 legacy archive import + v4 re-checkpoint (lockstep with TS and GTK).** `lib/domain/models/relay/payload_crypto.dart` adds `LegacyEnvelopeInput` + `decryptLegacyEnvelope` (legacy `<id>.<workspaceId>` AAD) and `KeyringCrypto.decryptLegacyEnvelope`. `LatestSnapshotResponse` accepts optional `legacyEnvelopeCount` / `legacyMaxSeq` (default 0); `LegacyCatchUpEntry` / `LegacyCatchUpResponse` + `RelayClient.catchUpLegacy` call `POST /api/relay/v2/legacy-catch-up`. `SyncV2Service._pullGeneration` pages and decrypts the archive from `cursorSeq` up to `legacyMaxSeq` before v4 catch-up, sharing `_applyOpenedEnvelopes` (dedupe, appliers, HLC, key-rotation hook), persists the cursor per page, and publishes the v4 checkpoint via `_maybeAutoUploadSnapshot` — no old-device-first step. `legacyEnvelopeV3` vector pinned; `test/sync_v2_legacy_import_test.dart` covers multi-page import + checkpoint + second-device restore, cursor-covered skip, and keyring vector replay.
  - Verification: `flutter analyze` clean (no issues); full `flutter test` 1538 passed.
  - Files: `lib/domain/models/relay/{payload_crypto.dart,relay_requests.dart}`, `lib/domain/services/{keyring_crypto.dart,sync_v2_service.dart}`, `lib/data/repositories/relay_client.dart`, `test/{payload_crypto_test.dart,sync_v2_legacy_import_test.dart}`, `CHANGELOG.md`.

## 2026-12-15

- **feat(protocol,data,sync): `object.text.merge` + `object.update.textSplice` RGA sequence CRDT lockstep (DB schema v46 → v47).** `lib/domain/services/text_crdt.dart` ports the TS RGA 1:1 (Unicode code points with marks + atomic rich tokens, O(N log N) descending-id sibling-bucket ordering, in-place tombstones, author-observed `textSplice` + `baseAst`/`baseAnchors` splices under `SPLICE_LAMPORT_BASE` so LWW `object.update` and concurrent merges commute without text duplication). `OperationPayloads` registers `'object.text.merge'` + `textSplice` validation; `AppDatabase` v47 adds incremental `node_text_crdt` + `node_text_crdt_state` tables (`NodeCacheRepository.applyTextMergeToStore`/`spliceTextUpdateToStore` touch only changed rows; materialization reads live rows + referenced ancestors); `relay_appliers.dart` and `SyncV2Service` author/apply `textSplice`, refuse class rows fail-loud, leave `node.hlc`/`actor_id` untouched on merge, and purge both tables on hard delete. `object-text-merge.json` vendored byte-identical and replayed across every delivery permutation.
  - Verification: full `flutter analyze` clean (no issues); full `flutter test` 1534 passed.
  - Files: `lib/domain/services/{text_crdt.dart,relay_appliers.dart,sync_v2_service.dart}`, `lib/domain/models/relay/operation_payloads.dart`, `lib/data/local/app_database.dart`, `lib/data/repositories/node_cache_repository.dart`, `test/`, `AGENTS.md`, `CHANGELOG.md`.

- **feat(crypto,sync,auth,assets): X25519 member sharing + full-subtree delete declarations on Envelope v4.** Reconciles shared-space/asset work onto the single X25519 custody model: `RelayClient` gains `lookupUser`, `listWorkspaceMembers`, `inviteWorkspaceMember`, `rotateWorkspaceKeys`, and `removeWorkspaceMember`; workspace creation sends a client-minted `wrappedKey` bundle; `WorkspaceSharingSheet` + `AccountEncryptionCard` replace the P-256 invitation UI. `object.delete` and `trash.empty` declare their complete pre-mutation subtree in `affectedNodeIds` (10,000-id cap) so descendant shares revoke on delete; CAS uploads attach via the keyed outbox and downloads select their declared `keyEpoch`.
  - Verification: `flutter analyze` clean (no issues), `flutter test` 1532 passed.
  - Files: `lib/core/crypto/crypto_custody.dart`, `lib/data/repositories/{asset_repository,relay_client,workspace_repository}.dart`, `lib/domain/services/{sync_v2_service,pending_asset_service,local_asset_store}.dart`, `lib/features/auth/{screens/workspace_management_screen.dart,widgets/workspace_sharing_sheet.dart}`, `test/`, `CHANGELOG.md`.

- **feat(protocol,sync,data): Subtree capability bindings + scoped write guard (lockstep with TS and GTK).** `workspace.capability.set { keyId, rootNodeId, role }` registers in `OperationPayloads` and applies LWW into `sync_state` (`NodeCacheRepository.getSubtreeCapability` / `putSubtreeCapability`). `deriveSubtreeWriteToken` + `WorkspaceKeyring.writeCapabilities` / `writeCapabilityFor`; `RelayClient.pushBatch` sends `X-Write-Capability`. `workspace-capability-set.json` vendored byte-identical and replayed.
  - Verification: `flutter analyze` clean (no issues), `flutter test` 1527 passed.
  - Files: `lib/domain/models/relay/{payload_crypto.dart,operation_payloads.dart}`, `lib/domain/services/{keyring_crypto.dart,relay_appliers.dart,sync_v2_service.dart}`, `lib/data/repositories/{node_cache_repository.dart,relay_client.dart}`, `test/`, `CHANGELOG.md`.

- **feat(protocol,sync,auth): Workspace keyring, X25519 sealed wraps, and `workspace.key.rotate` (lockstep with the TS reference and GTK).** `payload_crypto.dart` adds X25519 key-distribution keypairs (`generateKeyDistributionKeypair`, `publicKeyFromPrivate`), `sealKeyForPublicKey` / `openSealedKey` (92-byte `ephPub‖iv‖tag‖ct` wrap, `Hkdf` SHA-256 `notees-sealed-key-v1` + AES-256-GCM), and `keyringFromWraps` (`keyring_crypto.dart`). `workspace.key.rotate { newEpoch, reason }` registers in `OperationPayloads` and applies monotonically into `sync_state` (`NodeCacheRepository.getActiveKeyEpoch` / `setActiveKeyEpoch`). `RelayClient` gains `fetchAccountKeypair` / `storeAccountKeypair` / `fetchWorkspaceKeyring`; `resolveWorkspaceKey` resolves the full keyring (read-only open) and `SyncV2Service.keyringCrypto` routes push/pull/snapshot opens by epoch and fires `onKeyEpochRotate` so `AuthProvider` refreshes rotated keys automatically. `sealedKeyWrap` vector pinned; `workspace-key-rotate.json` vendored byte-identical and replayed.
  - Verification: `flutter analyze` clean (no issues), `flutter test` 1525 passed.
  - Files: `lib/domain/models/relay/{payload_crypto.dart,operation_payloads.dart}`, `lib/domain/services/{keyring_crypto.dart,relay_appliers.dart,sync_v2_service.dart}`, `lib/data/repositories/{relay_client.dart,node_cache_repository.dart}`, `lib/core/crypto/crypto_custody.dart`, `lib/features/auth/providers/auth_provider.dart`, `test/`, `CHANGELOG.md`.

- **feat(protocol,sync): Envelope v4 sealed metadata + keyring epochs + seq-based checkpoints (lockstep with the TS reference and GTK).** `operation_envelope.dart` sets `kRelayProtocolVersion = 4` and splits the strict clear wire stub (`WireEnvelope`: `{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?, payload: { $e } }`, unknown keys and plaintext payloads rejected) from the flat local `OperationEnvelope` (`$e` rejected; `toInnerJson()` / `fromWire()` / `toWireStub()`). `payload_crypto.dart` binds AAD `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ''}`, adds `padInnerEnvelope` (256 / 1024 / 4096 / 16384-byte buckets), seals `encryptEnvelope` into `WireEnvelope` and opens `decryptEnvelope` into `OperationEnvelope`, and adds `subtreeKeyIdOf` / `writeCapabilityHashOf` plus `KeyringCrypto` (`domain/services/keyring_crypto.dart`). `RelayClient.pushBatch` sends `X-Actor-Id` self-attribution; snapshot `uploadSnapshot` / `uploadSnapshotFile` / `commitSnapshot` send `upToSeq` + `keyEpoch` (HLC params and `sealed` flag retired); `LatestSnapshotResponse` carries `keyEpoch` instead of `hlc`. `SyncV2Service` restores snapshots when `upToSeq > cursorSeq`, gates auto-uploads on the seq cursor vs `meta.upToSeq` and the durable `uploaded_snapshot_seq` watermark (local DB schema v45 → v46), and fails keyless wire pulls loud. Canonical fixtures (`test/fixtures/wire/`) are byte-identical with `packages/protocol/fixtures/`; `payload_crypto_test.dart` pins the shared `packages/protocol/test-vectors/e2ee.json` v4 + subtree vectors; `test/test_wire.dart` centralizes the `0x42` mock seal/open helper.
  - Verification: `flutter pub get` + both pub-cache patches, `flutter analyze` clean (no issues), `flutter test` 1520 passed.
  - Files: `lib/domain/models/relay/{operation_envelope.dart,payload_crypto.dart,relay_requests.dart}`, `lib/domain/services/{keyring_crypto.dart,sync_v2_service.dart}`, `lib/data/repositories/{relay_client.dart,sync_watermark_repository.dart}`, `lib/data/local/app_database.dart`, `test/`, `README.md`, `CHANGELOG.md`.
- **fix(assets): author attachments through the keyed outbox after sealed CAS upload.** Multipart uploads no longer send `objectId`, so encrypted-workspace uploads clear the relay's refusal before CAS storage. Ordinary, pending-queue, and local-recovery flows now emit `asset.attach` through `SyncV2Service.emitLocal`, preserving offline outbox behavior, idempotent retries, and full asset metadata. **Verification**: 57 affected tests passed, including forward and recovery multipart/outbox pins; full `flutter test` 1543 passed; `flutter analyze` clean.
  - Files: `lib/data/repositories/asset_repository.dart`, `lib/domain/services/{quick_capture.dart,pending_asset_service.dart,local_asset_store.dart}`, `test/{asset_attach_flow_test.dart,asset_repository_e2ee_test.dart,pending_asset_test.dart}`, `docs/recipient-custody.md`, `CHANGELOG.md`.

## 2026-12-14

- **feat(crypto,sync): align recipient handoff and snapshot uploads with the final relay wire.** Invitations now carry `wraps` for every readable epoch, with create/handoff built from the owner's complete resolved keyring and current coverage enforced before installation. Acceptance still requires the verified inviter and opens every wrap before posting. Snapshot single PUT, file PUT, every multipart part, and commit now bind `upToSeq` to the producer's cursor captured at snapshot creation. The live flow adds a member after rotation and proves epoch-0/1 replay before any snapshot exists. **Verification**: 50 focused tests passed; expanded live server flow green against the current TypeScript source; full `flutter test` 1542 passed; `flutter analyze` clean.
  - Files: `lib/core/crypto/recipient_custody.dart`, `lib/data/repositories/{recipient_repository.dart,relay_client.dart}`, `lib/domain/services/sync_v2_service.dart`, `test/{recipient_custody_test.dart,recipient_sharing_widgets_test.dart,recipient_live_server_test.dart,sync_v2_e2ee_test.dart}`, `docs/recipient-custody.md`, `CHANGELOG.md`.

- **feat(crypto,auth,sync): ship full recipient custody and epoch rotation.** Account identities lazily publish/read P-256 JWKs under the account master key, with public fingerprints and explicit per-server verification. Incoming invitations expose handoff-pending and accept-progress states and open the recipient wrap before acceptance. Workspace creation submits a mandatory epoch-0 recipient bundle. Caller wraps open by epoch alongside the legacy singleton epoch-0 dual-read. Envelopes, snapshots, and assets refresh before writing at the current epoch and select historical keys on read; removed members fail closed while old history remains readable. Asset paths now compose correctly with the configured `/api` base URL. **Verification**: 170 focused tests passed; full `flutter test` 1541 passed, including a real two-account pending-invitation/handoff/acceptance/rotation live-server flow with distinct master and identity keys; fingerprint and invitation widget pins green; `flutter analyze` clean.
  - Files: `lib/core/crypto/{recipient_custody.dart,crypto_custody.dart}`, `lib/data/repositories/{recipient_repository.dart,workspace_repository.dart,asset_repository.dart}`, `lib/domain/{models/relay/relay_requests.dart,services/{crypto_provider.dart,sync_v2_service.dart,local_asset_store.dart,pending_asset_service.dart}}`, `lib/features/auth/{providers/auth_provider.dart,screens/workspace_management_screen.dart,widgets/recipient_sharing_section.dart}`, `test/{recipient_custody_test.dart,recipient_sharing_widgets_test.dart,recipient_live_server_test.dart,epoch_crypto_test.dart,crypto_custody_test.dart,workspace_management_screen_test.dart,asset_repository_e2ee_test.dart,pending_asset_test.dart}`, `docs/recipient-custody.md`, `CHANGELOG.md`.

- **fix(sync): declare complete pre-delete and pre-empty subtree ids.** `object.delete` now authors `affectedNodeIds` from the full pre-mutation subtree through both `enqueue` and `emitLocal`; `trash.empty` expands every non-permanent trash root the same way, with overlapping roots deduplicated. Both writes fail before enqueueing when the affected set exceeds 10,000 ids, matching the web behavior and preserving descendant-share revocation metadata. **Verification**: 101 focused tests passed, including authored parent/child/grandchild envelopes, pre-empty trashed subtrees, and 10,001-id refusal for both operations; `flutter analyze` clean.
  - Files: `lib/data/repositories/node_cache_repository.dart`, `lib/domain/services/sync_v2_service.dart`, `test/sync_v2_flush_test.dart`, `CHANGELOG.md`.

- **feat(crypto,sync): port recipient key wrapping and epoch-aware ciphertext.** P-256 ECDH account identities export/import canonical JWKs and SHA-256 fingerprints, private JWKs wrap under the account master key, and workspace keys wrap through ephemeral ECDH + HKDF-SHA256 + AES-256-GCM with strict suite/workspace/recipient/epoch binding. Envelope v3 accepts additive `keyEpoch` (absent = epoch 0), snapshots carry the epoch prefix without changing their AES-GCM bytes, and `SyncV2Service` accepts a keyring provider that writes at the current epoch and opens mixed-epoch history. The canonical mixed-epoch fixture is byte-identical to the protocol corpus; legacy envelopes, snapshots, AAD, and key-wrap layouts remain pinned. **Verification**: 203 focused tests passed (10 new + 193 crypto/fixture/sync regression); `flutter analyze` clean; mixed-epoch fixture SHA-256 matches the protocol original.
  - Files: `lib/domain/models/relay/{recipient_crypto.dart,operation_envelope.dart,payload_crypto.dart}`, `lib/domain/services/{crypto_provider.dart,sync_v2_service.dart}`, `test/{recipient_crypto_test.dart,epoch_crypto_test.dart,fixtures_test.dart,fixture_replay_test.dart,fixtures/wire/envelope-encrypted-mixed-epochs.json}`, `CHANGELOG.md`.

- **feat(sync): parse the relay's optional log-pruning metadata (`oldestSeq` / `prunedEnvelopeCount`) on `LatestSnapshotResponse` (lockstep).** Mirrors `@notees/sync`'s `SnapshotMeta` and `isServerLogComplete`: `prunedEnvelopeCount > 0` marks a relay log whose from-scratch replay cannot rebuild pre-prune state (so no destructive `ignoreSnapshot` rebuild may wipe a restored snapshot), while `0` (or an older relay omitting the fields, or a server-wide `oldestSeq > 1` on an unpruned multi-workspace relay) is complete. Flutter has no server-snapshot wipe-rebuild today (`rebuildLocalDerivedState` replays the local archive; epoch resets follow `restoreEpoch`), so the model + `isServerLogComplete` getter land ahead of any future manual resync port. **Verification**: `flutter analyze` clean; `flutter test test/relay_models_test.dart` 19 passed (legacy, multi-workspace unpruned, pruned, and `oldestSeq`-only shapes).
  - Files: `lib/domain/models/relay/relay_requests.dart`, `test/relay_models_test.dart`, `CHANGELOG.md`.

## 2026-12-11

- **feat(sync): the keyless wire sessions die — every wire path holds a workspace key or fails loud (lockstep with the TS engine's Phase 3).** `SyncV2Service` keeps the nullable `_workspaceKey` ONLY for the serverless local mode and the lock-refusal/teardown arms; every WIRE path hard-fails a null key (StateError) instead of drifting plaintext: the push boundary (flush surfaces the per-chunk failure), the snapshot auto-upload (best-effort boundary absorbs the loud refusal — no unsealed PUT ever leaves), the snapshot restore (a sealed blob without a key throws; the plaintext-image empty-store trap declines key-agnostically), the `_decryptForApply` chokepoint (the `skipEncryptedWithoutKey` parity and `lockedSkipCount` retire — a sealed envelope in a keyless LOCAL replay fails loud, never a silent skip), and the `_uploadSnapshotPipeline` (always seals). The `_hasSqliteMagic`/`_readFileHead` probe and the `_sqliteMagic` constant die with the keyless restore arm. Asset I/O: uploads always seal — `AssetRepository.uploadPath` throws without a key (no plaintext part ever ships), legacy `iv`-absent assets keep the read passthrough, sealed downloads without a key already threw. `PendingAssetService` gains a `foregroundKeyResolver` seam (mirroring the background one) and its defensive custody arm DEFERS the round instead of draining keyless — a background custody glitch (e.g. secure storage unavailable in the WorkManager isolate) postpones the queue, never uploads plaintext, never loses a capture; `crypto_custody` gains `installWorkspaceKeyForTests` (mirrors `resetInMemoryCustodyForTests`). Suites convert: the e2ee pins (flush-without-key, mixed-batch, sealed-snapshot, plaintext-snapshot trap × keyless/keyed staging, single-PUT keyless half), the pending-asset pins (background-custody deferral, sealed-body assertion, the worker wiring), the auto-upload keyless pin, and the rebuild keyless arm (fails loud, then the keyed replay converges). **Verification**: `flutter analyze` clean; `flutter test` green.

- **feat(protocol): the system-page lock gains its archival arm (lockstep).** `object.update {active: false}` on `SystemPageUuids.inbox` fails loud with `MoveGuardError` in `_applyUpdate` — the seeded Inbox page is the platform's canonical capture destination and can never be archived (the delete lock's sibling arm, SCHEMA.md "System seed manifest"); `active: true` stays legal (unarchiving heals, never diverges). The archive action sheet entry and the swipe-archive path already refused the client-side gesture — the wire now fails loud as the backstop. Byte-identical fixture `object-update-inbox-archive-lock.json` vendored into `test/fixtures/wire/` (corpus 57→58) — the ordinary-page control archives, the Inbox archival write throws, unarchiving applies. **Verification**: new `object-update-inbox-archive-lock` replay pin — `flutter analyze` clean; full `flutter test` green; fixture sha256 matches TS and GTK.

- **feat(protocol): the seeded Inbox page turns delete-locked (lockstep).** `object.delete` on `SystemPageUuids.inbox` fails loud with `MoveGuardError` in BOTH arms — soft trash and permanent purge — above the class routing, the date-chain delete lock's mold (SCHEMA.md "System seed manifest"): the Inbox is the platform's canonical capture destination (quick capture, the home-screen widgets) and can never leave the graph. The archive action sheet entry and the swipe-archive path refuse the page the same way (no UI for impossible states). Byte-identical fixture `object-delete-inbox-lock.json` vendored into `test/fixtures/wire/` (corpus 56→57) — the create prefix applies, the ordinary-page control still trashes, both Inbox arms throw, the page stays live. **Verification**: new `object-delete-inbox-lock` replay pin — `flutter analyze` clean; full `flutter test` green; fixture sha256 matches TS and GTK.

- **feat(sync): M3 4dp progress track, monotonic multi-phase progress, and shared in-flight pulls.** Three sync-chrome refinements from the M3 / local-first review: **(1) M3 track** — the quiet top bar is now a 4dp rounded `LinearProgressIndicator` (`primary` indicator on a `primaryContainer` track) instead of a trackless 3dp line. **(2) Monotonic overall progress** — when a snapshot downloads before catch-up, the download fills the first 60% of the bar and catch-up fills the remaining 40%, so the bar never hits 100% and restarts from 0; `SyncStatusProvider` also holds a per-run high-water mark so a phase transition or resync never drags the bar backward (an explicit null still switches to indeterminate, and a new run resets the mark). **(3) Coalesced pulls** — `SyncV2Service.pull()` returns the shared in-flight future rather than completing immediately for interleaved callers, so a manual pull-to-refresh or retry waits for the background pull already running. **Verification**: updated concurrent-pull pin (the second caller now waits for the first) + new monotonic-fraction and 4dp-track pins — `flutter analyze` clean; full `flutter test` green (1514).

- **fix(auth,sync): offline boots stay in the workspace instead of bouncing to login, the sync bar clears phone cutouts, and refresh/end-of-pull crash paths are hardened.** **Offline boot**: `AuthRepository.checkSession` rethrew every non-401 error from `/auth/me` (connection refused, timeout, 5xx), leaving the session null so the router redirected to `/login`; and no user profile was persisted to restore. The authenticated profile is now cached per server in secure storage on login/2FA/register/profile-check/update and restored whenever the relay is unreachable or answers non-401/403 (matching the web boot contract: unreachable ≠ unauthorized); only a 401/403 rejection or logout clears it, and server deletion drops the cached profile and API key. The offline workspace catch also persists a legacy sync-pointer selection, realtime falls back to the session token when no API key exists, and the token write on login is awaited. **Sync chrome**: the top progress bar and promoted pill now sit inside a `SafeArea` below the status bar, camera cutout, and rounded top corners; tapping the bar (hosted above `MaterialApp.router`) presents the detail sheet through the router's navigator context instead of failing for lack of a Navigator; progress fractions clamp to `[0, 1]`. **Refresh / end-of-pull hardening**: background WebSocket work (`_runWsWork`) catches rejections into the realtime error surface instead of leaking an unhandled future error when a reconnect hits a down relay; Home coalesces overlapping `_loadHome` runs and guards `setState` after the local-recents await; the initial database open is single-flight; the snapshot image build pages every table in rowid chunks of 500 inside one transaction instead of materializing all tables plus one giant batch; and Android requests `largeHeap` for the single-shot AES-GCM snapshot decrypt/seal on large workspaces. **Verification**: new `auth_offline_session_test` (6 pins) + safe-area/tap/clamp, WS reconnect-failure, and multi-chunk snapshot pins — `flutter analyze` clean; full `flutter test` green (1513).

- **feat(protocol): retire the 512-char cap on mention customLabel and page description (lockstep).** `MentionToken.fromJson` (`content_token.dart`) drops the `label.length > 512` check (keeping non-empty string validation), and `OperationPayloads` drops `max: 512` on `object.update.description` — matching the TS reference, bounded only by the relay's 1 MB per-op payload cap. Byte-identical fixture `uncapped-user-text.json` (a 1,220-char quote in `customLabel`, `displayText`, and `description`) vendored into `test/fixtures/wire/` (corpus 55→56) and replayed through the appliers. **Verification**: full gate green (`flutter analyze` clean, `flutter test` 1502 passed); fixture sha256 matches TS and GTK.

## 2026-12-10
## 2026-12-10

- **fix(library): the add-source sheet's write buttons live the loading contract — spinner inside, never a silent disable.** The sheet's Create / Update existing / Create anyway buttons only disabled while the write ran (`onPressed: busy ? null : …`) with no in-button spinner — the same feedback law the web kit enforces (a button that launches a long process blocks AND shows a spinner). Now each busy button swaps its label for a spinner + text (the Fetch button already spun — every busy button does, so the whole sheet speaks one language). **Verification**: a new widget pin (a gated fake — tap Create, assert the spinner inside the Create subtree AND the blocked button, then complete the write and assert the open) — `flutter analyze` clean; the full suite green (1500).
  - Files: `lib/features/library/widgets/add_source_sheet.dart`, `test/add_source_sheet_test.dart`, `CHANGELOG.md`.


- **feat: projection-readiness banner — no more silently-incomplete search while the server rebuilds its index.** The mobile counterpart of the web client's reindex-observability slice: `AuthProvider.probeServerReadiness` reads the relay's `/stats` `projectionReady` signal for the active workspace (null on old servers / offline — advisory only), a new `ServerReadinessProvider` polls it every 30 s ONLY while the server reports not-ready (the cycle goes quiet the instant it turns ready — zero steady-state cost), and the main shell shows a slim tertiary strip — "The server is rebuilding its search index — results may be incomplete until it finishes" — above the tab body while rebuilding. Nothing renders in the steady state. **Verification**: `flutter analyze` clean; the new `server_readiness_provider_test` pins the transition/stop/idempotence contract (3 green); full suite green.
## 2026-12-10

- **chore(release): flutter-v3.1.1 — voice recording with background takes, playback + bookmarks, the Home dashboard, and add-source-by-DOI (3.1.0's guard misfire corrected).** flutter-v3.1.0's release run failed its component-scope guard before any build (nothing published): the tag pointed at the CLI's version-bump commit, which touches nothing under `clients/flutter/` — a `flutter-v*` tag must point at a commit touching the Flutter client, so the release bookkeeping commit (this one) is the tag target. Same content as intended for 3.1.0: voice recording with background takes (the microphone foreground service), in-app recording/playback with bookmarks, the Home dashboard (Today agenda, inbox pulse, store-change refresh), Library recents + favorites chips, the two-tier sync pill + labeled More bar, the desktop local store (sqflite_common_ffi, plaintext-at-rest dev posture), and add-source-by-DOI with the four-answer duplicate pause.
  - Files: `CHANGELOG.md`.


- **feat(library): add source by DOI — the mobile twin of the web Add Source dialog and the CLI's `notees source create --doi`, idempotent with the four-answer duplicate pause.** The Library hub grows an **"Add source by DOI"** tile opening a bottom sheet: paste a DOI (bare or a doi.org URL — the shared normalize grammar, lowercased), **Fetch** resolves it through the server's metadata resolver (`GET /api/resolve` over the authenticated Dio client — one egress contract, the 24 h cache and the Sources settings pref gate ride server-side), the preview reviews the record, and **Create** writes the source through `sync.emitLocal`: the node at the record's class (unknown classKeys fall back to book), the citekey via the ported `generateCitekey` (default pattern, `-a`/`-b`/… suffix against every live citekey), and the record's fields (venue pool + base family) with the publication date on the year date-chain node. **Idempotency is the default**: the resolved DOI matches the local store case-insensitively (a new cache query, `findNodeUuidWithPropertyValue`), and a hit pauses with the dialog's four answers in sheet form — **Cancel / Open existing / Update existing** (Notees-wins: only the properties the node does not already hold; the creators only when unheld — `propertyValuesOnSchema` is the held read) **/ Create anyway** — never a silent duplicate. The service composes a `SourceResolverApi` seam: the widget suite drives the full button contract with an in-memory fake (the sqflite write path does not complete under the widget tests' fake-async zone — pump-with-fake-time carries the resolve path but the emitLocal chain deadlocks, so the op-level write contract is pinned in the service suite, the real zone; recorded in the test's header). The seed-constant manifest catches up the source-family + venue UUIDs it lacked (the packages/domain fixed ids — a port gap the feature surfaced). **Verification**: 9 service pins (normalization; the 404/502 error taxonomy; create + class + citekey + date-chain; the collision suffix; the case-insensitive dedupe; Notees-wins fill) + 3 widget pins (fetch→preview→create; the four-button duplicate pause with the seam-call ledger; the honest not-found error) — `flutter analyze` clean; the full suite green (1497).
  - Files: `lib/domain/services/source_resolver_service.dart` (new), `lib/features/library/widgets/add_source_sheet.dart` (new), `lib/features/library/screens/library_screen.dart` (the tile), `lib/data/repositories/node_cache_repository.dart` (`findNodeUuidWithPropertyValue`, `propertyValuesOnSchema`, `allPropertyValues`), `lib/core/constants/system.dart` (the source-family + venue seed constants), `test/source_resolver_service_test.dart` (new), `test/add_source_sheet_test.dart` (new), `CHANGELOG.md`.

- **feat(record): a live take survives the app backgrounding — the Android foreground service holds the microphone type.** Closing the recorder was already safe; leaving the APP was not: Android reclaims the mic from a backgrounded UI process, and targetSdk 34+ requires the `microphone` foreground-service type for any background access. A take start now promotes to a foreground service — a persistent low-importance notification ("Voice recording — tap to return"; the paused take swaps the text to "Recording paused") with the `FOREGROUND_SERVICE_MICROPHONE` type, the manifest declaration, and a recorder method channel beside the intents one (start/update/stop). The `RecordingController` drives it best-effort along the take's lifecycle — platform failures log and never block the take — and off-Android (and in tests, where the plugin is absent) the bridge is a silent no-op, so the state machine's pins are untouched. **Verification**: the Kotlin compiles — the debug APK builds green locally; `flutter analyze` clean; the full suite green (1485). The background continuation itself (notification + uninterrupted take on a real device) is pending a device session — CI compiles the service but cannot exercise it; flagged in the entry, not silently assumed.
  - Files: `android/app/src/main/kotlin/com/notees/notees/RecordingForegroundService.kt` (new), `android/app/src/main/kotlin/com/notees/notees/MainActivity.kt` (the recorder channel), `android/app/src/main/AndroidManifest.xml` (the type + permissions), `android/app/src/main/res/values/strings.xml`, `lib/native/recording_foreground_service.dart` (new — the bridge), `lib/features/record/recording_controller.dart` (the lifecycle hooks), `AGENTS.md`, `CHANGELOG.md`.

- **feat(store): the local derived store opens on desktop — Linux/macOS/Windows ride `sqflite_common_ffi` (audit N6).** `AppDatabase.isSupported` now covers the desktop trio and `_open` initializes the ffi factory there; the package moves from dev to runtime dependencies. **Posture, stated loud**: the desktop derived store is PLAINTEXT at rest (no SQLCipher binding ships for ffi) — the accepted dev-vehicle posture: E2EE workspace content is decrypted in the derived store, so a desktop device at rest exposes it; full-disk encryption is the mitigation and a keyed desktop build remains future work. Recorded in `AGENTS.md`'s security notes and the `isSupported` doc comment. **A fresh-create defect the new pin caught**: `_onCreate` stopped at v42 — a brand-new database (any platform) never got the v43 binding flag, the v44 snapshot watermark, or the `pending_asset` queue; only upgraders and `initializeSchema` (tests) saw them. `_onCreate` now mirrors `initializeSchema` through v45. **The pins move with the truth**: a new `app_database_desktop_test.dart` opens the REAL singleton through the ffi branch (no `debugDatabaseFactory`) and asserts user_version 45 + the far-end table — the actual desktop path, not a mock; and `workspace_resolution_test` re-anchors its no-database seam on `TargetPlatform.fuchsia` (it forced linux precisely because linux used to be unsupported — with the desktop store every real platform is), with `_buildSyncService`'s stale "Android/iOS only" comment catching up. **Verification**: `flutter analyze` clean; the full suite green (1485, incl. the new desktop pin at the real ffi path).
  - Files: `lib/data/local/app_database.dart` (the ffi branch, the isSupported law, the _onCreate v43–v45 fix), `pubspec.yaml` + `pubspec.lock` (ffi to runtime deps), `lib/features/auth/providers/auth_provider.dart` (comment), `test/workspace_resolution_test.dart` (the platform seam), `test/app_database_desktop_test.dart` (new), `AGENTS.md`, `CHANGELOG.md`.

- **feat(playback): audio bookmarks rename and delete in-app — long-press a marker chip on the asset block.** The mobile half of the bookmark round-trip (the web player's editor lands in the same slice): the asset block's marker chips wrap in a long-press affordance opening a small dialog — the label field prefilled, **Save** writing `object.update` with the re-composed `⚑ m:ss [label]` convention text, **Delete** writing `object.delete`, both through `sync.emitLocal` so the edit rides the ordinary op log and converges like any content edit; the chip→block-id map loads alongside the markers, and the list re-reads after the write. **Verification**: `flutter analyze` clean; the full suite green (1485 — the write shape itself is fixture-pinned at the protocol level and the convention round-trip pins cover the text re-composition; a widget pin was judged harness-cost-prohibitive — the dialog rides the block's cache-loaded state, the same coverage reasoning as the original marker-render slice).
  - Files: `lib/features/editor/widgets/asset_block_widget.dart`, `CHANGELOG.md`.

- **feat(home,library,tasks): the audit follow-ups land — favorites become a chip row, the Library hub answers "what was I working on", and the Tasks strip whispers its overflow.** **Home**: the Favorites section drops the five-row vertical list for a horizontal **chip row** (eight max — tap opens, long-press keeps the node actions, scrolls when it outgrows the row) — a glance instead of a quarter of the dashboard. **Library**: a **Recent card** leads the hub (the eight most recently touched pages through the existing `fetchRecentPages`, rendered as the capped node list with favorites/archive actions) above the catalogs — the hub answers "what was I working on" before it lists the inventory (audit N3). **Tasks**: the segment strip's hard cutoff at phone width now wears a **trailing gradient scrim** while it can scroll further — the quiet affordance, riding the token scrim color, listener-driven, primed post-frame, disposed with the screen (audit N2). **Verification**: `flutter analyze` clean; the full suite green (1485).
  - Files: `lib/features/home/screens/home_screen.dart`, `lib/features/library/screens/library_screen.dart`, `lib/features/tasks/screens/tasks_screen.dart`, `CHANGELOG.md`.

- **feat(home): the agenda's schedule row lands — today's dated items beside the tasks, the overflow navigates, and the desktop window wears the app's name.** The Today agenda grows **today's dated items**: active nodes carrying the event family's `eventDate` today (meetings, birthdays — the extends chain reads naturally since the property binds through it) render with their time in a tabular trailing slot, one tap opening the node. The read is a new cache query — `nodesWithPropertyDateOn` (a date-prefix match over the property_value column, JSON-encoded values handled, active nodes only) exposed through the repository; the Flutter seed manifest gains the **`eventDate` constant** (`…0003-…0010`, the packages/domain value — a seed-convergence gap the read surfaced). The **"N more in Tasks"** overflow is now a real affordance — it switches to the Tasks tab (a new `onOpenTasks` seam from the shell). And the audit's N5 retires: the Linux runner's window title is **"Notees"**, not the lowercase app-id. **Verification**: the dated-read pin (today surfaces, yesterday and archived don't) plus the full suite green; the walk seeds a 10:30 meeting so the capture shows the schedule row.
  - Files: `lib/features/home/screens/home_screen.dart` (the schedule row, the tappable overflow), `lib/features/home/screens/main_shell_screen.dart` (the tab switch seam), `lib/data/repositories/node_cache_repository.dart` (`nodesWithPropertyDateOn`), `lib/data/repositories/node_repository.dart` (the pass-through), `lib/core/constants/system.dart` (the `eventDate` seed constant), `linux/runner/my_application.cc` (the window title), `test/node_cache_repository_test.dart`, `integration_test/visual_audit_test.dart` (the dated seed), `CHANGELOG.md`.

- **feat(home): the Home page becomes a dashboard — a Today agenda with inline task completion, an inbox that shows its pulse, and sections that refresh as the workspace changes.** The Today card grows a real agenda: **today's tasks** (the Tasks hub's Today filter verbatim — open tasks whose web driving date falls today, the earliest-of-Scheduled/Deadline rule) render with an **inline checkbox** that completes the task right from Home; more than four collapses to "N more in Tasks"; an empty agenda says "No tasks due today" instead of leaving a hole. The completion write is a new shared **`TaskCompletionService`** (status-option flip + completion record + the reminder reconciliation, extracted verbatim from the tasks screen) — Home's checkbox and the Tasks hub now ride one write path by construction, and the tasks screen sheds ~150 lines of private copies. The **search date filter converges with the web bucketing rule** (`taskDueDate`, not the raw Deadline column) — a Scheduled-only task now surfaces in its day's filter (Home's agenda and the Tasks Today tab shared the blind spot). The **Inbox section shows its pulse**: a count in the header, the latest three items, and an "Open inbox" row closing the capture-triage loop. And the audit's N4 closes: **Home subscribes to the store-change bus** (300 ms debounce, the sync badge's pattern) — captures, completions, and favorites land on the page without leaving it; the shell's post-capture reload composes with it. **Verification**: two new pins — the date filter's scheduled-only parity (the cache test) and the agenda's honest empty line through the shell harness — plus the full suite green (1483), `flutter analyze` clean; the audit walk re-run with a today-dated seeded task so the capture shows the agenda.
  - Files: `lib/features/home/screens/home_screen.dart` (the agenda, the inbox pulse, the store-change subscription), `lib/domain/services/task_completion.dart` (new — the shared toggle + reminder reconciliation), `lib/features/tasks/screens/tasks_screen.dart` (rides the service; the private copies retire), `lib/data/repositories/node_cache_repository.dart` (the date arm rides the web rule), `test/node_cache_repository_test.dart`, `test/cards_navigation_test.dart`, `integration_test/visual_audit_test.dart` (the dated seed), `CHANGELOG.md`.

- **feat(sync,nav): the two-tier sync pill + the app-structure alignment — long syncs explain themselves, and the phone bar grows a labeled More slot.** **Sync**: the top progress bar stays a 3dp whisper for routine syncs (the 400 ms anti-flash gate is untouched), but a sync still running past the 5-second promote gate promotes into a **labeled status pill** — the same humanized line the detail sheet shows ("Downloading snapshot… 45/163 MB", "42 of 180 changes") — so a multi-minute restore no longer watches an anonymous bar creep; both tiers carry a **live-region semantics label** (the bar said nothing to TalkBack before). **Structure** (the new fleet shell law, researched from M3 + the Gmail/Spotify/Notion survey and recorded in the flutter-app-lifecycle skill's `references/app-structure.md`): the phone bottom bar's cryptic unlabeled drag-pill retires — the 5th slot is now an explicit, labeled **More** destination (the iOS tab-bar convention; the pill hid Settings behind an affordance nobody could find), opening the secondary sheet (Inbox · Search · Cards · Graph · Notifications · Settings); tapping More never moves the tab selection; Search moved into the sheet (the rail keeps its Search destination). Home stays app-bar-less by design — its search rides one tap through More. **Verification**: 4 new sync pins (the promote gate + label composition, fast-sync never promotes, failure cancels promotion; the two-tier widget pin incl. the semantics label) and 4 rewritten nav pins (the labeled More, the sheet's full target list, More-not-a-tab, the pill's retirement) — `flutter analyze` clean, the full suite green (1481); the audit walk re-run end to end.
  - Files: `lib/features/home/providers/sync_status_provider.dart` (the promote gate), `lib/shared/widgets/sync_status.dart` (the two-tier bar + semantics), `lib/features/home/screens/main_shell_screen.dart` (the More destination; the `_NavPill` retires), `test/sync_status_provider_test.dart`, `test/sync_status_widgets_test.dart`, `test/cards_navigation_test.dart`, `integration_test/visual_audit_test.dart`, `integration_test/screenshots_test.dart`, `CHANGELOG.md`.

- **feat(playback): audio asset blocks play in-app on both clients — the kit AudioPlayer (web) and the AudioPlayerBar (mobile) replace the download chip / system player with play/pause, seek, tabular times, and the 0.5×–2× speed register.** The web's audio assets resolve a blob URL straight from the workspace bytes (the data-URL thumbnail cache double-encodes large recordings; the object URL revokes on unmount) and render the new kit `AudioPlayer` — the element's own events drive the toggle (the real-session contract), the speed button cycles onto `playbackRate`, the slider writes `currentTime`; decrypt failures keep the download chip as the honest fallback. Mobile's `AssetBlockWidget` swaps the system-player hand-off for the `AudioPlayerBar` over a new `AudioPlayerController` + `AudioPlaybackBackend` seam (audioplayers v6 on device, a fake in tests), loaded when the bytes resolve, disposed with the block. **Verification**: 3 new pins per client (transport toggle, the speed cycle landing on the backend/playbackRate, seek + position streams) — web `tsc` clean, the CSS token gate CLEAN, the full suite green (332 files / 3868); mobile `flutter analyze` clean, the full suite green.
  - Files: `apps/web/src/components/ui/kit/AudioPlayer.tsx` + `.css` (new, barrel-exported), `apps/web/src/ui/AssetView.tsx`, `apps/web/test/audio-player.test.tsx` (new), `clients/flutter/lib/features/record/audio_playback_backend.dart` + `audio_player_controller.dart` + `audio_player_bar.dart` (new), `clients/flutter/lib/features/editor/widgets/asset_block_widget.dart`, `clients/flutter/pubspec.yaml` (audioplayers), `clients/flutter/test/audio_playback_test.dart` (new).

- **feat(record): voice recording lands in the editor — mic button in the top bar of an open node, a recording sheet, and a take that survives closing the sheet.** The parity baseline for the recorder (Voice Memos/Otter): the editor's app bar grows a mic button (visible once the page loads) that starts an AAC-LC/.m4a take (44.1 kHz / 128 kbps via the `record` package, already a dependency) and opens the recording sheet — elapsed time in tabular figures, a live waveform painter fed by the amplitude poll, and the three controls: **pause/resume, stop & save, cancel** (cancel confirms nothing under 10 s — stop IS save, the Voice Memos convention; the artifact lands as an asset block on the open node through the quick-capture upload path, serverless/offline/online arms included). **Closing the sheet does not stop the take**: the recording state machine is app-level (`RecordingController`, provided above the navigator beside the sync provider), and the status chrome keeps it visible everywhere — the mic button becomes a live elapsed chip, and the floating capture bubble turns into a mic face (it overrides the bubble's settings toggle while a take is live) and reopens the sheet from any screen. Saving rides a coordinator above `MaterialApp` (`RecordingSaveCoordinator`): `requestSave()` stashes the stopped file, the coordinator uploads it onto the take's node, reports "Recording saved" (or the queued/offline variant) through the snackbar seam, and always cleans the temp file. **Verification**: 7 new pins — the state machine (start/pause/resume/stop/cancel, elapsed accumulates recording and frozen paused, permission-denied fails loud without touching the backend, start-while-live fails loud), the save stash hand-off (`pendingSave` + `nodeUuidAtStop`), the sheet's control wiring, and the contract pin that dismissing the sheet leaves the take recording. `flutter analyze` clean; the full suite green.
  - Files: `lib/features/record/recording_backend.dart` (new — the recorder seam + the `record` device backend), `lib/features/record/recording_controller.dart` (new — the state machine), `lib/features/record/recording_sheet.dart` (new), `lib/features/record/recording_button.dart` (new), `lib/features/record/recording_coordinator.dart` (new — the save hand-off), `lib/features/editor/screens/node_editor_screen.dart` (mic button), `lib/features/capture/widgets/floating_capture_bubble.dart` (recording face), `lib/app.dart` (provider + coordinator), `test/recording_test.dart` (new).

## 2026-12-09

## 2026-12-09 (audit fixes)

- **fix(audit): the W1–W3 sweep from the visual audit lands — wide pushed routes center, local-mode sync stays silent, and long sync errors truncate instead of leaking runtime types.** **W1 — wide layouts**: pushed routes (`_pushTransitionPage`) now wrap every screen in a shared `WideConstrained` column from the router — `Align(topCenter)` + `ConstrainedBox(maxWidth: 600)` (760 for the editor and the journal reading surface; phone widths never bind) — replacing the phone-width-column-with-dead-black-space rendering at tablet/desktop widths (`30-home-wide.png` showed the void). Settings and the graph canvas declare `fullBleed: true`. One register, one place, no per-screen edits. **W2 — local-mode sync noise**: `OfflineSync` now skips the whole flush when the session is serverless (the same gate as the outbox watch) — a local-only user no longer gets "Could not sync just now" on every connectivity blip, app resume, and boot (the walk's `31-settings-wide.png` showed it live). **W3 — humanizer fallback**: `humanizeSyncError` truncates a long raw error to its useful 157-char prefix + ellipsis instead of the "Unexpected error (String)" runtimeType noise. **Verification**: `flutter analyze` clean; the full suite green (1463, incl. the moved W3 pin — length-capped, ellipsis-terminated, prefix-preserved); the audit walk re-run green end to end with the new `32-trash-wide.png` capture showing the centered wide column.
  - Files: `lib/shared/widgets/wide_constrained.dart` (new), `lib/core/routing/router.dart`, `lib/native/offline_sync.dart`, `lib/core/utils/sync_error_message.dart`, `test/sync_error_message_test.dart`, `integration_test/visual_audit_test.dart` (wide-route capture), `CHANGELOG.md`.

- **fix(settings,audit): the accent-picker row stops overflowing at phone width; the harness nav gate gets a generous budget.** Six swatches plus a title overflowed the settings row — the title wrapped one character per line (capture `18-settings-top.png`, margin run); the row was reworked to the fleet pattern (title + selected name on one line, swatches below). The visual-audit harness's `ensureNav` budget 10 s → 30 s — after rapid push/pop sequences the shell chrome rebuilt slower than the old budget on the live compositor, flaking the command-palette and quick-capture steps in every run (the captures themselves were unaffected; the app renders the nav in every one). Evidence of the seed-tinted surfaces (`captures-accent-margin/` — the whole walk rendered under NOTEES_AUDIT_ACCENT=margin: green-tinted dark ladder, green FAB/pills/ink) rides with the audit folder.
  - Files: `lib/features/settings/screens/settings_screen.dart`, `integration_test/visual_audit_test.dart`, `.audits/2026-12-07-flutter-ux/captures-accent-margin/`, `CHANGELOG.md`.

- **feat(theme): one seed, whole scheme — the accent tints every surface in both modes, fleet-uniform with the web client (owner ruling 2026-12-09).** Until now the accent recolored only primary buttons while the surfaces stayed pinned warm-brown — the exact "green accent on a brown background" clash the owner named. The app now rides the **generated fleet theme**: `lib/core/theme/generated/fleet_theme.g.dart` is emitted by the `rosellramos-design-system` skill (`scripts/build-tokens.mjs --accents identity/accents.json --default-accent margin`) and carries the whole runtime — an oklab `color-mix` port (the same math as the CSS tokens; `ColorScheme.fromSeed`/HCT is deliberately NOT used: it resolves different colors from the same seed), the per-app identity data (palette + the five curated accents, ids matching the web client's `data-accent` values), the surface recipes, and the shared component registers. **The behavior**: the active accent seed tints the whole ladder in BOTH modes — dark over graphite bases (6–13% drops, provenance: the web client's dark register), light over paper bases (4–12% drops, the same-day amendment) — so dark+green is a green night, light+brown is a warm paper day. The only pure black is OLED; the only no-hue experience is Monochrome. Also landing per the fleet law: **corner-full buttons** (the M3 ruling retires the 16dp corner) and the **curated picker** — unlabeled swatch circles with the selected accent's name in the row header and a11y names on every swatch (names are data, not captions, per the corrected ruling). The shipped roster: **Monochrome · Moss · Coffee · Sea** (+ Dynamic), ids matching the web client's `data-accent` values; retired names migrate on read (white→monochrome, functional/margin→moss, cream/brown→coffee, teal→sea, and a stored blue falls through to the Monochrome default — the hue was cut). Monochrome is plain data like the others — its seeds ARE the palette's ink/paper, which is why it wears no hue. The deleted `app_colors.dart` (its brand hexes now live in the generated identity table). The hand-rolled `theme_builder.dart` shrinks to the enum + a thin `buildNoteesTheme` wrapper. **Verification**: `test/theme_parity_test.dart` (12 pins) replays the generated `parity_matrix.json` — the Dart runtime resolves byte-identical colors to the CSS reference within ±1 per channel, both modes, every accent; `flutter analyze` clean; the sync-widgets suite (incl. the progress-bar-follows-any-accent pin, moved to the `seedOverride` path) green.
  - Files: `lib/core/theme/generated/fleet_theme.g.dart` (new, generated), `lib/core/theme/theme_builder.dart` (rewritten thin), `lib/core/theme/theme_provider.dart` (legacy-value migration, dynamic-seed flow), `lib/features/settings/screens/settings_screen.dart` (labeled picker), `identity/accents.json` (new, per-app identity data), `test/theme_parity_test.dart` + `test/fixtures/parity_matrix.json` (new), `lib/core/theme/app_colors.dart` (deleted), `AGENTS.md`, `CHANGELOG.md`.
- **test(audit): the visual-audit harness runs end to end on the Linux compositor — four deadlock/race fixes + the external capture loop.** The 2026-12-07 follow-up audit swept every surface at phone and wide widths by driving one real app boot under niri with an external capture loop (`.audits/2026-12-07-flutter-ux/capture-loop.sh`, the ready/done file protocol: float/resize the real window, `grim` burst per pause). The harness fixes the sweep exposed: **(1)** the first-sync gate now accepts `NavigationRail` (on a wide window the walk spun the full 25-minute budget waiting for a phone-only `NavigationBar`); **(2)** the pending-uploads sheet and the sync-sheet steps no longer `await` `showModalBottomSheet` — its future completes only at dismissal, deadlocking the walk before the capture (`unawaited` + a settle pump, barrier tap dismisses); **(3)** the tasks step waits out the skeleton pass so the capture is content, not shimmer; **(4)** the quick-capture step resets to the dashboard first — pushed routes cover the shell's Capture FAB. Also a stale comment: the retry action's doc still named the retired catch-up overlay. The audit report (3 Warnings, 7 Notes, 3 retractions, the verified-good register) lives at `.audits/2026-12-07-flutter-ux/audit.md` with the captures. **Verification**: the full walk green end to end (22 capture points), `flutter analyze` clean, the 22 sync-chrome unit pins green; three capture-plausible "defects" (blank editor, rail at phone width, invisible sync banner) investigated and retracted with in-tree probes — capture-pipeline artifacts, not app bugs.
  - Files: `integration_test/visual_audit_test.dart`, `lib/features/auth/providers/auth_provider.dart` (comment), `CHANGELOG.md`, `.audits/2026-12-07-flutter-ux/` (report, capture loop, captures).

## 2026-12-07

- **feat(sync): persistent sync awareness — a nav badge on Settings and a Sync status tile, fed by a debounced outbox watch.** The web client keeps its sync state one glance away; mobile now does too, without interrupting anything: **(1) `SettingsSyncBadge`** — a quiet dot on the Settings destination (bottom bar and rail): accent while changes are queued or sync runs, error-colored when the last sync failed, hidden when up to date (the transient more-sheet stays plain by design — persistent chrome carries the signal); **(2) `SyncStatusTile`** — the first row of Settings → Sync, rendering the web hero's words (headline + supporting line) and opening the sync detail sheet; **(3) the outbox watch** — `AuthProvider` subscribes `StoreChangeBus` and debounces (300 ms) into `SyncV2Service.pendingOutboxCount()` → `SyncStatusProvider.setPendingCount`, so "N changes waiting" stays honest as writes land; attached at session/workspace open, cancelled with the workspace state; serverless sessions skip. **Verification**: new `sync_awareness_test` (3 pins — hidden/visible dot lifecycle, tile words + sheet open); `flutter analyze` clean.
  - Files: `lib/features/home/widgets/sync_badges.dart` (new), `lib/features/home/providers/sync_status_provider.dart` (`setPendingCount`), `lib/features/auth/providers/auth_provider.dart` (the watch), `lib/features/home/screens/main_shell_screen.dart`, `lib/features/settings/screens/settings_screen.dart`, `test/sync_awareness_test.dart` (new), `CHANGELOG.md`.
- **feat(sync): sync runs in the background with web-parity status chrome — the blocking "Catching up…" lock is gone.** The opaque full-screen catch-up overlay (AbsorbPointer and all) made the shell unusable during every workspace-entry sync and — worse — sat silently indeterminate through the multi-minute parts: a first-sync restore downloads the server snapshot (the operator's real workspace: 163 MB at ~0.8 MB/s ≈ 3½ minutes) with zero progress signal, and a 30 s receive timeout could kill the transfer mid-stream. The redesign, mirroring the web client's sync panel (the SyncStatusHero family): **(1) the overlay retires** — `CatchUpOverlay` is deleted; entering a workspace renders the shell immediately and the pull runs underneath; **(2) a thin delay-gated top progress bar** (400 ms anti-flash; a fast pull never flashes chrome) — determinate from the catch-up fraction, and the snapshot download now streams byte progress into it ("Downloading snapshot… 45/163 MB"); **(3) the snapshot download rides its own dio options** (`receiveTimeout: Duration.zero` — a multi-minute restore must not die at the shared 30 s ceiling) with an `onSnapshotProgress` hook; **(4) failures surface in a slim, dismissible error banner** (humanized one-sentence messages via the new `humanizeSyncError` — no more raw `DioException` dumps) with Retry — never a modal, never a lock; **(5) the sync detail sheet** (tap the bar) renders the five web states — Up to date · Syncing… · N changes waiting to send · Sync needs attention — plus Try again. `SyncStatusProvider` is rewritten around `SyncPhase` (upToDate/syncing/waiting/attention) with the pending outbox count fed by the new `SyncV2Service.pendingOutboxCount()`. **Verification**: `sync_status_provider_test` (7 pins), new `sync_status_widgets_test` (6 — delay gate, determinate/indeterminate, never-blocking interaction, banner retry/dismiss, sheet states), new `sync_error_message_test` (humanizer arms), `flutter analyze` clean.
  - Files: `lib/features/home/providers/sync_status_provider.dart` (rewritten), `lib/shared/widgets/sync_status.dart` (new), `lib/shared/widgets/catch_up_overlay.dart` (deleted), `lib/app.dart`, `lib/features/auth/providers/auth_provider.dart`, `lib/core/utils/sync_error_message.dart` (new), `test/sync_status_provider_test.dart` (rewritten), `test/sync_status_widgets_test.dart` (new), `test/sync_error_message_test.dart` (new), `test/catch_up_overlay_test.dart` (deleted), `CHANGELOG.md`.
- **fix(tasks): the bucket segment strip scrolls horizontally — labels no longer crush into per-character wraps at phone width.** Six segments (Today/Upcoming/Someday/All/Undated/Completed) exceeded a 430 dp row; `SegmentedButton` squeezed its segments until "Today" stacked one letter per line (2026-12-07 audit capture). The strip now sizes to its content inside a horizontal `SingleChildScrollView`.
  - Files: `lib/features/tasks/screens/tasks_screen.dart`, `CHANGELOG.md`.
- **fix(sync): the snapshot-image build maps `class_member_set` across the local/image schema split — client checkpoints upload again.** `_populateV2Snapshot` copied membership tables verbatim, but the local projection keys `class_member_set` by `node_uuid` while the snapshot image (TS store schema) keys by `node_id` — on any workspace with class members the INSERT failed, the build returned null, and the auto-upload silently never happened (the audit caught it live: two `buildV2SnapshotFile failed` logs after otherwise-healthy pulls). The copy now maps the column explicitly. **Verification**: new pin in `sync_snapshot_auto_upload_test` builds an image from a workspace with a class assignment and reads the row back keyed by `node_id`. Gate: analyze clean, full `flutter test` 1453 green.
  - Files: `lib/data/repositories/node_cache_repository.dart`, `test/sync_snapshot_auto_upload_test.dart`, `CHANGELOG.md`.
- **fix(protocol): the mention parser tolerates the retired captured-text keys on read — a real pull no longer dies on the immutable log's older entries.** The content-grammar strictness ported the NEW zod `.strict()` shape as a read-time rejection, but the op log is immutable and still carries pre-`customLabel` mentions (`text`/`displayText`) — the audit's live walk died mid-pull with `FormatException: mention: unknown key text`, aborting the catch-up (the TS reference only enforces the strict shape at authoring; reads compute the label at render time). `MentionToken.fromJson` now accepts the retired keys, reads nothing from them (the label stays the render-time `customLabel ??` display-name rule), and `toJson` never re-emits them. The lockstep pin moves to the new contract: retired keys read-and-drop, genuinely unknown keys still reject. **Verification**: `content_tokens_test` + `content_lockstep_test` pins; full gate green.
  - Files: `lib/domain/models/content/content_token.dart`, `test/content_tokens_test.dart`, `test/content_lockstep_test.dart`, `docs/lockstep-debt.md`, `CHANGELOG.md`.
- **fix(store): workspace-scaling `IN (…)` queries run in batches — a large-workspace restore no longer dies on SQLite's variable cap.** The live audit's next finding: the snapshot readers (`readSnapshot`, `readNodesFromSnapshotDatabase`) built one `IN (…)` with a placeholder per node, and the operator's workspace (tens of thousands of nodes) overflowed `SQLITE_MAX_VARIABLES` — the restore died with `SqfliteFfiException`, the pull failed, and first sync went around in the retry banner. The same unbounded pattern lurked in the subtree hard-purge, the FTS row drops, the search reindex, `getByUuids`, and `trashRootIds`. A shared `rawQueryInBatches` helper (`IN (?)` template token, default 400-id batches, test-tweakable) now backs every list that scales with the workspace; the edge purge (which binds the list twice) halves its batch. **Verification**: new pin in `node_cache_repository_test` restores a 950-node snapshot across three batches and asserts every membership/property row survives. Gate: analyze clean, full `flutter test` 1451 green.
  - Files: `lib/data/repositories/node_cache_repository.dart`, `test/node_cache_repository_test.dart`, `CHANGELOG.md`.
- **fix(sync): the snapshot download asks for identity encoding — the completeness check no longer misfires on gzipped wire length.** The audit's live walk exposed the root behind the "stuck on Catching up" first sync: the operator's server gzips the checkpoint blob (an encrypted SQLite image — incompressible, so gzip only adds ~49 KB of overhead), and the client's strict `written == content-length` check compared the DECODED byte count against the WIRE length (163,115,036 decoded vs 163,164,839 declared) — every restore failed as "download incomplete". The download now sends `Accept-Encoding: identity` (both ends skip the wasted compression; the wire length then matches the declared one) and the strict check stands down when a response carries a non-identity `Content-Encoding` (transparent decoding makes the wire length meaningless; the restore itself still validates the image). **Verification**: `relay_snapshot_download_test` gains two pins — a content-encoded shortfall against the wire length completes, and the request demonstrably asks for identity; the identity short-read pin still throws. Gate: analyze clean, full `flutter test` green.
  - Files: `lib/data/repositories/relay_client.dart`, `test/relay_snapshot_download_test.dart`, `CHANGELOG.md`.
- **fix(sync): three engine fixes the audit surfaced — local-first echo, a pull re-entrancy guard, and no more modal API-error dialogs.** **(1) Local-first echo (TS `enqueue` parity)**: `SyncV2Service.enqueue` now applies the envelope to the derived cache (and records it `is_local=1`) at enqueue time, keeping the outbox row pending until the server acks — offline quick captures and edits appear in Inbox/home immediately and survive restarts, converging with `packages/sync`'s "applied to the store immediately" contract (`_applyAndRecordLocal`; the post-push path stays, idempotent; the push watermark still advances only on ack). The flush suite's fail-push pin moves to the new semantic: the cache keeps the write, the outbox row stays pending. **(2) `pull()` re-entrancy**: the in-flight flag now goes up synchronously before the first await — the cold-start triple kick (workspace-entry pull + connectivity/lifecycle pull + WS-hello pull) coalesces instead of stacking double catch-up traffic; new pin holds a catch-up page open behind a gate and proves the interleaved pull no-ops. **(3) `ApiErrorReporter` shows no dialog**: the modal AlertDialog it popped for every API error ≥400 (stacking per failed request, interrupting whatever the user was doing) is removed — failures are for the log file and the contextual sync surfaces. Also humanized: the editor's save error and the offline-sync snackbar. **Verification**: `sync_v2_flush_test` + `sync_v2_pull_test` (new guard pin) green; full `flutter test` green.
  - Files: `lib/domain/services/sync_v2_service.dart`, `lib/data/repositories/relay_client.dart`, `lib/core/api/error_reporter.dart`, `lib/features/editor/screens/node_editor_screen.dart`, `lib/native/offline_sync.dart`, `test/sync_v2_flush_test.dart`, `test/sync_v2_pull_test.dart`, `CHANGELOG.md`.

## 2026-12-04

- **fix(citekeys): the title-word-limit `if` gains its braces — the nightly Android gate's one `curly_braces_in_flow_control_structures` lint, red since the citekey port landed.** Formatting-only; no behavior change. **Verification**: `dart analyze lib/domain/services/citekey.dart` clean (the host Flutter SDK predates the pubspec floor, the 2026-11-24 posture), then `flutter-android.yml` dispatched against main and watched to completion — analyze + test + build green.
  - Files: `lib/domain/services/citekey.dart`, `CHANGELOG.md`.

## 2026-12-02

- **fix(query): the query compiler's derived-default arm converges with the normative effective read — extends-inherited bindings derive, and the R4 scope gate applies (the TS reference fix, ported in lockstep).** The compiler port carried the same two divergences the differential oracle pinned against the TS compiler: the derived arm joined `class_property` on the node's OWN classes only (a subclass node missed an ancestor's binding default — the SCHEMA.md PG4 diamond rule derives it), and it had no R4 scope gate (a schema whose `scopeClassIds` was narrowed after the bind still derived its default in queries while the panel showed nothing). Both arms (`_effectiveValueCtes` and the aggregation path's `_effectiveValueSql`) now resolve bindings through the self-inclusive `class_hierarchy` closure and require the node's extends-aware class closure to intersect the schema's `scope_class_ids` (`NULL` = global) — method-for-method with the TS fix. The query-golden corpus gains two cases pinning both arms through both runners (an extends-inherited default deriving through a subclass member; a post-bind scope narrowing excluding the direct members while the in-scope subclass member still inherits) — expectations regenerated with the TS runner (`scripts/query/gen-golden.mjs`, which now seeds the `scope_class_ids` column), no pre-existing expectation moved, the byte-pin updated; the golden replay's property_schema seed carries the new column. **Verification**: the local gate cannot run on this host (the dev Flutter 3.44.6 predates the pubspec SDK floor, the 2026-11-24 precedent), so the golden corpus was replayed through the ported Dart compiler with real SQLite execution off-host-SDK — 50 plain + 2 aggregate cases green, the two new pins included, `dart analyze` clean on the compiler chain; `flutter analyze`/`flutter test` ride the `flutter-android.yml` gate on the next push/PR touching the client or packages.
  - Files: `lib/domain/query/query_compiler.dart`, `scripts/query/gen-golden.mjs`, `test/fixtures/query/query-golden.json`, `test/query_golden_test.dart`, `test/query_compiler_test.dart`, `CHANGELOG.md`.
- **feat(protocol): the derived-citekey read replicates the TS reference — the pattern language, the generation/collision algorithm, and the cutover authority's library derivation, pinned to the shared golden vectors and gated on the same `citekeyAuthority` settings flag.** The Flutter half of the citekey-authority flip (SCHEMA.md "Citations — citekey authority"): `lib/domain/services/citekey.dart` ports `packages/domain/src/citekey.ts` 1:1 (pattern compile with the exact error contract, render, `generateCitekey` with the case-insensitive a/b/…/z/aa… collision suffix, the uncompilable-pattern default fallback, the valid-empty-stays-empty rule) and `lib/domain/services/citekey_derive.dart` ports `citekey-derive.ts` (`deriveLibraryCitekeys` — pinned keys reserve their spelling verbatim, case-insensitively, BEFORE any derivation; unpinned nodes take the first free suffix in NODE-ID ORDER, the replica-independent tie-break — plus `derivedCitekeyFingerprint`, byte-identical JSON to the TS `JSON.stringify`). The flag wiring is the `DerivedCitekeyMemo` gate: `citekeyAuthorityOf` reads the sources feature settings record (`legacy` default — absent row/key reads legacy and the stored values rule, byte-identical to before; the migration script owns the flip), and under `derived` the memo computes on read under the complete-inputs fingerprint (any metadata edit, pin flip, pattern change, or membership change invalidates; `reset()` + recompute yields identical output). One documented port boundary: Dart has no built-in NFD and the app carries no normalization dependency, so the `:lower` ASCII-fold rides a generated canonical-decomposition table covering the Latin script ranges (Latin-1 Supplement, Extended-A/B, Extended Additional — every realistic author-name range and every golden vector; a letter without an NFD decomposition passes through untouched, exactly the reference behavior). **No wire/protocol/seed change, no UI** — Flutter has no citekey display surface yet, so the tested module + the gate land engine-first (the displayTemplate render-pending precedent) and the store adapter lands with the first surface that needs it; the flip is unblocked for Flutter users. **Verification**: `test/citekey_vectors_test.dart` consumes `citekey-pattern.json` + `citekey-generate.json` + `citekey-derive.json` IN PLACE from `packages/domain/fixtures/sources/` (the GTK task-semantics precedent — no vendored copy): every vector, the reversed-input determinism arms, the fingerprint input-coverage pins, and the flag-gate/memo scenarios. The local Flutter gate cannot run on this host (the dev Flutter 3.44.6 / Dart 3.12.2 predates the dependency floor — `cupertino_ui` requires Dart ≥3.13, the 2026-11-24 posture), so the modules were executed directly: a standalone Dart harness ran every vector + the gate/fingerprint pins against the real modules (70 checks green), and `dart format` normalized the files; `flutter analyze` + `flutter test` ride the next CI run (the `flutter-android.yml` gate), per the established precedent for SDK-blocked slices.
  - Files: `lib/domain/services/citekey.dart` (new), `lib/domain/services/citekey_derive.dart` (new), `test/citekey_vectors_test.dart` (new), `AGENTS.md`, `CHANGELOG.md`.

## 2026-11-24

- **fix(tasks): the task date rules align with the web — Scheduled-only tasks now remind and surface.** Three private copies of a deadline-only due-date helper (the tasks screen, the home-screen widget service, the boot reminder reschedule) meant a task carrying ONLY a Scheduled date got no Android reminder and never surfaced in the widget's today list — while the web (the source of truth) treats Scheduled as the primary driving date. The new shared `lib/domain/services/task_dates.dart` owns BOTH web rules, deliberately different: `taskDueDate` is the display/grouping date (the web buckets' rule — the EARLIEST of Scheduled/Deadline, legacy `due_date`/`deadline` keys as fallbacks) and `taskReminderDate` is the reminder moment (the web reminder rule, the Google Tasks model — Scheduled WINS when set, else Deadline, legacy `scheduled`/`reminder` keys behind them). The tasks screen's buckets/snooze read the former, its reminder scheduling and post-completion reschedule the latter; the widget service and the boot reschedule consume the matching rule; the three private copies retired. **Verification**: new `test/task_dates_test.dart` (9 specs — both rules' precedence, the earliest-wins arm, the legacy fallbacks, DateTime passthrough, garbage-reads-null); the local gate cannot run on this host (the dev Flutter 3.44.6 predates the pubspec SDK floor), so `flutter-android.yml` was dispatched against the pushed branch and watched to completion (analyze + test), the 2026-11-17 precedent.
  - Files: `lib/domain/services/task_dates.dart` (new), `lib/features/tasks/screens/tasks_screen.dart`, `lib/native/widget_service.dart`, `lib/native/background_sync.dart`, `test/task_dates_test.dart` (new), `CHANGELOG.md`.

## 2026-11-26

- **feat(protocol): the property `display` render contract gains the `"pill"` value (lockstep slice — web renders, this client accepts and persists).** The TS reference's `propertySchema.create/update` `display` enum extends to `panel | bullet | inline | pill`; the strict payload validators (both create and update) accept the new value and the canonical `property-schema-display-pill.json` fixture (byte-identical copy, the fixture-drift law) replays through the appliers — a datetime schema creates WITH `pill`, a select updates to it, a boolean creates with it, and a present-null update clears back to the panel default (the new `fixture_replay_test.dart` scenario pins the persistence lifecycle). Pill rendering is a web surface; this client stores the value (render-pending, the displayTemplate precedent). Verification: the local Flutter gate cannot run on this host (the SDK predates the pubspec floor), so `flutter-android.yml` is dispatched against the pushed branch and watched, the 2026-11-17 precedent.

## 2026-11-17

- **chore(signing): new upload keystore — the previous signing material was unrecoverable.** The old key lived only as write-only GitHub secrets on the archived `notees-flutter` repo; no local copy exists, and the app is not on Google Play (no Play App Signing fallback). A fresh keypair (`notees-upload`, RSA 4096, 10000 days) was generated and set as the `ANDROID_KEYSTORE_*` secrets on the monorepo. **Consequence:** the first release signed with this key cannot update over older installs (Android signature mismatch) — uninstall + reinstall is required (safe: Notees is sync-first, data re-syncs from the server). The keystore and passwords live in the owner's local keystore store (0600 README beside the `.jks`).
  - Files: none in-tree (GitHub secrets + owner-local key material); the monorepo's `flutter-android.yml` consumes the same four names unchanged.
  - Verification: keystore validates (`keytool -list`); all four secrets listed on `miquelrosell99/notees`.

- **feat(crypto): the KDF record's scrypt parameters are honored at unwrap — the record is the versioned KDF contract in code.** `unwrapMasterKey` used to derive with the module's hardcoded scrypt constants, ignoring the record's own `N/r/p` (parsed by `KdfRecord.fromJson` then discarded): a strengthened server-side record would have failed the verifier as a "wrong password" on every shipped client. The unwrap now derives with the record-carried parameters via `deriveScryptKeyBytes(password, salt, n:, r:, p:)`, validated against the TS reference's accepted window before any scratch is allocated (N a power of two, 2^14 ≤ N ≤ 2^18, r ≤ 8, p ≤ 4) — out-of-window records throw instead of unwrapping under a weak KDF or allocating hostile scratch. `createKdfRecord`'s minting defaults are unchanged. New pins in `test/payload_crypto_test.dart`: a record minted at N=2^14 opens (defaults-derivation would fail the verifier, so a pass proves the record wins) and five out-of-window shapes fail loud before any derivation. **Verification**: the dev host's Flutter SDK (3.44.6) predates the pubspec SDK floor, so the local gate can't run — `flutter-android.yml` was dispatched against the pushed ref and watched to completion (analyze + test inside the CI run); the Dart edits were kept minimal and syntax-verified.
  - Files: `lib/domain/models/relay/payload_crypto.dart`, `test/payload_crypto_test.dart`, `CHANGELOG.md`.

- **chore(release,ci): monorepo reunification (ADR-002) — release tags are now
  `flutter-v*`, the workflows live at the repo root, and the APK version
  derivation is prefix-aware.** The five Notees client repos merged into
  `miquelrosell99/notees` under `clients/`; the core keeps plain `v*` tags and
  each client prefixes its own (`flutter-v*`, `gtk-v*`, ...). Concretely:
  `.github/workflows/android.yml` → `.github/workflows/flutter-android.yml`
  and `.github/workflows/release.yml` →
  `.github/workflows/release-flutter.yml` at the monorepo root, with the PR
  gate path-filtered to `clients/flutter/**` + `packages/**` (a package or
  fixture-corpus change re-runs the Flutter gate — lockstep). The release
  workflow gains a guard job that fails a `flutter-v*` tag whose commit
  touches no `clients/flutter/` file, and the tag→version derivation strips
  the component prefix before applying the documented rule (`flutter-v2.0.0-m11`
  → versionName `2.0.0-m11`, versionCode `2000011` — byte-for-byte what
  `v2.0.0-m11` produced). Production signing stays tag-only, now guarded
  against `flutter-v*` refs; the keystore secrets are unchanged
  (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`,
  `ANDROID_KEY_PASSWORD` — values migrate to the monorepo repo settings). The
  `packaging/arch/` PKGBUILD builds from the monorepo (`flutter-v${pkgver}`
  tag tarballs at `miquelrosell99/notees`, sources under `clients/flutter/`).
  The new root `fixture-drift.yml` gate sha256-compares the canonical corpus
  (`packages/protocol/fixtures/`) against `test/fixtures/wire/` on every
  corpus-touching push/PR — a fixture change must land in all copies in one
  commit. `trigger-ci-build.sh` dispatches the renamed `flutter-android.yml`.
  No app code change.

## 2026-11-10

- **feat(sync,settings): local-first derived rebuild — an offline rebuild
  from the durable envelope archive, a mobile-only capability** (the web
  client has no local archive and no manual rebuild; its rebuild is the
  restoreEpoch server round-trip). `SyncV2Service.rebuildLocalDerivedState()`
  wipes the derived tables (`_cache.clear()`) and replays the full local
  `relay_operations` log — server and local ops, HLC-ordered with a rowid
  tiebreak, in bounded batches — through the same appliers live apply uses,
  fully offline (zero relay/dio traffic). `$e` payloads ride the exact live
  decrypt path (extracted shared chokepoint `_decryptForApply`): a keyed
  session decrypts through the custody workspace key; a locked session skips
  encrypted rows with the counted locked semantic. Watermarks are preserved
  (they describe server cursors/received HLC, independent of the derived
  tables; the archive holds exactly the applied ops), the replay runs
  without the applied-id dedupe (the dedupe table IS the archive) and
  without re-recording, applier-level StoreErrors skip with a log like live
  apply, and a mid-replay failure leaves the cleared store cleared and
  reports loud — the operation is idempotent, so re-running finishes the
  job. A new `_flushInFlight` guard (plus the existing pull guard) makes the
  rebuild refuse to run while a pull/flush/rebuild is in flight. Settings →
  Sync gains a "Rebuild local data" tile with a confirm sheet (busy state,
  replay-count / error SnackBar). The restoreEpoch resync path is untouched
  (a wiped server must still be re-fetched). Scoped gates green
  (convergence-after-corruption vs a fresh-apply baseline, zero-network
  proof via a throwing relay, local-op inclusion, watermark preservation,
  E2EE keyed + locked arms incl. a raw `$e` archive row, in-flight refusal,
  mid-replay failure + idempotent re-run, confirm-sheet widget test); the
  full sync suites confirm the epoch path and live apply are unchanged.
  `flutter analyze` clean. Follow-up (noted, out of scope): `relay_operations`
  is unbounded — pruning ops covered by a durable snapshot watermark.

- **feat(capture,sync): background asset uploads — the `pending_asset` queue,
  a mobile-specific reliability layer with no web equivalent** (the web
  client uploads inline, one attempt, no queue: asset-transport.ts — a
  failed upload there drops the file; mobile matched that failure mode until
  now). Captures (photos, shared images, audio) that fail to upload — or are
  taken offline — now persist into a new `pending_asset` table (schema v45:
  file path under the app-documents pending-assets dir, target node/parent,
  mime, size, retry state, backoff schedule) and drain automatically instead
  of dropping: Settings → Sync shows "Pending uploads" (waiting/failed
  counts) with a dead-letter sheet (retry-now / discard). The drain runs in
  the 15-min WorkManager task after flush, before pull (attach targets exist
  server-side; `NetworkType.connected` unchanged, the SQLCipher skip covers
  it like all local-DB work) and in the foreground on connectivity restore /
  app start via OfflineSync. State machine per row: target node not yet
  synced → defer to the next round; attach 4xx (node missing server-side) →
  retry next round, no backoff; upload 5xx/network → exponential backoff via
  `next_attempt_at`; 6 attempts → `failed` dead letter. Server caps (50 MB
  media / 100 MB docs, assets.ts) are enforced at enqueue — over-cap captures
  keep the fail-loud path. Uploads stream the file from disk
  (`AssetRepository.uploadPath`; plaintext rides `MultipartFile.fromFile`,
  never a whole-file read); sealing uses the session workspace key —
  foreground the custody cache's active key, background a defensive
  restore (`restoreMasterKeyFromStorage` + `ensureWorkspaceKey`) where ANY
  custody error degrades the round to keyless plaintext (legal on the wire,
  never a crash) — flutter_secure_storage in a WorkManager isolate is
  UNVERIFIED on device, hence the defensive design. Scoped gates green
  (enqueue offline/failure/caps, drain order, defer, attach-4xx retry, 5xx
  backoff, dead-letter + retry/discard, sealed background drain, custody
  failure fallback, worker order, SQLCipher skip gate, sheet widget test);
  `flutter analyze` clean.

- **feat(sync): snapshot auto-upload after a successful pull — the
  `maybeUploadSnapshot` port, closing the last snapshot-upload gap.** Mobile
  now best-effort uploads a client checkpoint at the end of every successful
  `pull()` (HTTP catch-up and WS-hello resync alike), gated exactly like the
  web engine: local `receivedHlc` must be ahead of both the server snapshot's
  HLC (or the server has none) and this device's durable
  `uploadedSnapshotHlc` watermark — a new nullable column pair on
  `sync_watermark` (schema v44, upsert-preserved across per-page watermark
  writes; dropped with the row on restoreEpoch resync, so a wiped relay gets
  re-covered). The quarantine gate is wired as a documented always-false
  hook (`hasQuarantinedEnvelopes` — mobile has no quarantine list yet). The
  covering HLC semantics are fixed: the upload covers the RECEIVED watermark
  (web parity), not the pushed one. Size rules carry the web constants with
  `sync-engine.ts parity` annotations: VACUUM-compact the image at ≥32 MiB
  raw, single PUT at ≤48 MiB sealed, 64 MiB multipart parts above, pre-flight
  skip at ≥256 MiB sealed, and a 413 reported once per session, never failing
  the pull. The pipeline is file-based, symmetric to the restore pipeline:
  `buildV2SnapshotFile` builds the image in a temp file without reading it
  into RAM, `encryptBytesToFile` seals file→file, the single PUT streams the
  file body, multipart parts are read from disk, and every temp file is
  deleted in a `finally` (peak ≈ 2× part size). Auto-upload is additionally
  gated to unmetered connections by default (Android-convention heuristic in
  `ConnectivityProvider.unmetered`; mobile/satellite read metered, offline
  never unmetered) behind a new Settings → Sync switch, "Upload checkpoints
  on Wi-Fi only" (default ON, persisted in SettingsProvider); the gate is a
  `bool Function()` composed in `app.dart` and injected into the sync
  service, and the explicit Settings-tile trigger bypasses it and keeps its
  SnackBar. The 15-min WorkManager pull inherits the gate automatically
  (upload runs inside `pull()`; the worker's NetworkType constraint is
  untouched). Scoped gates green (new auto-upload matrix — watermark gates,
  transport selection, size rules, 413/oversize warn-once, network gate,
  temp cleanup, watermark persistence across a service rebuild — plus the
  sync pull/e2ee/realtime suites); `flutter analyze` clean.

- **fix(sync,api): the first-sync snapshot pipeline is file-based, logging no
  longer materializes bodies, and pull failures surface with retry.** A
  ~1.2M-op workspace ships as a 160MB sealed snapshot; the old path buffered
  it ~4× in RAM (dio bytes + `decryptBytes` sublist copies + restore input)
  and the stock `LogInterceptor(responseBody: true)` stringified the binary
  response into a ~700MB string — together an OOM/freeze on phones. Now: (1)
  `createApiClient` swaps the dio `LogInterceptor` for a trimming interceptor
  (`TrimmingLogInterceptor`) that logs one line per request/response, caps
  String/JSON bodies at 1000 chars, and logs binary bodies by byte length
  only — never `toString()` on bytes; `ApiErrorReporter` hardens the same
  way. (2) The snapshot restore pipeline streams to disk:
  `RelayClient.downloadSnapshotData` writes the blob chunk-by-chunk to a temp
  file (content-length verified, `RelayException` on non-2xx, partial files
  deleted), `decryptBytesToFile` decrypts sealed→plain temp file with
  zero-copy sublist views and a reused output buffer (peak ≈ 2× snapshot:
  ciphertext + plaintext buffers, everything else on disk), and
  `NodeCacheRepository.restoreFromSnapshotFile` opens the plaintext file
  directly; the sealed temp file is deleted before the restore and every
  temp file is removed in a `finally`. The skip-with-counted-warning
  semantics (plaintext image for a keyed workspace, sealed blob when keyless)
  are unchanged. (3) A failed first pull no longer vanishes into debugPrint:
  the catching-up overlay switches to error mode with the message plus Retry
  (re-runs the workspace pull via `AuthProvider.retryWorkspacePull`) and
  Dismiss; the overlay's safety-net backstop rises 60s → 10 minutes (a legit
  first-sync restore takes minutes) and error mode cancels it entirely — a
  surfaced failure stays until the user acts. Scoped gates green (new
  trimming-interceptor/download/decrypt-file tests, sync pull/e2ee pull
  suites with temp-cleanup assertions, overlay/provider error-mode tests);
  `flutter analyze` clean.

- **feat(auth,sync): persistent master-key custody + the "Catching up…"
  overlay — two web-parity convergences.** (1) The account master key is no
  longer memory-only: `deriveMasterKey` persists the raw 32 key bytes
  (base64, best-effort fire-and-forget, warn-once) to OS-keystore-backed
  secure storage under a new `master_key` record — the counterpart of the web
  client's IndexedDB `notees-custody` persistence (owner decision
  2026-11-04). A stored-token session now restores the master silently
  (`restoreMasterKeyFromStorage`) at boot before workspace resolution, and
  the passwordless token-response branch (2FA-completed challenge) attempts
  the same restore instead of dropping custody, so starting the app within a
  signed-in session no longer re-prompts for the password to unlock
  encrypted workspaces. Session end still reverts to the password:
  `clearCryptoCustody` (sign-out, server switch, local-mode entry) also
  deletes the persisted record. Raw workspace keys stay memory-only. The
  store sits behind an injectable `MasterKeyStore` seam so tests run an
  in-memory fake. (2) The first convergence pull after a workspace session
  begins now shows a full-screen "Catching up…" overlay (the web client's
  `ConnectingScreen`): opaque surface with the app mark, the floored
  "Catching up… N%" label and a determinate bar while pull progress events
  flow, plain indeterminate label otherwise. `SyncStatusProvider` drives it —
  `beginCatchUp`/`updateProgress`/`endCatchUp` — wired from the
  workspace-entry pull in `AuthProvider`, ended on completion, failure, and a
  60s safety-net timeout; later catch-ups outside that path stay silent.
  Scoped gates green (`crypto_custody`, `auth_unlock`, `sync_v2_pull`, the
  new sync-status/overlay tests); `flutter analyze` clean.

- **feat(home,routing): the bottom-bar Cards tab is gone — a drag-pill
  more-sheet takes its place.** The bottom navigation bar drops to four tabs
  (Home, Tasks, Journal, Library) plus Search, and a grab-pill stacked on the
  bar's top edge expands a bottom sheet of secondary targets: Cards, Inbox,
  Graph, Notifications, Settings (tap, upward drag past a small threshold, or
  a fling all open it). The Cards hub is still one tap away — it moves from a
  shell tab to a pushed page: `/cards` builds `CardsScreen` with the standard
  push transition (deep links and the review-session hand-off unchanged), and
  the command palette's Cards action pushes the route instead of switching
  tabs. Tab indices remap (Journal 2, Library 3) with a `MainShellScreen`
  fallback to Home for any stale out-of-range `initialIndex`. Wide layouts
  (≥600dp) keep everything visible: the `NavigationRail` gains the four sheet
  targets directly (nine destinations) and shows no pill. Scoped gate: the
  shell/palette/guard tests green, `flutter analyze` clean.

## 2026-11-09

- **ci(android),deps: the deliberate SDK bump — Flutter 3.47.9 → 3.50.0-0.4.pre
  (Dart 3.14.0-315.3.beta) with the `material_ui` migration.** The 3.50 line
  deprecated `package:flutter/material.dart` in favor of the `material_ui` pub
  package; every material import became a `deprecated_member_use` info on the
  newer analyzer, and infos fail this gate — fixing them required the bump the
  workflow comment already prescribes (pin + pubspec + full gate). **(1) CI
  pin** moves to 3.50.0-0.4.pre with the rationale recorded in the comment;
  the pubspec `sdk: ^3.12.0` constraint still covers the pinned Dart, so it
  stays. (flutter-action validates the version against the named channel's
  release manifest, and the 3.50 line rides the beta channel — the workflow
  says `channel: beta` alongside the pin; the Gradle wrapper rides along at
  9.5.0, the 3.50 template default, since the new flutter-gradle-plugin
  refuses Gradle < 9.3.1, and the AGP pin moves 9.0.1 → 9.3.1, the 3.50
  template default, for the same reason; AGP 9.3.1's release lint crashes
  with an internal JavaDocParser error on plugin sources — a lint bug, not
  a finding — so release builds skip lint, `flutter analyze` remains the
  static gate.) **(2) All 114 material imports** (93 lib + 21 test) now import
  `package:material_ui/material_ui.dart` (new direct dependency, `^1.10.0`).
  **(3) The migration's real API seams:** `dynamic_color` 1.8.1 still built on
  the deprecated SDK material (its `ColorScheme` is a different class from
  material_ui's, breaking `DynamicColorBuilder`'s builder signature) — upgraded
  to 2.1.0, which depends on material_ui itself; the journal calendar's
  `Localizations.override` delegates now take material_ui's
  `GlobalMaterialLocalizations` (flutter_localizations' copy is hidden on that
  import) and `cupertino_ui`'s `GlobalCupertinoLocalizations` (the deprecated
  SDK copy's own pointer, new direct dependency `^1.1.6`), keeping
  flutter_localizations only for `GlobalWidgetsLocalizations`. Local gate on
  the new pin: `flutter analyze` clean (0 issues), full suite green. Also
  replaced the broken local `/root/flutter-sdk` (version file claimed 3.47.6
  but bundled Dart 3.7.2, too old for the pubspec) with the pinned release, so
  the local toolchain now matches CI exactly.

- **fix(routing): break the first-run redirect loop between `/onboarding`
  and `/workspaces`.** A fresh login that was both not-yet-onboarded (the
  per-device `onboarding_completed` flag starts false) and workspace-less
  (empty workspace list, nothing remembered) bounced forever: the onboarding
  guard redirects every path except `/onboarding` to `/onboarding`, and the
  workspace guard redirected every path except `/workspaces` — including
  `/onboarding` — to `/workspaces`, so the two guards ping-ponged until
  go_router threw `GoException: redirect loop detected`. The workspace guard
  now exempts `/onboarding`: the first-run flow runs first (it needs no
  workspace), and finishing it falls through to the workspace management
  view, then the shell. Regression tests pin both halves of the sequence
  (workspace_guard_test).

- **feat(protocol,store): lockstep debt — the readItLater feature toggle, the
  `showInNodeRows` binding flag, and the three-fixture corpus re-vendor (sync
  main 4eaa14c).** Three slices landed on the notees-sync wire and were
  recorded LOCKSTEP-PENDING for the clients; this is the Flutter arm (the GTK
  arm shipped at 58e41e8). **(1) `workspace.feature.set` gains the seventh
  feature id `readItLater`** — a SURFACES-only toggle like `journal` (the
  read-later capture surface; no class family, no archival derivation, LWW row
  only): the strict feature enum accepts it, the retired pre-reshape list
  loses it (journals/library/people/collections stay rejected outright), and
  the applier writes just the `workspace_feature` row (the `isFamilyFeature`
  guard derives nothing). **(2) `class.property.set` gains the optional
  additive boolean `showInNodeRows`** (absent = false; omitted = keep the
  stored flag — the `pinned`/`active` COALESCE-patch semantics, row LWW by
  envelope HLC): the strict payload carries the fifth key (retired keys still
  fail loud), the local store schema bumps v42 → v43 with
  `class_property.show_in_node_rows INTEGER NOT NULL DEFAULT 0` (guarded
  ALTER, the pinned additive-column precedent — existing rows converge by
  default 0), and the binding upsert COALESCE-patches the flag. The node-row
  RENDER consumption stays pending (the displayTemplate precedent: the store
  carries and resolves the wire key, no Flutter surface renders it yet).
  **(3) The fixture corpus re-vendors 51 → 54, byte-identical (sha256) from
  `packages/protocol/fixtures/`**: `workspace-feature-readitlater.json`,
  `class-property-node-rows.json`, and `recurrence-property.json` (the
  dedicated Repeat-property fixture — pure value + value-metadata wire over
  system-seed ids, no payload change; the RR5 grammar port is a separate
  pending slice). Recorded, not fixed out of scope: the sync changelog marks
  `pinned` itself LOCKSTEP-PENDING in clients — Flutter already accepts it
  (payload builder + validator, the v41 additive column, the
  `class-property-pinned.json` replay), so nothing is owed. Tests: the gate's
  coverage list (fixtures_test), dedicated replays (the node-rows LWW +
  COALESCE-patch + unset tail, the readItLater LWW row with no class bits, the
  recurrence values + metadata), payload pins (readItLater acceptance, the
  plural spelling + retired ids still rejected, the 5-key binding builder and
  strict validator), and `schema_v43_test` (fresh-create column shape,
  absent-false default, the COALESCE patch). No SDK on the reference host —
  verification rides the Android CI on the PR.

## 2026-11-05

- **feat(e2ee): the in-session unlock re-prompt (the web W2 flow).** A
  locked session no longer needs a sign-out/sign-in cycle: the fail-loud
  refusal banner on the workspace management view offers an Unlock
  affordance that opens a password dialog (the biometric Lock screen's
  visual patterns — lock container, headline, obscured field, primary
  action; the account email shown in the copy). The dialog calls the new
  `AuthRepository.unlock` → `POST /auth/unlock` (routes-auth.ts:443 —
  returns `{kdf}` only, NO session minted; the same per-IP counter and
  per-account lockout as login), derives the master key into the custody
  holder, and `AuthProvider.unlockWorkspace` re-opens the refused
  workspace in place — fetch-or-ensure, realtime re-evaluated, pull
  kicked, refusal state cleared. Wrong password renders the server
  message as the form error; `account_locked`/`rate_limited` 429s surface
  the retry-after text the same way (the wire error envelope's
  `error.message` is now read, not just the legacy `detail`). The refusal
  paths remember the refused workspace id (`_lockedWorkspaceId`) so the
  re-prompt re-opens exactly what was refused. `docs/lockstep-debt.md`
  updated: only the TS locked-skip cursor rewind remains on the register.
  Tests: `auth_unlock_test` (kdf return, wrong-password form error,
  retry-after message, kdf-less success body) and the management screen's
  new W2 group (banner affordance, dialog error-then-success flow into
  the shell).

- **docs: re-point the reference-repo references at miquelrosell99/notees-sync.**
  The Notees monorepo split 2026-11-05 into notees-sync (core + server) and
  notees-web (web client). The reference implementation, the fixture corpus
  source, and the operations runbooks live in notees-sync now; AGENTS.md and
  the project skills name it (fixture paths unchanged). Gate green:
  flutter analyze, flutter test.

## 2026-11-04

- **feat(graph): the graph view — a minimal force-directed graph with
  query-driven color groups (the deferred Flutter slice).** The app had no
  graph surface at all; the web's collection graph is the reference and
  this slice ports its contract at minimal weight:
  - `lib/domain/graph/graph_model.dart` — the topology model: the node
    set is classes + standalone (parentless or non-embedded) pages ONLY —
    blocks never render as graph nodes, deleted/archived/journal rows
    drop — and the edge families ride the derived `edge` index
    (mention / property / tag; typed links stay out, their target
    resolution is deferred by design) plus the structural parent family.
    An edge endpoint outside the node set rolls up to its nearest
    node-set ancestor (the web `graph.ts` backlinksWithRollup semantics —
    load-bearing because a standalone page's own content is text-only by
    the flatten contract, so the surviving mentions live on embedded
    blocks). Parallel same-family edges collapse into one weighted edge;
    rolled-up self-links drop. Nodes and edges carry deterministic sort
    orders and the incident-edge degree per node. Deliberately not
    ported: the semantic/temporal co-occurrence projections, the
    alias-terminal walk, and the web engine's clustered/mass-aware
    physics.
  - `lib/domain/graph/graph_layout.dart` — the deterministic
    force-directed layout: Fruchterman–Reingold at heart (pairwise
    repulsion, edge attraction toward an ideal distance, a gentle
    centering pull, linear temperature cooling) over a FIXED iteration
    count. The only randomness is the seeded mulberry32 initial
    placement, so the same topology + seed yields identical positions on
    every run and every device — no run-to-run drift, pure functions, the
    topology never mutated.
  - `lib/data/repositories/graph_repository.dart` — the topology's
    read site over the local derived store (offline-local: no server
    reads). Pages ride the Page-role predicate the list surfaces use,
    classes ride `class_cache` (active classes excluded from the page set
    so a class never double-counts).
  - `lib/domain/graph/graph_color_group.dart` — the color-group layer,
    a port of the web's `colorGroups.ts`: each group is a query AST root
    group plus a color; the persisted list order IS the first-match-wins
    priority; evaluation wraps the group in the workspace-scope AST and
    rides the local query runner. The two one-time load migrations port
    the web effect's precedent — a legacy text-DSL `query` string parses
    through the DSL (names resolve against the workspace), a stored v1
    AST rewrites through the pure v1→v2 mapping (no dual-parse); a
    fail-loud error KEEPS the group listed but paints it nowhere.
  - `lib/domain/query/query_ast_v1_migration.dart` — the strict Dart
    port of the monorepo's `scripts/lib/map-query-ast-v1-v2.ts`: the v1
    family hats (`descendantOf`/`*Any`/`*Query`/`*Self`/the `*Set` bits)
    become explicit `member` conditions, `contentSet`/`propertyBetween`/
    `propertyWithin`/the ten created*/updated* types/isClass+isEmbedded
    fold into their parameterized v2 types, not-wrappers/groups/scope/
    sort/aggregation pass through, and unknown shapes fail loud with the
    tree path (v2 input included — double-mapping is a bug, not a no-op).
    `Condition` gains the abstract `type` discriminator the sealed model
    always carried implicitly.
  - `lib/data/repositories/color_group_store.dart` — device-local
    persistence (SharedPreferences, the ViewModeStore idiom): the
    migrated rows re-persist at load so legacy shapes rewrite once.
  - `lib/domain/services/graph_service.dart` — the run site
    (ChangeNotifier, the QueryService seam's twin): owns the topology +
    layout + groups + the evaluated nodeId→color assignment, and rides
    the slice-3 `StoreChangeBus` with a short debounce — every store
    change rebuilds the topology AND re-evaluates the coloring (the web
    `useQueryRun` coalesced re-run twin). Group CRUD parses the DSL
    through the local query surface (fails loud — the sheet shows the
    error), persists, and recolors live on save.
  - `lib/features/graph/` — the screen, wired per the repo's routing
    conventions (`/graph` push route; the command palette gains "Go to
    graph"): a CustomPainter canvas (nodes as labeled circles — group
    colors win over the node's own color token, classes read as rings —
    edges as hairlines, pan/pinch with focal-anchored zoom, tap a node to
    open the editor) plus the color-groups sheet: the list (order = the
    first-match-wins priority), add/edit (label + preset color + the
    query as DSL text — the same grammar the search box accepts), remove,
    live recolor on save. Monochrome base with the preset swatches as the
    only intentional hue, per the repo's design system.
  - Verification: `test/graph_layout_test.dart` (11 pins — run-to-run
    determinism, input-order insensitivity, seed sensitivity, bounded
    finite positions, topology purity, degenerate inputs), the
    `test/graph_topology_test.dart` pins over the seeded ffi store (18 —
    the node-set contract, the rollup, the collapse/degree counts, the
    family filters), `test/graph_color_groups_test.dart` (19 — the
    mapping port's shapes and fail-loud arms, both migrations, the
    first-match-wins evaluation), and `test/graph_service_test.dart`
    (8 — the load migrations and re-persist, CRUD round-trips, the
    live-recolor ride on the store-change bus, the topology rebuild).
    `flutter analyze` 0 errors / 0 warnings; `flutter test` all green.
  - Deviations from the web reference (documented): no semantic/temporal
    edge families, no alias-terminal walk, no clustered physics, and the
    group editor authors queries as DSL text (the slice-4 builder model
    stays the editor's surface — wiring it into the group sheet is a
    follow-up); group rows never carry a DSL string, only the AST, so the
    sheet's edit form starts empty rather than round-tripping the text.

- **fix(protocol): the mention token grammar aligns on the wire contract —
  `customLabel` is the only text a mention stores (the retired `text`/
  `displayText` keys reject outright), matching the GTK `4f8efc3` slice.**
  The strict content grammar's mention branch still mirrored the retired
  captured-text shape: `MentionToken` REQUIRED a `text` key and carried an
  optional `displayText`, `AstBuilder.nodeLink` authored `text`, the legacy
  converter captured the pill label as `text`, and the excerpt derivation +
  the rich-text renderer read `displayText ?? text`. The wire schema and the
  corpus (`mention-custom-label.json`) carry `customLabel` only
  (content-mark.ts `mentionTokenSchema`, zod `.strict()`). Aligned, all
  sites: `MentionToken` is now exactly `{type, targetNodeId, customLabel?
  (1..512), linkId? (uuid), isEmbedded?}` with a strict key set — the retired
  captured-text keys fail loud as unknown keys, like any `.strict()` extra
  (the fail-loud / no-backward-compatibility law); `AstBuilder.nodeLink`
  authors `customLabel` when the user sets a label (the editor's `[[id|label]]`
  text form rides this seam), `toMarkdown` round-trips it; the legacy
  `node_link` conversion maps the pill label to `customLabel`; the renderer
  resolves `customLabel ?? the target's current name ?? the raw id`
  (auto-rename free); `plainTextExcerpt` reads `customLabel`, gains the
  TS-parallel optional `resolveMention` parameter (a bare mention contributes
  nothing without a resolver). The applier/registry path stays map-level
  pass-through by design — `contentAst` rides the derived store byte-intact
  (pinned by a new fixture-replay arm); the edge miner reads `targetNodeId`
  only and needed no change. No wire change: the fixture corpus stays
  byte-pinned, both fixture-count pins untouched.
  - Verification: `test/content_lockstep_test.dart` gains the mention
    grammar group — the `mention-custom-label.json` fixture's actual bytes
    validate through the strict parser with the exact `toJson` wire shape,
    the rejection pins for `text`/`displayText`/unknown keys, the
    `targetNodeId`-uuid and `customLabel` 1..512 bounds, the
    `linkId`/`isEmbedded` type pins, the AstBuilder author-shape pin, and the
    excerpt arms (customLabel wins; a bare mention silent without a resolver,
    resolved with one) — plus the seeded-DB replay arm (the mention rides the
    derived store intact, the edge derives); `test/content_tokens_test.dart`
    and `test/relay_appliers_test.dart` arms that built mentions with the
    retired shape move to the wire shape; the renderer gains the
    customLabel-wins-over-resolver pin. `flutter analyze` 0 errors / 0
    warnings; `flutter test` all green.
  - Lockstep: the mention grammar now matches the TS reference and the GTK
    client exactly; no wire change.

- **perf(query): an invalidation-correct cache for the DSL resolver maps —
  the slice-2 resolver-map caching follow-up.** `QueryService.parseQueryLanguage`
  was rebuilding the three resolver name maps (class registry names,
  property-schema names, node display names) from the local derived store
  on EVERY call — O(workspace) per debounced search-box keystroke. The
  maps are now derived-and-cached state: built once, rebuilt ONLY when the
  slice-3 `StoreChangeBus` fires (every mutation funnel in SyncV2Service
  notifies after its batch applies — the maps invalidate like any other
  projection, no staleness window), with a generation guard so a build
  that races a mid-flight store change discards its result instead of
  caching stale names. `QueryService` subscribes to the bus (injectable
  `storeChanges` stream for tests, the slice-3 widget idiom) and exposes
  `dispose` (wired into the app.dart Provider). Matching semantics are
  untouched: case-insensitive EXACT matches, uuid-order first-wins, the
  raw schema-name known-fields list.
  - Verification: `test/query_resolver_cache_test.dart` (4 pins over the
    real ffi store: two parses without an intervening change reuse the
    maps — one rebuild; a bus notification invalidates — a class added
    after the first parse resolves on the next; a rename funnels through
    the bus — the old display name stops resolving, the new one resolves;
    uuid-order first-wins + case-insensitive exact-match parity on the
    cached maps). `flutter analyze` 0 errors / 0 warnings; `flutter test`
    all green.

- **feat(query): the query-builder sheet over the v2 AST — the
  register-driven condition model port, the mobile builder chrome, and
  authoring through the content-update op path (P3 slice 4).** A faithful
  port of the web's `FilterBlockBuilder` MODEL
  (`apps/web/src/features/collection/filterBlockModel.ts` +
  `filterQuery.ts`), adapted to the mobile idioms (bottom sheet + chips per
  the repo's design system, not a pixel port of the web's flat column
  rows):
  - `lib/domain/query/query_filter_model.dart` — the Odoo register
    ([family][operator][value][target mode]) as pure functions over the v2
    draft AST: `blockView` (the not-wrap sugar view), `familyOf` (the
    19-family taxonomy — `name` joins `content`), the per-member-family
    `memberRegisterOf` (positives/canonical/negatives/set-bit), the
    `operatorOptions` per family (the property family's list adapts to the
    SELECTED schema's type; `type`/`placement` carry NO operator column —
    the boolean single-selector ruling), `operatorOf` (the operator
    column's read + its negation), and the operator-application morphs —
    `applyOperator`, `applyBooleanValue` — implementing the orthogonality
    law: a member operator choice flips ONLY `op` (`in` ⇄ `not-in`) with
    the target riding VERBATIM (ids/query/self — the mode axis never moves),
    the set bits re-materialize `exists`/`not-exists` (no target), the
    content/property/date negatives and the isClass/isEmbedded polarity
    wrap in `not`, and every value payload (picked ids / text / bounds /
    timestamps) carries across the morphs.
  - `lib/domain/query/query_filter_query.dart` — the draft layer
    (`FilterQuery`, `draftOrFactoryAst`, `isFilterInactive`), the
    draft → composed group prune (`filterQueryToGroup` — half-typed rows
    drop, set bits / self target / node fields / `within` survive, emptied
    nested groups and not-wraps drop), the 22-entry add-menu register
    (19 condition families + the AND/OR/NOT constructors, the web's
    FILTER_KIND_OPTIONS 1:1), and `createCondition` (the half-typed
    defaults per family).
  - `lib/domain/query/builder_facts.dart` — the picker-source read model
    (the web `builderFacts.ts` shape): classes + bound properties
    (deduped by schema id) enriched with select options and the
    node-typed target filter; `QueryService.buildFacts` derives it per
    open from the local derived store (`class_cache` + `class_property` +
    `property_schema`).
  - `lib/features/editor/widgets/query_builder_sheet.dart` — the builder
    chrome: the head row carries BOTH switches (the root Match ALL/ANY
    logic toggle + the blocks ⇄ JSON exchange toggle, the web's
    `nt-fb__head`), condition rows are outlined cards (family label /
    property schema pick, the operator dropdown — skipped when the
    register is empty, the typed value control, the target-mode chip
    switch Manual/Query/Self — Self offered only with a hosting page, the
    query mode nesting a recursive group editor), nested groups indent
    under a hairline with their own ALL/ANY header + count, the NOT
    wrapper rides a badge, and the add menu offers the full register.
    Apply composes the draft through the prune (`draftOrFactoryAst`). The
    JSON arm edits the WHOLE token AST verbatim (scope/root/sort/
    aggregation) — the exchange format doubles as the mobile
    AGGREGATION-AUTHORING escape hatch: the full pivot-style aggregation
    builder is deliberately scoped out (slice 3 already renders
    aggregation ASTs; the JSON arm authors them), a documented deviation
    from the web's group-only raw arm (mobile has no saved-views hub).
  - Authoring lands through the existing content-update op path: the
    section gains the tappable "Set a query to see results." affordance
    (and an edit button over the result states) when the seam is threaded;
    `BlockTreeEditor` mounts the live section for a block the query
    system class marks EVEN WITHOUT a payload token (the web's
    QueryNodeSection contract — the class marks the block, the first
    Apply creates the token) and threads `queryFactsLoader` /
    `queryNodePicker` / `onCommitQuery`; `node_editor_screen` commits via
    `update_content` (→ `object.update {contentAst}`, local apply + flush
    + store-bus notify), splicing the AST into the first `query` token or
    appending it (`lib/core/utils/query_tokens.dart`, the web
    `queryTokens.ts` port), updating the in-memory block in step so the
    section re-runs. `AstBuilder.parseInlinePreservingQuery` closes the
    text-form round-trip: the editor's save funnels re-attach the
    preserved `query` tokens at their `[query]` placeholder labels by
    occurrence order, so an autosave never flattens a query token (and
    deleting the label drops the token — the placeholder IS its
    text-form presence).
  - The search feature's existing FilterBottomSheet/FilterChipBar are
    UNTOUCHED: they are the transient search-filter layer (a different
    web surface), while the query builder edits a persisted query token's
    AST — extending them onto the full register model would have bolted
    persistence onto a transient state; the new sheet is the smaller
    coherent change.
  - Verification: `test/query_filter_model_test.dart` — 49 pure-Dart pins
    over the matrix (taxonomy, per-family operator registers, the
    orthogonality law per target mode, the boolean rulings, the prune
    parity, the registers' integrity, the draft state);
    `test/query_token_write_test.dart` — the token splice helpers + the
    round-trip preservation; `test/query_builder_sheet_test.dart` — 14
    widget pins over the faked facts/picker seams (head chrome, the
    add-menu register, operator morphs, the mode switch, AND/OR, the
    prune-on-Apply, the boolean ruling, the NOT badge, the boolean
    property fold, manual + single-slot picks, the JSON arm's aggregation
    round-trip and its error surface); `test/query_node_section_authoring_test.dart`
    — the Set a query affordance, the edit button, and the class-marked
    no-token mount. `flutter analyze` 0 errors / 0 warnings (the beta
    SDK's repo-wide material.dart deprecation infos); `flutter test` all
    green.

- **feat(query): live `query` content-token views in the editor — the
  query-node section with coalesced re-runs on store changes (P3 slice 3).**
  The editor now renders a block's `query` content token as a live result
  section, mirroring the web's `QueryNodeSection.tsx` + `queryRun.ts`:
  - `lib/features/editor/widgets/query_node_section.dart` — the section
    below the block row: the FIRST `query` token's `queryAst` runs through
    the slice-1 QueryService/compiler seam, LOCAL execution only (no server
    reads, offline-correct). The hosting PAGE's node id threads into every
    run's `CompileOptions.selfNodeId` — the first Flutter surface exercising
    the `self` member-target mode, whose compiler fails loud without a
    host. The `useQueryRun` hook ported faithfully: the run identity is
    (astKey, version, selfNodeId) — an already-current identity is skipped
    outright; a store notification while a run is in flight marks the
    section dirty and schedules exactly ONE trailing run (a burst costs at
    most two executions); the last result caches between runs and
    deletions/renames converge without a manual refresh. Render states per
    the web: unspecified (no token / empty match-all) → "Set a query to see
    results."; malformed AST → the invalid-query line (tooltip names the
    error); empty → "No results."; rows per the web row chrome (title, open
    on tap); aggregation ASTs run the new `QueryService.runAggregate` seam
    and render the grouped grid (null cells read as a dash, the
    `formatAggregateCell` parity); the 200-row `QUERY_RESULT_CAP` window +
    "N more — load more".
  - `lib/domain/services/store_change_bus.dart` — the local derived store's
    change bus (singleton broadcast stream, the IntentReceiver idiom): the
    Flutter twin of the web workspace client's `subscribe` notify. Every
    store mutation funnel in `SyncV2Service` notifies after its batch
    applies — the local flush, the serverless flush, catch-up/realtime
    server pages (only when something applied), snapshot restores, and
    `emitLocal` applies (bullet writes, class reorder).
  - `lib/domain/services/query_service.dart` — the `runAggregate` run-site
    addition over the slice-1 runner.
  - `lib/features/editor/widgets/block_tree_editor.dart` — a block whose
    content carries a `query` token mounts the live section below its row
    (indented like the tags row), only when BOTH the service seam AND the
    hosting page id are threaded — the `self` anchor is part of every run's
    identity, so they travel together or not at all; malformed content
    degrades to no section. `lib/features/editor/screens/node_editor_screen.dart`
    passes the provided QueryService, the page's uuid, and the
    render-cascade navigation (a result-row tap opens the node's page — a
    nested query target re-runs through the same path on its own host).
  - Verification: `test/editor_query_node_section_test.dart` — 10 widget
    pins over the faked service seam (no sqflite under testWidgets; the
    DB-backed path is the golden suite's): the render plan (one run
    request, the token's AST verbatim, `selfNodeId` = the hosting page),
    re-run on notify replacing the rows (rename + deletion convergence),
    burst coalescing (two mid-flight notifications → exactly one trailing
    run), the unchanged-identity skip, `selfNodeId` as run identity, the
    unspecified/invalid states never running, the aggregate grid, and the
    BlockTreeEditor mount pins (section under a query-token block with the
    host threaded; no seam → no section). `flutter analyze` 0 errors / 0
    warnings (the beta SDK's repo-wide material.dart deprecation infos, two
    added by the new files); `flutter test` all green.

- **feat(query): the text query DSL port — `parseQueryLanguage` +
  `looksLikeQueryLanguage` over the v2 AST, and the search box routing
  query-language input through it (P3 slice 2).** A strict port of
  `packages/query/src/dsl.ts` (the README "Text query DSL" contract) and
  its `dsl.test.ts` case list (42 parity pins, same grammar + error
  behavior):
  - `lib/domain/query/query_dsl.dart` — the full grammar: `class:` /
    `isClass:` / `isEmbedded:` / `text:` / `name:` / `linked:` /
    `coverAsset:` / `bannerAsset:` / `aliasedNode:` / `prop:<schema><op>val`
    + the bare-schema shorthand (`year:>2010`), the twelve operator tokens
    (longest-first scan), `AND OR NOT ( )` with juxtaposition-AND,
    single/double-quoted phrases with escapes, number coercion, slice-mode
    values (URLs/DOIs/ISO dates survive whole), the injected
    `QueryLanguageResolvers` (class/schema/node name → id is the caller's
    job) and the fail-loud surface: `QueryLanguageError` with the source
    position, unknown fields listing the known ones, unresolvable names,
    per-field operator rejections, unterminated strings, missing values.
    Emits only the slice-1 v2 AST shapes (member ids targets, nodeField
    eq/exists, content/name, property).
  - `lib/domain/services/query_service.dart` — `parseQueryLanguage(text)`:
    the run-site seam building the resolvers from the local derived store
    (the web `/resolve` twin's policy — case-insensitive EXACT matches:
    classes from `class_cache`, property schemas from `property_schema`,
    nodes by the derived display name over active `node_cache` rows,
    `uuid` order first-wins).
  - `lib/features/search/search_query_ast.dart` —
    `searchFiltersToQueryAst(filters, languageAst:)`: the DSL root rides
    the search AST as ONE AND child instead of the plain content-contains
    term (an OR-rooted parse keeps its grouping; the structured filters,
    scope and sort are untouched).
  - `lib/features/search/screens/search_screen.dart` — the search box
    gates on `looksLikeQueryLanguage` (field prefix ex-URL schemes,
    standalone AND/OR/NOT, quoted phrases) and routes query-language input
    through the DSL; plain text keeps the slice-1 content-contains path.
    The DSL fails loud: a parse error lands on the screen's error surface,
    never a silent text-search fallback.
  - Verification: `test/query_dsl_test.dart` (the ported `dsl.test.ts`
    case list, 42 tests) + `test/search_query_language_test.dart` (4
    widget pins: DSL routing, plain-path parity, the fail-loud error
    surface, the heuristic leaving clock-time/URL input on the plain
    path). `flutter analyze` 0 errors / 0 warnings; `flutter test` all
    green. Also clears two latent slice-1 analyze warnings (an unused
    local in `search_screen_local_test.dart`, an unnecessary cast in
    `query_golden_test.dart`).

- **feat(query): query-AST v2 surface — strict parse, the full
  `packages/query` compiler + executor port over the local derived store,
  and the search feature riding local execution (P3 slice 1).** The mobile
  query surface, mirroring the GTK P2 slice 1 pattern:
  - `lib/domain/query/query_ast.dart` — the strict v2 model (sealed classes
    + hand-rolled validators, zod `.strict()` parity: `version: 1` and
    every unknown shape rejects outright — no dual-parse; the op/target
    couplings fail loud: `in`/`not-in` require a target, `exists`/
    `not-exists` forbid one, `exact` pins family `class` + a single-id
    list).
  - `lib/domain/query/query_placeholders.dart` — the `{today}`-style token
    port: local-day → UTC boundary resolution, period bounds, pinned
    `now`, `CompileOptions.selfNodeId`.
  - `lib/domain/query/query_compiler.dart` — the method-for-method
    compiler port: all four scopes, the six condition types, the ten
    member families × ops × three target modes, sort (NULLS-last + id
    tiebreak + NOCASE name), aggregation (`WITH filtered`), count and
    matches, the effective-values CTEs (tombstone-suppressed authored ∪
    binding defaults, `includeDefaults: false` arm), and the date-node-ref
    ISO-date arms — positional params pushed before compose (bind order is
    contract; golden param vectors pin it). The schema deltas from the TS
    reference are isolated + documented in the header (the GTK D1/D2/D6
    precedent): **F1** the `node_cache` renames (`uuid`/`name`/
    `classes_uuid`/`parent_uuid`, `node_uuid` in the property tables,
    `property_schema.uuid`), **F2** `is_active = 1` →
    `is_deleted = 0 AND is_archived = 0` (the local read helpers' archived
    exclusion, pinned in the golden vectors), **F3** the fresh-scope alias
    `m` (the same system-SQLite outer-row shadowing pitfall the GTK port
    hit — the node alias threads through every group/condition method),
    **F4** the parentlessRole demote reads `class_cache` (classes keep
    their config in the registry locally), **F5** the FTS backend is
    `search_index_fts` (+`_docid`).
  - `lib/domain/query/query_runner.dart` — the `execute.ts` port over
    sqflite: `run` (rejects aggregation ASTs), `runAggregate`, `count`,
    `matches`.
  - Schema **v42** (`app_database.dart` + the repository + the relay
    appliers, every delta with its applier tests in
    `test/schema_v42_test.dart`): `node_cache.created_at`/`updated_at`
    (the TS store parity — create stamps both, the mutating ops bump
    updated; the delete-time bump rides the new Node `updatedDate` payload
    slot so it survives restore's full-row re-upsert, writeDate staying
    the row-LWW winner), `node_cache.tag_ids` (recomputeTagIds maintains
    it; migration backfills from the tag OR-Set), `search_index_fts`
    (+`search_index_fts_docid`, FTS5 with the FTS4 probe fallback — the TS
    ftsModule precedent; the indexer projects the diacritic-folded
    plaintext next to the term index; `reindexAll`/`shouldReindexSearch`
    cover it; hard-delete purges it), and the **class-node projection**
    (class.create/update now mirror a node_cache row — the TS store's
    `INSERT OR IGNORE INTO node` parity — so `isClass` conditions and
    class-targeted nested queries see classes; class.update mirrors under
    the row LWW; delete/restore keep the registry mirror; the replay
    test's fresh-class assertion updated to the projection).
  - The golden corpus `test/fixtures/query/query-golden.json` (sha256-pinned
    under `test/fixtures/query/`, a second fixtures root) — 51 cases over
    one seeded mini-workspace, expectations GENERATED by the TS reference
    runner (`scripts/query/gen-golden.mjs`, better-sqlite3 + the TS store
    schema; the file carries the seed in TS-schema names, the Flutter
    runner maps the renames). Execution parity across every family × mode,
    scopes, sort order vectors, aggregation grids, count, and matches.
  - The search surface: `lib/features/search/search_query_ast.dart` (the
    `SearchFilters → QueryAst` translation — task state rides the taskStatus
    property at the FIXED seeded option ids: open = task ∧ NOT(Done |
    Cancelled), completed = Done | Cancelled; the date range → the
    `created` date condition; sort maps name/createDate, the rest ride the
    id tiebreak), `lib/domain/services/query_service.dart` (the Provider
    seam), and `SearchScreen._search` switched from the Dio endpoint to
    local execution — offline search (null Dio) returns results instead of
    an empty list. The favorites/suggestions chrome is untouched.
  - Test plan: `query_ast_test` (the strict parse matrix), 
    `query_placeholders_test`, `query_compiler_test` (SQL + golden param
    vectors for the subtle bind orders), `query_golden_test` (the 51-case
    TS-parity replay), `query_ast_fixture_test` (the vendored
    `query-ast-v2.json` strict-parses, walks every pinned shape, compiles
    self-hosted; the fail-loud pins), `schema_v42_test` (the applier
    deltas), `search_filters_query_ast_test` + `search_screen_local_test`
    (the translation + the widget level, service seammed per repo
    convention — no sqflite under testWidgets).
  Verification: `flutter analyze` clean (0 errors, 0 warnings; the beta
  SDK's repo-wide `material.dart` deprecation infos are unchanged from
  main's baseline of 115) + full gate green — 1066 tests, all passed.

## 2026-11-05

- **feat(sync,e2ee): lockstep debt — sealed snapshots, chunked uploads, the
  fail-loud locked ruling.** Catches the mobile client up with the
  post-custody monorepo slices (TS reference commits `8b1776b2a`,
  `115d69d32`, `c29ed8c73`, `f0e87d1ef`). (1) SEALED SNAPSHOTS: snapshot meta
  carries `sealed` (`LatestSnapshotResponse.sealed`, WIRE.md `GET
  /relay/v2/snapshot`) and the restore contract ports the TS four-arm rule —
  a keyed client decrypts and restores ONLY a `sealed: true` blob; a keyed
  workspace facing a PLAINTEXT image (a keyless upload or the server's
  content-empty self-heal snapshot, whose derived store skips sealed
  envelopes) SKIPS it with a counted warning instead of restoring an
  empty-store trap and jumping the cursor to `upToSeq` — the log replays
  from the durable cursor; a keyless client restores a plaintext image
  as-is (SQLite-magic probe) and skips a sealed blob the same counted way.
  Snapshot freshness moves to the server-side HLC watermark (TS parity) so
  a skipped snapshot is marked seen — never re-downloaded every pull — while
  the seq cursor stays put. (2) CHUNKED UPLOADS: `RelayClient` gains
  `PUT /snapshot/data/part` + `POST /snapshot/data/commit` (WIRE.md
  multipart contract, ≤64 MiB parts); `SyncV2Service.uploadSnapshot`
  declares `sealed=1` on the single PUT and rides part+commit above the 48
  MiB single-body threshold (both thresholds injectable for tests, the TS
  engine's option parity). (3) FAIL-LOUD RULING (owner decision, supersedes
  keyless-open): a keyed workspace never opens keyless — the
  `store-connection.ts` `resolveWorkspaceKey` ports into
  `lib/core/crypto/crypto_custody.dart` (master-held fetch-or-ensure with a
  wrapped-row probe; no-master sessions probe the row — membership-only);
  `AuthProvider._setActiveWorkspace` resolves custody BEFORE persisting
  anything and a locked refusal throws `EncryptedWorkspaceLockedError`
  ("This workspace is encrypted — sign in with your password to open it.")
  without touching the selection — the boot path catches it separately so
  it can never fall through to the offline keyless open. The workspace
  management view surfaces the refusal as a persistent banner plus lock
  badges from the listing's new `encrypted` flag; password sign-in unlocks.
  `docs/lockstep-debt.md` updated: the unlock re-prompt modal (no
  in-session re-login exists) and the TS locked-skip cursor rewind remain
  the registered debt. Tests: `sync_v2_e2ee_test` grows the
  keyed-plaintext-skip + replay (cursor stays, no re-download), the
  locked-sealed no-re-download, and the single-PUT-vs-multipart upload
  matrix; `crypto_custody_test` grows the `resolveWorkspaceKey`
  decision matrix (five arms pinned).

## 2026-11-03

- **fix(assets): align the asset channel with the shipped server routes
  (`POST /api/assets`, `GET /api/assets/:id`, `/info`).** Review follow-up:
  the plan-05 sealing wiring was correct per its own channel, but the
  channel itself predated the shipped Fastify routes and had drifted — it
  posted the retired `/assets/upload` and parsed the retired snake_case row.
  `AssetRepository` now posts `POST /api/assets` (multipart; attach rides as
  the `objectId` field — `existingNodeUuid`/`parentUuid` both spell "attach
  to this node", the block itself is created by the node-creation path) and
  parses the camelCase response `{assetId, hash, mimeType, size,
  originalName, refs, iv}`; the sealed arm keeps declaring
  `encrypted`/`mimeType`/`iv`. Downloads go through `GET /api/assets/:id`
  with the IV resolving from the caller, then the `x-notees-asset-iv`
  header, then a /info fallback (hash-addressed downloads carry no header);
  `Asset` is the camelCase info row with the category derived client-side
  (the server no longer categorizes); the dead `content` upload field and
  the server's-nonexistent `DELETE` route are dropped; the local-mode
  adoption upload (`LocalAssetService.uploadPendingAssets`) posts the same
  route with `objectId`. The plan-05 crypto rules are untouched: keyed
  uploads seal (tag‖ct, external IV), sealed downloads open through custody,
  keyless stays plaintext, sealed-without-key stays the honest error. A
  `docs/lockstep-debt.md` entry tracks the GTK asset-UI boundary follow-up
  (its `seal_asset_if_keyed`/`open_asset_if_sealed` helpers await a UI
  caller; the GTK repo owns that side). Verification: `flutter analyze`
  clean (0 errors) + full gate green — 896 tests, all passed.

- **feat(e2ee): CAS asset encryption (plan 05, Flutter track) — uploads
  seal and declare, downloads open through custody, keyless stays
  plaintext.** New `lib/domain/models/relay/asset_crypto.dart`
  (`encryptAssetBytes`/`decryptAssetBytes`, pure package:cryptography, no
  KDF) implements the shared blob layout contract byte-for-byte with the
  TS/GTK ports: stored bytes = tag(16) ‖ ct, the IV external as server-side
  asset metadata (the `asset.iv` column, b64u on the wire) — no wire/protocol
  change, the fixture corpus is untouched. `Asset` gains the `iv` field and
  `AssetRepository` seals the rules: `uploadFile` encrypts when the custody
  cache holds the active workspace's key and declares the upload
  (`encrypted`, declared `mimeType`, `iv`) so the server skips magic-byte
  sniffing; keyless sessions keep the historical plaintext path. A new
  `downloadBytes` opens sealed bytes through the custody key, throws an
  honest `StateError` for sealed-without-key (the widgets' existing error
  text), and lets the GCM authenticity error propagate — never a corrupted
  render. `crypto_custody` gains active-workspace tracking
  (`noteActiveWorkspace` from the auth provider's single workspace-crypto
  write path, `activeWorkspaceKey` for asset I/O); the local-mode adoption
  upload (`LocalAssetService.uploadPendingAssets`) seals under the same
  rule. Verification: `flutter analyze` clean (0 errors) + full gate green —
  892 tests, all passed.

- **feat(protocol): query-AST v2 fixture lockstep — the 51st corpus fixture
  re-vendored (opaque query AST, count pins only).** The monorepo's
  query-AST v2 grammar slice adds `query-ast-v2.json` to the byte-pinned
  corpus: an `object.create` envelope whose content carries a `query` token
  with a v2 `queryAst` (the 64-variant flat condition union folded into 6
  types — one of every v2 condition shape, `version` the literal 2). Clients
  carry query ASTs OPAQUELY, so this arm is corpus re-vendor + gate pins
  only: the fixture lands sha256-verified byte-identical to
  `packages/protocol/fixtures/` (`6a958166…e33e10ff66`, `cmp`-verified) —
  corpus 50 → 51 — and enters `test/fixtures_test.dart`'s envelope-list
  round-trip set (the on-disk-vs-gate coverage test is the count pin). The
  auto-glob all-fixtures replay in `test/fixture_replay_test.dart` picks the
  fixture up unchanged: the `QueryToken` model holds `queryAst` as an
  opaque `Map<String, dynamic>`, so the v2 grammar replays through the
  appliers with no parser/model work. Verification: `flutter analyze` clean
  (0 errors/warnings) + full gate green — 882 tests, all passed.

- **fix(e2ee): skip sealed snapshots when locked (no more keyless restore
  crash) + the lockfile floor checked against CI.** The snapshot restore
  shortcut opened every downloaded blob when no workspace key was installed
  — a sealed (encrypted) snapshot blob then hit `restoreFromSnapshot` as
  garbage and broke the whole pull. The locked state now probes the blob
  for the `SQLite format 3\0` magic first: a sealed blob is skipped with a
  counted warning (the locked `$e` skip semantics — the counter and the
  debugPrint ride the same session count) and the seq cursor stays put so
  catch-up replays the full log; with a key installed the decrypt path is
  unchanged (a decrypt failure stays a loud corruption error). The
  pubspec.lock Dart floor (`>=3.13.0-0`, an artifact of resolving under the
  pre-release SDK — no locked package requires it) was verified against CI:
  the scheduled Android CI resolved it green on a fresh stable 3.47.9
  install this morning, so the floor stays. Verification: +2 cases in
  `test/sync_v2_e2ee_test.dart` (9 in the file: locked + sealed blob ⇒
  green pull, plaintext catch-up applies, the sealed envelope skips, the
  counter reads 2, the cursor lands on the replayed log rather than the
  snapshot's upToSeq shortcut; locked + plaintext snapshot still restores
  via the magic probe); full gate green (pub get + both pub-cache patches +
  analyze + test).

- **feat(e2ee): sibling custody — full decrypt/encrypt at the sync boundary
  (plan-04 Flutter track F1-F6).** The mobile client becomes a full custody
  citizen of the E2EE core, converging with the TS reference and the GTK
  client on the plan-01 `crypto.ts` custody half and the shared locked-sync
  semantic. `pointycastle` (pure Dart, no native code) joins the deps for
  scrypt — `package:cryptography` has none; the KDF wrapper
  (`deriveScryptKeyBytes`, N=131072/r=8/p=1/dkLen=32) lives in
  `lib/domain/models/relay/payload_crypto.dart` alongside the ported custody
  half: `KdfRecord` create/unwrap with the fail-fast verifier
  (HMAC-SHA256 over the DERIVED key, "notees-key-check"), workspace-key
  wrap/unwrap (`iv ‖ tag ‖ ct` b64u — the payload slot's ct stays TAG-FIRST,
  the documented opposite), `encryptPayload`/`encryptEnvelope`/
  `encryptBytes`/`decryptBytes`, and `exportWorkspaceKey`. The plan-01 TS
  golden vector ports with EXACT-string equality — the expected
  salt/wrapped-record/verifier strings were produced independently with
  node:crypto (`test/payload_crypto_test.dart`).
  `RelayClient` gains the custody routes (`GET/PUT /workspaces/:id/key`,
  404 ⇒ null on the GET) and `SyncV2Service` gains the engine boundary:
  decrypt-before-apply at the single remote-apply chokepoint
  (`_applyServerEnvelopes`, catch-up + WS drain both funnel there), a
  sealed COPY at push in `flush()` (outbox row + `_applyLocalAndRecord`
  stay plaintext — encrypt-a-copy), snapshot seal on `uploadSnapshot` and
  decrypt at the restore shortcut (a wrong key fails loud as real
  corruption, `decryptSnapshotOrThrow` parity). The LOCKED semantic matches
  the web/GTK: with no key, remote `$e` envelopes are skipped with a
  counted warning (`lockedSkipCount`), never applied, never thrown — the
  plaintext batch-mates apply and the seq cursor still advances over the
  skipped envelopes (no re-fetch loop). Custody wiring
  (`lib/core/crypto/crypto_custody.dart`, the `crypto-custody.ts` port):
  the login/register kdf record derives the account master key into a
  module-level in-memory slot (never `flutter_secure_storage` — the web's
  memory-only threat model); a verifier mismatch is a login-level error,
  never a silent keyless session, and the token is not persisted for a
  session that failed custody. Workspace open fetch-or-ensures the key
  (shared in-flight flight; a PUT 409 re-fetches and adopts the winner —
  first write wins, no split keys) and installs it on the sync service;
  sign-out / local mode / server switch drop custody. A 2FA-completed
  session has no password at hand and starts locked until a password
  sign-in derives the master (the web's unlock re-prompt is the web
  track's scope). Two real bugs surfaced by the new boundary tests and
  fixed in the same slice: `_applyServerEnvelopes` now iterates the
  decrypted/filtered batch (it re-read the raw list, so ciphertext reached
  the appliers), and snapshot RESTORE routes through the
  `snapshotDbOpener` test seam like the build path; the restore reader
  also gains the documented absent-table tolerance for `class_property`
  (the client-built snapshot schema never carries it, so a client-uploaded
  snapshot previously could not restore). New suites: `sync_v2_e2ee_test`
  (wire ciphertext + plaintext local echo, locked mixed batch, two-device
  convergence, snapshot seal/decrypt round-trip), `relay_key_routes_test`,
  `crypto_custody_test` (login kdf consumption, fetch-or-ensure, 409
  adopt, wrong-master loud error). One Dart async trap pinned along the
  way: a `whenComplete` arrow body returning the map entry it removes
  deadlocks the future on itself — the cleanup callback is a block body.

- **feat(protocol): E2EE fixture lockstep — the encrypted corpus joins the
  gate (decrypt module + gate/replay branches) + the re-vendor's lockstep
  debt (binding `pinned` tier, node-level property assignment, the heading
  token's excerpt recursion).** The wire
  corpus re-vendored 46 → 50 fixtures (sha256-verified byte-identical to
  `packages/protocol/fixtures/`; commit `d9cb6d2`). New module
  `lib/domain/models/relay/payload_crypto.dart`: a `package:cryptography`
  port of `packages/protocol/src/crypto.ts` — unpadded-b64u helpers, the
  `{"$e": {iv, ct}}` slot open with the TAG-FIRST ct layout (`mac =
  raw.sublist(0,16)`, `cipherText = raw.sublist(16)`), AAD
  `${envelope.id}.${envelope.workspaceId}`, and a plaintext passthrough.
  `test/fixtures_test.dart` gains the four new fixtures in the coverage
  lists and the `$e` branch: the raw slot is SHAPE-validated only (the
  apply-time rejection STAYS — sibling custody is plan 04), the decrypted
  plaintext MUST pass the strict op registry. `test/fixture_replay_test.dart`
  decrypts crypto-carrying fixtures before replay (auto-glob included — the
  encrypted fixture is deliberately NOT in `replayExcluded`), with a
  dedicated acceptance test asserting the decrypted replay's derived state
  (page content + icon). The re-vendor also surfaced two undebted protocol
  batches, ported in the same slice: (1) `class.property.set`'s `pinned`
  binary tier flag — the binding row gains the column (schema v41), the
  payload registry/applier persist it (row LWW, omitted keeps, COALESCE
  patch), and the effective read sorts the pinned tier FIRST (alphabetical
  within each tier, unbound authored rows last); (2) the node-level
  assignment ops `property.assign` / `property.unassign` / `property.empty`
  — the `node_property` presence table (schema v41, LWW by the full (hlc,
  actor) tuple, R3 scope eligibility on assign, plain-delete unassign that
  never touches authored values, empty clearing every authored value through
  BOTH tombstone families while keeping the assignment) and the effective
  read's empty-row synthesis (an assigned schema with no rows renders the
  `assigned` empty row; a winning active binding with no rows renders the
  `bound` empty row — scalar types included), which moved four existing
  effective-read test expectations to the TS reference's current semantics
  (a surviving active binding renders valueless after its default is
  cleared / type-drifts / dangles — effective.ts 5c). Also completing the
  committed heading-token slice: `HeadingToken` joins the content model
  (content-mark.ts `headingTokenSchema` port — the excerpt and the
  promotion stringify now recurse into it, fixing the red
  `ast_stringifier_test` heading case the slice left behind), and two
  sync-lifecycle tests now wait on the drain's LAST write (the
  applied-envelope `relay_operations` record lands after the apply's
  derived projections — waiting only for the node row raced the unawaited
  WS drain's tail against tearDown's DB close, deterministic under full-suite
  load), with a shared `waitForAsync` helper. Verification: new
  `test/payload_crypto_test.dart` (11: the fixture vector deep-equals the
  pinned plaintexts, opened payloads pass the strict registry, wrong-AAD /
  tamper / ct‖tag-misread / malformed-slot negatives); +2 acceptance tests
  in `test/fixture_replay_test.dart` (54 in the file: the pinned-row LWW +
  pin-tier ordering, the assignment LWW both orders + unassign-keeps-values
  + empty-keeps-assignment end state); `test/fixtures_test.dart` 56 green
  (coverage lists + the `$e` branch); `test/ast_stringifier_test.dart` 22
  green; `test/realtime_lifecycle_test.dart` 6 + `test/sync_v2_realtime_test.dart`
  5 green. Full gate green (`flutter pub get` + both pub-cache patches +
  `flutter analyze` + `flutter test`). Lockstep context: plan 03, the GTK
  track converges on the same `envelope-encrypted.json` bytes.

- **fix(store): heading tokens — flat-grammar recognition + edge derivation (two pre-existing divergences from the TS reference, found during the tags-are-links port).** (1) `isFlatTokenStream` did not list `heading`, so ANY stored document with a top-level heading token was misclassified as a legacy nested document and run through `legacyAstToTokens` — the `quote` containers were dropped entirely (their mentions lost) and the heading flattened; with `heading` in the flat set the document round-trips verbatim. (2) The edge derivation's content walk recursed into `quote` children but not `heading` children (the TS `edges.ts` walk covers both — mentions inside headings now derive edges). Verification: +1 case in `test/relay_appliers_test.dart` (mentions inside quote AND heading both derive edge rows; 57 in the file, green); `test/content_tokens_test.dart` + `content_lockstep_test.dart` + `tag_unassign_test.dart` re-run clean (58); `flutter analyze` clean.

- **feat(store): tags are links — tag membership joins the edge index (lockstep with the TS reference's 2026-11-03 ruling).** `rebuildEdges` gains the fourth vocabulary kind: one `type='tag'` edge per tag, derived from the node's derived tag list (`tagsUuid`), so a tagged node links to its tag exactly like a content mention — the tag page's backlinks list every tagged source. The two tag write paths now re-derive edges in the same apply: `tag.unassign` (previously re-derived the tag list only) and the re-issued `object.create` add carrier (previously skipped every tree side effect). The fresh `object.create` also re-derives once after the membership OR-Sets land — closing a TS-parity gap where a new node's edges (content mentions on embedded blocks, property values, tags) were never derived until an `object.update` touched it. Class assignment and `class_link` chips stay OUT of the index (the paired ruling — a class marker, not a node link). Verification: +2 cases in `test/tag_unassign_test.dart` (derive/untag/re-add edge rows; the tag page backlinks the tagged source; 9 in the file, green); `flutter analyze` clean on the touched files. GTK aligns with no change (its derived store never built the reference edge index — no backlinks surface to feed). The web side ships the backlinks/graph surfaces (`backlinksWithRollup`, the Links/Link path query arms, a graph Tags family); the mobile UI's backlink surfaces read the same `edge` table and pick the rows up on their next read-model pass.

## 2026-11-02

- **feat(seed): the task Status schema-level Pending default — lockstep with
  the TS reference's `TASK_FAMILY_SEED.defaultValue` (the 2026-11-02
  derived-default slice).** The `taskFamilySeed` Status entry now carries
  `defaultValue` = the Pending option id (`…0004-…0009`); the
  `workspace.feature.set {feature:"tasks", enabled:true}` seed-ensure writes
  it to the `property_schema.default_value` column JSON-encoded (the
  `'"<uuid>"'` text, the `propertySchema.create/update` appliers' contract).
  Semantics: assigning the task class derives "Pending" at READ time (never
  materialized into property values), so removing the class drops an
  unchanged status automatically; a user-changed status survives as an
  authored row. The effective read (`getEffectiveProperties`) gains the
  read-side option-membership rule (the TS `effective.ts` / query-compiler
  parity): a select/multi_select-typed default whose string value is not
  among the schema's stored options (dangling id after option deletion)
  derives no default row. The editor's `_convertToTask` assign arm stops
  authoring a Pending property write (the web `taskCycle` parity) — the
  block's local copy still carries "Pending" optimistically, mirroring the
  derived read; the reopen/complete toggles keep writing real transitions.
  Files: `lib/domain/models/relay/workspace_features.dart`,
  `lib/domain/services/relay_appliers.dart`,
  `lib/data/repositories/node_cache_repository.dart`,
  `lib/features/editor/screens/node_editor_screen.dart`,
  `test/workspace_features_test.dart` (four new acceptance tests: the
  manifest default, the JSON-encoded ensure write, the derived Pending with
  zero authored rows, the dangling select default).

- **docs(agents): gate economics + host memory discipline in the development
  skill.** Two-tier gate (mirroring the notees monorepo's 2026-10-30 ruling):
  `flutter analyze` + `flutter test` on the touched files are the per-task
  loop; the full gate (pub get + both patch scripts + analyze + full test) is
  blocking at pre-landing, after a rebase onto a moved main, and for
  wire/applier/sync changes. Same pass records the host discipline: one suite
  at a time (never parallel full gates — two OOM the dev host), sequential
  overlapping dispatches, and the load-symptom rule. Files:
  `.agents/skills/notees-flutter-development/SKILL.md`. Docs-only; no code
  surface.

## 2026-10-30

- **feat(seed): the `question`/`plan` deploy-catalog pair — the workflows
  slice-2 sibling manifest (lockstep with the TS reference's seeds.ts).** The
  monorepo's `packages/domain/src/seeds.ts` (commit 0728d80d8) lands two new
  deploy-catalog system classes — `question` (…0001-000000000066) and `plan`
  (…0001-000000000067) — the everyday classes the research workflow reuses,
  in the exact definition/idea/place/project/trip precedent: plain seeds,
  zero wire cost, seed convergence only (five seeds.ts maps; no extends, no
  parentlessRole flag, no displayTemplate, in no pinned roster; enabled by
  default). `SystemClassUuids` gains the two fixed ids; the manifest maps
  resolve them (`systemClassUuids` / `systemClassIcons` /
  `systemClassDisplayNames` — mdiHelpCircleOutline / "Question",
  mdiClipboardTextOutline / "Plan") and the frozen-extends authority's
  `systemClassSeedUuids` carries both (empty parent set — the system lock
  must know every system class UUID). The local workspace seed (serverless
  mode) emits the pair like the #14 follow-up four, so a locally seeded
  workspace no longer misses classes the server seed authors. The parity
  suites pin the manifest so the drift cannot recur:
  `seed_parity_test.dart` gains the workflows-slice-2 group (fixed ids, the
  roster-end slots after …0065, static-map coverage, the plain-seed no-extends
  / no-flag pins, the features.ts gating mirror) and the seed-emission count
  moves 59 → 61; `local_mode_test.dart` pins the new local-seed totals. No
  fixture change (the seed change is server-side).

- **feat(fixtures): the `propertySchema.delete` canonical fixture lands in
  the vendored wire corpus (lockstep with the TS reference's meetingDate
  retirement).** The TS monorepo withdraws the `meetingDate` property (a
  meeting IS-A event and carries the inherited `eventDate`; the class-local
  date duplicate rendered twice) and ships
  `scripts/migrate-meeting-date-retirement.mts`, whose cleanup appends
  `propertySchema.delete` — the schema's soft delete (`active = 0`), an op
  this port's `relay_appliers.dart` has applied since the v2 promotion but
  which never had a canonical fixture. The corpus gains
  `property-schema-delete.json` (byte-identical, sha256
  `90fc9502bfaffc59cd99f3888ccfee3f1d18de742e5e9e7bbeac2f3fdc202d3c`),
  added to `fixtures_test.dart`'s envelope-list round-trip set; the
  auto-discovered replay suite (`fixture_replay_test.dart`) picks it up
  without a hand-written block. The fixture pins arms this port already
  implements: soft delete keeps the row (surviving values still validate
  against the stored type — `PropertySchemaValidationRow`'s deliberate
  no-active-filter parity), a post-delete `property.set` succeeds, and a
  delete of an unknown id is a lenient no-op. **LOCKSTEP SHIPPED
  2026-10-30** — verified with the Flutter 3.50.0-0.3.pre SDK (Dart 3.14,
  satisfying the pubspec's `^3.12.0`): `flutter test
  test/fixtures_test.dart test/fixture_replay_test.dart` → 103 tests, all
  passed (the GTK port's pytest replay is green against the same bytes). No
  app code change — the applier
  already soft-deletes exactly like the fixture pins; the port carries no
  `meetingDate` seed constant (sibling-manifest check, the retirement's
  lockstep law).

## 2026-10-29

- **feat(store): class-level `displayTemplate` — the members' derived-title
  format string (lockstep with the TS reference, store schema v35→v36
  parity).** `class.create`/`class.update` now carry the optional nullable
  `displayTemplate` payload key (strict-schema acceptance, the zod
  `z.string().max(1024).nullish()` parity; pre-change clients reject the
  key, gating mixed writers). Tri-state, exactly like `color`: absent =
  inherit (a re-issued create PRESERVES the stored value), a non-empty
  string = the template, `""` = an explicit opt-out (round-trips as `''`,
  distinct from NULL, and STOPS extends-inheritance for the class and its
  subclasses), present null = clear back to NULL/inherit. The applier maps
  the key to a new `class_cache.display_template` TEXT column (schema
  v39→v40, the registry only — the local store keeps class config in
  `class_cache`, classes have no node_cache row, the parentlessRole
  precedent); display reads go through the new
  `classDisplayTemplate` / `resolveEffectiveDisplayTemplate` repository
  helpers (the TS store's `getClassDisplayTemplate` /
  `resolveEffectiveDisplayTemplate` parity — BFS over `class_extends`
  nearest-first, within-level ties by smallest class id, an own or ancestor
  `''` stops the walk with null; render is this client's own release, so no
  stored-bit projection rides along). The `class-display-template.json`
  fixture is vendored byte-identical (sha256
  `6d654cb70463bb27d90c6bf05006e262868fdebad2ec5c06df508195763a7d8d`)
  into `test/fixtures/wire/`, added to the fixture-parity coverage gate,
  and pinned by a new replay group (create-with-template, inheritance,
  `""` opt-out stop, present-null clear, the seed/ensure re-issue preserve,
  and the update write arms) plus payload-shape acceptance tests. Gate:
  `flutter analyze` clean, `flutter test` all green.
- **feat(store): date-chain delete lock — object.delete fails loud in both
  arms.** Lockstep port of the monorepo's fourth date-chain lock (beside the
  parent/class/embedding locks): `object.delete` targeting a date-chain node
  (the deterministic year/month/day journal id scheme) now throws
  `MoveGuardError` on apply in BOTH arms — soft delete (trash) and
  `permanent: true` (purge) — placed after the node-must-exist check and
  before the class delete routing and any trash/purge write. A date node is
  permanent journal scaffolding under the permanent-address model; clearing
  a day means deleting its content, never the day node. The guard matches
  node ids only (`parseDateNodeId` is prefix-strict), so the locked-system-
  class delete arm is untouched. The `object-delete-date-chain.json` fixture
  is vendored byte-identical (sha256-verified) into `test/fixtures/wire/`,
  added to the replay exclusions + the fixture-parity coverage gate, and
  pinned by a new replay test: the 3-envelope 2024-07-26 chain prefix
  applies cleanly, both delete envelopes throw, and the chain stays live
  with no trash rows. UI: the node long-press action sheet hides Archive
  for date-chain nodes and the shared archive helper no-ops for them (no UI
  for impossible states). Gate: `flutter analyze` clean, `flutter test` all
  green.

- **ci(release): pin the release runner to `ubuntu-22.04`.** `release.yml`'s
  `Create GitHub Release` job now names the exact `ubuntu-22.04` image label
  instead of the floating `ubuntu-latest` alias, matching the `android.yml`
  pin (0d9e015) — the production release path no longer drifts when GitHub
  re-points the alias. The `build` job already runs via the pinned
  `android.yml` `workflow_call`, so both halves of a tag release now build
  on the same image. YAML validated with `yaml.safe_load`; local gate
  (`flutter pub get` + both pub-cache patches + `flutter analyze` +
  `flutter test`) green.
- **ci(android): pin the CI runner from `ubuntu-latest` to `ubuntu-22.04`.**
  `android.yml` `runs-on` now names the exact `ubuntu-22.04` image label
  instead of the floating `ubuntu-latest` alias, so the nightly/PR/dispatch
  CI artifact build no longer drifts when GitHub re-points the alias (the
  runner label selects the VM image only — no interaction with the job's
  steps, caches, or the workflow_call path from release.yml). YAML validated
  with `yaml.safe_load`; local gate (`flutter pub get` + both pub-cache
  patches + `flutter analyze` + `flutter test`) green.
- **ci(android): fail-loud guard tying production signing to v* tag refs.**
  `android.yml` already builds from an explicit `git-ref` on manual dispatch
  (checkout takes `ref: ${{ inputs.git-ref || github.ref }}`); a new
  "Guard signed builds to tag refs" step now fails the run loudly when
  `sign-release` is set but the run is not from a pushed `v*` tag —
  previously a dispatch could pass `git-ref: some-branch` with
  `sign-release: true` and walk away with a production-signed APK that no
  release pipeline ever vetted. The guard only fires when sign-release is
  on, so the existing flows are untouched: nightly/PR builds and
  `trigger-ci-build.sh` dispatches (sign-release defaults false) skip it,
  and the release.yml `workflow_call` path (sign-release true on a `v*`
  tag push, ref_type=tag) keeps working. Header comment documents the
  contract. YAML validated with `yaml.safe_load`; `flutter pub get` + both
  pub-cache patches + `flutter analyze` + `flutter test` are green.
- **feat(store): reject isEmbedded writes on date-chain nodes.** Lockstep
  port of the monorepo's date-chain embedding lock (the last carrier after
  the object.move parent lock and the object.create / class class lock): an
  `object.update` carrying `isEmbedded` — either direction — targeting a
  date-chain node (the deterministic year/month/day id scheme) now throws
  `MoveGuardError` on apply, before the parent-page checks. A date node's
  journal role is platform-fixed (document chrome); a demote would nest the
  journal page as an inline block in its chain parent's body. The
  `is-embedded-date-chain.json` fixture is re-vendored byte-identical
  (sha256-verified) into `test/fixtures/wire/`, added to the replay
  exclusions + the fixture-parity coverage gate, and pinned by a new replay
  test: the 3-envelope 2024-07-26 chain prefix applies cleanly (parents +
  standalone claims), both violating envelopes throw, and the rows are
  unchanged. Gate: `flutter analyze` clean, `flutter test` all green.

- **ci(android): nightly CI artifact replaces the per-push build;
  concurrency.** `android.yml` no longer triggers on
  `push: [main]` — a nightly scheduled run (`23 3 * * *`, main's head)
  produces the CI artifact APK instead, keeping `pull_request`,
  `workflow_dispatch`, and the `workflow_call` path release.yml relies on.
  A `concurrency` block cancels superseded PR/dispatch/scheduled runs while
  excluding `workflow_call` from both the group and cancellation (group is
  unique per caller run), so a tag release build can never be cancelled by
  an overlapping CI run. All existing action SHA pins are untouched.
  Doc sync: AGENTS.md "Build" section + the operations skill's
  `references/releases.md` now describe the nightly/PR/dispatch/call
  triggers (PKGBUILD stays local-only, never CI, not on AUR — no drift
  found).

## 2026-10-28

- **fix(home): the command palette pushes the editor with the wire uuid.**
  The palette's `NodeCommand` branch built the editor route from `Node.id`
  (the local int row id) while every other editor push in the app uses
  `Node.uuid` — the push landed on a nonexistent node. Now
  `MainShellScreen` pushes `'${Routes.editor}/${node.uuid}'` like the rest
  of the app. Pinned by a widget test driving the real shell + palette over
  a scripted recent-pages cache: the pushed path parameter is asserted
  uuid-shaped and equal to the node's wire uuid, distinct from the local
  row id (the test fails against the row-id construction).
- **fix(prefs): the queued offline cards-algorithm write survives an app
  restart.** `PrefsRepository`'s pending offline PUT lived in memory only,
  so a restart dropped it and the next successful GET could clobber the
  device copy with the server's stale value. The pending scalar now rides a
  second `shared_preferences` key (`notees.cardsAlgorithm.pending`): written
  when a push fails, cleared when the flush lands, restored at construction
  — all existing behaviors unchanged (flush-before-answer ordering,
  answer-from-pending on flush success, invalid→fsrs, offline read = device
  copy else fsrs). Verified by a new test arm: a pending write survives a
  repository rebuild over the same prefs store and is not re-flushed after
  it has landed (the arm fails against the in-memory-only implementation).

- **feat(cards): memorization cards — the hub + the review session UI.**
  Follow-up to the lockstep slice below (the `card` class rename, the six
  card-family property schemas, and the `card.review` history op all
  shipped there); this slice is UI + scheduling only — zero wire/model/
  applier changes. The web app is the source of truth throughout.
  (1) **Scheduler** — a 1:1 pure-Dart port of the web `packages/domain/src/srs.ts`
  (`lib/domain/services/srs.dart`): SM-2 (quality map again 1/hard 3/good 4/easy
  5, initial ease 2.5, floor 1.3, intervals 1 → 6 → `round(interval·ease)`,
  lapse resets reps 0/interval 1) and FSRS-5 (the fixed 19-weight vector, no
  fitting — v1), one `CardSrsState` carrying BOTH algorithms' fields so a
  mid-deck algorithm switch initializes only the active algorithm's fields
  and the other's stay byte-for-byte stale; UTC day math. The hub/queue
  scheduling (`lib/domain/services/card_schedule.dart`) ports the web
  partition (due day-asc by (day, id) / fresh input order / later
  day-asc), the review queue (due-first then fresh, **future-due dropped
  never queued**), the datetime slot grammar (`scheduledIsoOf` — point
  slot day, range start-day falling back to the end-day, day-precision
  strictness), and the SRS-state read (missing/unparseable fields read as
  the unseen defaults).
  (2) **The write path** — `NodeRepository.reviewCard` (the web
  `client.ts reviewCard` parity, with the `card.review` append folded in —
  this client has no undo journal, so "append after the property writes"
  is the order): idx-addressed `property.set` envelopes for the ACTIVE
  algorithm's fields ONLY (sm2 → `cardEase`; fsrs → `cardDifficulty` +
  `cardStability`; the inactive fields stay byte-for-byte stale — a
  hard-coded branch, never a generic write-all), every write addressing
  the row's existing idx re-read at write time, then the strict
  `card.review` envelope (one `sessionId` per session). Fails loud on a
  missing card before any write lands.
  (3) **Ruling — the date chain is ensured before the due write.** The
  `getOrCreateDailyJournal` seam is DAY-ONLY (verified by test — it
  creates the day node, never the month/year, so a day node would land
  parentless and diverge from the web's parent-locked chain shape);
  `NodeRepository.ensureDateChain` therefore mirrors the web
  `ensureDateChain` and creates year (workspace root) → month (under the
  year) → day (under the month) at the deterministic ids with the compact
  date labels, each only when missing. The documented Phase-A divergence —
  no restore op, so a trashed chain node reads as missing — is noted in
  the method's doc comment.
  (4) **Prefs** — `PrefsRepository.getCardsAlgorithm/setCardsAlgorithm`
  over `GET`/`PUT /api/me/prefs` (the server is the authority; a
  `shared_preferences` device copy carries offline reads — **offline
  default `fsrs`** — and offline writes flush to the server on the next
  successful call; an invalid/absent server value falls back to `fsrs`);
  `CardsPrefsProvider` is a ChangeNotifier with an optimistic toggle.
  (5) **Navigation (ruling: the fifth bottom-nav destination, Home · Tasks
  · Cards · Journal · Library)** — `Routes.cards '/cards'` lands on
  `MainShellScreen(initialIndex: 2)`; `Routes.cardsReview '/cards/review'`
  is a pushed route taking the session hand-off via `state.extra`
  (`CardsSessionHandOff`: cardIds + label — the web sessionStorage
  hand-off's local equivalent; a missing/corrupt extra resolves every
  card member, the web deep-link fallback); the command palette gains
  "Go to cards".
  (6) **The hub** (`CardsScreen`, the Tasks-screen shape): members via
  `searchWithFilters(classUuids: [card], limit: 500)`, the family
  self-heal (`ensureCardFamily` — the web `cardFamily.ts` port: the six
  schemas + card-class bindings authored idempotently over `emitLocal`, a
  no-op once present — binding-row PRESENCE, not the active flag, so a
  soft-unbound binding stays unbound and is never re-authored — the
  binding pass skipped when the card class node is absent, the whole
  thing skipped for local workspaces where the seed authors the family; the bound-set read is the op-log `class_property`
  table, not the snapshot-mirror edge table), the bucket strip (Review N
  due · M new, disabled at 0; fresh/later pills), FleetCard rows
  (one-line title, due-day caption, per-row play → a "Single card"
  session, row tap → editor), the AppBar SegmentedButton ("FSRS
  (default)"/"SM-2", the web SelectionButton labels).
  (7) **The review session** (`ReviewSessionScreen`, the web
  `ReviewSession.tsx` parity): front = the card node's own content;
  Reveal → the back = the node row + its embedded children; a front-only
  card names its emptiness ("No answer on this card") and grading still
  works; the grade bar is Again (error-styled) / Hard / Good / Easy; lapses
  counted (Again && reps > 0); the summary screen ("N cards reviewed" +
  "M lapses", "Back to cards"); the empty queue renders the web copy
  verbatim ("Nothing to review" / "No cards are due. New cards appear here
  once the card class is assigned.") with a Back action. Verification:
  71 new tests across the srs vectors (mirroring `srs.test.ts` exactly
  plus Dart edge arms whose expected numbers were generated from the TS
  implementation itself), the partition/queue/slot-grammar pins, the
  prefs round-trips and fallbacks, the routing/navigation widget tests,
  the hub (sqflite_ffi harness — bucket counts, hand-off ids, toggle
  write, the self-heal arms), the write path (envelope order and payload
  shapes for both algorithms, the stale-fields arms, the fresh/reused
  chain arms, the seam day-only pin, the fail-loud arm), and the session
  flows (front→reveal→grade→advance, front-only, summary/lapses, empty,
  vanished-node drop) — 805 tests green, `flutter analyze` clean.

- **feat(protocol,store): memorization cards lockstep — the `card` class
  rename, the six card-family property schemas, and the `card.review`
  history op.** Lockstep with the monorepo's `memorization-cards` branch
  (TS ships first; this branch is `memorization-cards-lockstep`, unmerged by
  design). (1) The `card` system class is RENAMED to the display title
  "Memorization card" (UUID …0011 unchanged, the key `card` stays
  code-facing): `systemClassDisplayNames` + the local seed icon moves to
  `mdiCardsPlayingOutline` (workspace_features + LocalWorkspaceSeed,
  exactly the server seed's shape). (2) The six SRS schedule schemas join
  the seed manifest at the …0004- property block (…0003- is the
  task/meeting/event family; the select-OPTION ids riding the same
  namespace never meet schema ids): cardDue (datetime) + cardReps /
  cardInterval / cardEase / cardDifficulty / cardStability (number),
  class-bound to `card`, ALL UNPINNED (the 2026-10-27 pinned roster is
  frozen and no card field joins it) — `SystemPropertyUuids` gains the six
  constants and the local workspace seed gains six scalar `SeedPropertySpec`
  entries (59 emitted ops now, pinned). (3) The new `card.review` op
  (strict payload: cardId/grade again|hard|good|easy/algorithm sm2|fsrs/
  stateBefore/stateAfter — the strict `cardSrsState` records (due
  YYYY-MM-DD|null, reps/interval numbers, ease/difficulty/stability
  nullable numbers)/reviewedAt/sessionId) lands in the op registry with
  factory + validators (`_cardSrsState` + the `_num` helpers, zod
  `.strict()` parity) and an applier that is HISTORY-ONLY: one append-only
  row per graded review in the new derived `card_review` table (local
  schema v39, lockstep with the TS store schema v34→v35), NO LWW gate, NO
  superseded path, never writes property values — validation is
  membership-only (NodeNotFoundError / MoveGuardError, never applied).
  `NodeCacheRepository` gains `insertCardReview` + `listCardReviews` (HLC
  order, JSON-parsed snapshots, the TS `Store.listCardReviews` port). The
  `card-review.json` fixture joins the byte-pinned corpus (sha256
  `8e3b18c7…defe3`, identical to the monorepo copy — corpus 41→42) and
  enters the fixtures parity gate; the replay suite pins the fixture's two
  review rows (the AGAIN→SM-2-ease-2.5 initialization, the GOOD review's
  2026-10-29 schedule as the surviving stateAfter, both sessions listed in
  HLC order), the concurrent-reviews-are-ALL-history arm, the fail-loud
  arms (missing node / non-card node / malformed payloads — none touches
  state), and the no-property-values-written invariant. Coverage: the
  payload suite pins the strict schema (each violation rejected
  independently, protocol.test.ts parity); seed-parity pins the …0004-
  block ids, the scalar/unpinned specs, the renamed title + icon, and the
  59-op emission. Verified: `flutter analyze` clean + `flutter test` green.

- **feat(seed): the `project` property constant joins the task UUID block
  (plain-seed convergence follow-up).** Lockstep with the monorepo's
  `project` property seed (TS ships first): the task→project membership
  relation (`…0003-000000000012`) — object-typed `{nodeId}` refs, MULTI,
  `targetClassFilter ["project"]` (extends-aware apply-time validation, the
  `linkedAuthors` precedent), GLOBAL scope with the class-local BINDING ROW
  on `task` the only task-specific piece (the `url`→source precedent),
  UNPINNED (no declared pin set carries it), and the first seed to carry the
  schema-level `hideWhenEmpty` contract (true — a task with no project shows
  no empty row). The weblink-extends precedent's depth, no more: the mobile
  app authors NO local row for it — the local seed's property-schema axis
  stays the source creator slice (the documented divergence) and the
  applier-side family ensure mirrors the TS `TASK_FAMILY_SEED` six (the TS
  applier-side ensure kept six too; the seventh schema rides the server
  seed + the web `ensureTaskFamily`); a server attach or the web ensure
  converges the schema + binding through the shared log. Coverage: the seed
  parity suite's task-block UUID pin gains the constant (block-clean
  `…0003-` assertion covers it). The `workspace_features` family-ensure
  pins stay at the six authored rows. Verified: `flutter analyze` clean +
  `flutter test` green.
- **feat(protocol)!: accept the retired `url` property type (url → text).**
  Lockstep with the monorepo's url-type-retirement slice (TS ships first; the
  Flutter branch is `url-type-retirement`, unmerged by design). The strict
  `propertySchema.create` type enum loses `url` outright — a url-typed schema
  payload fails loud at the validation layer (the retirement comment block
  mirrors `op-types.ts`), mirroring the retired `date`/`date_range` handling.
  The seeded `url` property (uuid …0000-000000000024) survives by name/uuid as
  a `text`-typed schema per the TS seed manifest — the mobile seed delta never
  declared it, so no seed change here. The value-shape arms follow the TS
  `property-values.ts` port: the `url` cases drop out of
  `isValidDefaultForType` / `assertScalarShapeForType` / the R2
  validationRules applicability + pattern value check (text/email cover
  everything url did; `email` is untouched), and the doc headers reword to
  text/email. The alive `PropertyValueCell` editor drops its `url` arm (a
  text-typed schema renders the default text field; bare URLs linkify through
  the markdownLinks grammar, the only affordance). Coverage: the retired-type
  rejection test gains `url`; the two PG6/R2 validation tests retype their
  url schema to `email` (string-scalar coverage unchanged). The two corpus
  fixtures the slice touches arrive verbatim (byte-pinned):
  `property-validation-rules.json` (the Homepage schema retypes url → text,
  its url-shaped pattern riding a text schema) and
  `property-schema-update-fields.json` (the comment reword). The third
  monorepo fixture diff, `property-assign.json`, stays unvendored — its
  `property.assign` wire belongs to the node-property-assignment slice, not
  yet ported to Flutter (that slice vendors it). Verified: `flutter analyze`
  clean + `flutter test` green.

## 2026-10-27

- **test(sync): vendor the `tag-membership` fixture + replay expectations —
  the tags wire converges on Flutter.** `test/fixtures/wire/tag-membership.json`
  joins the byte-pinned corpus (sha256 `f3f8e4d0…57e5f0977`, identical to the
  monorepo's `packages/protocol/fixtures/` copy — corpus 40→41) and enters the
  fixtures parity gate list. The fixture pins the tags OR-Set end to end: two
  parentless tag pages, the `object.create` `tagIds` seed, the re-issued
  create assign carrier (accumulates B, `recomputeTagIds` sorted by tag_id,
  the tree untouched), the `tag.unassign` tombstone, and the newer re-issued
  create's add-wins resurrection (the tag add's strictly-greater `(hlc,
  actor)` tiebreak — the deliberate asymmetry vs classIds' `>=`). The fixture
  replay suite now asserts each stage's derived state, including the
  `tag_member_set` end-state rows. The sync layer already carried this wire
  (the tag-ui slice's foundation), so this is expectation coverage only — no
  applier change. Verified: `flutter analyze` clean + `flutter test` green —
  the parity sweep's "every fixture on disk is covered" assertion passes with
  exactly the one new file.

- **feat(editor): first-class tag management — tag pills on pages and
  blocks (web TagsRow / BlockRow parity).** The Flutter UI had no tag
  surface; the sync layer already carried tag membership (the re-issued
  `object.create` `tagIds` OR-Set carrier and `tag.unassign`), so this slice
  is UI + write wiring only — the appliers are untouched. The page header
  now renders a tags row under the class pills: alphabetical pills tinted
  with each tag's effective color (own color, else its classes', else the
  theme accent — the web's `effectiveNodeColor`), a trailing × that
  unassigns, and an "Add tag" chip; blocks carrying tags get a dedicated
  indented row below the block row (the web's `nt-block-tags` visibility
  rule: the row renders only when at least one tag is set). Assignment rides
  the existing node-picker sheet — `NodePickerMode.tag` now actually lists
  the page space (any page can act as a tag; the mode was a stub returning
  nothing) — and both assign and remove enqueue `add_tag`/`remove_tag` on
  the offline outbox, the exact queue class writes already use
  (`_removeClass` is the remove mirror), applied to the local cache before
  the push. The page's ⋮ menu and the per-block options menu carry the
  assign affordance for the empty state. Verified: `flutter analyze` clean +
  `flutter test` green — new `test/tag_ui_test.dart` (9 tests: alphabetical
  ordering, effective-color resolution, the block-row visibility rule, pill
  remove/add callbacks, and the outbox write path — assign flushes as
  `object.create` with `tagIds` and unassign as `tag.unassign`, both applied
  to the local cache).

## 2026-10-26

- **fix(store): `object.move` keeps a parentless main node a page — the
  first parenting acquires the standalone claim (treat-as-main, Flutter
  lockstep port of the monorepo fix, reference commit `867c25134`).** A node
  left parentless with `is_embedded` still 1 (an extracted-to-page block, a
  block un-parented via "Remove parent") renders as a page while parentless,
  but the untouched bit silently demoted it to an embedded block the moment
  a parent was assigned. The `_applyMove` applier now computes a
  treat-as-main claim — the row was parentless, the new parent is not null,
  the row is not a class, the stored bit is 1, and the node is NOT a member
  of an effectively `parentlessRole "block"` class (extends-aware, the same
  predicate the page-row guard reads for its parentless arm) — and on the
  claim: (1) GUARD: the new parent must render with document chrome, else
  the same `MoveGuardError` the standalone-move guard uses, with the TS
  message (`node <id> renders as a main page while parentless; parenting it
  requires a parent that renders with document chrome`); (2) APPLY: the move
  additionally writes `is_embedded = 0` AND stringifies the node's content
  in the same op — the same lossy flatten as the `object.update` promotion
  (1→0), flattening the content AST to text-only via the content
  stringifier. Parented→parented moves still never touch the flag;
  unparenting is unchanged; the acquisition rides the existing row-level LWW
  gate (a stale move still drops whole). No wire change — the fixture
  corpus is untouched. Verified: `flutter analyze` clean + `flutter test`
  green — four new pins mirror the TS tests (orphan parenting acquires the
  claim, the acquisition stringifies a text+mention stream to a single text
  token, parenting under an embedded block or a class throws and leaves the
  flag untouched, a parentless `parentlessRole "block"` class member keeps
  the bit and stays a block) and the pre-existing move-to-root test's
  re-parent tail now asserts the acquired claim. Completes the
  three-implementation lockstep (TS reference, GTK, Flutter).

## 2026-10-24

- **feat(protocol,store): class-level `parentlessRole` — the parentless
  branch of the render cascade goes class-aware (Flutter lockstep port of
  the owner-2026-10-24 change).** `class.create`/`class.update` gain the
  OPTIONAL NULLABLE `parentlessRole` (`"page" | "block"`; absent/null =
  `"page"`, the zero-migration default; presence writes, present-null
  clears, exactly like `color` — strict payloads reject unknown keys, so the
  lockstep law gates mixed writers). The canonical fixture
  (`class-parentless-role.json`, sha256 `11779e2ce5a89…85cab494`,
  byte-identical to the monorepo corpus) pins the payload shapes: Task seeds
  flagged, Event is flagged then cleared by a present-null update, Errand
  carries no flag of its own but extends the flagged Task. Derived store:
  this client keeps class config in `class_cache` only (classes have no
  node_cache row — the icon/color precedent), so the TS store's
  node+registry two-column port lands as the single registry column
  `parentless_role` (schema v38, the guarded-ALTER idempotent migration;
  the TS store schema v31→v32 lockstep). The class.create applier maps
  presence/present-null and a re-issued flag-less create PRESERVES the
  stored flag (the TS COALESCE conflict arm). The cascade: the stored
  `is_page` bit becomes flag-aware — a parentless non-class node renders
  with document chrome UNLESS any carried class effectively carries
  `"block"`, where effective is EXTENDS-AWARE (own flag OR any
  extends-ancestor's via `class_cache` × `class_hierarchy`, one-way demote,
  no per-level unflag) — re-derived at object.create/move/update, on
  membership recomputation, swept over a class's parentless members when a
  class.create/update writes the flag, and honored by the snapshot restore
  (pre-v32 snapshot bytes guard to "nobody flagged", the zero-migration
  default). The parent-page guard (`_isPageRow`) reads the same predicate,
  so a standalone claim (object.create / promotion / object.move) under a
  block-role parentless node fails loud with the same `MoveGuardError` — no
  new error type. The local workspace seed emits `parentlessRole: "block"`
  on class.create for the flagged roster (`systemClassParentlessRoleBlock`,
  the TS `SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK` port — quote, code, asset,
  card, task, template, comment, table, cloze, highlight, query, definition,
  idea, event; meeting/birthday deliberately absent — they inherit through
  event's seeded extends edge); the applier-side task-family ensure path
  matches the TS `ensureTaskFamilyRows`, which writes no flag. Page-role
  surfaces (search page scope, the node picker's page filter, alias-target
  guard) follow automatically — they read the `is_page` bit; the two
  UI-side cascade re-derivations (the archived-screen subtitle and
  `typeLabel`) now read the same bit instead of re-deriving
  `parentless || standalone` by hand; no new surfaces invented. Verified:
  `flutter analyze` clean + `flutter test`
  green (the fixture replays through the acceptance suite; new pins cover
  create-with-flag/absent-null, update set + present-null clear, flag-less
  re-issue preservation, the Errand-extends-Task effective demote, the
  flag-flip member sweep, and the flag-aware guard on create/promotion/
  move).

## 2026-10-23

- **feat(protocol,store): `workspace.feature.set` settings payload —
  whole-row LWW (Flutter lockstep port of the source-library slice-2 change).**
  The op payload extends with an optional `settings` JSON record (strict
  shape — the protocol pins only "a JSON object"; feature-scoped vocabulary,
  no Flutter surface emits settings yet — convergence-only alignment). The
  re-vendored canonical fixture (`workspace-feature-set.json`, sha256
  `f8989a15…a94431`, byte-identical to the monorepo corpus) grew a
  three-envelope tail exercising the semantics. The payload factory +
  validator accept the optional record; the applier persists it on the same
  whole-row LWW-by-(workspace, feature) comparator — a winning old-shape
  write stores NULL (absent is distinct from `{}`), the derived
  `workspace_feature` table gains the `settings` TEXT column (schema v37,
  the TS store schema v29→v30 lockstep; the guarded ALTER backfills NULL,
  which is exactly the pre-column meaning), and the repository exposes the
  winning row's full state (`workspaceFeatureRow` — enabled + parsed
  settings) alongside the winner-only comparator read. The store acceptance
  pins the fixture's forward AND reversed replay landing on the identical
  settings state (the final sources winner's record; the intermediate
  old-shape re-enable cleared it to NULL; the old-shape tasks winner stores
  NULL) plus the dedicated whole-row LWW lifecycle (set → old-shape win →
  NULL; `{}` round-trips as a real value; a stale settings op loses and
  leaves the row untouched).

- **feat(protocol,store): the source library — seed-manifest lockstep
  (Flutter port of the monorepo's source-library slice 1 tasks 3–5).** The
  system-seed manifests align with the TS seed authority
  (`packages/domain/src/seeds.ts` + `source-class-bindings.ts`): three
  system class RENAMES keeping their fixed UUIDs — `article` →
  `journal_article` (…0026), `weblink` → `web_page` (…0034), `movie` →
  `film` (…0035) — and the `paper` class WITHDRAWN (…0025, never reused:
  Zotero has no "paper"; nodes migrate to journal_article). The
  source-library roster lands: 30 NEW source type-classes (UUIDs
  …0048–…0065, alphabetical by key) ALL extending `source` — the
  frozen-extends lock authority (`systemClassSeedUuids` /
  `systemClassExtendsIds`), the sources-family cascade
  (`familyClassNames('sources')` now 40 classes), the icons/display-titles
  maps, and the gating walk all cover them; the 18-name
  `SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES` set ports as
  `systemArchivedByDefaultClasses` (pure seed data — nothing consumes it
  yet, exactly the core's slice-1 state). The property axis: `authors`
  RETYPED object → text-multi (UUID …0012 unchanged, the agent filter
  superseded), `linkedAuthors` REINSTATED at its new UUID …0006-…0001
  (object-multi, targetClassFilter [agent] — the burned …0025 stays
  unused), `editors` ADDED at …0006-…0002 (text-multi); the local
  workspace seed's property slice is now the creator family
  (authors + linkedAuthors + editors, each bound to `source`), replacing
  the retired authors-object reversion. Structural divergences kept
  deliberate: the local seed still emits its curated class subset (the
  30-new roster is NOT locally seeded — a server attach converges it, and
  the applier's family-bit derivation no-ops over absent registry rows),
  and the rest of the bibliographic pool (the 80 non-creator properties),
  the per-class `SYSTEM_SOURCE_CLASS_BINDINGS` table, and the Zotero
  item-type manifest stay unported — no Flutter surface consumes them
  until the citation-import slices. Two store applier fixes ride the same
  slice (the core's `2441de071` "archival is
  VISIBILITY state, not an absence"): the `class_hierarchy` closure
  rebuild walks EVERY class row (the `active = 1` filter dropped an
  archived class's entire extends closure on the next `class.setExtends`),
  and the `class_cache` upsert's conflict arm never rewrites `active` (a
  re-issued `class.create` — the seed/ensure idempotent re-run — no longer
  revives an archived class). The vendored `object-create.json` fixture
  keeps its …0025 classId (opaque to the appliers; the core left it
  unchanged). **Verification:** `flutter analyze` clean; `flutter test`
  green (seed-parity suite extended: the roster pins — fixed ids, static
  maps, the frozen-extends lock coverage, the family cascade, the
  archived set — the creator-spec and emission-count updates, plus the new
  archival-semantics regressions: archived-survives-rebuild,
  re-create-never-revives, archived-type resolves through extends).

- **feat(protocol,store): external-id mappings — the `external_ref.*` op
  family (Flutter lockstep port of the monorepo's SCHEMA.md "External-id
  mappings" + TS store schema v30).** The plugin mapping substrate: a
  durable, per-workspace, log-carried `externalId -> nodeId` map so
  re-runs of an importer or a provider sync UPDATE the mapped node instead
  of duplicating it. `external_ref.set {ref, nodeId}` writes one LIVE
  mapping per (workspace, ref) — LWW by envelope (hlc, actor) on the ref
  key, so a re-set MOVES the mapping (re-targeting is legal) and a racing
  pair converges on the higher tuple under either delivery order; a stale
  write (full tuple <= the standing record) is dropped. `external_ref.delete
  {ref}` is the LWW delete side and keeps a TOMBSTONE per (workspace, ref)
  — including a delete of an UNMAPPED ref — so a stale concurrent set
  delivered after the winning delete is dropped on every replica and
  wipe → replay converges under any delivery order; at most one of {live
  row, tombstone} stands per key (a winning set deletes the tombstone, a
  winning delete deletes the live row). `ref` is the caller-namespaced key
  `<provider>:<kind>:<externalId>` (opaque to the protocol, 1..512 chars —
  empty/oversize fail loud in the strict validator); `nodeId` is a bare
  uuid with NO referential integrity (the property_value precedent — a
  mapping may name a not-yet-synced node). Both ops join the op registry
  (`OperationPayloads.knownOpTypes`) with strict factories
  `externalRefSet`/`externalRefDelete`; the appliers route by op type
  (the payload carries no addressed `objectId`), fail loud with
  `EnvelopeValidationError` on malformed payloads, and never swallow a
  write. Derived state: local schema v35→v36 (`external_ref` PK
  (workspace_id, ref) + node_id index, `external_ref_tombstone` — purely
  additive, the TS store's v29→v30 mirror) with the repository's
  record/upsert/purge methods and the two TS-parity reads
  `resolveExternalRef` (live table only — a tombstoned ref resolves null)
  and `externalRefsOf` (sorted reverse read). A node's HARD delete purges
  its live rows (the subtree purge in `NodeCacheRepository.hardDelete`,
  riding trash.empty too); soft-trash keeps them (a restore re-activates
  the node, mappings intact); ref tombstones survive their node's purge.
  Fixture corpus: `external-ref.json` vendored byte-identical (sha256
  9cf46b1b630be8db109cf999f451242ca880398eb43c2decc79068994145a47e)
  and wired into the parity gate + the replay suite — the canonical
  fixture converges forward AND with the mapping ops reversed (the
  tombstones kill the stale sets), plus soft/hard-trash and fail-loud
  payload suites. **Verification:** `flutter analyze` clean; `flutter
  test` green (payload registry, fixture parity, fixture replay).

## 2026-10-22

- **feat(protocol,store): the classes gallery + retired `class.delete`
  (Flutter lockstep port of the monorepo's 1423ce2c2).** Four wire/applier
  changes land together: (1) `object.update` gains the optional `active`
  boolean — `false` archives, `true` unarchives — a platform node field
  like icon/color; the applier projects it to the node row's archived flag
  and mirrors it to the class registry for class rows, with two archival
  refusals failing loud (the locked system classes can never be archived;
  family bases are toggle-managed — the Features setting is their single
  archive path; unarchiving stays legal). (2) `workspace.feature.set`'s
  feature enum gains `journal` — a SURFACES-only toggle (journal view +
  Today-page management) that derives NO class archival bits
  (`isFamilyFeature` is the applier guard). (3) `class.delete` is RETIRED
  from the op registry — rejected outright like any unknown op type; a
  replayed log entry is ignored. (4) `object.delete` on a class node routes
  four ways, all a pure function of the class id: LOCKED system classes
  (year, month, day, table, asset, query, code, template, comment — new
  `lockedSystemClassNames`/`isLockedSystemClassId`/
  `systemClassNameForId` in `workspace_features.dart`) fail loud with the
  new `LockedSystemClassError`; family bases route to
  `workspace.feature.set {enabled: false}`; other system classes archive
  (`active = false`, no trash row — the unarchive path is the archival
  write, never `object.restore`); user classes take the plain trash row.
  Membership RIDES every removal path: the membership sweep is gone from
  the delete arms and `trash.empty`, so `class_member_set` pairs survive
  archive, trash, restore, and permanent delete (the dangling-reference
  state); `object.restore` gained a class-only root path (registry
  reactivation + subtree reactivation). `_deriveFamilyClassBits` now also
  flips class node rows that exist. Fixture corpus: byte-identical sync
  with the monorepo — `object-update-active.json` and
  `object-delete-class-routing.json` added, `workspace-feature-set.json`
  gains the journal pair, `class-delete-managed.json` deleted; the replay
  gate excludes the routing fixture (its locked delete throws) and pins
  all four arms, and the `workspace-feature-set` replay now expects the
  `journal` row. **Verification:** `flutter analyze` clean; `flutter
  test` green (payload registry, feature routing, fixture replay).

- **feat(sync): WS auth moves to the `Authorization` upgrade header —
  `?token=` retired (Flutter lockstep port of the monorepo's
  0ea18fcd5, WIRE.md §2).** The relay now REJECTS `?token=` credential
  query params on the entire API (401) — a bearer token in a URL lands in
  every log along the path — and the WS upgrade `/api/relay/v2/ws/
  {workspaceId}` admits auth as an `Authorization: Bearer <credential>`
  header (native-client path; the `?ticket=` flow is browser-only and not
  needed here). `buildRelayWsUrl(baseUrl, workspaceId)` loses its token
  parameter entirely (the `/api` suffix-trim and http→ws mapping
  unchanged); the credential now travels as
  `{'Authorization': 'Bearer $apiKey'}` on every connect, including
  backoff reconnects: `RelayWsClient` gains a `headers` field, the
  `WsConnector` typedef becomes `(String url, Map<String, String>
  headers) → Future<WsConnection>`, and `defaultWsConnector` switches
  from `WebSocketChannel.connect` (cannot set headers) to
  `IOWebSocketChannel.connect(uri, headers: …)` from
  `package:web_socket_channel/io.dart` (pinned 3.0.3; dart:io is
  available on Android/iOS/Linux). The `WsConnection` seam is untouched —
  tests still inject scripted fakes. `SyncV2Service.startRealtime`
  passes the header map; the Dio REST layer already attached
  `Authorization`/`X-API-Key` via interceptors and needed no change.
  Docstrings updated (`?token=` rationale recorded at each anchor).
  **Verification:** `flutter analyze` clean; `flutter test` green —
  URL assertions no longer expect a query string, a new unit proves the
  URL carries no credential, the connector-fake suite asserts the
  `Authorization` header reaches the connector on connect AND reconnect,
  and the engine-level realtime test captures the header the production
  connector would send. Shipped via CI APK on push to main.

- **feat(protocol,store): the system-extends lock — a system class's
  `extends` mapping is frozen to the seeded set (Flutter lockstep port of the
  monorepo's SCHEMA.md "Class properties").**
  `class.setExtends` on a SYSTEM class applies only when the payload's
  `parentClassIds` set EQUALS the seeded parent set (order-insensitive — the
  seed/ensure re-issue convergence path keeps working); every deviation fails
  loud with the new `SystemExtendsLockError` and is never applied. The guard
  runs after the class-node existence check, before the parent-existence and
  cycle checks (TS ordering). Authority: `systemClassExtendsIds` in
  `domain/models/relay/workspace_features.dart` — the Dart port of the TS
  manifest `SYSTEM_CLASS_EXTENDS_IDS` (every system class UUID resolved to its
  seeded parent UUIDs via the full `systemClassSeedUuids` map; classes absent
  from the seeded edges are frozen to the empty set), with `isSystemClassId`
  alongside. The full map needs the three seed UUIDs the mobile seed delta
  never carried (`organization`/`collection`/`highlight`, …031–…033), added
  to `core/constants/system.dart` — additive constants only, the seed delta
  itself is untouched. User classes stay freely extensible, including onto
  system bases. New vendored fixture `class-extends-system-lock.json`
  (byte-pinned, sha256-verified against the monorepo corpus) — added to the
  fixtures-test gate list and excluded from the all-fixtures replay; the
  replay suite pins its accepting prefix (user class → meeting, meeting →
  event re-issue) and its three-envelope rejecting tail (detach, extra
  parent, empty-set deviate), each throwing the lock error and leaving
  `class_extends` exactly at the two prefix edges. No local DB schema change.
  **Verification:** `flutter analyze` clean; `flutter test` green. Shipped
  via CI APK on push to main.

## 2026-10-21

- **fix(search,picker): diacritic folding — `video` finds the class
  "Vídeo" (the web store's `foldSearchText` mirror).** The local search
  index and the class-mode node picker compared raw lowercased text, so an
  unaccented query missed accented names everywhere: the search screen, the
  node picker (all modes — page/any ride the term index, class mode filtered
  raw display names), and every `searchLocal` consumer. `tokenize()` now
  strips diacritics (`diacritic` package — pure Dart; the SDK has no
  Unicode normalization), folding BOTH the index build and every query in
  one place (the index/query mirror pair by construction, same rule as the
  web store's `foldSearchText`); the node picker's class mode folds both
  sides of its substring match. Local DB schema v35 clears `search_index` —
  the sync service's `shouldReindexSearch()` backfills with folded terms on
  the next boot. Verification: `flutter analyze` clean; `flutter test`
  green — new tokenize folding units (both directions), an index+query
  mirror test, and a repository-level `searchNodes` test over the real
  sqflite schema (unaccented query, accented query). Shipped via CI APK on
  push to main.

- **feat(protocol,render): the `external_link` retirement — links are
  markdown spans inside `text` tokens, parsed at render time (Flutter
  lockstep port of the monorepo ruling 2026-10-21, SCHEMA.md "Content
  grammar").** The `external_link` token RETIRES: links live as markdown
  `[label](href)` spans inside ordinary `text` tokens, parsed at render
  time. `ExternalLinkToken` and its `fromJson` dispatch arm are gone —
  unknown wire types already degrade to `UnsupportedToken`. Render grammar
  (normative, ported 1:1 from `splitMarkdownLinks` in
  `packages/domain/src/markdownLinks.ts` into
  `domain/models/content/markdown_links.dart`): match
  `\[([^\]\n]+)\]\(([^()\s]+)\)`; only `http:`/`https:`/`mailto:` hrefs
  render as anchors (underlined, accent-colored, tappable via the existing
  `onExternalLinkTap` handler); unclosed brackets, other schemes
  (`javascript:`, relative paths) stay literal text. `AstRichText`'s text
  span builder splits each run through the parser — link segments get the
  same underline/accent look the old token arm had, and plain segments keep
  their marks. Legacy conversion (`ast_stringifier.dart`): the `{url,
  children}` pill now converts to a text token carrying `[text](href)`
  (marks ride along), which `AstBuilder.toMarkdown` writes verbatim and
  `parseInline` reads back as plain text — the editor text form
  round-trips the shape; the retired type leaves `isFlatTokenStream`'s
  vocabulary and `ast_builder.dart`'s dead serializer arm. **Verification:**
  `flutter analyze` clean; `flutter test` green (674 tests). No fixture
  bytes change (no fixture ever carried the token).

## 2026-10-21

- **feat(protocol,store): the readonly retirement — `readonly` derives from
  the system list, not stored (Flutter lockstep port of the monorepo's owner
  ruling 2026-10-21, a continuation of the property-definition surfaces
  batch).** The `readonly` render contract RETIRES from
  `propertySchema.create/update` — an enumeration of the seeds finds ZERO
  system properties that ever carried the flag, so it was never user
  configuration. The strict payload validator rejects the retired key on
  both schema payloads like any unknown key; `hideWhenEmpty`/`display` stay.
  Readonly-ness now DERIVES from the system property list —
  `isReadonlyProperty(schemaId)` in `core/constants` (fixed seed UUIDs,
  precise) covering the platform-provenance schemas `generatedFrom`
  (…000000000027) + `alias` (…000000000028), mirroring the monorepo's
  `isReadonlyProperty` in packages/domain. Data layer: local store bumps to
  schema **v34** — the legacy NOT NULL `readonly` column on the local
  `property_schema` cache table rebuilds away (same-table copy, the v26/v32
  rebuild pattern; no data backfill); `PropertySchemaRow` and the
  `EffectivePropertySchema`/`EffectiveProperty` read models drop the field.
  **Verification:** `flutter analyze` clean; `flutter test` green (668
  tests). No fixture bytes change (no fixture ever carried the flag). The
  live log rewrite (`migrate-drop-schema-readonly.mts`) runs in the
  monorepo after this port (the fixture gate law).

## 2026-10-21

- **feat(protocol,store): the binding-sequence retirement —
  `class.property.set` is active-only (Flutter lockstep port of the
  monorepo's continuation of the
  property-definition surfaces batch).** `sequence` RETIRES from the
  binding: class properties render as a PURE ALPHABETICAL list everywhere
  (by property name, a read-time derivation), so panel order no longer
  exists to configure; the binding keeps only the `active` soft-unbind flag.
  The strict payload validator rejects the retired key like any unknown key
  (the row carries ONLY the genuinely per-class mechanic). Data layer: local
  store bumps to schema v33 — `class_property` REBUILDS without `sequence`
  (the v26/v32 rebuild pattern; no data backfill — order metadata is
  discarded; the historical v26/v32 migration views drop it too), the
  snapshot reader guards the column for pre-v26 server snapshots, and the
  effective-properties read orders PURE ALPHABETICALLY by property name,
  unbound authored rows last, `(idx, elementId)` tiebreak — the
  `EffectiveProperty.sequence` field is gone. The applier's binding upsert
  is `active`-only; the task-family seed-ensure (and the local workspace
  seed) bind sequence-less — `TaskFamilySeedEntry.sequence` is gone.
  Fixtures: `class-property-defaults`/`class-property-active`/
  `class-unassign`/`property-schema-scope` re-vendored byte-identical
  (sha256-verified) from the monorepo. The block-bullet value button's
  ordering rides the effective read's alphabetical order.

  Verification: `flutter analyze` clean; `flutter test` green (see the run
  on main). The live log rewrite
  (`scripts/migrate-drop-binding-sequence.mts`) runs in the monorepo after
  this port (the fixture gate law).

## 2026-10-20

- **feat(protocol,store): the binding-default batch — `defaultValue` moves
  to the property schema, `required` retires (Flutter lockstep port of the
  monorepo's property-definition surfaces
  batch).** `class.property.set` is now STRICTLY `{classId,
  propertySchemaId, sequence?, active?}` — `required` and `defaultValue`
  RETIRE from the binding and the strict payload validator rejects both like
  any unknown key (the row carries ONLY the genuinely per-class mechanics).
  `propertySchema.create`/`update` gain `defaultValue` (any JSON value,
  optional; the property's ONE GLOBAL default — the Logseq shape): PC2
  typing is enforced fail loud at apply — string for text/url/email/image/
  select, finite number for number, boolean for boolean, string array for
  multi_select, JSON null only for datetime/object/asset ("a default that
  links a node is meaningless") — validated against the payload's type at
  CREATE and the schema's STORED type at UPDATE (keep/clear: absent keeps,
  explicit null clears; a schema-less write stores unchecked). Data layer:
  local store bumps to schema v32 — `class_property` REBUILDS without
  `required`/`default_value` (the v26 rebuild pattern; `property_schema.
  default_value` is the legacy column reused verbatim as the moved default's
  home, guarded additive). Effective-properties read: a derived default row
  materializes when a winning ACTIVE binding brings the property into the
  node's context AND the schema row carries a non-null default — the VALUE
  is schema-sourced (per-class default conflicts no longer exist), the
  winning binding still supplies boundBy/sequence; `required` drops from
  the effective-row read model. The default-mirror sweep (class.unassign)
  sources defaults from the schema rows now and compares decoded JSON texts
  (the old decodeDefault re-encode quirk inverts: an authored number sweeps
  a number default, a string survives). UI: the block-bullet value button's
  "None" row always shows (`required` hiding was mild enforcement —
  suggestion only, never enforcement). Fixtures: `class-property-defaults.
  json`, `class-property-active.json`, `class-unassign.json` re-vendored
  byte-identical from the monorepo (sha256-verified; the defaults fixture
  gains the trailing second class.property.unset). **Verification:** `flutter
  analyze` clean; `flutter test` green (668 tests).**

- **feat(protocol,store): the property-scope batch + validationRules value
  enforcement + per-block listStyle (Flutter lockstep port of the
  monorepo's 2026-10-20 slices, TS `b8548e0e` + `19baac4b` + the
  list-style field).** `propertySchema.create` RETIRES the display-only
  `scope` enum (rejected outright like any retired key — hand-rolled strict
  validators pin the unknown-key reject) and gains `icon` (nullable MDI
  name) + `scopeClassIds` (nullable non-empty uuid list — absent/null =
  global, exactly one spelling of "global"); `propertySchema.update` gains
  `icon`, `scopeClassIds`, `targetClassFilter`, `multi`, and
  `validationRules` ({min?, max?, pattern?} — strict keys, numeric bounds,
  min ≤ max at parse time; absent keeps / present-null clears throughout).
  Wire semantics now enforced at apply time, fail loud, mirroring the TS
  reference: **R3** — `property.set` fails loud (`MoveGuardError`) when the
  node's class closure (its classes + extends ancestors) misses the schema's
  scopeClassIds; **R5** — `class.property.set` on an out-of-scope binding is
  rejected as dead config (the binding class's own extends closure counts);
  **R2** — a schema carrying stored validationRules validates every
  `property.set` value BEFORE the write (inclusive min/max on numbers after
  the numeric-string normalization, full-string `^(?:…)$` pattern on
  text/url/email scalars only — carrier {nodeId} refs and schema-less
  writes ride unchecked, each multi element at its own add), and a
  `propertySchema.update` carrying rules checks applicability against the
  schema's STORED type plus pattern compilability at the rule write.
  **R4** — the effective-properties read tags ineligible authored rows
  `eligible: false` (narrowing is never retroactive) and never derives a
  default for an ineligible node. `object.create`/`object.update` carry the
  optional nullable `listStyle` ('numbered' | 'alpha' | 'roman'; absent/null
  = the bullet default, present-null clears — the icon/color precedent); the
  derived store projects it as `node_cache.list_style` (the marker number
  stays render-time, never stored). Data layer: local store bumps to schema
  v31 — `property_schema.scope_class_ids` (the v11-era `icon` /
  `validation_rules` columns already carry the wire shape and are reused
  verbatim) + `node_cache.list_style`, both guarded additive ALTERs; the
  legacy display-only `scope` column stays (round-tripped, zero availability
  semantics). Seeds: the tasks-enable task-family schemas seed at GLOBAL
  scope (the seed-scope audit — the whole family is
  reusable), and the local workspace seed's `authors` spec now seeds
  `scopeClassIds: [source]` per the TS manifest. Fixtures: the corpus
  re-vendors from the main repo (36 files, sha256-identical —
  `object-list-style.json`, `property-schema-scope.json`,
  `property-schema-update-fields.json`, `property-validation-rules.json`
  added; `property-validation-rules.json` joins the replay-excluded set — its
  rejecting tail throws on apply by design, each reject pinned in the replay
  suite). **Verification:** `flutter analyze` clean; `flutter test` green
  (664 tests).

## 2026-10-16

- **feat(model): node links carry their own `isEmbedded` flag — manual,
  default false (main-repo lockstep).** The
  `MentionToken` model accepts the optional `isEmbedded` boolean (absent/
  false = an ordinary inline link); the local store bumps to schema v30 —
  `edge` gains `is_embedded INTEGER NOT NULL DEFAULT 0` (TS store v22
  parity, guarded additive ALTER). Embedding is a per-link USER choice:
  only a link marked embedded — and sole in its block — presents the
  target's content in place; every pre-existing link reads false. Also
  lands the deferred merge of the Revision-12 embedding-model slice (this
  repo's `main` now carries the rename, the parent-page guard, and local
  schema v29). Fixtures: the corpus re-vendors from the main repo's slice
  (32 files, sha256-identical, `link-embedded.json` added). **Verification:**
  `flutter analyze` clean; `flutter test` green (642 tests).

- **feat(model): the Revision-12 embedding model — `isEmbedded` replaces

- **feat(model): the Revision-12 embedding model — `isEmbedded` replaces
  `presentAsMain` (polarity inverted), the parent-page condition guard, and
  the fixture corpus re-vendor (main-repo lockstep).** The
  node model's three concerns are named separately: classification
  (`is_class`), parent relationship (`parent_id`), and embedding
  (`is_embedded` — whether the node's content belongs to the parent's body;
  true = the Block role and the DEFAULT for parented nodes, false = the
  standalone Page role). Wire: `objectCreate`/`objectUpdate` carry optional
  `isEmbedded`; the strict validators reject the retired `presentAsMain`
  key; the seed/sync payload builders emit the explicit standalone claim
  for roots and journals. Appliers: defaults parentless → standalone,
  parented → embedded; promotion = the false claim and still stringifies
  the content. **The parent-page condition ships with this slice** (the
  2026-10-15 lockstep debt): a standalone claim under a non-page parent
  fails loud on create, promotion, and move; demotion of a parented page
  is gated on its standalone children being gone; the recursive
  `_isPageRow` chain walk enforces it. Data layer: the local store bumps
  to schema v29 — `node_cache` rebuilds, renaming `present_as_main` →
  `is_embedded` with polarity inversion (class rows converge to 0) and
  recomputing the derived `is_page` flag (`is_class OR parentless OR
  is_embedded = 0`); the v2 snapshot schema (exchanged with the TS store)
  carries the v21-shaped `is_embedded` column. UI: the render-state
  helpers and editor screens read the renamed flag (a page = parentless
  or not embedded). Fixtures: the corpus re-vendors from the main repo's
  landed slice (31 files, sha256-identical — the
  `present-as-main-parent-page.json` → `is-embedded-parent-page.json`
  rename plus `object-is-embedded.json` and `heading-content.json`); the
  parent-page fixture joins the replay-excluded set. **Verification:**
  `flutter analyze` clean; `flutter test` green (641 tests).

## 2026-10-15

- **feat(appliers): the no-divergence law — content-asserted membership,
  the class.unassign content lock, and the class-delete membership sweep
  (Flutter lockstep port of the monorepo's 2026-10-15 slice).** A
  `class_link` token in a stored content stream IS a classing of its node:
  the object create/update appliers OR-set-add the referenced classes (any
  writer converges; document-chrome content still flattens, date-chain
  nodes keep their fixed class). `class.unassign` refuses loud while the
  stored content references the class (the removal gesture strips the links
  first). Deleting a class node (trash or permanent, and trash.empty)
  sweeps its memberships — trash tombstones the pairs, permanent purges
  them — via the new `NodeCacheRepository.sweepClassMembership`. The
  vendored wire corpus gains `class-link-assertion.json`. **Verification:**
  `flutter test` — all 638 tests pass.

## 2026-10-15

- **refactor(protocol)!: `class_chip` → `class_link` — the Flutter lockstep
  port of the monorepo's 2026-10-15 rename.** The render-only inline class
  reference (a node link, class variant — wavy underline, no membership
  effect) is renamed across the token model (`ClassLinkToken`, the
  `'class_link'` wire string), the AST builder (quick-capture template
  substitution), the stringifier, the rich-text renderer, and the inbox
  card view; the vendored wire corpus gains `class-link.json` (gate list
  updated). Render-only semantics are untouched. The strict schema rejects
  the retired `class_chip` key outright — the monorepo's stored-log
  migration rewrites live envelopes before clients re-sync. **Verification:**
  `flutter test` — all 637 tests pass.

## 2026-10-14

- **feat(protocol): `trash.empty` bulk op — the Flutter lockstep port of
  the monorepo's additive wire change (envelope v3, no protocol bump).**
  The payload is a strict empty object (any key rejects like the relay's
  422 gate), the op joins the registry, and the applier permanently
  deletes every node carrying a non-permanent `trash_root` row: the root
  set is an apply-time snapshot ordered by node_id, each root goes
  through the same `NodeCacheRepository.hardDelete` body as
  `object.delete {permanent: true}`, a root consumed by an earlier
  iteration's subtree (an independently-trashed descendant) or a stale
  nodeless row is swept, never fatal, and a second apply over an empty
  trash no-ops. Concurrency is plain log order: a restore landing before
  the empty leaves the apply-time set (survivor), one landing after is
  LWW against the delete. Tombstone bookkeeping stays this store's
  established permanent-delete behavior — hard-delete PURGES `trash_root`
  rows rather than recording the TS reference's `is_permanent = 1`
  tombstone — per the pre-existing divergence, not a new retention
  behavior. The `trash-empty.json` fixture is byte-identical to the
  monorepo corpus (sha256-verified) and is covered by the parity gate,
  a dedicated replay assertion (A/B and their children hard-deleted, the
  restored C active with no trash row), per-op applier tests, and the
  all-fixtures replay sweep.

## 2026-10-13

- **feat(store): date-chain parent+class locks — the Flutter port of the
  monorepo's parent-lock/class-lock slice (TS a35bb7c5), clearing the
  LOCKSTEP-PENDING marker in the main repo's `SCHEMA.md`.** A date node's
  parent IS its deterministic chain parent (year at the workspace root,
  month under its year, day under its month) and its class set IS its
  precision's system class — nothing else, never declared a class itself.
  The guards land in `RelayAppliers`, matching the TS appliers' semantics
  and error wording exactly so all three clients reject alike: `object.move`
  with any other parent (parentless included for month/day) fails loud
  BEFORE the row-LWW gate; `object.create` claiming a non-chain parent fails
  after the parent-existence check, while a parentless create stays legal
  (the standalone shape the chain self-heal adopts); `object.create`'s
  classIds guard runs at the top of the applier — BEFORE the OR-Set
  membership seeding and the first-create-wins early return — so the
  re-issued-create carrier (this client has no `class.assign` op) cannot
  sneak a foreign class onto a date id; `class.unassign` of the precision's
  system class fails loud (foreign-class unassign stays legal as legacy
  cleanup); `class.create` on a date id fails loud before the conversion
  flip. All five throw the existing `MoveGuardError`, so the sync service's
  `on StoreError` quarantine/skip-and-continue paths apply unchanged. New
  domain helpers `dateChainParentId` / `dateChainClassId` in
  `lib/core/utils/date_uuid.dart` derive the locked parent/class from the
  date id via the existing deterministic encoders (the 1900..2200-window
  `parseDateNodeId`, not the legacy-prefix `journalDateFromUuid`). Tests:
  date_uuid unit round-trips + a full guard matrix in
  `test/relay_appliers_test.dart` (rejected moves create nothing, chain-
  correct moves/creates stay legal, the re-issued-create foreign-class
  rejection, foreign-class unassign legal). No wire change — the vendored
  fixtures are untouched. Verification: `flutter analyze` clean, `flutter
  test` green.

## 2026-10-09

- **feat(packaging): the repo ships an Arch Linux PKGBUILD for the Linux
  desktop client.** `packaging/arch/PKGBUILD` builds the Linux GTK bundle
  from the release-tag tarball and packages it for pacman (`/opt/notees`
  bundle, `notees` on PATH, `.desktop` + icon, runtime `depends` from the
  bundle's `DT_NEEDED`). The operations skill and `releases.md` claimed
  "no PKGBUILD/AUR" — corrected: the pacman flow is documented, including
  the per-release `pkgver` + tarball-sha256 bump (the tarball exists only
  once the tag is pushed, so it lands in a follow-up commit). Built and
  installed locally with `makepkg` — never CI (no runner has the Flutter
  Linux toolchain), not submitted to AUR; needs a local Flutter SDK
  (`~/flutter`, `FLUTTER_ROOT` override). Verification: `makepkg -s` from
  `packaging/arch/` green; package installed via `pacman -U` and the app
  smoke-launched on the fleet workstation.
- **fix(auth): the strict server bodies ride clean — `register` drops the
  retired `remember_me` key, and the connect prompt says "a Notees sync
  server".** The login path already sent exactly `{email, password}` (the
  server's strict schema 422s extra keys), but `register` still shipped the
  legacy `remember_me` field and would have failed the same way; the param
  and the key are gone (session lifetime is server-owned — 30-day sliding
  sessions). The dead "Remember me" checkbox and the ignored `rememberMe`
  login parameter retire with it. The server-setup prompt reads "Enter a
  Notees sync server URL" (owner wording ruling — the GTK and web clients
  ship the same wording). Verification: `flutter analyze` clean, `flutter
  test` 621 passed.
- **feat(protocol,store): the unified Datetime property type — the
  `date`/`date_range` retirement lockstep port.** Lockstep with the
  monorepo's TS reference (the d58aeb1c + dbfd6d29 batch): the
  `propertySchema.create` type enum retires `date`/`date_range` and adds
  `datetime` — the strict validator (payload builder + apply-time
  `validatePayload`) rejects the retired values outright, matching the zod.
  The value union is one shape per value: a POINT `{ "nodeId": …, "time"?:
  "HH:MM" }` (a legacy bare-uuid string normalizes to `{nodeId}`, the
  archived `date` encoding) or a RANGE `{ "start": slot|null, "end":
  slot|null }` with either side open and both-open legal; a value carrying
  BOTH `nodeId` and `start`/`end` fails loud, and a `time` must be 24h
  minute-precision `HH:MM` riding a DAY-precision date-node ref (a
  month/year anchor or a non-date id has no wall-clock time). The PG6
  graph checks mirror the old `date_range` arms per non-null slot
  (existence / targetClassFilter / the datePrecision ceiling — a timed
  day ref on a coarser-than-day ceiling claims finer granularity and
  throws). PC2 stays node-typed: a `datetime` schema accepts only a null
  binding default. The task-family seed manifest (Scheduled / Deadline /
  Closed) and the fallback task property constants retype to `datetime`
  (the Flutter seed carries three of the TS six — eventDate, meetingDate
  and publicationDate are not locally seeded, by design); the legacy
  property value cell routes `datetime` through the date picker.
  `test/fixtures/wire/` re-vendors the canonical corpus — sha256-match
  the TS reference 25/25 (gate 24→25, `property-datetime.json`), and the
  fixture replay test now asserts the union values land (the timed range
  end wins the 'When' LWW slot, the year-precision point rides the 'Year'
  schema) plus the four fail-loud mirrors (mixed shape, malformed time,
  timed value over a year ceiling, ghost slot ref). Verification:
  `flutter analyze` + `flutter test` green (621 tests).
- **feat(protocol): `object.update` gains the `description` wire node field
  (the page subtitle, max 512 chars).** Lockstep with the monorepo's TS
  store schema v17→v18: the optional nullable plain-text field joins
  `coverAssetId` / `bannerAssetId` / `aliasedNodeId` — presence writes,
  present-null clears (SQL NULL), absence preserves; `object.create`
  still carries none (the strict validator rejects it there). The payload
  builder takes the `_undefined`-sentinel parameter like the other wire
  node fields; the strict validator admits the key and enforces the 512
  cap (the zod `z.string().max(512).nullish()` port). The applier maps it
  into the Node model; `node_cache` gains the `description` derived
  column at local schema v28 (idempotent additive migration, `_migrateV28`,
  bumping the v27 cover/banner/alias batch). The canonical fixture
  `object-wire-fields.json` is copied byte-identical from the monorepo
  (two new trailing envelopes: set `"Subtitle text"`, clear `null`), and
  the fixture replay test now asserts the description set + clear land in
  both the Node payload and the derived column. Verification:
  `flutter analyze` + `flutter test` green.

## 2026-10-08

- **feat(launcher): Android and iOS carry the Margin Green mark.** The
  launcher rasters are regenerated from `brand/assets/logo/app-icon-512.png`
  (PIL, LANCZOS): the Android legacy `mipmap-*` set (48–192), the adaptive
  foregrounds (108–432, the white symbol extracted onto transparent at the
  62% safe zone), the themed-icon monochrome drawable (the margin + three
  annotations as vector path data), and every size in the iOS
  `AppIcon.appiconset` per its Contents.json. The adaptive background and
  the widget palette (`notees_sage`, `widget_paper`) move to the brand
  tokens (Advance Green `#2e5e46`, paper `#f7f4ec`). Verification: rasters
  re-opened and dimension-checked; `flutter analyze` + `flutter test`
  green.
- **fix(editor): the header cover reads the `coverAssetId` wire node
  field, not the retired cover property.** The wire-fields slice moved
  the cover off the image-typed `cover` system property (uuid …0005)
  onto the `coverAssetId` node field (the migration rewrote stored
  values), and the plumbing here already projected it (payload builder +
  strict validator, applier, `node_cache` columns, the Node model) — but
  the editor header still extracted the asset uuid from the retired
  property rows, so migrated covers silently did not render. The screen
  now takes `_coverAssetUuid` from `page.coverAssetId` (the cached Node
  the load path already holds); the retired-property extraction helper
  is gone, along with the now-dead cover filters in the display-property
  merge (nothing authors cover property rows) and the stale
  re-extraction after property writes (a property write cannot change
  the field). Doc comments updated (`node_editor_screen.dart`,
  `cover_image_widget.dart`). Test: `node_cache_repository_test.dart`
  pins the upsert/getByUuid round-trip of coverAssetId/bannerAssetId/
  aliasedNodeId — the cached-model contract the header reads.

- **feat(ui): align the Flutter client to the Margin Green brand — theme
  tokens, icons.** The brand repo (`notees-brand`, tag `v1.0.0`) is consumed
  as a git submodule at `brand/` (pin it; never commit inside). Theme: the
  color constants and both schemes are remapped to the brand tokens
  (`brand/assets/tokens/tokens.css` is authoritative) — light ground is paper
  `#f7f4ec` with ink text `#221a13` and border `#d8d3c7`; dark ground is the
  `#161412` family (`surface` `#221a13`, alt `#312a22`, border `#483f37`,
  text `#f4f3f1`, muted `#a6a09a`); the seed and the functional accent are
  Advance Green `#2e5e46` (the old sage `#5B7D5B` and cream `#F5F3EF` are
  retired); error keeps its semantic role on the brand danger scale
  (`#b4312b` light / `#fe8477` dark); the pure-black OLED scale is untouched.
  Web identity: `web/favicon.png`, `web/icons/*.png` are replaced with the
  brand favicon/app-icon assets (the 512 is the brand `app-icon-512`, the
  192 is a LANCZOS resize, the maskables pull the symbol into the 80% safe
  zone on the icon's own `#2e5e46` ground) and `web/manifest.json` carries
  the brand `theme_color`/`background_color` instead of the stock Flutter
  blue. Pending, deliberately out of this slice: (1) Android/iOS launcher
  icons — the repo has no `flutter_launcher_icons` (or equivalent) config and
  hand-editing platform rasters would bypass the canonical generator, so the
  `mipmap-*`/`AppIcon.appiconset` rasters still show the old mark; adopt the
  generator pointed at `brand/assets/logo/app-icon-512.png` and regenerate.
  (2) Brand typefaces — the app bundles no fonts (system Roboto/Georgia
  stacks); bundle Instrument Sans (chrome), Newsreader (reading), and
  JetBrains Mono (data) per `brand/guidelines/fonts.md` (OFL via
  `google_fonts`) in a follow-up. Verification: `flutter analyze` reports no
  issues and `flutter test` passes (612/612) on the host SDK; theme/web
  changes are value-for-value against tokens.css; generated PNGs re-opened
  and dimension-checked (16/192/512, maskable safe zone confirmed).


## 2026-10-07

- **feat(editor): the node-alias chrome — the title-row aliases
  affordance + the alias-side "Aliased node" row.** The minimal honest
  set on the `aliasedNodeId` wire field (SCHEMA.md "Node aliases"),
  composed from the client's own idioms (the properties card + the pages
  node picker + a modal bottom sheet), not a literal port of the web
  chrome. The title row gains an "Aliases · N" chip opening a sheet that
  lists every page whose alias-terminal is this node (chains included —
  the store's new recursive `aliasNodeIdsOf` read over
  `aliased_node_id`) and authors new aliases through THE BACKWARD WRITE
  (the picked page's `aliasedNodeId` becomes this node — one
  `object.update` via the new `SyncV2Service.setAliasedNode`, applied
  locally and pushed on the next flush); a sheet row returns the alias
  uuid and the caller opens the ALIAS page itself (the app has no
  redirect seam, so the plain push lands on the alias's own view). An
  alias page's properties card gains ONE pseudo-property row naming the
  main page — open / change (re-point: the carrier's OWN field) / clear
  (present-null) through the same write, with a broken-reference state
  when the target row is gone. The client-side pick guard (page-only, no
  self-alias, never repointing a page that already is an alias — the
  web's `aliasedNodeTargetError`) validates before writing; the applier's
  write-time cycle check stays the final authority. Tests:
  `alias_nodes_test.dart` (the guard, the write/listing round-trip, the
  loud cycle rejection) + the recursive-read listing pins in the
  fixture-replay alias-cycles group. Wire/fixtures untouched (the field
  landed in the earlier alignment batch).

- **feat(seed): the local seed authors display titles + the full events
  family (seed convergence follow-up).** The local workspace seed's
  class.create titles move from the raw keys (`tv_series`) to the display
  wording (`TV series`): `workspace_features.dart`
  `systemClassDisplayNames` grows from the #14 five to one entry per
  seeded class (the seeds.ts `SYSTEM_CLASS_DISPLAY_NAMES` slice — the
  server seed's exact shape, title-is-content) and the seed resolves
  titles through it. The events family seeds as a UNIT — meeting + event
  + birthday join trip (the server seed keeps the full family, so the
  local subset mirrors it whole and the events/meetings toggles flip
  real rows) — which restructures the emission into the server seed's
  two-pass shape: every class.create lands before any class.setExtends,
  so an edge may target a class declared later in the map (meeting
  extends event). The property-schema axis stays the citations
  revision's `authors` spec only — the documented divergence: the
  meeting/event/birthday bindings (like the source family's bibliography
  specs) are server-seeded and converge on attach. The emission count
  moves 39 → 43 (33 class.create + 7 class.setExtends + the authors pair
  + Inbox); the parity suites pin the display titles (wording + per-key
  completeness, no raw keys), the meeting/birthday fixed ids + extends
  edges + closures, and the class_cache display names end to end.

- **feat(seed): port the #14 follow-up five — definition/idea/place/
  project/trip seeds, the trip→event cascade (seed convergence).**
  Mirrors the GTK lockstep commit fd50e5c and the monorepo's
  `packages/domain/src/seeds.ts` (owner list, 2026-10-06 — plain seeds
  per the meeting-system ruling, zero wire cost): `SystemClassUuids`
  gains the five fixed class ids (…0043-…0047);
  `workspace_features.dart` resolves them (`systemClassUuids`) with
  their mdi icons + display titles (`systemClassIcons` /
  `systemClassDisplayNames`, the seeds.ts slices) and the `trip → event`
  extends edge — so the events-family cascade (family set, gating walk,
  the applier's archival re-derivation) reaches trip exactly like
  meeting/birthday, while the four plain seeds stay unmanaged (no
  gating, not always-on — features.ts parity). The local workspace seed
  (serverless mode) emits the five too (plus `event` as trip's extends
  target — the calendar family root), so a locally seeded workspace
  no longer misses classes the server seed authors. The parity suites
  pin the manifest: `seed_parity_test.dart` gains the deploy-catalog
  five group (fixed ids, the withdrawn …0001/…0042 slots untouched,
  static-map coverage, the features.ts gating/family mirror) and the
  seed-emission count moves 32 → 39 (31 class.create — event joins as
  trip's extends target — + 5 class.setExtends + the authors pair +
  Inbox);
  `workspace_features_test.dart` pins the four-strong events family and
  replays the toggle cascade with trip. Wire/fixtures untouched (the
  seed change is server-side).

- **feat(protocol,store): lockstep convergence with the main repo's
  node-fields / class-convert / alias-validation / asset-type batches
  (fixture-gated).** Ports the four protocol+store slices the monorepo
  shipped today; the fixture corpus gains three files (24 total, all
  sha256-identical to `packages/protocol/fixtures/`).
  **Wire node fields:** `object.update` gains the optional nullable
  `coverAssetId` / `bannerAssetId` / `aliasedNodeId` (presence writes,
  present-null clears — the `_undefined` sentinel builder pattern, the
  icon/color precedent); `object.create` still carries none (the strict
  validator rejects the keys there). The local DB schema bumps to **v27**:
  `node_cache` gains `cover_asset_id` / `banner_asset_id` /
  `aliased_node_id` (guarded idempotent migration; the Node payload is the
  read authority, the columns are the SQL projections — snapshots at store
  schema v16+ map them, older snapshots read null). **Title applier:** the
  `object.update` content path no longer flattens rich content to
  text-only for main-presenting nodes — only class rows flatten on update
  now (create-as-main and the promotion stringify keep the lossy
  boundaries); a page title may carry inline rich tokens, display-name
  derivation still flattens for labels. **class-convert:** `class.create`
  on an EXISTING node now DECLARES it a class — the node row flips
  `is_class`, a parented node is cut to a root (parent + fractional
  position drop), the render bit clears, the registry adopts the node's
  title, and absent icon/color/name PRESERVE on re-declaration (the upsert
  used to wipe them with null); the registry never writes `description` on
  create (TS parity — the payload key is accepted, the applier drops it;
  storing it would break wipe→replay convergence); every declaration lands
  the `class_hierarchy` self-row. **Alias write-time validation (M12):**
  `object.update {aliasedNodeId}` walks the would-be chain — a revisit
  (self-alias included) throws `CycleError` and the write is never
  applied; clearing (null) skips the check; a stale-HLC write drops by the
  row LWW before any check. The read helper `resolveAlias` walks a chain
  to its terminal — cycle-safe (a revisit yields the starting id unchanged)
  with a 32-link depth cap. **The `asset` property type (M38):** the
  `propertySchema.create` type enum gains `"asset"` — a node-typed value
  (`{nodeId}`) whose target must carry the asset class, the filter
  implicit in the type (explicit filters ignored); node-typed defaults stay
  unsupported. **Seeds:** the seeded `class` meta class (…0001) retires —
  the local seed no longer emits it (the UUID is withdrawn, never reused);
  `weblink` (…0034) joins the seeded source family with its
  `mdiLinkVariant` icon and the `weblink extends source` edge. The alias
  read-path repointing (redirect, roll-up) and the M38 UI are the main
  repo's recorded follow-ons — same here. **Verification:** the fixture
  gate lists the three new files; `fixture_replay_test` gains the
  wire-fields set/clear + LWW/absence block, the class-convert
  parentless/parented/re-declaration block, the asset-type rows +
  implicit-filter value-validation block, and the six alias-cycle blocks;
  `operation_payloads_test` pins the strict field semantics; the seed
  parity + local-mode suites track the retirement and weblink; the full
  gate green — `flutter analyze` clean, `flutter test`: **598 tests, all
  passed**.
- **chore(docs): the development skill's version-range keep-list tracks the
  v27 schema bump.** Law 5's live-identifier parenthetical moves to
  "local DB schema versions v16–v27".

## 2026-10-06

- **chore(sync): re-vendored the wire fixture corpus from the main repo
  (lockstep convergence).** `test/fixtures/wire/` is byte-identical (sha256)
  to the monorepo's `packages/protocol/fixtures/` again — 21 files, zero
  mismatches / zero extras / zero missing in the pairwise sweep. Adds
  `object-restore.json` (object.create → object.delete → object.restore,
  picked up by the all-fixtures replay and the fixtures gate list) and
  updates `class-property-defaults.json` (a ninth envelope appends an
  unrelated number-format `propertySchema.create`; the first eight are
  unchanged, so the prefix-replay acceptance only had to re-track the
  envelope count — the same slicing the TS reference store tests use).
  Wire models and appliers already carried `object.restore`,
  `class.property.unset`, and the number-format schema fields, so no
  implementation change was needed — the corpus was the only lag.
- **chore(docs): record-keeping aligned with the main repo — plan-era
  citations scrubbed, AGENTS.md aligned, per-client skill pair added.** Same
  treatment the main Notees monorepo gave itself on this date: every §-citation
  token removed from code comments, test titles, and docs (sentence kept, e.g.
  "(owner review 2026-10-05): …"; "WIRE.md §2" → "WIRE.md"); all
  `implementation-plan` / "main repo's plan" references deleted or made
  self-contained; narrative v1/v2 history reworded minimally ("the v2 store"
  → "the TS store", "legacy v1 ops" → "legacy ops", stale `v2/packages/…`
  layout qualifiers dropped to the current monorepo paths); the 18 milestone
  markers (M1–M3 prose labels) removed. Deliberate keeps: the vendored fixture
  corpus stays byte-pinned (fixture comment strings are part of the
  sha256-pinned convergence corpus — untouched, as in the monorepo), live
  version identifiers (`protocol v2`, envelope v3, `/api/relay/v2`, WS framing
  v2, `v2.0.0-mN`-style version tags, local DB schema versions v16–v26, the
  fixture corpus paths, code symbols like `SyncV2Service`), and the
  AGENTS.md release-pipeline docs (v*-tag → versionCode/APK mechanics).
  Comments/docs/test-titles only — no logic, symbol, or assertion changes.
- **chore(repo): legacy "v2" labels out of the fixture corpus — `test/fixtures/v2`
  → `test/fixtures/wire`, `v2_fixtures_test.dart` → `fixtures_test.dart`,
  `v2_fixture_replay_test.dart` → `fixture_replay_test.dart`; the three
  completed plan docs deleted.** Fixture JSON bytes untouched (sha256-verified
  before/after; the corpus stays pinned to the monorepo's
  `packages/protocol/fixtures/`). No test-side symbols carried the label (no
  `V2Fixtures`-style identifiers existed) so no symbol renames; protocol-version
  logic (`protocolVersion` checks, relay protocol v2 semantics) deliberately
  untouched. Every path reference updated (the seven fixture-loading test
  files, the development skill + workflow reference, AGENTS.md records table).
  `git rm docs/plan.md docs/plan-product-alignment.md docs/plan-sync-relay.md` —
  the AGENTS.md docs listing now keeps only `flutter-audit.md` and
  `gap-analysis-web-vs-mobile.md`.
- **chore(docs): AGENTS.md becomes static guidance with a records index.**
  Added the "Records" section (the changelog-is-the-record law + records
  table), the "Project skills" tree, and made the Server Reference
  host-agnostic ("a sibling clone of git@github.com:miquelrosell99/notees.git,
  kept up to date" — no hardcoded sibling path).
- **chore(docs): per-client skill pair created under `.agents/skills/`.**
  `notees-flutter-development` (lockstep law, fixture byte-pin, the
  build/test gate, changelog law, no-legacy-version-names rule; detail in
  `references/development-workflow.md`) and `notees-flutter-operations`
  (v*-tag → release.yml → GitHub Release APK pipeline, versionCode
  derivation, CI artifacts vs release APKs, the never-re-tag law; detail in
  `references/releases.md`).
- **chore(docs): `CHANGELOG.md` created** as this repo's shipped-work record,
  mirroring the main-repo format.
