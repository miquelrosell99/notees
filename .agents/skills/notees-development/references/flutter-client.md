# Flutter client (`clients/flutter`)

The Notees-specific development contract for the Flutter client (Android/iOS
+ desktop dev target). General Flutter UI/UX design, sync chrome, audits,
Play Store release, and store screenshots live in the fleet
`flutter-app-development` skill — never duplicate them here. `clients/flutter/AGENTS.md`
is the canonical orientation (overview, layout, build, CI pitfalls); this
file enforces the lockstep laws.

## Laws

1. **The fixture corpus is byte-pinned.** `clients/flutter/test/fixtures/wire/`
   is byte-identical (sha256) to `packages/protocol/fixtures/` — the shared
   convergence corpus for the TS reference and this app. NEVER edit fixture
   bytes, names, or counts. If the protocol changes, the fixtures change in
   `packages/protocol/fixtures/` first and are copied here verbatim; the root
   `fixture-drift` workflow fails any commit that changes one copy without the
   others.
2. **The lockstep law.** A wire/applier/model change is not done until both
   implementations (TS reference, Flutter) converge on the same envelopes and
   derived state. Land parsers before authoring where the batch
   is gated; replay fixtures through the appliers
   (`test/fixture_replay_test.dart`, `test/fixtures_test.dart`,
   `test/content_lockstep_test.dart`) to prove convergence.
3. **The gate is green or the change is not done.** Two tiers:
   - **Scoped (the per-task loop):** `flutter analyze` (fast, always) +
     `flutter test test/<touched-files>` on the tests covering the change.
     Red-green rides those files.
   - **Full:** `flutter pub get && python3 scripts/patch_kgp_plugins.py && python3 scripts/patch_mdi_icons.py && flutter analyze && flutter test` —
     blocking at pre-landing, after a rebase onto a moved main, and when the
     change touches the wire models, appliers, or sync engine (the lockstep
     surfaces). The two patches are mandatory after every `pub get` (they
     patch the pub cache).
   Host memory discipline: one suite at a time — never parallel full gates
   (two concurrent gates OOM the dev host); sequential dispatches whose gates
   overlap; a red that vanishes on an unloaded re-run is a load symptom —
   root-cause before retrying.
4. **The changelog is the record.** One entry per shipped slice in
   `clients/flutter/CHANGELOG.md`, newest first. Docs/comment updates ride in
   the same change; a change without its changelog entry is not done.
5. **No legacy version names.** No §-citation tokens, no milestone markers
   (M1–M5), no narrative v1/v2 qualifiers ("the v2 store", "v1 behavior") in
   comments, docs, or test titles. Version numbers that ARE the protocol stay
   (`protocol v2`, envelope v4, `/api/relay/v2`, `v2.0.0-m11`-style tags,
   local DB schema versions v16–v27, `test/fixtures/wire/` paths).
6. **Comments/docs only for record-keeping changes.** Never rename symbols,
   files, or test structure to satisfy the record rules; reword the prose.
7. **Never build release APKs locally.** Release APKs come only from
   `.github/workflows/release-flutter.yml` on `flutter-v*` tags; CI test APKs
   come from `flutter-android.yml` (`./trigger-ci-build.sh`).

## Fixture sync procedure (protocol change lands in the core packages first)

1. Author/update fixtures under `packages/protocol/fixtures/` and get the
   core gate green.
2. Copy the changed files into `clients/flutter/test/fixtures/wire/`
   **verbatim** — byte-for-byte, including `comment` fields. Do not
   hand-edit, reformat, or "fix" a fixture; if it looks wrong, the core is
   wrong.
3. Verify identity: `sha256sum` each file against `packages/protocol/fixtures/`.
   The root `fixture-drift` workflow re-checks sha256 identity in CI — one
   commit updates both copies.
4. Wire new fixtures into the replay suites (`fixtures_test.dart`,
   `fixture_replay_test.dart`, `content_lockstep_test.dart`, and the
   per-batch acceptance tests) so the Flutter appliers prove convergence.
5. Gate green + `clients/flutter/CHANGELOG.md` entry.

## Adding / changing an op type in Dart

- Port the payload shape to `lib/domain/models/relay/operation_payloads.dart`
  (factories + strict validators, zod `.strict()` parity).
- Port the apply semantics to `lib/domain/services/relay_appliers.dart` (fail
  loud with typed `StoreError`s; never swallow a write).
- Extend the local schema in `lib/data/local/app_database.dart` if derived
  rows change (bump the schema version, add an idempotent migration).
- Check the seed manifest (`lib/core/constants/system.dart` +
  `lib/domain/services/local_workspace_seed.dart`) against
  `packages/domain/src/seeds.ts` (law 10 in `../SKILL.md`).
