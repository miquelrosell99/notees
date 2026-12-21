# Sync & projection conformance vectors (`vectorVersion: 1`)

Language-neutral scenario vectors for deterministic remote materialization,
dependency parking/drain, terminal dispositions, `ProjectionHealth`, and
checkpoint-upload purity. Every vector is executed in place by:

- TypeScript (`@notees/sync` `SyncEngine` + `@notees/store` on better-sqlite3):
  `packages/sync/test/conformance.test.ts`
- Flutter (`SyncV2Service` + `sqflite_common_ffi` SQLite):
  `clients/flutter/test/sync_conformance_test.dart`

Neither runner may regenerate `expected`. Vectors are checked-in normative
inputs; when an implementation disagrees with a vector, fix the implementation
(or, only when the contract itself changes, revise vectors and runners
explicitly with contract review).

## Independence and oracle construction method

Expected outcomes come from the contract rules below, never from running
`SyncEngine.pull` or `SyncV2Service.pull`. For each vector:

1. Hand-authored expectations (`cursorSeq`, `restoreEpoch`, `projectionHealth`,
   `projectionHealthAtRelayEnd`, `dispositions`, `pendingDependencyIds`,
   `outbox`, `relay.*`, `error`, `expectedUpload`) are written into
   `scripts/generate-sync-conformance-vectors.mts` from these rules.
2. A small pure spec scheduler in that generator independently simulates the
   rules (page fetch with `catchUpLimit`, whole-page preflight halt before any
   page write, `(seq, id)` input sort, `NotFound` park in an in-memory map,
   event-driven drain to fixpoint after every clean input apply, generation-end
   drain + `not_found_unresolved` terminalization, cursor advance per page to
   `nextAfterSeq`, `verifiedSeq` advance rules, `midPullAppend` hook, crash +
   reopen continuation, snapshot shortcut). The generator asserts the
   scheduler output equals every hand-authored expected field and refuses to
   write on mismatch.
3. To compute `expected.semanticDigest`, the generator materializes ONLY the
   scheduler's clean-applied envelope sequence (in exact oracle apply order) by
   calling primitive single-envelope `store.apply` on a fresh store (restoring
   `snapshot.canonicalB64` first when `useSnapshotOnPull` applies), and also
   cross-checks it against a separate scratch store driven directly by the
   scheduler via primitive `applyEnvelope` under per-envelope savepoints. Both
   digests must be equal. It never uses `SyncEngine`, `applyMany` quarantine
   flags, or `applyRemoteDeterministic` to compute expected values.

Every envelope spec written into vector JSON has already been normalized
through protocol `validateEnvelope` (all zod `.default()` fields explicit in
JSON, explicit `protocolVersion`, `workspaceId`, `actorId`, `deviceId`,
`client`, `hlc`, `timestamp`, `keyEpoch`, `affectedNodeIds`), so TS and Dart
appliers receive identical plaintext envelopes after decryption.

## Sibling groups

Several vectors form a sibling group (shared `siblingGroup` string, e.g.
varied `catchUpLimit`, `applySubBatchSize`, `useSnapshotOnPull`, or simulated
crash + reopen). Every vector in a sibling group MUST carry a byte-identical
`expected` block — the TS and Dart runners assert `siblingGroup` groups have
deep-equal `expected` values. `expectedUpload` is asserted per vector (not
required to be shared) because a snapshot-restored projection legitimately
pins `verifiedSeq` at 0 and suppresses re-upload while producing the exact
same semantic materialization as a from-zero replay.

## Digest: `semanticDigest` (`computeProjectionSemanticDigest`)

SHA-256 hex over UTF-8 JSON of a table map computed over the client's local
projection materialized in canonical tables (on Flutter: export the local
projection's canonical image with `buildV2SnapshotBytes`/`buildV2SnapshotFile`
and open it read-only; on TS: compute directly on the live store DB):

