# Flutter sync speed and reliability audit

Status: audit complete; remediation not started.

## Outcome and scope

Make cold install, first workspace open, snapshot restore, steady-state edits,
reconnects, and Android background sync fast and non-blocking while preserving
the operation log, deterministic projection, E2EE custody, and fixture-gated
client convergence.

Audited paths:

- app/bootstrap and workspace-key resolution;
- snapshot metadata, download, decrypt, manifest verification, import, and FTS;
- catch-up pagination, envelope decryption/validation, deterministic apply,
  dependency parking, relay cursors, and WebSocket drain;
- local echo, durable outbox push/ack, workflow evaluation, pending assets;
- checkpoint build, VACUUM, encryption, upload, and relay storage;
- foreground lifecycle, Workmanager, sync status, and home/widget read fan-out.

The audit covers the Flutter client and the relay code directly exercised by
it. The TypeScript sync engine is the comparison reference, not an additional
remediation target unless a shared contract must change. No live workspace or
production relay was accessed. No production code was changed by the audit.

Baseline revision: `87c0dd89f` on `main`. Pre-existing untracked audit captures
belong to other sessions and were left untouched.

## Evidence and limits

Executed:

- `flutter test test/sync_v2_pull_test.dart
  test/sync_snapshot_auto_upload_test.dart test/workflow_sync_test.dart
  test/remote_materialization_test.dart` — **37 tests passed**.
- `flutter analyze --no-pub` — **clean**.
- Broader relay, snapshot, outbox, lease, realtime, and conformance suites —
  **85 more tests passed (122 total)**.
- AOT Linux profile integration probe (`flutter drive --profile -d linux`
  under Xvfb), using synthetic sealed envelopes, a fake relay, real Dart
  appliers, and real sqflite FFI databases. It did not use debug/JIT timings.

Measured baseline:

| Probe | Result | Interpretation |
|---|---:|---|
| 100 root creates, no checkpoint | 3,574 ms; 15 ms max event-loop lag | Fixed startup/per-page cost is visible. |
| 400 root creates, no checkpoint | 8,584 ms; 18 ms max lag | About 21.5 ms/envelope. |
| 1,000 root creates, no checkpoint | 21,748 ms; 46 ms max lag | About 21.7 ms/envelope; the replay itself is the dominant small-image cost. |
| 1,000 creates + one checkpoint | 22,038 ms; 207 ms max lag | Checkpoint added 290 ms wall time on this small image and a much longer single stall. |
| 50 dependency-heavy envelopes | 2,549 ms | Alternating parked children and clean roots forces repeated parked scans. |
| 100 dependency-heavy envelopes | 7,931 ms | Doubling input took 3.1× time; parked dependency work is superlinear. |
| 64 MiB sealed snapshot decrypt | 4,423 ms; 4,185 ms max event-loop lag | Direct reproduction of a multi-second UI-isolate freeze on Linux. |
| 1,000-node snapshot restore, 3.33 MB sealed image | 3,517 ms; 262 ms max event-loop lag; all 1,000 nodes restored | Restore is about 6.2× faster than replaying the same creates, making healthy checkpoints essential. Import still has a measurable single stall. |

The timing data is a Linux/AOT comparison baseline, not an Android benchmark.
Absolute mobile timings still need a physical Android `--profile` run. The
64 MiB RSS sample was invalidated by garbage collection and is deliberately
not reported as a memory measurement. The small-image checkpoint increment
must not be extrapolated to a 160 MiB workspace.

Code-confirmed findings below use **Confirmed**. A finding that depends on
workspace shape, enabled rules, queued assets, or a stalled network is marked
**Conditional** with its trigger.

## What is already good

- Sync has no blocking catch-up overlay. Local reads/writes use the derived
  store, and sync chrome is delay-gated and non-modal.
- Concurrent pulls and flushes coalesce; cursors persist per page; WS frames
  buffer during pull and gaps return to HTTP catch-up.
- The whole page is decrypted and validated before any page write, and remote
  dispositions preserve deterministic apply behavior.
- Snapshot download streams to disk, requests identity encoding, and verifies
  length where meaningful. Small uploads stream from disk; large uploads use
  bounded multipart parts.
- Canonical checkpoints exclude device state and have strict purity gates.
- The existing sync tests cover many crash, retry, quarantine, checkpoint,
  workspace-switch, and realtime contracts.

