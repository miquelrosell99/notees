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
`SyncV2Service.snapshotUploadEnabled` stays default `false` until deterministic
remote-purity health gates land. `test/canonical_snapshot_test.dart` pins the C11
TS↔Flutter digest round-trip over `rich-v1.ops.json`.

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