- Add the op to the known-registry test surface and replay the fixture.
- Not done until the TS reference and Flutter converge on the same fixture outcomes.

## Canonical checkpoints (`storeSchemaVersion = 1`)

Flutter snapshot export/restore and `SyncV2Service` snapshot gates are canonical-only:
images follow `packages/protocol/conformance/snapshot/manifest-v1.json` (embedded as
`canonical_manifest_v1.dart` via `scripts/generate-canonical-snapshot-manifest.mts`),
`PRAGMA user_version = SCHEMA_VERSION`, `app_meta` limited to `workspace:<id>:activeKeyEpoch`, and
zero device bookkeeping (`lib/data/local/canonical_snapshot.dart`). Restore refuses
`storeSchemaVersion != 1` (including null) before blob download and verifies the full
manifest after decrypt; any refusal leaves local rows, cursor, and outbox untouched.
`SyncV2Service.snapshotUploadEnabled` defaults `true` behind the upload purity
gates: `projectionHealth() == ProjectionHealth.fresh`, `verifiedSeq >= cursorSeq`,
and zero unacknowledged `relay_outbox` rows (manual `uploadSnapshot()` returns
`false` on any gate skip; `snapshotUploadEnabled: false` disables uploads only,
never push/pull). `canonicalStoreSchemaVersion` tracks `@notees/store`
`SCHEMA_VERSION` (currently 45); regenerate `manifest-v1.json` + embedded Dart
base64 via `scripts/generate-canonical-snapshot-manifest.mts` on store schema bumps.
`test/canonical_snapshot_test.dart` pins the TS↔Flutter digest round-trip over
`rich-v1.ops.json`.

## Deterministic remote apply & `ProjectionHealth` (DB v53)

`RemoteDeterministicApplier` (`remote_deterministic_apply.dart`) + `disposition_policy.dart`
are the 1:1 port of `Store.applyRemoteDeterministic` / `dispositions.ts`:
`NodeNotFoundError` parks in `pending_dependency` (no `relay_operations` row until
applied), non-validation `StoreError`s disposition atomically into local
`quarantined_envelope` (full `envelope_json`, `relay_seq`, snake_case `error_class` =
`disposition_kind`, deterministic timestamps, `relay_operations` dedupe row),
drain runs to fixpoint in `(seq, envelope_id)` after EVERY clean apply, and
generation-end `finalizeRemoteGeneration` terminalizes leftover parks to
`not_found_unresolved` BEFORE WS drain and upload. Whole-page preflight decrypt +
`validateRemoteEnvelopePreflight` (`isKnownOpType` + strict `validatePayload`)
halts decrypt/schema/unknown-op failures at page-start cursor with zero page
writes; `RemotePullHaltException('decrypt_failed')` tags decrypt halts. WS gaps
never jump cursor (HTTP pull fills); `ProjectionHealth` is `behind` with parks,
`quarantined` with dispositions at head, `fresh` when clean at target head.

**Workflow evaluation consumes only fresh state-changing applies.** Never feed
the whole decrypted page to `WorkflowEvaluator`: idempotent relay deliveries
and historical wipe/rebuild replay would author duplicate actions. Filter to
`out.applied` entries with `changed == true`, suppress evaluation when the
pull's `replaying` flag is set, and keep the evaluator's session-scoped
rule/trigger/node identity dedupe so checkpoint restores cannot repeat a
match. `test/workflow_sync_test.dart` proves an ordinary second pull and a
forced `rebuildPending` replay each leave one action and one audit row.
Evaluating the raw page was the ruled-out failure path found by the real relay
walk.

**sqflite rule:** repositories use `AppDatabase.executor` (zone override from
`runWithDatabaseExecutor`) and `runExecutorTransaction` — inside a remote unit
always wrap ALL writes (both `appliers.apply` AND `relay_operations` recorders)
in `rootDb.transaction((txn) => runWithDatabaseExecutor(txn, () => ...))`
and NEVER touch `_database.database` or root `db.batch()` inside it (root handle locks
and `Database.batch` emits `BEGIN IMMEDIATE`; use `Transaction` executor).
Per-envelope SAVEPOINTs must run via `txn.rawQuery('SAVEPOINT ...' / 'ROLLBACK TO
SAVEPOINT ...' / 'RELEASE SAVEPOINT ...')` — NEVER `txn.execute` on `ROLLBACK ...`,
which sqflite's `getSqlInTransactionArgument` flags as transaction exit.