## Findings, ordered by user impact

### P0 — checkpoint decrypt can freeze the UI isolate for seconds

**Confirmed.** `decryptBytesToFile` reads the entire sealed image, constructs
one-shot AES-GCM input/output buffers, and writes the full plaintext image
(`clients/flutter/lib/domain/models/relay/payload_crypto.dart:381-408`). It is awaited directly
inside pull (`clients/flutter/lib/domain/services/sync_v2_service.dart:1238-1243`). The AOT
64 MiB probe spent 4.423 s there and blocked the Linux event loop for 4.185 s.
Encryption uses the same whole-image model (`payload_crypto.dart:357-379`).

The file pipeline avoids holding the download stream in RAM, but it does not
make decrypt/encrypt asynchronous UI-safe work. Large plaintext and ciphertext
buffers also create memory/GC pressure. This is the clearest reproduced freeze.

**Fix direction:** perform file-based crypto off the UI isolate using a native
or worker implementation and transferable/owned buffers. Keep the authenticated
single-shot format unchanged in the first slice. Measure UI-isolate lag and
peak RSS separately; do not introduce a streaming wire format as a shortcut.

### P0 — cold replay performs online maintenance per envelope

**Confirmed.** `RemoteDeterministicApplier.applyBatch` opens one root SQLite
transaction per envelope and calls the dependency drain after every clean
apply (`clients/flutter/lib/domain/services/remote_deterministic_apply.dart:405-486`). The
drain selects and decodes every parked row (`:267-377`). Empty parks still
cost a query per clean envelope; interleaved parks make the work quadratic.

Every create/update also pays online derived maintenance:

- node upsert deletes/rebuilds both search backends
  (`clients/flutter/lib/data/repositories/node_cache_repository.dart:646-668`, `:5830-5863`);
- creates and content/property changes rebuild edges
  (`clients/flutter/lib/domain/services/relay_appliers.dart:581-594`, `:1505-1510`);
- edge rebuild rereads the node and all visible property/tombstone rows and
  performs per-edge timestamp reads (`node_cache_repository.dart:5448-5643`);
- default `applySubBatchSize = 0` applies a whole 1,000-envelope page without
  the reference engine's small-subbatch responsiveness bound
  (`clients/flutter/lib/domain/services/sync_v2_service.dart:95-97`, `:1412-1426`).

The reference explicitly enters a bulk window for cursor-zero replay, defers
search maintenance, uses bounded sub-batches/yields, and changes durability
settings only for the disposable derived projection
(`packages/sync/src/sync-engine.ts:1193-1216`, `:1459-1486`;
`packages/store/src/store.ts:445-570`). Flutter has no equivalent.

**Fix direction:** add a crash-healed cold-replay bulk window, defer search to
one final rebuild, use savepoints inside a root sub-batch transaction to retain
per-envelope atomicity, skip empty dependency drains, and yield every bounded
sub-batch. Preserve the exact apply order and disposition outcomes.

### P0 — checkpoint publication is unthrottled and remains inside `pull()`

**Confirmed.** After every pull, `_runPull` awaits `_maybeAutoUploadSnapshot`
(`clients/flutter/lib/domain/services/sync_v2_service.dart:1071-1078`). Any newer verified head
can build the full canonical DB, VACUUM it, encrypt it, and upload it
(`:2235-2315`, `:2325-2400`). There is no last-upload timestamp or behind-ops
throttle in Flutter's watermark repository.

The reference has a durable six-hour minimum interval plus a 50,000-op escape
threshold specifically because whole-projection checkpoint work otherwise runs
on every sync cycle (`packages/sync/src/sync-engine.ts:1779-1803`;
`packages/sync/src/meta.ts:28-33`). A local edit can produce a new server head,
so ordinary editing repeatedly reaches this path on Flutter. The 1,000-node
probe's checkpoint added only 290 ms, but increased max stall to 207 ms; the
cost scales with the full workspace, not the edit.

**Fix direction:** port the six-hour/50,000-op policy and durable timestamp,
coalesce checkpoint work separately from interactive pull completion, and run
it at idle priority after the first usable render. Keep an immediate upload
when no usable checkpoint exists. Share metered-network policy with background
sync. Checkpoint purity rules stay unchanged.

### P0 — relay snapshot I/O blocks the Node event loop and multiplies buffers