- Iterate `manifest.tables` in `packages/protocol/conformance/snapshot/manifest-v1.json`
  order, **skipping `applied_envelope` and `quarantined_envelope` entirely**
  (their keys are absent from the JSON object — verified separately through
  `dispositions`). `pending_dependency` is not in the canonical manifest.
- `app_meta`: rows `SELECT key, value FROM app_meta ORDER BY key`, keep only
  keys matching `^workspace:[^:]+:activeKeyEpoch$`, emit `[[key, value], ...]`.
- Other tables: `SELECT <cols in manifest order> FROM "<table>" ORDER BY <pk
  cols>` (when `primaryKey` non-empty), map each row to a list of normalized
  cells in column order. Tables with empty `primaryKey` sort their normalized
  row tuples lexicographically by their `JSON.stringify` strings (JS code-unit
  comparison, identical to Dart `String.compareTo` for ASCII tuples).
- Cell normalization (`normalizeCell`):
  - null → `null`; integer → integer; non-integer double → double;
    boolean → `1`/`0` only if driver returns booleans (SQLite drivers return
    0/1 ints); `Uint8List` → `{ "$blob": "<lowercase hex>" }`; bigint → decimal string.
  - string starting with `{` or `[` that parses as JSON → recursively
    canonicalized value (object keys sorted ascending; nested strings matching
    full ISO instant regex normalized to `{ "$ts": ms }`; integral doubles
    become ints); unparseable JSON string stays string.
  - string matching `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$`
    → `{ "$ts": <epoch ms> }`; other string unchanged.
- Serialize with standard compact JSON (`JSON.stringify` / `jsonEncode` —
  non-ASCII emitted directly as UTF-8, object keys in insertion order) and
  SHA-256 hex digest.

## Disposition classes and quarantine domains

Remote terminal dispositions live in `quarantined_envelope` (TS) and local
`quarantined_envelope` (Flutter); local outbox quarantine lives in the outbox
store (`outbox.db` / `relay_outbox`). The two counts are never summed together.

`expected.dispositions` is the list of `{ id, kind, errorClass }` sorted by `id`
ascending. `kind === errorClass` in every case:

| Trigger (semantic apply) | `errorClass` / `kind` |
|---|---|
| `MoveGuardError` | `move_guard` |
| `CycleError` | `cycle` |
| `SystemExtendsLockError` | `system_extends_lock` |
| `LockedSystemClassError` | `locked_system_class` |
| `UnsupportedCarrierError` | `unsupported_carrier` |
| `SubtreeScopeError` | `subtree_scope` |
| `PropertyValueShapeError` | `property_value_shape` |
| `CheckConstraintError` | `check_constraint` |
| any other non-validation `StoreError` (incl. translated non-CHECK SQLite constraint errors) | `store_error` |
| parked `NotFoundError` / `NodeNotFoundError` still unresolved after generation-end drain at achieved head | `not_found_unresolved` |

Rules:
- `NotFoundError` (TS) / `NodeNotFoundError` (Dart) parks in `pending_dependency`
  with full envelope JSON and exact relay `seq`, is NOT marked applied/deduped,
  and drains in `(seq, envelope_id)` fixpoint order after every clean apply.
  During a generation unresolved parks keep `projectionHealth` at `behind` and
  are listed in `expected.pendingDependencyIds` (sorted ids).
- Drain-time non-`NotFound` `StoreError` moves the parked row to disposition
  (removing it from `pending_dependency`) — deterministic and counted as
  progress toward fixpoint.
- Dispositions store the FULL envelope JSON (`envelope_json` with `deviceId`,
  `client`, `protocolVersion`, `timestamp`, `hlc`, `payload`), `relay_seq`,
  `error_class`, `disposition_kind`, `error_message`, `quarantined_at` =
  envelope `timestamp` (never wall clock), `created_at` = envelope timestamp
  epoch ms, `legacy_partial = 0`, and mark the envelope id processed so
  re-pulls dedupe it. Both runners verify these structural invariants on every
  `quarantined_envelope` row for every vector.