**Flutter sync bulk window, FakeAsync yields, and checkpoint policy:**
- Cold pulls (`cursorSeq == 0 && verifiedSeq == 0`) wrap `_pullGeneration` in
  `_withBulkReplayWindow` (`NodeCacheRepository.beginBulkReplay` / `endBulkReplay`):
  marker `notees:bulk_window_open` in `sync_state` commits before `synchronous=OFF`
  / `journal_mode=MEMORY`; search and edge maintenance defer and rebuild once at
  `endBulkReplay` (pragmas restored before rebuild); `AppDatabase._onOpen` heals a
  torn marker via `healBulkReplayWindow` before reads. Bus notifications during
  bulk coalesce to one post-bulk notify.
- `applyBatch` chunks root transactions at `subBatchSize` (default 100) with
  per-envelope `rawQuery` savepoints and an in-memory `_DrainContext` refreshed at
  park time; `SyncV2Service._applySubBatchSize` defaults to 100. Use
  `syncYieldEventLoop()` for chunk yields: raw `Future.delayed(Duration.zero)`
  timers deadlock un-pumped `testWidgets` FakeAsync zones.
- Off-isolate scrypt / snapshot file AES-GCM / asset file sealing use `Isolate.run`
  in app/profile builds but fall back inline when `Platform.environment['FLUTTER_TEST']
  == 'true'` — `Isolate.run` ports inside `testWidgets` FakeAsync zones also stall
  without `tester.runAsync`. `flutter drive -d linux` does NOT set `FLUTTER_TEST`,
  so AOT probes exercise the real `Isolate.run` path.
- Auto-checkpoint gates run inline in `_maybeAutoUploadSnapshot`; heavy build/seal/
  upload schedules detached on `_scheduleCheckpointPipeline` (serialized by
  `_snapshotPipelineMutex`) with 6h/50k throttle (`last_snapshot_upload_at`, DB v55).
  Tests asserting upload counts after `pull()` must `await service.settleCheckpointUploads()`.
- Workflow evaluation on Flutter suppresses `suppressWorkflows` (initial cursor-zero
  bootstrap + snapshot-restore tail) separately from `replaying` (which controls
  `verifiedSeq` promotion — never set `replaying = true` on snapshot restore). Local
outbox quarantine and remote quarantine (`remoteQuarantinedCount()`) are separate
counts. `SyncStatusProvider` exposes `SyncPhase.degraded` + explicit non-clean
headlines whenever `projectionHealth != fresh`. Shared cross-client vectors live
in `packages/protocol/conformance/sync/` (outside wire `fixtures/`) and run via
`flutter test test/sync_conformance_test.dart` (paired with TS
`packages/sync/test/conformance.test.ts` and `scripts/gates/check-sync-conformance-manifest.mjs`).

## Outbox durability & push/pull state machine (DB v52)

`relay_outbox` carries `envelope_id` + `error_class` (nullable, guarded
`migrateRelayOutboxV52`, backfilled from envelope JSON; non-unique index) and lives outside
canonical projection tables so `_cache.clear()`/rebuild never drops it. `in_flight` rows
reset to `pending` on service open (`recoverInFlightLeases`). `markRetry` retries transient
classes (`network`, `timeout`, `server_5xx`, `rate_limited` with `Retry-After`, `auth`,
`custody_unavailable`) forever with capped jittered ladder — never quarantines. Only
deterministic 4xx (`validation`, excluding 401/403/408/429) bisects recursively by
contiguous `keyId` runs in causal order and quarantines isolated singletons; first
transient failure stops the round and releases leases. `flushDetailed()` returns real
`acknowledgedIds`/`pendingIds`/`quarantinedIds` and coalesces concurrent callers;
`syncCycle()` runs flush and pull independently (`pullSuccess` never suppressed by push
failure). Keep local outbox quarantine counts separate from remote materialization
quarantine (`quarantined_envelope` / `ProjectionHealth`).

## Editor drag lifecycle

Conditional before/after `DragTarget`s must not replace the active row's element position: same-type reconciliation can unmount the `LongPressDraggable`, suppress `onDragEnd`, and leave drop lines stuck. Keep row content under a stable `KeyedSubtree(ObjectKey(node))`; waiting longer does not repair an unmounted draggable. The 4 → 12 → 4 target-count regression and canonical diagnosis live in `test/editor_block_tree_regression_test.dart` and [the UI debugging runbook](../../../../docs/developers/ui-debugging.md#gotchas-already-paid-for).

## Peek reference cards and editor route lifecycle