**Confirmed.** The relay reads a whole snapshot synchronously
(`apps/server/src/relay-storage.ts:564-568`) and may synchronously gzip it
(`apps/server/src/routes-relay.ts:300-331`). Uploads buffer the request, write
synchronously, and multipart commit reads every part then `Buffer.concat`s the
full image (`routes-relay.ts:443-475`; `relay-storage.ts:585-611`). A large
checkpoint therefore blocks the relay and creates several full-size buffers,
affecting every concurrent client.

Flutter's identity-download choice avoids gzip CPU for encrypted bytes, but it
does not avoid the synchronous whole-file read.

**Fix direction:** stream download to the response, stream upload parts to
disk, and commit by sequential file copy/pipeline without concatenating the
full image. Preserve byte identity, size limits, cleanup, and watermark checks.

### P1 — initial history is eligible for workflow evaluation

**Confirmed; impact depends on enabled matching rules.** `_runPull` does not
classify cursor-zero/verified-zero startup as replay
(`clients/flutter/lib/domain/services/sync_v2_service.dart:1071-1078`). `_pullGeneration` only
sets `replaying` for recursive epoch recovery, an epoch reset, or an explicit
rebuild flag (`:1142-1145`). Consequently initial history and snapshot-tail
history reach `_scheduleWorkflowEvaluation` (`:1582-1587`).

The focused workflow test already demonstrates an action authored by a fresh
service's first pull. Each matching rule × envelope × candidate runs a
sequential SQL probe (`clients/flutter/lib/domain/services/workflow_evaluator.dart:85-131`),
and each fire writes and flushes actions before the next candidate
(`:195-228`; `sync_v2_service.dart:450-463`). This can create unexpected work,
network traffic, and rule side effects on every new device.

**Fix direction:** define initial bootstrap as replay and suppress automation
for its historical prefix. Resume evaluation only for live envelopes after the
bootstrap head. Batch candidate matching with `IN` queries rather than one
query per candidate. Add fresh-install, snapshot-tail, offline-reconnect, and
duplicate-delivery tests.

### P1 — snapshot import rereads and retains whole tables

**Confirmed.** Restore first materializes every node for search
(`clients/flutter/lib/data/repositories/node_cache_repository.dart:1102-1124`,
`:1351-1483`). `importCanonicalSnapshot` then queries the node table again and
retains many other full tables plus shared table copies
(`clients/flutter/lib/data/local/canonical_snapshot.dart:429-490`). Insertion of restored
`applied_envelope` rows is per row (`:726-743`). Large restores therefore pay
duplicate reads, object churn, and a high resident-memory peak.

**Fix direction:** stream table rows in bounded chunks, derive FTS from the
imported local rows without a second snapshot-node materialization, batch all
inserts, and record peak RSS. Preserve the single adoption transaction and the
rule that refusal leaves local rows/cursor/outbox untouched.

### P1 — exact relay sequence metadata is parsed out of existence

**Confirmed correctness defect.** `CatchUpResponse` declares `seqs`, but
`fromJson` never assigns it (`clients/flutter/lib/domain/models/relay/relay_requests.dart:59-94`).
Pull then invents `cursorSeq + 1 + i` (`sync_v2_service.dart:1408-1411`).
Server seqs are global across workspaces and can have gaps, so dispositions,
pending dependencies, and exact replay metadata can carry false seqs even
though `nextAfterSeq` remains correct.

**Fix direction:** parse and validate `seqs`, use exact values whenever present,
and keep the documented fallback only for older relays. Add a non-contiguous
cross-workspace/pruned-page regression test before the bulk replay refactor.

### P1 — acknowledged local writes are applied twice

**Confirmed.** Enqueue applies and records local envelopes immediately
(`clients/flutter/lib/domain/services/sync_v2_service.dart:643-649`). After relay ack, the
push path calls `_applyLocalAndRecord`, which applies every envelope again and
rewrites its archive row (`:953-963`, `:1033-1045`). Idempotence prevents a
second semantic change but not repeated SQL, FTS, edge, JSON, and CRDT work.
The later remote echo already has the correct `is_local` confirmation path in
`RemoteDeterministicApplier` (`remote_deterministic_apply.dart:412-423`).