## Halt (fail-loud) semantics and `expected.error.code`

Before applying ANY envelope of a catch-up page, both engines decrypt the
whole page and run envelope + payload schema validation on the whole page.
On failure the pull rejects and:
- cursor stays at the page's starting `cursorSeq` (the last durable page cursor),
- ZERO envelopes of the failing page enter semantic tables, dispositions,
  `applied_envelope`/`relay_operations` dedupe, or `pending_dependency`,
- prior committed pages and durable outbox rows remain intact,
- the failing envelope is NEVER added to `dispositions`.

Expected `error` is `null` (all pulls reached completion — injected crash
vectors recover via reopen and finish cleanly) or `{ "code": ... }`:

| Normative code | Cause | TS matcher | Dart matcher |
|---|---|---|---|
| `decrypt_failed` | sealed `$e` payload fails authentication/decryption (`RemotePullHaltError`) | `err.code === "decrypt_failed"` | `err is RemotePullHaltException && err.code == 'decrypt_failed'` |
| `envelope_validation` | unknown/retired `opType` or invalid/strict payload or envelope schema (`EnvelopeValidationError` / zod `ZodError`) | `err instanceof EnvelopeValidationError` or `err.name === 'ZodError'` | `err is EnvelopeValidationError` |
| `checkpoint_unsupported_schema` | checkpoint declares unsupported `storeSchemaVersion` or `user_version` | `SnapshotCheckpointError.code` | `SyncV2Exception` checkpoint schema refusal |

## `ProjectionHealth` derivation and expected fields

`ProjectionHealth` values: `fresh | behind | quarantined | restoring | unavailable`.

After a pull settles (no restore/rebuild window active, store open):
1. `behind` if `pending_dependency` count > 0 (unresolved parks not yet
   terminalized, e.g. WS parks or mid-pull state), or observed epoch mismatch,
   or cursor < target head.
2. else `quarantined` if `remoteQuarantinedCount > 0`.
3. else `fresh` when target head known and cursor >= target head, drain done;
   otherwise `behind` (unobserved head).

`expected.projectionHealth` is evaluated with the engine's default observed
relay head (`engine.getProjectionHealth()` / `service.projectionHealth()`).
`expected.projectionHealthAtRelayEnd` is evaluated with the explicit target
`expected.relay.latestSeqAtEnd` (`getProjectionHealth(latestSeqAtEnd)` /
`projectionHealth(targetSeq: latestSeqAtEnd)`).

## `outbox` state classes and `relay` fields

`expected.outbox` is the sorted-by-`id` list of `{ id, stateClass }` over local
unacknowledged outbox entries (`acknowledged` rows already removed from the
outbox never appear). Implementation-neutral `stateClass` mapping:
- `pending`, `in_flight`, and parked → `"pending"`
- `failed` (scheduled backoff retry) → `"retry_scheduled"`
- `quarantined` (deterministic local outbox quarantine) → `"quarantined"`

`expected.relay`:
- `savedEnvelopeIdsInSeqOrder`: ids of envelopes stored in the relay log at
  the end of the vector, ordered by relay `seq` ascending.
- `prunedEnvelopeCount`: relay's pruned envelope count (`0` in current corpus).
- `latestSeqAtEnd`: highest relay seq at end of the vector.

`expectedUpload`:
- `snapshotUploadCount`: number of checkpoint uploads accepted by the relay
  during the vector (single PUTs + multipart commits).
- `snapshotUploadsAllowed`: runner computes from public state after the final
  pull as `finalPullCompleted && projectionHealth == "fresh" &&
  verifiedSeq >= cursorSeq && unacknowledgedOutboxCount == 0` and compares to
  this boolean. It is deliberately separate from `snapshotUploadCount`: gates
  can allow an upload that is not needed because the relay already holds a
  checkpoint at or past `cursorSeq` (or this device already uploaded one).