Peek (`lib/features/peek/`) is the only open-reference surface; the retired bottom
`OpenNodesProvider`/`OpenNodeShelve` bar and per-sheet clearance padding must not
return. `PeekStackState` is pure immutable state (`nodeIds` + `collapsedIds` +
`isOpen`, no `activeUuid`); `PeekStackController` persists IDs only per workspace
(`notees.peek.v1.<workspaceId>.*`) through one serialized write chain, resolves
aliases via `NodeCacheRepository.resolveAlias`, and derives card titles/icons
live from `cache.getByUuids` on `StoreChangeBus` changes (never cached title/icon
snapshots). Deleted/archived rows are pruned; merely-absent IDs are not pruned
during projection rebuilds, and async results are discarded on scope or
generation mismatch (`beforeGetByUuids`/`beforeResolveAlias` Completer tests in
`test/peek_stack_controller_test.dart`).

Placement: wide rails mount inside route layout via `PeekWideRailFrame` (below
the root Navigator so modal sheets/dialogs cover them with ordinary barriers);
phones use `PeekLauncher` opening `PeekSheet` (modal `DraggableScrollableSheet`)
and an AppBar `PeekIconButton`. Never mount persistent chrome under
`MaterialApp.router(builder:)` as a bottom `Column` sibling — it escapes modal
barriers and leaves open sheets stranded. Peek navigation uses the caller's local
`context.push`, never `apiErrorNavigatorKey.go`.

Editor route `pageKey` trap (verified by `test/peek_editor_route_test.dart`):
go_router declarative `pageKey` for `/editor/:nodeUuid` is
`ValueKey('/editor/:nodeUuid')` for every UUID (only imperative `push` gets
unique keys), so `.go('/editor/b')` from `/editor/a` reuses `NodeEditorScreen`
`State` and `PopScope` does not run on declarative replacement. The editor stays
protected by concrete `ValueKey('editor-$nodeUuid')` + `didUpdateWidget`
flush-and-reload + `_flushDirtyOnExit` on `dispose` (snapshot taken synchronously
before disposing controllers, saved through `EditorSaveService` without
`context`/`setState`). Widget tests mounting the real editor over sqflite FFI
must use `tester.runAsync` waits for isolate-backed SQLite reads and flush
sqflite's 10 s fake-async lock timers after tree disposal; dispose
`SemanticsHandle` inside the test body (`addTearDown` runs after handle
verification).

## Analyze pitfalls that break CI

- Map literal types: dedupe with `<int, Node>{...}`, not `<Node>{...}`.
- Parameter shadowing: a parameter named like a static helper shadows it.
- Async `BuildContext`: capture `context.read<>()` before the first `await`
  or guard with `if (mounted)`.
- Unused private members are analyzer warnings — CI fails on them.
- Null-aware collection elements are required style: `[?value]`,
  `'key': ?value` (CI's Flutter treats `use_null_aware_elements` infos as
  failures).
- The pub-cache patches are load-bearing: KGP-legacy plugins
  (`cryptography_flutter`, `dynamic_color`, `workmanager_android`,
  `home_widget`) and the MDI icon tree-shaking patch. Re-run both after every
  `flutter pub get`.

## Sync status chrome

`lib/shared/widgets/sync_status.dart` (`SyncStatusHost`, above
`MaterialApp.router`): a non-blocking, SafeArea-wrapped 400 ms delay-gated
top bar that promotes to a labeled pill past 5 s, paired with the Settings
status dot and the read-only `SyncStatusSheet`. Never reintroduce a blocking
catch-up overlay or a raw `top: 0` overlay under the status bar. Full fleet
contract: `flutter-app-development` → `references/sync-status-chrome.md`.

## AOT sync performance probes

Measure replay, checkpoint, and decrypt costs in **profile/AOT** mode, never
from `flutter test` debug/JIT timings. Keep the probe synthetic: fake Dio relay
pages + real appliers + sqflite FFI, with an event-loop-lag timer and per-stage
wall times. This exercises the real client algorithms without touching a live
workspace. Use physical Android `--profile` runs for absolute mobile numbers;
Linux/AOT is the comparison harness, not a mobile substitute.

`flutter test --profile` is not a supported route on the pinned SDK. Build and
run an integration target through `flutter drive --profile -d linux
--target=integration_test/<probe>.dart --driver=test_driver/<driver>.dart`;
the driver calls `integrationDriver()` from
`package:integration_test/integration_test_driver.dart`. On a headless shell,
prefix the same command with `xvfb-run -a` — otherwise the Linux bundle builds
and then fails with `Gtk-WARNING: cannot open display` / a stopped log reader.
A probe failure must print completed measurements incrementally so one bad
fixture does not discard every earlier result.

Passing check on the pinned Flutter 3.50.2 SDK: the AOT drive completed and
reported replay, checkpoint, dependency-drain, and decrypt timings, then the
probe was removed and `flutter analyze --no-pub` plus the focused sync suites
passed. Ruled-out dead ends: `flutter test --profile` exits with an unknown
option, and a bare `flutter drive` on the headless host never starts the app.