**Fix direction:** after ack, skip derived reapply for IDs already recorded as
local echoes; advance only durable acknowledgement/watermark bookkeeping. Keep
the legacy repair path for rows missing their local echo.

### P1 — background sync lacks workspace custody and shares too little work

**Confirmed.** Workmanager constructs `SyncV2Service` without installing a
workspace key/keyring (`clients/flutter/lib/native/background_sync.dart:75-107`). Outbox
encryption/decryption therefore cannot succeed until some other component
installs custody; pending-asset custody restoration happens later and writes
to a different key holder. Background sync also defaults to checkpoint uploads
without the app's metered-network gate.

Foreground `_flush` calls can overlap queue processing and asset drains even
though pull/flush themselves coalesce (`clients/flutter/lib/native/offline_sync.dart:40-138`).
That path does not refresh the foreground lease used by `syncCycle`. Multiple
entry/resume/connectivity triggers can duplicate non-idempotent work around
the coalesced engine calls.

**Fix direction:** resolve and install custody before any background flush or
pull; use the same checkpoint policy/gate; run queue → flush → assets → pull
under one foreground/background single-flight scheduler and lease. Use one
lifecycle owner with non-blocking resume behavior.

### P1 — large asset queues repeat the same whole-buffer pattern

**Conditional on pending uploads.** Asset upload reads the entire plaintext,
seals it into another buffer, and constructs an in-memory multipart file
(`clients/flutter/lib/data/repositories/asset_repository.dart:114-151`). Files may be 50 or
100 MiB. A startup/resume drain can therefore add severe memory pressure on
top of replay/checkpoint work.

**Fix direction:** seal to a bounded temporary file off the UI isolate and
stream the sealed upload. Preserve CAS hash/mime/IV metadata and queue retry
semantics.

### P2 — stalled snapshots can wait forever

**Conditional on a stalled connection.** Snapshot download disables the
receive timeout (`clients/flutter/lib/data/repositories/relay_client.dart:413-437`) and drains
chunks without an inactivity watchdog (`:493-521`). A peer that stops sending
without closing leaves initial sync pending indefinitely.

**Fix direction:** use an idle-chunk timeout with bounded retry and partial-file
cleanup, not a total transfer deadline. Add slow, stalled, short-read, and
resume tests.

### P2 — status and progress work adds avoidable overhead

- `pendingOutboxCount()` loads and JSON-decodes the entire due outbox merely to
  count it (`clients/flutter/lib/domain/services/sync_v2_service.dart:134-139`;
  `relay_outbox_repository.dart:213-247`). Use a SQL count for status.
- Snapshot progress notifies `ChangeNotifier` for every received chunk and the
  same live-region label changes each time
  (`clients/flutter/lib/features/auth/providers/auth_provider.dart:426-439`;
  `features/home/providers/sync_status_provider.dart:229-252`). Throttle visual
  updates and make accessibility announcements less frequent.
- Home and widget reads race the initial pull and duplicate some local queries
  (`clients/flutter/lib/app.dart:146-151`; `features/home/screens/home_screen.dart:120-207`).
  Coalesce them after the first local snapshot is usable instead of adding more
  startup work.

## Remediation slices

### Slice 1 — measurements and UI-isolate safety

1. Add structured timings/counters for auth/key resolution, snapshot
   meta/download/decrypt/preflight/import/index, page decrypt/validate/apply,
   dependency drain, checkpoint build/seal/upload, and workflow evaluation.
2. Add the synthetic AOT benchmark matrix as a maintained performance probe:
   cold/no snapshot, snapshot restore, dependency-heavy, workflow-enabled,
   outbox-heavy, and steady-state edit. Record statement counts and event-loop
   stalls alongside wall time so CI can assert algorithmic regressions without
   brittle timing thresholds.
3. Move scrypt and snapshot crypto off the UI isolate; set the default apply
   sub-batch to 100 with a real event-loop yield between sub-batches.
4. Throttle progress rendering and accessibility announcements.

Acceptance:

- 64 MiB decrypt produces no UI-isolate stall over 100 ms on the reference
  Linux profile, with no full ciphertext/plaintext copies on that isolate.
- Android profile demonstrates responsive scrolling/taps during the same sync.
- Existing crypto vectors and sync suites pass; no wire-format change.

### Slice 2 — checkpoint policy and relay streaming

1. Persist last-successful-upload time; port the six-hour interval and
   50,000-op escape threshold.
2. Separate best-effort checkpoint publication from the interactive pull's
   completion and coalesce concurrent publishers. Apply metered policy in
   foreground and background.
3. Stream relay snapshot downloads and multipart commit; remove whole-image
   `Buffer.concat` and synchronous file I/O from request handlers.
4. Add the idle-chunk download watchdog.

Acceptance:

- Two pulls with new heads inside the interval perform at most one checkpoint;
  the no-checkpoint and 50,000-op escape arms still publish promptly.
- Interactive pull completion does not wait for checkpoint publication.
- A large relay download/upload does not create full-image duplicate buffers;
  byte identity and cleanup tests pass.

### Slice 3 — bulk replay and exact sequence metadata

1. Parse exact catch-up `seqs` before changing apply code.
2. Add cursor-zero bulk replay with an open-window marker healed at database
   open. Defer FTS to one final rebuild.
3. Apply bounded sub-batches in one root transaction with per-envelope
   savepoints; retain deterministic dispositions and page preflight.
4. Skip empty parked drains and eliminate repeated decoding where semantics
   permit; batch workflow candidate reads separately.
5. Restore normal durability settings before the final index build.

Acceptance:

- Full protocol fixture replay, sync conformance, crash-mid-page, quarantine,
  pending dependency, and pruned-log suites converge byte-for-byte.
- The 1,000-create Linux probe improves by at least 5×, and the dependency-
  heavy probe no longer grows quadratically.
- No read sees an unhealed partial bulk window after process death.

### Slice 4 — bounded snapshot import/export

1. Import tables in bounded chunks with batched inserts, including applied
   envelopes.
2. Remove duplicate node-table materialization and derive search from local
   imported rows.
3. Avoid retaining every shared table simultaneously; preserve one atomic
   adoption and strict preflight.
4. Measure peak RSS and import time independently from decrypt.

Acceptance:

- Snapshot semantic digests match the current importer across the canonical
  corpus and a large generated image.
- Peak additional RSS is bounded by chunk size and plaintext image needs, not
  by all tables plus their duplicate Dart object graphs.

### Slice 5 — bootstrap-safe workflows and lean write/background paths

1. Suppress workflow evaluation for initial history; batch rule candidate
   queries and preserve live reconnect behavior and run audit ids.
2. Skip post-ack reapply for known local echoes.
3. Resolve custody before background sync; unify foreground/background work
   under one scheduler and lease.
4. Stream pending asset sealing/upload and use SQL counts for status.

Acceptance:

- Fresh install and snapshot restore author zero historical rule actions;
  reconnect applies each genuinely new matching remote action once.
- A local write applies its derived mutation once before ack and only updates
  confirmation metadata afterward.
- Android Workmanager decrypts/applies new envelopes successfully, respects
  metered policy, and never overlaps a foreground queue/asset drain.

## Final verification matrix

Run all existing Flutter analyzer/tests and lockstep fixture gates, then:

- cold start with no checkpoint at 1k/10k/50k envelopes;
- canonical snapshot restore at 64 MiB and 160 MiB with a short and long tail;
- warm incremental pull and ordinary local edit with checkpoint throttling;
- interleaved missing dependencies and quarantined envelopes;
- enabled matching rules on fresh bootstrap versus reconnect;
- large pending outbox and pending assets;
- WebSocket bursts, gaps, reconnects, offline edits, and metered transitions;
- process death during page apply, snapshot import, and checkpoint publication;
- physical Android `--profile` cold/warm runs with DevTools timeline, memory,
  and an interactive scroll/tap probe. Release APK production behavior remains
  a CI/release-build concern; no local release APK is built.

Completion targets:

- no sync-caused UI-isolate stall over 100 ms in the agreed reference flows;
- at least 5× faster 1,000-envelope cold replay on the Linux probe and at least
  50% improvement on the physical Android cold-start baseline;
- checkpoint publication follows the interval/escape policy and never blocks
  interactive pull completion;
- no historical workflow side effects, exact seq metadata, green lockstep
  suites, and no new personal-workspace data in committed artifacts.

## Audit artifacts and cleanup

The temporary integration probe and driver were removed after the measurements
completed. This plan is the durable record of findings and proposed work;
no generated benchmark database, sealed image, screenshot, log, or dependency
output belongs in the commit.
