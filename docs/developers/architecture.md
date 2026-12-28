# Notees — Architecture (developer)

How the system works: one sealed operation log as the sole authority, derived SQLite
stores on every keyed client, a zero-knowledge relay for transport and coordination, and
sync over WebSocket and HTTPS. This repo is a TypeScript pnpm monorepo (`packages/` =
libraries, `apps/` = deployables, `clients/` = companion clients). Start with the repo
[README](../../README.md) if you are new here.

```mermaid
flowchart TB
    subgraph Clients["Keyed clients — local derived SQLite projections"]
        W["Web app / Tauri shell<br>worker + sqlite-wasm OPFS or sql.js"]
        F["Flutter client<br>Dart port, SQLite"]
        C["CLI + local bridges + MCP<br>better-sqlite3"]
    end

    subgraph Proto["@notees/protocol (shared law)"]
        Env["Envelope v4 ($e sealed)<br>op schemas · content grammar · X25519 crypto · fixtures"]
    end

    subgraph Server["notees-sync (zero-knowledge relay)"]
        RL["relay.db: seq-ordered sealed envelope log<br>+ restore_epoch + coordination tables"]
        Blob["Client-sealed snapshots + sealed CAS asset files"]
        Bus["In-memory WS bus + ephemeral presence"]
    end

    Clients -- "import & follow" --> Env
    W -- "push/pull sealed ops · WS · assets" --> Server
    F -- "push/pull sealed ops · WS · assets" --> Server
    C -- "push/pull sealed ops · WS · assets" --> Server
    RL --> Bus
```


**Status marking.** This document separates *implemented* (code exists in the tree, verified
against the paths cited) from *designed for a later phase* (specified in
`../../packages/protocol/SCHEMA.md` but not present in code). In case of disagreement
between a design doc and the code, **the code wins** and the discrepancy is flagged in the
[code-vs-design discrepancies](#11-code-vs-design-discrepancies) list below.

**Status and source of truth.** Shipped behavior is marked *implemented* below and
checked against the code paths cited; the user-facing **Today vs Designed** register
lives in [../feature-status.md](../feature-status.md). Mandatory E2EE (envelope v4
sealed metadata), account auth and sessions, membership keyrings and epochs, and
concurrent inline text merging (`object.text.merge` RGA) **are shipped** — they
supersede older phase-1 notes. Still designed-not-built today: typed-link verb target
resolution, in-editor `cites` citations, an executing plugin runtime, KaTeX math
rendering, and a server-side `POST /api/capture/web-page` route. Wire truth:
[SCHEMA.md](../../packages/protocol/SCHEMA.md) and [WIRE.md](../../packages/protocol/WIRE.md);
derived store version: `SCHEMA_VERSION` in `packages/store/src/schema.ts`.

**Contents**

1. [The system in one paragraph](#1-the-system-in-one-paragraph)
2. [The operation log — the sole authority](#2-the-operation-log--the-sole-authority)
3. [The derived store — wipe, replay, identical](#3-the-derived-store--wipe-replay-identical)
4. [The axes and the bullet-proof schema](#4-the-axes-and-the-bullet-proof-schema)
5. [Content grammar and the edge index](#5-content-grammar-and-the-edge-index)
6. [DB adapter interface — better-sqlite3, sql.js, and sqlite-wasm](#6-db-adapter-interface--better-sqlite3-sqljs-and-sqlite-wasm)
7. [The sync engine](#7-the-sync-engine)
8. [The server and the one-write-path invariant](#8-the-server-and-the-one-write-path-invariant)
9. [Clients](#9-clients)
10. [File map](#10-file-map)
11. [Code vs design discrepancies](#11-code-vs-design-discrepancies)

---

## 1. The system in one paragraph

Notees is a local-first personal knowledge environment built around one idea: **an
append-only operation log is the only authority for semantic state**. Every mutation is an
*envelope* (a versioned, validated op with HLC causality and actor provenance). A
per-workspace **derived store** (SQLite) is computed from the log by *appliers*; it can be
wiped and rebuilt by replay, and replay is idempotent and deterministic. Keyed clients — web app, Tauri desktop shell,
Flutter, and CLI (including its local citation/Word bridges and MCP server) — read their
local derived store and write *only* through the envelope pipeline. The relay's HTTP and
WebSocket API transports sealed envelopes and coordination state and exposes no
plaintext workspace content routes. One implementation of the store/sync/query stack runs in the browser
WASM worker and CLI, with native client ports over the same fixtures, so semantics
cannot drift between them. Imports and duplication run on keyed clients, which
author sealed envelopes into the target log; the zero-knowledge relay has no
server-side plaintext image install or clone path.

## 2. The operation log — the sole authority

*Implemented.*

- **Envelope format (v4 — sealed metadata)** — `packages/protocol/src/envelope.ts`.
  camelCase JSON, strict zod schema, mandatory `protocolVersion: 4` (absent or v3 →
  rejected). On the wire (`wireEnvelopeSchema`) only `{ id, protocolVersion: 4,
  workspaceId, keyEpoch, keyId?, payload: { $e: { iv, ct } } }` stays clear;
  `actorId`, `deviceId`, optional `client` provenance claim, `hlc`, `timestamp`,
  `opType`, `affectedNodeIds`, and `payload` seal inside `$e` (`innerEnvelopeV4Schema`,
  AAD `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ""}`, optional bucket `pad`).
  `seq` is deliberately **absent** from envelopes: server-assigned ordering rides on
  catch-up responses and WS frames, never inside the envelope.
- **Payloads** — `packages/protocol/src/op-types.ts`. The registry object
  `OP_PAYLOAD_SCHEMAS` (`KNOWN_OP_TYPES` lists its keys) is the single source of truth
  for op types: object structure (`object.create` / `object.update` / `object.delete` /
  `object.restore` / `object.move` / `trash.empty`), concurrent inline text
  (`object.text.merge`), classes and tags (`class.create` / `class.update` /
  `class.unassign` / `class.reorder` / `tag.unassign` / `class.setExtends` /
  `class.property.set` / `class.property.unset`), property schemas (`propertySchema.create` /
  `propertySchema.update` / `propertySchema.delete`), property values and assignment
  (`property.set` / `property.unset` / `property.assign` / `property.unassign` / `property.empty`),
  assets and collections (`asset.attach` / `asset.detach` / `collection.member.add` /
  `collection.member.remove`), workspace/key/capability (`workspace.feature.set` /
  `workspace.key.rotate` / `workspace.capability.set`), external refs (`external_ref.set` /
  `external_ref.delete`), and spaced-repetition audit (`card.review`). Each has a strict
  zod payload schema; `payloadSchemaFor(opType)` is the single lookup. There are **no
  `relation.*` ops** — associations are node-typed property values or typed-link marks
  in content.
- **Server log** — `apps/server/src/relay-storage.ts`. One SQLite file per server,
  `<dataDir>/relay.db`, table `envelope` with `seq INTEGER PRIMARY KEY AUTOINCREMENT`
  (the **only ordering authority**) and `id UNIQUE`, so `INSERT OR IGNORE` ingest is
  idempotent and retry-safe. Also in `relay.db`: `restore_epoch`, `snapshot`,
  `compaction_segment`, `asset`, `asset_ref` (asset metadata only — bytes are files; see
  the server section).
- **Causality** — `packages/protocol/src/hlc.ts`. Hybrid Logical Clock per device;
  `compareHlc` orders `(physical, logical)`. HLC is the LWW causality watermark and
  snapshot marker, never an ordering mechanism for catch-up. The server's clock is seeded
  from `relay.globalMaxHlc()` on boot so server-stamped HLCs never regress across restarts
  (`apps/server/src/context.ts`).
- **Replay properties** — the derived store keeps an `applied_envelope` table
  (`packages/store/src/schema.ts`); replayed ids are skipped, so re-applying a fixture, a
  catch-up page, or a whole log never double-applies. Wipe → replay converges to identical
  state, which is exactly what the store's own tests assert
  (`packages/store/test/store.test.ts`).

**Custody, keyrings, and sealed snapshots (implemented — E2EE is the only mode):**

- **Envelope v4 crypto** — `@notees/protocol` `crypto.ts` provides scrypt password KDF records, key wrap/unwrap, and envelope/snapshot sealing; `@notees/sync` takes an `EnvelopeCrypto` boundary so the sync engine only ever handles sealed envelopes on the wire. Envelope metadata (`actorId`, `hlc`, `opType`, `affectedNodeIds`, payload) seals inside `$e` under AES-256-GCM with AAD binding clear routing fields.
- **Account master key and X25519 keyring** — the client derives the account master key from the password via scrypt using the server-stored KDF record's parameters (accepted bounds `2^14 ≤ N ≤ 2^18`, `r ≤ 8`, `p ≤ 4` — fail loud outside the window so a hostile record cannot OOM the client and a weak record cannot weaken unwraps). A wrong password fails loud at the verifier at sign-in. The account's X25519 key-distribution keypair has its private seed wrapped under that master key; workspace key epochs are independent random 256-bit keys sealed per member and epoch (`ephPub‖iv‖tag‖ct` via ephemeral X25519 + HKDF-SHA256 + AES-256-GCM, `workspace_member_key` rows served over user-custody routes — the operator key is refused). Inviting seals wraps for every retained epoch; rotation and remove-and-rotate (`POST /api/workspaces/:id/keys/rotate`, `DELETE /api/workspaces/:id/members/:userId`) seal a fresh epoch for remaining members and close removed members' sockets. Revocation is forward-only (already-synced history is not remotely wiped).
- **No keyless mode, no server seed** — workspace creation requires a `wrappedKey` (`POST /api/workspaces` answers 422 `keying_required` otherwise; keying has no env opt-out). The relay accepts only sealed envelopes and `encrypted=1` CAS uploads. The server **never seeds or writes envelopes**: the first opening keyed client authors seed envelopes (`buildSystemSeedEnvelopes` in `@notees/domain`) and existing workspaces converge via the client-side `planSeedSweep` reconcile loop (`packages/domain/src/seed-sweep.ts`), pushed sealed through the outbox.
- **Fail-loud open and unlock** — a session without a usable master key cannot open a keyed workspace into a fresh unencrypted copy: open refuses before persisting and the UI shows an unlock re-prompt (re-sign-in with email + password re-derives the master key). This covers missing custody after reload and a master key that cannot unwrap the stored workspace key (for example, password changed on another device). First-write-wins on the server plus client 409-adoption prevents a split-key race. Creating a new workspace requires an email + password session; API-key sessions without custody cannot wrap a fresh workspace key (`422 keying_required`). At the raw engine level with no crypto provider, remote `$e` envelopes are skipped with a counted warning as a runtime safety net (never an infinite error loop); with a provider, a decrypt failure throws.
- **Machine keys with custody** — an API key can opt into custody in two phases (`POST /api-keys` shows the token once, then `POST /api-keys/:id/custody` installs the client-built wrap): the token derives a fast-scrypt machine key (`deriveMachineKey`) that wraps the **master** key, and the server stores only `{salt, wrap}` on the api-key row. `GET /api-keys/self/custody` (user-bound — session tokens and the operator key are refused) hands the wrap to a client holding the machine key, so headless devices unlock without a password. Possession of a custody machine key is possession of content; revoking the key clears its wrap.
- **Recovery codes — the only account recovery path** — a code derives a fast-scrypt key that wraps the master key; the server stores only the opaque wrap + salt + HMAC verifier (`b64u(SHA256(code))`). Redeeming (`POST /api/auth/redeem-recovery`) verifies HMAC (wrong code → 401, code NOT burned), applies the same `keyFp` sameness gate, then burns the code and installs the new password record. Lost password with no recovery code = lost content.
- **Sealed-only snapshots and checkpoints** — `PUT /snapshot/data?sealed=1` declares a client-sealed blob and `GET /snapshot` meta serves `sealed`; a keyed client restores ONLY `sealed: true` blobs and skips non-sealed snapshots (catching up by seq from its cursor instead of restoring an empty image and jumping). Snapshot metadata carries producer coverage (`upToSeq`, `keyEpoch`, `storeSchemaVersion`) and stale checkpoints cannot displace newer ones. Uploads `VACUUM` via `Store.compact()` before sealing, chunk over the single-body threshold (`PUT /snapshot/data/part` + `POST /snapshot/data/commit`), and ride a 6-hour minimum interval (`SNAPSHOT_UPLOAD_MIN_INTERVAL_MS` / `SyncEngineOptions.snapshotUploadMinIntervalMs`, mirrored on Flutter as `snapshotUploadMinIntervalMsDefault` + `snapshotUploadBehindOpsDefault` = 50k with durable `sync_watermark.last_snapshot_upload_at` on local DB v55) with two escapes (relay has no snapshot, or watermark trails applied head by ≥ `snapshotUploadBehindOps`, default 50k). Flutter runs the cheap upload gates inline at pull end (so `verifiedSeq`/pruned-rebuild diagnostics fire at pull return) and defers only build/seal/upload onto a detached, coalesced flight (`_scheduleCheckpointPipeline`, serialized by `_snapshotPipelineMutex` shared with manual `uploadSnapshot()`; `autoUploadGate` accepts `FutureOr<bool>` so background runs share the metered Wi-Fi-only gate). Flutter cold replay (`cursorSeq == 0 && verifiedSeq == 0`) wraps `_pullGeneration` in a bulk window (`sync_state` key `notees:bulk_window_open` committed before `PRAGMA synchronous = OFF` / `journal_mode = MEMORY`; `NodeCacheRepository.endBulkReplay` restores pragmas before rebuilding dirty edges + search and deleting marker in one transaction; `AppDatabase._onOpen` → `healBulkReplayWindow` rebuilds all edges + search and clears marker atomically on reopen), suppressing intermediate `StoreChangeBus` notifications to one post-bulk notify. Flutter CRDT writes batch element inserts into multi-row single-statement chunks (90 rows per INSERT, <=900 bound parameters so Android's 999 limit is safe), `_readLiveOrderedTextElements` reads all node CRDT rows once and resolves origin chains in memory (no per-tombstone SQL loop), `rebuildEdges` reads existing edge timestamps in one query per source with sync `crypto.sha256` and skips empty batch commits, and full search rebuilds (`reindexAll` / `endBulkReplay`) use batched `search_index_fts` inserts with returned rowids and skip redundant per-chunk deletes (`indexNodesInSearchTxn(..., skipDelete: true)`). Canonical `importCanonicalSnapshot` streams every table in bounded chunks (400 for `node` so `IN` queries stay under SQLite variable limits, 500/1000 for others) with batched inserts (`applied_envelope` included, cached local column/table sets), and `_restoreFromSnapshotPath` derives search in chunks from local `node_cache` rows (clearing all three search tables including `search_index_fts`) instead of a second snapshot-node materialization. On the relay (`apps/server/src/routes-relay.ts`), a plugin-scoped `application/octet-stream` content parser without `parseAs` passes raw request streams to `streamBodyToStagingFile` (async `createGunzip` for gzip content-encoding, stream-counted 512 MiB cap, staging temp files on the snapshot volume); saves move via `rename` (`saveSnapshotFromFile`), parts publish exclusively via `linkSync` from staged temp files, multipart commit pipes parts sequentially with `pipeline(..., { end: false })` (no `Buffer.concat`), and downloads stream `createReadStream` (piped through `createGzip` on gzip Accept-Encoding, explicit `content-length` on identity). If a relay checkpoint is refused as non-canonical on a complete log, fresh clients fall back to contiguous log replay and re-publish a canonical checkpoint. Snapshots are always an optimization, never authority.

For the readable threat model, member-custody math, and standalone verification steps, see [../features/e2ee.md](../features/e2ee.md); for every HTTP route and key-scope rule, see [../api.md](../api.md) and `WIRE.md`.

## 3. The derived store — wipe, replay, identical

*Implemented.*

`packages/store` is the single semantic-store implementation. Across the five storage
categories, the derived schema
(`packages/store/src/schema.ts`, `SCHEMA_VERSION = 43`, DDL mirrored as `SCHEMA_SQL`; additive `PRAGMA user_version` migrations — v2 class_property LWW columns, v3 date columns, v4 FTS4→FTS5, v5 tags `tag_member_set` + `node.tag_ids`, v6 → v7 `node.class_order`, v7 → v8 the Revision-11 render-state model (`is_class` + `present_as_main` replace `node_type`, node table rebuilt in place), v21 the Revision-12 embedding flag (`is_embedded` rename + polarity inversion, node table rebuilt), v16 the wire node fields `cover_asset_id`/`banner_asset_id`/`aliased_node_id` on `node`, v17 the alias resolved-target materialization: `edge.resolved_target_id`, the applier-maintained alias-terminal of each edge's target — the backlinks roll-up's alias family and the graph read the column instead of walking alias chains per query, v41 the per-node RGA sequence state `node_text_crdt`, v43 the composite `(parent_id, position)` sibling-order index) holds:

| Category | Tables | Notes |
|---|---|---|
| ENTITIES | `node`, `node_child_order` | one table for every entity; child order is fractional-position strings |
| CONFIGURATION | `property_schema`, `class_property`, `class` | the `class` table carries class-only configuration keyed by the class node id; the node row stays the structural authority |
| ASSERTIONS | `property_value`, `property_value_tombstone`, `node_link`, `node_asset` | typed, LWW, tombstoned; `node_link` = per-link analytics |
| DERIVED | `edge`, `class_hierarchy`, `class_member_set`, `collection_member`, `search_index` (+`search_index_docid`), `node_stats`, `node_text_crdt` (+`node_text_crdt_state`) | applier-maintained; never authored; wipe → replay → identical (the RGA tables hold incremental elements/tombstones/internal LWW anchors and are excluded from logical dump comparisons, which compare materialized `node.content`) |
| INFRA | `applied_envelope`, `sync_state`, `trash`, `app_meta` | idempotency, retention, client bookkeeping — never ops |

Appliers live in `packages/store/src/appliers.ts` (entry points `Store.apply` /
`Store.applyMany` in `store.ts`, one transaction per batch). The store also exposes
`getNode`, `children`, `backlinks`, `backlinksWithRollup`, `references`, `search`, `snapshot`/`restore`/`reset`
(`store.ts:87-266`).

Two replay/wipe guarantees are load-bearing and tested:

1. **Idempotency** via `applied_envelope` (above).
2. **Determinism** — edge ids are sha256 over
   `(source, type, target, verb, metadata, occurrence)` (`packages/store/src/edges.ts`), so
   derived rows are byte-identical across replays; `node_stats` is recomputed from the same
   derivation pass.

**Composite gestures compose ops, never add them — the node-merge precedent** (SCHEMA.md
"Node merge"): `packages/store/src/merge.ts` `planMerge(db, sourceId, targetId)` computes a
merge as a deterministic plan of **existing** op types (children moves, class/tag remap,
authored-property copies, content-mention retargets, alias repoints, property-ref rewrites,
collection remap, wire-field copies, the source trash last). It is a pure read over the
derived store, so the web client plans over its local projection and the CLI
over its own — same code, same plan — and every other client converges by replay alone (no
applier changes, no fixture gate). Guards (`MergeGuardError`: class/collection/trashed
source, target in the subtree, source === target) fail loud before anything reaches the
log. The web client applies the plan as one undo-journal batch.

The relay (`apps/server/src/relay-storage.ts`) stores sealed envelopes and opaque
client-produced checkpoints only. It has no derived workspace store and never opens,
restores, probes, or compacts workspace content. Per-workspace write serialization
protects epoch checks, ingest, and checkpoint publication. Snapshots stay an
optimization, never authority: the sealed log and client-authored checkpoint coverage
watermarks remain the recovery contract.

**Sealed-snapshot guards.** `saveSnapshot` rejects empty images and any checkpoint whose
`upToSeq` is older than the current checkpoint before writing or pruning older rows and
blobs. Single and multipart routes require the producer's watermark, reject watermarks
above the current log tip, bind multipart uploads to workspace/principal/watermark, and
validate the declared snapshot epoch against both its sealed header and the workspace's
current epoch. Snapshot bytes remain opaque throughout.

**Checkpoint purity & preflight (client contract).** A checkpoint at `upToSeq` must be a
pure function of relay envelopes with `seq <= upToSeq` — never a container for local
unacknowledged intent or device bookkeeping. `SyncEngine.maybeUploadSnapshot` therefore
publishes only when `verifiedSeq >= cursorSeq`, `quarantined_envelope` is empty, the
durable outbox has zero unacknowledged entries (including parked, failed, and
quarantined entries — held in a separate store from the projection), legacy
`local_op_log` has zero unpushed rows as a defensive check, and the pull generation did
not just recover cross-batch quarantined ops out of seq order; `prunePushedLocalEnvelopes()`
cleans legacy rows before serialization. Canonical checkpoints (`storeSchemaVersion = 1`) are exported
via `Store.canonicalSnapshot()` into an isolated `StoreBackend.openScratch()` in-memory
database (`packages/store/src/canonical-snapshot.ts`): exactly the 28 canonical semantic
tables (introspected from a freshly migrated DB so the manifest can never drift from
`schemaSql`) at `PRAGMA user_version = SCHEMA_VERSION`, `app_meta` filtered to
`workspace:<id>:activeKeyEpoch`, and zero `local_op_log`/`sync_state`/FTS/`node_stats`
tables (rebuilt on `adopt()`), VACUUMed on the scratch image and uploaded with
`storeSchemaVersion=1` (single PUT or multipart commit). The relay stores that opaque
integer in nullable `snapshot.store_schema_version` and serves it on `GET /snapshot` and
`GET /stats`. On restore, canonical adopters (`store.restoreCanonical` /
`restoreCanonicalAsync`, used by `@notees/sync`) verify the exact canonical table/column
manifest, `user_version === SCHEMA_VERSION`, `app_meta` allowlist, and empty
`quarantined_envelope` on the candidate connection before swapping, keep the
restoring device's own unpushed intent in the separate durable outbox, re-apply its
local echoes, and rebuild `node_stats` + FTS
(`enqueue`/`enqueueMany` persist intent to the separate durable outbox store before
local echo; HTTP chunk acks and WS `ack` frames delete outbox rows in one commit).
Decrypted snapshot bytes
also pass `inspectSnapshotImageHeader` (`user_version === SCHEMA_VERSION` for canonical
v1), and TS/Flutter clients refuse `storeSchemaVersion == null || storeSchemaVersion !== 1`
**before downloading the blob** (and before any `restoreEpoch`-change `store.reset()` wipe
when a snapshot would be restored — `preflightCanonicalSnapshot` runs ahead of
`resyncFromEpochChange`). A refused newer snapshot raises `SnapshotCheckpointError` with local store, cursor, and outbox untouched —
never an automatic catch-up fallback, because pre-v4 history may live only in the
checkpoint once `legacy_envelope_v3` rows have been cleared. Explicit recovery on an
unpruned log is `rebuildFromServer()` (`ignoreSnapshot: true`, which itself refuses on
pruned logs). `Store.restore`/`restoreAsync`/`reset` close the outgoing connection first
and roll back to the pre-swap serialized image on any backend/migrate/adopt failure; the
CLI's `durableFileBackend` stages a sibling temp file, fsyncs, and atomically renames over
the closed target so a failed stage never unlinks the main DB file.

**The bulk replay window** (`Store.beginBulk()`/`endBulk()`, `store.ts`): a full
wipe-rebuild or cold replay (server hydration, the sync engine's cold/epoch resync)
wraps its replay in an explicit window. Inside it, the two derived-only maintenance families defer
to one end-of-rebuild pass — `node_stats` (`rebuildNodeStats` only records ids;
`rebuildAllNodeStats` rebuilds the whole table in one chunked pass) and the search index
(`reindexNode`/`removeSearchIndexEntry` skip; `reindexAllSearch` runs once, clearing the
FTS table before repopulating so a restart never orphans rows) — because nothing in the
appliers reads either table. Per-op apply semantics (node rows, child order, edges,
summaries) are untouched. `synchronous` drops to `OFF` and rollback journals use
`MEMORY` during replay (the derived DB is disposable); the prior journal mode returns
BEFORE the final whole-index transaction so its rollback pages stay out of the WASM
heap. The full search rebuild reads node `id, content` together, computes the
property-bearing ID set once, skips empty-index deletes and property-free property
queries, and writes 400 rows per FTS/mapping statement with explicit docids.
**Torn-window safety is on disk**:
`beginBulk` commits the `notees:bulk_window_open` marker to `app_meta` before any bulk
work, so process death inside a window is discoverable — the next `Store.open` runs the
total tail before serving a single read, and `endBulk`'s tail (same transaction as the
rebuild, and run even after a mid-window apply failure) clears it. A clean restart with
no marker and no new envelopes skips the tail entirely: an empty window only consumes
the marker, so a busy server restarting over a converged store pays no full-table
rebuild for zero new ops. `restore`/adopt clears a carried marker without healing —
snapshot images are converged by contract. When a snapshot restore runs inside a
bulk window, `adopt` swaps the SQLite connection and abandons that window, so
`SyncEngine.pullInternal` re-opens `beginBulk()` on the new connection right after
`restoreCanonicalAsync` and closes it before `maybeUploadSnapshot`: the post-restore
tail catch-up keeps 10,000-envelope bulk pages and whole-page transactions with
deferred search/stats maintenance instead of falling back to online 1,000-envelope
pages and 100-envelope sub-batches. While a window is open the two tables read
stale/empty: unobservable server-side (the window is synchronous start-to-finish), but
the resync window spans network awaits, so a mid-resync worker read can observe the
deferred state — accepted, since a full resync invalidates the UI wholesale. Measured
on a 100k-envelope synthetic replay: 82 → ~12,100 envelopes/sec (see the 2026-11-04
changelog entry). The rebuilt tables converge in every reader-observable way; the
residue versus the incremental path — class-node stats rows, `stats.updated_at`
freshness (the tail restores the documented "mirrors the node's own `updated_at`"
invariant the incremental path can leave stale after icon/color-only updates), search
docid numbering, and search mention-label freshness (the online index snapshots a
mention's target name at the source's last reindex; a rename never fans out — the tail
resolves final names) — is documented at `packages/store/src/stats.ts` and `search.ts`.

## 4. The axes and the bullet-proof schema

*Implemented — this is the Revision 12 embedding model: `is_class` ×
`is_embedded` replace Revision 10's `node_type` enumeration (and Revision 11's
`present_as_main` render bit, retired and inverted — `is_embedded = 1 -
present_as_main`).*

Identity, tree placement, render state, and domain typing are **two booleans plus one
placement CHECK**, so illegal states are unrepresentable rather than guarded
(`packages/store/src/schema.ts`, normative in `SCHEMA.md` "Node structure"):

```
is_class INTEGER NOT NULL DEFAULT 0,
is_embedded INTEGER NOT NULL DEFAULT 1,
...
-- Classes are always roots; every other node may sit anywhere in the
-- tree, parentless nodes included (they render with document chrome).
CHECK (is_class = 0 OR parent_id IS NULL)
```

- **The axes:** `is_class` (classification — what the node represents; classes are
  always roots) × `parent_id` (parent relationship — placement lives *only* in the tree;
  a cross-page move updates nothing but the parent edge plus order) × `is_embedded`
  (embedding — whether the node's content belongs to the parent's body: inline + block
  chrome when 1, the DEFAULT for parented nodes; a standalone structural element, the
  parent's main-children zone + document chrome when 0; unread for parentless nodes and
  classes) × `class_ids` (domain typing — whiteboard, meeting, …). The three concerns
  are independent: an entity (a classified meeting, quote, city) may be embedded or
  standalone. "Page" and "block" are the user-facing names of the two structural roles
  of one node kind, not stored kinds.
- **Page role vs Block role (the vocabulary, the parent-page condition
  joins 2026-10-15; the Revision-12 rename 2026-10-16):** a node in the **Page role**
  renders with document chrome — `is_class = 1` (a class), OR `parent_id IS NULL` (a
  workspace root — standalone by definition), OR `is_embedded = 0` on a parented
  non-class node **whose parent also renders with document chrome**. A node in the
  **Block role** is any other parented non-class node — `is_embedded = 1` (the default),
  or the standalone claim inert under a non-page parent (a class or an embedded block).
  The condition is enforced write-time (fail-loud `MoveGuardError` on create/promotion/
  move of a standalone node under a non-page parent, and on demoting a parented page
  that still carries standalone children); render and every SQL read path assume it.
  `rendersWithDocumentChrome` / `rendersAsInlineBlock` (`packages/domain/src/node.ts`)
  encode exactly these two branches, with an optional parent-facts argument for callers
  that have the parent at hand; exports, outlines, section queries, and picker filters
  all speak it ("child pages" = standalone-zone children, "child blocks" = the embedded
  body zone). Old logs are normalized by the one-time rewrites
  one-time keyed migrations (retired after fleet convergence). New violating
  writes are rejected fail-loud (`MoveGuardError`).
- **Applier defaults by context:** the payload's `isEmbedded` is optional; the applier
  defaults it to 0 (standalone) when the node is parentless, 1 (embedded — the default)
  when parented.
- **Class parenting:** classes may have non-class children (classes are containers); the
  one tree rule left — a class can never be a *child* — is the CHECK above, plus an
  applier move-guard that fails loud (`MoveGuardError`) when an op tries to parent a
  class (`packages/store/src/appliers.ts:594`).
- **Promotion/demotion** = `object.update` toggling `isEmbedded` in place (promotion =
  the false claim — the Page role; it stringifies the content), identity
  preserved — promotion gated on the parent being a page, demotion of a parented page
  gated on its standalone children being gone; **declaring a class** = `class.create`
  (declaration-first).
- **View resolution = the render cascade:** `is_class` → Class View; parentless →
  document chrome (Page View; the flag is unread); otherwise `is_embedded` decides the
  inline body (Block role) vs the standalone main-children zone (Page role)
  (SCHEMA.md). The web UI implements a read-oriented Page View only; Class View /
  Focused Block View chrome is designed, not shipped.
- **Node fields vs properties (boundary rule, 2026-10-06):** platform-fixed,
  cardinality-1 node fundamentals that core chrome or navigation reads or
  writes are **wire node fields** (`object.update`, the icon/color precedent;
  `coverAssetId`/`bannerAssetId`/`aliasedNodeId` are the first three — shipped
  as fields + appliers + fixtures 2026-10-07, store v16) — the
  derived store projects them as plain per-field columns. The property
  system stays for user-extensible typed attributes (class-bound,
  multi-value, defaulted, qualified, query-filtered). Never model platform
  fundamentals as properties; never answer property drift with
  reserved-schema machinery. Structural invariants (extends DAG, alias-chain
  acyclicity) are write-time invariants: validated at the operation level
  with loud failure, never applied; render assumes them — both are enforced
  today (the alias-chain check since the wire-fields batch, 2026-10-07).

## 5. Content grammar and the edge index

*Content grammar: implemented as zod schemas (`packages/protocol/src/content-mark.ts`) and
edge derivation: implemented (`packages/store/src/edges.ts`). Roll-up/filter-inheritance:
designed, not implemented (see below).*

**Content.** A block's content is one flat token array (`contentAst: ContentToken[]`) —
`text` (with `marks`: boolean marks plus parameterized `link` and `verb` marks),
`class_link`, `mention`, `asset_ref`, `embed_ref`,
`quote`, `query`, `whiteboard`, `math`, `hard_break`. Normative grammar in
`SCHEMA.md`; executable form in `content-mark.ts`. Key semantics:

- `mention` stores the target id only; display resolves at render (rename-free).
- External links are `link` marks on text runs (`{ type: "link", href }`); typed
  links are `verb` marks on text runs (`{ type: "verb", verb, metadata? }`) — the
  word you wrote is editable text and the mark dies with it. Verb `candidateSpans`
  record nearest-first mention targets without scoring (`target_id` is NULL in
  the edge index for typed_link rows by design; resolution lowers to a confirmed
  `property.set`). Markdown `[label](href)` is the interchange encoding, decoded
  and encoded by `packages/domain/src/rich-text/markdown-codec.ts`.
- First-class RGA `mark` edits (`object.text.merge` `{ type: "mark", targets, ops }`)
  update per-key LWW registers on existing character atoms without re-minting
  characters (store v44 `mark_regs` + `pending_marks`), pinned by
  `object-text-mark-merge.json`.
- The wire carrier for content is `contentAst`: whole-array on structural
  `object.create/update`, and per-atom RGA edits on `object.text.merge` (concurrent
  inline typing, mark toggles, and capture splices over Unicode code points + atomic
  rich tokens — normative contract in `SCHEMA.md` "Concurrent text editing", reference
  implementation `packages/domain/src/text-crdt.ts`). `node.content` stores the
  materialized AST; `node_text_crdt` (store v41) stores the RGA elements, tombstones,
  and `baseAst`/`baseAnchors` so `object.update` and `object.text.merge` commute in
  either arrival order. Live peer carets ride ephemeral WS `presence` frames
  (`WIRE.md` §2 — memory-only in `src/bus.ts`, never persisted or logged).

**Edge index.** `rebuildEdges` synchronizes three families per source node into the
derived `edge` table — never authored directly:

| type | Derived from | `target_id` | `verb` |
|---|---|---|---|
| `mention` | `mention` tokens (one edge per instance) | target node | NULL |
| `typed_link` | typed-link marks, top-level and inside quotes | **NULL** (unresolved until target resolution ships) | the verb string |
| `property` | node-typed property values (`{"nodeId": …}`) | value node | bound propertySchemaId |

Stale edges are deleted and `node_stats` (child/backlink/reference/descendant counts,
materialized) recomputed for the source and every affected target. `Store.backlinks(id)`
(`store.ts:161`) returns the direct `edge` rows pointing at a node; `references(id)` the
outgoing ones.

**`node_link` identity assertions.** Rows keyed by the mention token's optional `linkId`
(decided 2026-09-26; reshaped 2026-12-02, SCHEMA.md): `source_id`, `target_id`,
`created_at`, `updated_at` — link IDENTITY only. Anonymous mentions (no `linkId`) get no
row. Click counts, last-navigation stamps, and the append-only per-visit history are
**device-local navigation state** (the web client's `notees.linkVisits.v1.<workspaceId>`
localStorage overlay, `apps/web/src/core/link-visits.ts`), never derived: replay does not
reconstruct visits, a store wipe/rebuild neither loses nor invents them, and clearing the
overlay never alters links. The retired derived `click_count`/`last_navigated_at` columns
left in store schema v38 — nothing ever wrote them.

**Containment roll-up is implemented query-time; filter inheritance is not.**
`Store.backlinksWithRollup(id)` (reconciled 2026-09-26) adds
source-side containment backlinks: direct edges on the node plus outward
links from inside its subtree (`kind: direct|containment` + subtree depth,
direct first; a block inside France linking Paris lists on both France and
Paris; the badge stays direct, so the list can exceed it). `refset` **filter
inheritance** (`refset(n) = own_links(n) ∪ refset(parent(n))` as a query
matching rule) remains designed, not implemented — no inherited-link
filtering exists in code.

## 6. DB adapter interface — better-sqlite3, sql.js, and sqlite-wasm

*Implemented.*

`packages/store/src/db.ts` defines the minimal synchronous surface the store actually
calls: `SqliteDB` (`exec`, `prepare`, `pragma`, `transaction`, optional `serialize`/
`close`), `SqliteStatement` (`run`/`get`/`all`, positional `?` params only), and the
`StoreBackend` factory (`open` / `restore(bytes)` / `reset`, plus a declared
`ftsModule`; an optional staged `restoreAsync(bytes)` serves backends whose storage
write is async). Three adapters ship:

| Adapter | File | Runtime | Why |
|---|---|---|---|
| better-sqlite3 | `packages/store/src/adapters/better-sqlite3.ts` | server, CLI (native, file-backed) | default where Node runs; synchronous single-writer fits the per-workspace derived-DB model |
| sql.js | `packages/store/src/adapters/sqljs.ts` | browser (WASM, in-memory) | synchronous WASM SQLite; exported via `@notees/store/sqljs` |
| sqlite-wasm | `packages/store/src/adapters/sqlitewasm.ts` | browser (official `@sqlite.org/sqlite-wasm` build) | the OPFS-VFS mode keeps DB pages in OPFS and only the working set in WASM memory — a snapshot restore stages the (gzipped) bytes into the OPFS file and opens by name instead of holding the whole image in the heap; the VFS requires SharedArrayBuffer/Atomics (nginx/Vite send COOP same-origin + COEP credentialless); the official build ships FTS5, so the restore-time FTS repair arm never fires; exported via `@notees/store/sqlitewasm` |

**Why three:** the store package must run unchanged in the browser worker and in Node
(the dual-language tax must not recur), so all SQL goes through the
narrowest driver-agnostic interface, and the store test suite runs *every* test against
*all three* adapters (sqlite-wasm in its memory mode under Node) to keep the surface honest.

**FTS4/FTS5.** The canonical schema uses FTS5 (`search_index` virtual table). The stock
sql.js WASM build ships without FTS5, so the sql.js backend declares `ftsModule: "fts4"`
and `schemaSql("fts4")` builds the identical docid-map index with FTS4 — same MATCH
syntax, same `unicode61` tokenizer, same behavior
(`packages/store/src/schema.ts`, `db.ts`). Search uses the FTS match only as the
candidate generator: multi-term queries OR their bare terms (partial matches enter the
set), then one shared JS tier scorer orders every hit — exact match in a main node's
title → exact in a block → terms in order (non-adjacent) → first-parent title →
partial (whole-query fuzzy subsequence lifts a partial above plain ones) → a fuzzy
rescue scan over main-node titles when nothing reached the literal tiers (Capacities
"find by intent") — with the FTS score, recency, and node id inside a tier, so
both modules produce the same tier order (`packages/store/src/search.ts`). Query modes:
a fully quoted query (`"gmi dental"`) is exact (exact substring only), a leading caret
(`^gmi`) is starts-with. A matching alias page also contributes its terminal node.
Diacritics fold everywhere (schema v19: index-time folding — `reindexNode` strips
combining marks from the indexed plaintext and the MATCH terms fold in JS, one mirror
pair; the stock sql.js FTS4 tokenizer has no `remove_diacritics` support), so `peru`
matches "Perú"; the v19 migration drops and rebuilds pre-v19 indexes from the derived
plaintext.

**Freshness contract.** The index is maintained synchronously: every content,
property, class, and delete applier rewrites its owner's FTS row inside the same
transaction that applies the op (`packages/store/src/appliers.ts`). The keyed
client applies locally before enqueueing and pushing; the relay persists only
the sealed envelope. There is no pending index queue, debounce, or batch on
the local path — an acknowledged local write is
immediately visible to `search`/`searchPage`, and a tombstone immediately drops
its row (`removeSearchIndexEntry`) plus the routes' `is_active` filter. Read
surfaces that ride this index (the web client's local `search`/`searchPage`
reads) are therefore read-after-write consistent — the web compiles queries to
its local SQLite (plan 07 retired the server search/query routes). The
consistency contract is pinned store-side across all three adapters; an
asynchronous indexer introduced later turns the store suite red.

Restore is adapter-specific: better-sqlite3 has no deserialize, so restore writes a temp
file and swaps the connection (temp dir removed on close); sql.js exports/imports whole
database bytes in memory; the sqlite-wasm OPFS-VFS backend restores staged-async — the
bytes land in the OPFS file via the caller's `writeFile`, then the connection opens by
name (`Store.restoreAsync` prefers a backend's `restoreAsync` over the sync restore).
The same backend's `snapshotSize()` reads the OPFS file's raw byte length without
opening another SQLite connection or exporting the image; `snapshotStream()`
exposes the consistent file-backed image when a caller needs its bytes. Client-sealed checkpoints still
buffer before encryption, so the engine uses that length as a preflight: an image
already at the upload cap is declined before `snapshot()` can allocate it.

## 7. The sync engine

*Implemented — port of the SyncEngine per WIRE.md, in `packages/sync`.*

`packages/sync/src/sync-engine.ts`, `outbox.ts`, `meta.ts`, `conflicts.ts`,
`transport.ts`. Wire contract: `packages/protocol/WIRE.md`.

```mermaid
sequenceDiagram
    autonumber
    participant L as Local client (keyed)
    participant O as Durable outbox (SQLite)
    participant R as Relay (notees-sync)
    participant P as Peer client (keyed)

    L->>L: Author op and apply locally to derived store, seal envelope ($e ciphertext, HLC, id)
    L->>O: Persist envelope durably before network send (survives crash and projection wipe)
    L->>R: Push batch (protocolVersion 4, keyEpoch, keyId when scoped)
    R->>R: Check membership, schema, and keyEpoch, assign monotonic seq, store ciphertext only
    R-->>L: Ack ids and server seq
    L->>O: Delete acknowledged outbox rows in one transaction
    R-->>P: WebSocket ops frames (server seq, id, $e ciphertext)
    P->>P: Decrypt and apply contiguous seq run in one DB transaction, advance cursor
    Note over L,P: Gaps or reconnect pull catch-up by seq (snapshot shortcut optional), LWW, OR-Set and RGA converge
```


**Outbox (local-first write path — durable and independent of the projection).**
`SyncEngine` owns an `Outbox` (`packages/sync/src/outbox.ts`) backed by an optional
`OutboxPersistence` (`packages/sync/src/outbox-persistence.ts`; `SqliteOutboxPersistence`
creates standalone `sync_outbox` + `outbox_meta` tables on a separate SQLite database with
`synchronous = FULL` and never touches `PRAGMA user_version` or projection migrations).
Projection `reset()`, canonical snapshot restores, `rebuildFromServer()`, and even
deleting the projection DB file never delete outbox rows. Outbox locations by host:

- **CLI:** separate file `<state-dir>/outbox/<workspaceId>.db` (sibling of `stores/`).
- **Web writer worker (OPFS-VFS mode):** a second sqlite-wasm OPFS database
  `<workspaceId>-outbox.db` (`notees-outbox` naming inside the VFS), page-durable via VFS.
- **Web writer worker (sql.js fallback / tests without `outboxStorage`):**
  `createOpfsPersistedOutbox` (`apps/web/src/worker/outbox-persistence.ts`) wraps an
  isolated in-memory `SqliteDB` and write-throughs serialized bytes on a serialized,
  coalescing promise chain to a dedicated OPFS sidecar in a separate `notees-outbox/`
  directory (`<fileName>.outbox`, flushed on `WorkerCore.flush()`/`close()`). Bare
  `WorkerCore` tests that pass neither `outboxPersistence` nor `outboxStorage` get an
  in-memory outbox DB and never touch projection `opfs`.

State machine: `pending → in_flight → acknowledged` (acked rows DELETED in one local
transaction before `onAcknowledged` fires), `in_flight` is a **lease** (every persisted
`in_flight` row resets to `pending` when `Outbox` opens over persistence), `failed` with
`nextRetryAt` + `errorClass`, and `quarantined` (`nextRetryAt: null`) ONLY for deterministic
relay rejections isolated by bisection — plus user-initiated `requeueQuarantined` (all or
explicit ids) and `discardQuarantined`. `parkUnsent`/`requeueParked` persist a `parked`
flag on the same rows so parked local intent also survives process crashes. Every mutation
writes through to persistence BEFORE mutating memory. Automatic cycles honor failed-row
backoff (`nextRetryAt`); explicit sync-now (`forceRetry: true` on `engine.sync`/`syncOnce`,
used by web `client.sync()` and CLI `notees sync`) calls `Outbox.retryFailedNow()` to make
every `failed` row due immediately without touching `quarantined` rows.

Persist intent before local echo: `enqueue` validates the envelope without substituting
zod-parsed defaults into the payload, commits `outbox.add` FIRST, then applies `store.apply`;
a local authoring guard failure removes the newly added outbox row and rethrows loud.
`enqueueMany` persists the batch to the outbox then applies in ONE `store.applyMany`
transaction — on store failure it removes the added outbox ids so both stores have zero
partial writes, and returns `ChangeSummary[]`.

Error classes and retry policy (`classifyPushError`): `network`, `timeout`, `server_5xx`,
`rate_limited`, `auth` (401/403), and `custody_unavailable` NEVER quarantine — they mark
`failed` and retry indefinitely with capped backoff (ladder default
`[5s, 15s, 60s, 5m, 30m]`, last rung = cap, `[0.8, 1.2)` jitter via `SyncEngineOptions.random`,
`random: () => 0.5` = exact rung). 429 honors `Retry-After` (60s fallback, min 1s, zero jitter)
and never consumes a retry budget. Only non-auth/non-429/non-408 4xx (`validation`, plus
`validation_failed`/`invalid_envelope` codes) are `deterministic` candidates.

Push serialization and causal order: `push()` has a dedicated `inFlightPush` latch (separate
from `inFlightSync` so `syncOnce` awaiting `push` never deadlocks) — concurrent callers
coalesce, `pushAgain` + bounded passes (max 50) pick up envelopes enqueued mid-flight, and
`due()` excludes actively leased `in_flight` rows. Chunks are contiguous `keyId` runs in
causal HLC order (`batchSize` default 100; wire cap 1000), never filtering non-contiguous
matches out of a window. On deterministic 4xx chunk failure `sendChunkWithBisection`
recursively bisects in halves preserving order (only singletons that still fail go to
outbox `quarantined`, firing `onQuarantined` and appending to `outcome.quarantinedIds`), so
valid subsets ack and push in original order. On first transient chunk failure the round
stops immediately, releases remaining `in_flight` leases back to `pending`
(`Outbox.releaseInFlight()`), attaches the partial `SyncPushOutcome` to the thrown error
(`.pushResult` via `getPushOutcomeFromError`) and updates `getLastPushOutcome()` — chunk
N+1 never overtakes failed chunk N. Whole-chunk HTTP 200 acks every envelope id in the chunk
(duplicates omitted from `savedIds` are still persisted server-side and acked); WS `ack`
frames also delete matching outbox rows.

Legacy `local_op_log` migration and rollback: `migrateLegacyLocalOpLog` runs inside the
`SyncEngine` constructor when `outboxPersistence` is provided. It reads unpushed
`local_op_log` rows for this workspace and in ONE outbox-DB transaction `insertIgnore`s them
(never overwriting an existing outbox row's state), re-reads persisted rows to verify the
full id set, and writes the `outboxMigratedTo` marker in `outbox_meta`; only after commit it
deletes the migrated rows from projection `local_op_log` in one transaction. Crash at any
cut preserves `source ∪ destination` unpushed id equality and re-entry is idempotent;
mixed-version legacy binaries writing `local_op_log` are also picked up on the next open of a separate-outbox engine.
Unified rehydration then re-applies missing local echoes from the outbox into the projection
(non-bricking `local_guard` retry scheduling on guard failure). Downgrade to a legacy binary that reads `local_op_log`:
stop client processes on that state dir and run
`node scripts/migrations/export-outbox-to-local-op-log.mjs --state-dir <dir> [--workspace <uuid>]`
(or `--store <db> --outbox <db>`), which calls `exportOutboxToLocalOpLog` to write all
unacknowledged outbox rows (including quarantined ones) back to `local_op_log` with
`pushed_at = NULL` and verifies exact id-set equality. The `local_op_log` table remains in
projection schema (excluded from canonical snapshots) for this bridge only — `SyncEngine`
never records new intent there.

Independent push/pull (`SyncResult`): `engine.sync()` / `engine.syncOnce()` run push and
pull independently inside `inFlightSync` and report
`{ pull: { success, cursorSeq, latestSeq, quarantinedCount, projectionHealth, pendingDependencyCount, error? }, push: { success,
acknowledgedIds, pendingIds, quarantinedIds, error? } }` (plus `onSyncResult` callback).
Push failure NEVER suppresses pull: when pull succeeded `syncOnce` RESOLVES the `SyncResult`
with `push.success: false` and engine status `"error"`. Pull failure never gets hidden by
push success: `syncOnce` REJECTS with the pull error carrying `.syncResult`. `runPushForAck(engine)`
normalizes a push call into `SyncPushOutcome` without throwing (preserving partial ack ids).
Consumers: web manual sync-now (`WorkspaceClientSync.sync`) runs engine sync and throws if
either dimension failed (with real `pendingIds`/`quarantinedIds` in `details`); web
`WorkflowEvaluator.writeActions` and CLI shell `submitOps`/`submitOp` return `savedIds` /
`savedCount` filtered to real relay-acknowledged ids only. Flutter mirrors the split outbox
policy on `relay_outbox` (DB v52: additive nullable `envelope_id` + `error_class` columns via
guarded idempotent `migrateRelayOutboxV52` with Dart JSON backfill and non-unique index):
`RelayOutboxRepository.markRetry` retries transient classes infinitely with jittered capped
ladder and honors 429 `Retry-After`, `recoverInFlightLeases()` resets leases on service open,
`SyncV2Service.flushDetailed()` coalesces concurrent callers onto one flight with contiguous
`keyId` chunks, recursive 4xx bisection singleton quarantine, and stop-on-transient + lease
recovery (whole-chunk 200 deletes outbox rows first, then best-effort local record), and
`SyncV2Service.syncCycle()` runs `flushDetailed` and `pull` independently returning
`({pullSuccess, pullError, push, cursorSeq})` used by Home pull-to-refresh while
`runPeriodicSync`, `OfflineSync`, and auth post-adoption isolate push/asset/pull steps.
`remapWorkspace` (local-profile attach) preserves `validation` 4xx quarantines and resets
other failed/quarantined rows to `pending` with cleared `error_class`/`next_retry_at`.

**Seq cursor pull & deterministic remote apply.** Catch-up pages (`catchUpLimit`,
default 1000, server clamps [1, 10000]) return `envelopes` ascending by server
`seq` plus the additive `seqs` map (`{ envelopeId: seq }`, also present on
`MemoryRelay` and test fakes; `nextAfterSeq` alone advances the transport
cursor — never `max(seqs)` jumps). **Whole-page preflight** decrypts every `$e`
payload and runs `validateEnvelope` (envelope + strict payload schema + known
`opType`) on the whole page BEFORE any store write of the page: a decrypt
failure (`RemotePullHaltError` `code: "decrypt_failed"`) or schema/unknown-op
failure (`EnvelopeValidationError` / zod error) halts the pull fail-loud with
`cursorSeq` unchanged at the page's starting cursor, ZERO envelopes of that
page in semantic tables / dispositions / `pending_dependency`, and no
disposition row for the failing envelope. Sub-batches of `applySubBatchSize`
(default 100) only chunk store apply transactions of already-validated
plaintext (macrotask yield between sub-batches); `cursorSeq` advances once per
completed page to `nextAfterSeq` and persists in `app_meta` under
`sync:<workspaceId>:state` (`meta.ts`). `Store.applyRemoteDeterministic` sorts
each slice by exact `seq` and applies each envelope under its own raw SQL
SAVEPOINT inside the slice transaction:

- clean apply or LWW/no-op success → `applied_envelope` recorded; duplicates
  (`hasApplied`) skipped;
- `NotFoundError` → durable park in **`pending_dependency`** (`envelope_json`
  full envelope, exact `seq`, `missing_target_id`, `last_error`,
  `parked_generation`), NOT in `applied_envelope` and NOT in
  `quarantined_envelope` — table excluded from canonical snapshots and from
  `computeProjectionSemanticDigest`;
- other non-validation `StoreError` (after `translateSqliteError` maps raw
  SQLite CHECK/other driver failures to `CheckConstraintError`/`StoreError`) →
  immediate deterministic row in `quarantined_envelope` with `envelope_json`,
  `relay_seq`, `error_class`, `disposition_kind` (`<errorClass>` snake_case:
  `move_guard`, `cycle`, `system_extends_lock`, `locked_system_class`,
  `unsupported_carrier`, `subtree_scope`, `property_value_shape`,
  `check_constraint`, fallback `store_error`), `error_message`,
  `quarantined_at = envelope.timestamp`, `created_at = epochMs(timestamp)`,
  `legacy_partial = 0`, AND `applied_envelope` dedupe record. Non-`StoreError`
  programming throws roll back the slice transaction and halt pull.
- **Event-driven drain, never chunk-boundary drain:** after EVERY cleanly
  applied input envelope, parked rows retry to fixpoint in `(seq, envelope_id)`
  order (each retry in its own SAVEPOINT; drain `NotFound` stays parked, drain
  non-`NotFound` `StoreError` transitions to its terminal `<errorClass>`
  disposition). State and clean apply order after applying prefix `1..s` are
  therefore pure prefix functions, invariant to `catchUpLimit`,
  `applySubBatchSize`, bulk window, or snapshot-vs-from-0 path.
  **Drain cost is independent of unresolvable park count:** each batch
  transaction mirrors `pending_dependency` in memory (`DrainContext`, parsed
  once, kept in `(seq, envelope_id)` order; empty table returns without SQL),
  and skips a retry attempt ONLY for an unscoped (`keyId` absent) primary-target
  `NotFoundError` of `object.update` / `object.text.merge` / `object.move` /
  `card.review` whose exact `objectId`/`cardId` is still absent from `node`.
  Those appliers run `requireNode(objectId)`/`getNodeRow(cardId)` as their first
  database read, so the retry is provably the same `NotFoundError` with the same
  `last_error` and `missing_target_id` — skipping it changes neither apply
  order, dispositions, nor stored columns (and therefore preserves the prefix
  invariance above). The absent-target set refreshes lazily only for ids named
  by node-inserting envelopes (`object.create`, `class.create`/`class.update`,
  `workspace.feature.set`) since the last check; all other parked rows retry
  every pass and only write `UPDATE pending_dependency` when `last_error` or
  `missing_target_id` changed. This removes the O(batch × parked) retry storm
  on tail-only replays over pruned logs.
- **Generation-end finalization:** after the last catch-up page (`hasMore ===
  false`) and BEFORE buffered WS frames and BEFORE any checkpoint upload,
  `finalizeRemoteGeneration()` drains to fixpoint once more, then atomically
  moves every still-unresolved `pending_dependency` row to `quarantined_envelope`
  with kind `not_found_unresolved` (full envelope JSON preserved). `SyncEngine`
  no longer calls `retryQuarantinedEnvelopes()` during pull (the method remains
  only for legacy direct-store tests). Dispositions surface non-fatally via
  `callbacks.onError` formatted `quarantined remote <opType>: <message>` without
  setting engine `status` to `"error"` — `ProjectionHealth` carries remote
  completeness separately from transport status.
- **`verifiedSeq`:** advances across a page only when contiguous
  (`verifiedSeq >= pageStart`) with zero remote dispositions and zero parks up
  to page end; at generation end it also catches up to `cursorSeq` when the
  pull started from a locally verified base (`verifiedSeq >= cursorSeq` at page
  loop start) and finished with zero dispositions and zero parks. Snapshot
  restores always pin `verifiedSeq = 0` so upstream-trust bytes never re-upload.
- **WS frames (`drainWsBuffer`):** buffered frames merge, dedupe by envelope
  id, sort by `(seq, id)`; frames with `seqs` apply only the contiguous run
  from `cursorSeq` and leave cursor advancement checked against
  `verifiedSeq` + zero pending/dispositions; any gap beyond `contiguousMax`
  drops the gapped accelerator frames and runs one HTTP `pull()` from cursor
  rather than jumping the cursor. WS-parked dependencies stay in
  `pending_dependency` (health `behind`) until drained by a later arriving
  create or terminalized by the next HTTP pull's generation-end finalize. WS
  envelopes missing from `seqs` apply via deterministic remote apply without
  advancing cursor.

The cursor, the received-HLC watermark, the snapshot-upload watermark, and the
restoreEpoch persist in the store's
`app_meta` table under `sync:<workspaceId>:state` (`meta.ts`); the `sync_state` table in
the schema is a repurposed local-apply watermark, not the client cursor.
The upload
watermark (`uploadedSnapshotHlc`) is durable so a short-lived client (a fresh engine per
invocation, CLI-style) does not re-upload the whole projection after every restart when
the relay's checkpoint carries a lower hlc than its own (a lagging device's upload, a
backup restore); an epoch wipe resets it durably.

**Worker scheduling contract (the search-starvation fix, 2026-12-04).** The web client's
store worker is single-threaded: reads (search, the picker caches) and the sync writer
share it, so any long synchronous stretch starves queued read RPCs. Three disciplines
keep reads live during sync: (1) the sub-batch/yield applies above bound every apply
transaction to ~100 envelopes. A cursor-zero cold pull rides the store's bulk
window and applies whole relay pages (up to the wire maximum 10,000 on the default
cold path), so search/statistics maintenance
and journal commits collapse before one final rebuild ahead of any snapshot upload;
bulk rollback journals use MEMORY and restore the prior journal mode before the final index transaction
(a later incremental pull keeps 100-envelope batches and per-op maintenance); (2) the whole-file persist export (sql.js fallback
backend) defers while read RPCs were served within a 250 ms quiet window (bounded at
5 s — the local op log rides the same DB), and additionally defers whole-file exports
throughout a measured catch-up, landing one export on settlement instead of repeatedly
allocating the growing image; local writes and explicit flush always persist immediately,
and the main thread flushes on visibility-hidden/pagehide so the deferral never widens
the crash window on a clean exit; (3) the snapshot seal (compact + export + encrypt — the engine's longest stretch)
awaits a host read-idle gate (`SyncEngineOptions.waitForIdle`, wired by the worker to
the same probe, 30 s bound) before starting. The OPFS file-size preflight skips an
already-over-cap image before this whole-image seal. The instrumentation surface is
`blockStats()`: the engine records every apply/seal stretch and the worker every
persist export (`BlockSample`, console-warned at ≥100 ms), exposed over the worker RPC
so diagnostics can name WHICH stretch blocked. The main-thread read drain paces itself
under refill (a sync burst re-dirtying keys as fast as they land waits ≥100 ms between
fetches), and the node pickers keep the last settled result list on screen (dimmed,
non-interactive) while a fresh query's read is in flight.

**Read-replica worker (2026-12-04).** The structural fix on top of the scheduling
contract: the interactive read surface no longer shares the writer's thread at all. A
second worker (`reader-worker.ts` / `reader-core.ts`) runs its OWN in-memory sql.js
store — a replica bootstrapped from the RELAY's snapshot (pinned by snapshotId, honoring
the same restore contract as the engine: a client restores only a sealed image,
a plaintext server image is declined and the log replays) plus a catch-up from the snapshot's watermark to
the live edge, with the writer's read-idle-gated export as the offline/fallback path
(brokered by the main thread; the bytes ride the replication channel, never the main
thread). The writer is never asked to serialize its store on the primary path. The
replica stays converged by the writer's replication feed: `installReplication`
wraps `applyMany` (local echoes/direct batch applies, filtering envelopes
already in `applied_envelope` before the call) plus
`applyRemoteDeterministic`, `drainPendingDependencies`, and
`finalizeRemoteGeneration` (forwarding every envelope the writer cleanly
applied in EXACT apply order — direct and event-driven drain — via their
`outcome.applied` lists). Parked rows are not forwarded until they drain;
terminal dispositions write zero semantic rows (rolled back by SAVEPOINT) and
are never forwarded, so replica semantic tables match writer semantic tables
exactly. `reset`, `restoreAsync` (`canonical: false`), and
`restoreCanonicalAsync` (`canonical: true`, previously bypassed because it
called the private internal restore) also forward control messages; the
replica handles `"restore"` with matching canonical/non-canonical restore,
applies forwarded clean envelopes via `applyMany(prevalidated: true)` (any
unexpected failure fails loud rather than silently diverging), and runs its
relay cold catch-up through `applyRemoteDeterministic` + `finalizeRemoteGeneration`.
The legacy `retryQuarantined` channel handler remains only as a harmless
compatibility arm.

**Causal read barrier (never cross-port FIFO assumptions).** The replication
MessagePort and main's RPC port are different task sources — posted-message tasks
are NOT mutually FIFO across them. Every channel message carries a writer-assigned
monotonic `channelSeq`; the replica processes channel messages on one serialized
promise chain, records `appliedChannelSeq` after each applied message, and echoes
`channelSeq` in its acks. Write-through acks and `changed` notifications carry the
writer's current `channelSeq`, and `multiRead` on the replica accepts `minChannelSeq`
and awaits `appliedChannelSeq >= minChannelSeq` (bounded 3 s wait) before reading
or consulting `servedStamps` — so a refresh triggered by a write or remote batch
cannot read a pre-apply replica and cache `READ_UNCHANGED` forever. Channel
messages buffer during bootstrap; `finishBootstrap` drains `pendingChannel` in a
`while` loop (catching arrivals during an async drain) before flipping `streaming`
atomically. `ReaderCore` refuses `multiRead` and raw reads unless `state ===
"streaming"` and wraps its client with an explicit `workspaceId` (`ClientContext`
defaults to `DEFAULT_WORKSPACE_ID`, so an unset replica workspaceId previously
made every `workspace_id`-scoped listing — including `listPages` and
`listPageSummaries` behind Favorites/Recents — read the wrong workspace). The
replica emits `readerNotReady` / `readerReady` over worker RPC and `replicaState`
over the replication port; `rebootReplication` emits them and resets its store.

**Bounded flow control on shared cursors.** Writer flow control compares
writer-owned cumulative forwarded envelope and byte counters (echoed back in
acks) and `channelSeq` acks — never `store.appliedWatermark()` (`MAX(
applied_envelope.seq)` is a per-database local `MAX+1` sequence, so writer and
replica numbers from different snapshots/images diverge by an arbitrary offset
and used to trigger false 30 s "stale" re-bootstraps). It trips at >5,000 unacked
envelopes, >64 MiB unacked bytes, or >30 s without acks while a backlog exists and
the replica reports `replicaState: "streaming"`. During replica bootstrap or
re-bootstrap (`replicaStreaming === false`) lag checks pause so rebuilds never
stack. Re-bootstrap drops + re-bootstraps from the relay, never resumes a half
state.

**Main-thread read routing and generation-guarded cache.** Main routes only the
interactive surface to the replica — `multiRead`, `searchPage`,
`getSearchSnippet` — while writes, sync, status, and uncached fresh reads stay on
the writer. Until `readerReady` and after `readerNotReady` (re-bootstrap started)
or a replica failure, reads route to the writer; a `multiRead` that fails or
returns a malformed batch from the replica (or a one-shot `searchPage`/
`getSearchSnippet` failure) immediately falls back to writer `multiRead` for that
batch, and `readerReady` re-dirties all cached keys against the converged replica.
After a replica failure `detachReader` closes the feed and disables forwarding.
`WorkerClient` stamps every cache-key dirty/write with a monotonically increasing
per-key generation; each `multiRead` records the batch's generations at request
start and only writes results back for keys whose generation is unchanged, so an
older in-flight `multiRead` response can never overwrite fresher write-ack values
or re-dirtied keys. Failed writer `multiRead` batches re-dirty keys that were not
refreshed meanwhile, log loudly, and retry after 300 ms (a new `changed` upgrades
the retry to run immediately). Write-ack application satisfies writer-refreshed
keys, drains all remaining dirty keys to completion before resolving the write
RPC, then notifies listeners directly with cache already fresh (no
`startTransition` holding external-store updates back). Both read paths serve
through one shared dispatch (`read-dispatch.ts`) and the same `ReadRevisions`
delta-stamp protocol; `bumpAll` also moves the global counter and local `bumpLocal`
moves the edge stamp on `property.*` and `tag.unassign` (they rebuild edges).

**Scoped structural invalidation.** Structural batches carry their
ancestor-expanded affected set for row-level render scoping. Batches carry
`scopeComplete: true` only when every included envelope is classified
`hasCompleteStructuralScope` (`object.create` including re-create membership
carriers — summaries carry class/tag ids — `object.move` — summaries carry
`oldAncestors` — and `object.update` without `aliasedNodeId`), with `structural`
ORed and `scopeComplete` ANDed across coalesced batches. Only then do node-scoped
cache keys invalidate by id (listings/definition globals still refresh);
deletes, restores, `trash.empty`, alias retargeting, and class/property-schema
config ops keep full cache-key invalidation while retaining their affected ids
for row subscriptions. Title-bearing page listings (`listPages`,
`listPageSummaries`, `roots`) also re-stamp with the content family, because
title-is-content makes a rename a visible listing change even when membership
and order stay fixed. Why a replica and not a second connection
to the same OPFS file: the OPFS VFSes have no WAL (the opfs-wl spike — a reader blocks
for the writer's whole transaction), so a shared-file reader would serialize behind
every write transaction; the replica needs no COOP/COEP, no SharedArrayBuffer, and no
VFS caveats, and runs on either writer backend. Costs: ~2× memory (the replica holds
the projection in the WASM heap), double apply CPU, one bootstrap fetch per session.

**Snapshot shortcut.** When the relay's sealed checkpoint covers a higher seq than the
local cursor (`upToSeq > cursorSeq`), a canonical-format client first checks
`meta.storeSchemaVersion === 1` (refusing pre-canonical/unsupported versions before blob
download), downloads and decrypts the SQLite image,
preflights its header and canonical table/column manifest (`inspectSnapshotImageHeader` +
`inspectCanonicalSnapshotDb`), restores it via `restoreCanonicalAsync` while preserving local unpushed intent and echoes, sets
cursor to `upToSeq` and `verifiedSeq` to 0 (upstream trust), then catches up from there;
envelope-id dedupe makes the overlap harmless. A refused checkpoint aborts the pull
fail-loud with local state and cursor untouched. Clients may also *upload* a snapshot
when theirs is newer and passes the checkpoint-purity gate (best-effort; failure never
fails sync).

**Checkpoint upload coverage and binding.** Single PUT, multipart part, and
multipart commit all require the producer-covered `upToSeq`. The relay validates
it under the workspace write lock: above the current log tip is 422, and a
checkpoint older than the current snapshot is 409 and cannot displace it.
Multipart's first part binds the upload id to workspace, authenticated principal,
and watermark. Later-part mismatches are 403; commit workspace/principal
mismatches are 403 and watermark mismatch is 422. Unknown uploads are 404 and
part-count mismatches 422. Successful commits delete the staged parts. These
checks bound declared coverage without inspecting the sealed image.

**Verified rebuild & pruned logs.** A restored image is upstream trust (`verifiedSeq`
resets to 0), so the upload gate blocks re-uploading until content is locally verified.
When the relay snapshot trails the log head by more than `snapshotSelfHealBehindOps`
(default 10,000), `maybeScheduleVerifiedRebuild` schedules `runVerifiedRebuild` (and
`rebuildFromServer()` exposes the same rebuild manually): park unsent ops, wipe the
store, replay from seq 0 with `ignoreSnapshot: true`, requeue, and upload the fresh
checkpoint. That wipe is ONLY safe when the relay log is complete from the workspace's
beginning: `GET /snapshot` meta carries `oldestSeq` and `prunedEnvelopeCount`, and
`isServerLogComplete(meta)` (`prunedEnvelopeCount === 0`, falling back to
`oldestSeq <= 1`, or `true` on legacy relays omitting both) gates every rebuild BEFORE
`store.reset()`. On a pruned log the automatic heal skips with a once-per-session `PrunedRebuildSkippedError`
routed to `onDiagnostic` (console warning + `onError` fallback when `onDiagnostic` is unprovided), manual `rebuildFromServer()`
rejects with the same typed refusal without touching the store (restoring `status: "idle"` and `lastError: null` — never
`setStatus("error")` or `onError`), and a persisted `rebuildPending` flag clears so the pull restores
the sealed checkpoint + tail instead of replaying only the post-prune tail. `onDiagnostic` also carries
`SnapshotUploadCapError` (`code: "snapshot_upload_cap"`, `benign: true`) when the pre-flight size guard or a relay 413 skips
the client checkpoint upload while a server-side snapshot covers restore (embedders without `onDiagnostic` keep the
`console.error` + `onError` fallback). `isBenignSyncDiagnostic(error)` recognizes all of these via `instanceof`,
`benign: true`, or `code`. The web worker's engine callbacks wire `onDiagnostic` to a `console.warn` and guard `onError`
with `isBenignSyncDiagnostic`; worker RPC responses carry optional `errorCode`/`errorBenign` fields so `WorkerClient`
rejects with errors that still satisfy `isBenignSyncDiagnostic`, and the Sync modal renders a manual resync refusal with
a tonal info `Banner` (`role="status"`) instead of the red `role="alert"` error panel. Unpushed local
intent remains durable in the separate outbox throughout, and its local echoes are
re-applied immediately after `requeueParked` and before the post-rebuild push, so a failed
or interrupted push never loses local work. Flutter checkpoint publishing defaults ON
(`SyncV2Service.snapshotUploadEnabled`, default `true`) behind the same purity and
health gates as TS (see below); setting it `false` disables only checkpoint
publishing while outbox push, catch-up pull, realtime apply, and manual local
rebuilds run identically (pinned by tests), and Settings snackbar/subtitle copy
reports skipped/disabled state honestly. Both clients implement the rebuild contract:
`@notees/sync` and Flutter `SyncV2Service` (DB v49:
`LatestSnapshotResponse.isServerLogComplete`, `PrunedRebuildSkippedException`).

### `ProjectionHealth` and separate remote vs outbox quarantine domains

Remote materialization health is typed `ProjectionHealth = "fresh" | "behind" | "quarantined" | "restoring" | "unavailable"`
(TS `SyncEngine.getProjectionHealth(targetHead?)`, Dart `SyncV2Service.projectionHealth({targetSeq})`).
Derivation once restore/rebuild windows settle: `restoring` while a restore/reset
swap or `rebuildPending` window is active; `unavailable` when the store is closed
or unreadable; `behind` on epoch mismatch, unresolved `pending_dependency` rows
(`pendingDependencyCount > 0`), or `cursorSeq < target` (including unobserved head
target); `quarantined` when cursor reached target head with drain complete and
`remoteQuarantinedCount > 0` (rows in `quarantined_envelope`, including
`not_found_unresolved` terminalized rows); `fresh` when at target head with zero
unresolved dependencies and zero remote dispositions. Local outbox state
(`pending`/`failed`/`quarantined`/`parked` on TS, `relay_outbox.state` on Flutter)
is a SEPARATE domain and is never folded into these health counts — status
surfaces report both side by side.

- **Checkpoint upload gate (TS and Flutter):** requires `projectionHealth === "fresh"`
  (evaluated at the engine's observed head) AND `verifiedSeq >= cursorSeq` AND
  zero unacknowledged local outbox rows (`unacknowledgedEnvelopes` / `relay_outbox`
  row count) AND zero `quarantined_envelope` rows; canonical export
  (`populateCanonicalImage` / `populateCanonicalSnapshot`) also refuses or omits
  device bookkeeping and always emits an empty `quarantined_envelope`, while
  Flutter's snapshot importer resets local `pending_dependency`, local
  `quarantined_envelope`, and `is_local = 0` `relay_operations` rows so tail
  catch-up re-applies cleanly from `upToSeq`.
- **Web interactive UI:** local reads render in every store-readable state;
  `SyncStatusSnapshot` carries additive `projectionHealth`, `remoteQuarantined`,
  `remotePendingDependencies` alongside outbox `quarantined`, included in
  `syncStatusEqual`. `SyncStatusHero`, sidebar footer label, and `SyncDetailsModal`
  diagnostics label non-fresh states explicitly (never a bare "up to date").
  `ClientContext.enqueueLocal` refuses writes when health is `restoring` or
  `unavailable`, and refuses writes whose `affectedNodeIds` intersect
  `store.findQuarantinedAffectedOverlap(...)` (from disposition full envelopes'
  `affectedNodeIds`); unaffected local edits remain allowed in `behind`/`quarantined`.
- **Flutter interactive UI:** `SyncStatusProvider` carries `projectionHealth`,
  `remoteQuarantinedCount`, `remoteDeferredCount` and adds `SyncPhase.degraded`
  whenever health is not `fresh` (idle, error-free), rendering explicit
  non-"Up to date" headlines and `degraded` badge/sheet visuals (refresh wired
  in `AuthProvider` on pull completion and store-change debounce).
- **CLI:** `LocalWorkspace.projectionHealth()` and `remoteDeferredCount()` back
  additive `projectionHealth` and `remoteDeferred` fields on `notees sync` and
  `notees sync status --json` alongside `remoteQuarantined`, plus `projectionHealth`,
  `remoteDeferred`, `remoteQuarantined` in `object get`/`children` 404 `error.details`.
  (Full `fresh`-required CLI read/write barriers and `--allow-degraded` are a
  later slice — current CLI reads keep their bootstrap-sync and miss-retry behavior.)

**Flutter local schema v53 & transactional apply.** `AppDatabase` v53 (guarded
idempotent `migrateRemoteMaterializationV53`, also called from `_onCreate`,
`_onUpgrade`, and `initializeSchema`) adds `pending_dependency` (same columns as
TS), a local 16-column `quarantined_envelope` table (never serialized into
canonical images — `populateCanonicalSnapshot` still skips it), and nullable
`relay_operations.server_seq` + `seq_source` (`'relay'` for exact relay seq,
`'local'` for local-authored rows, `'legacy_unknown'` for backfilled pre-v53
remote rows — archive replay never mistakes guessed HLC order for seq order).
`RemoteDeterministicApplier` (`lib/domain/services/remote_deterministic_apply.dart`)
mirrors TS `Store.applyRemoteDeterministic` + `finalizeRemoteGeneration`, including
event-driven `(seq, id)` drain to fixpoint after every clean input apply and
`NodeNotFoundError` parking. `applyBatch` runs bounded root transactions of
`subBatchSize` envelopes (default 100, `syncYieldEventLoop()` between chunks and
between catch-up pages/sub-batches) with per-envelope SAVEPOINTs issued via
`txn.rawQuery('SAVEPOINT ...' / 'RELEASE SAVEPOINT ...' / 'ROLLBACK TO SAVEPOINT ...')`
— `txn.execute('ROLLBACK ...')` is a ruled-out trap because sqflite's
`getSqlInTransactionArgument` treats any `rollback...` prefix as transaction exit
and clears `inTransaction` on `ROLLBACK TO SAVEPOINT`. Atomicity also relies on
**zone-scoped executors** (`runWithDatabaseExecutor(txn, ...)` wrapping BOTH
`appliers.apply` and `relay_operations` recording + `AppDatabase.executor` in
`NodeCacheRepository` + `runExecutorTransaction`): calling `_database.database`
or `_recordOperations` outside the zone inside `db.transaction` deadlocks the root
handle (`database has been locked`), and `batch()` on a root handle emits
`BEGIN IMMEDIATE`. `CatchUpResponse.fromJson` parses and validates exact relay
`seqs` (fallback `cursorSeq + 1 + i` only for older relays omitting `seqs`).
Drain uses an in-memory `_DrainContext` mirror (ported from TS `DrainContext`,
one context per `applyBatch` call) with `absentTargetIds`/`insertedCandidates`/
`skippedNow` refresh at park time via `_refreshDrainTargetAbsence` — omitting that
park-time absence refresh retries still-missing parks after every clean envelope
(quadratic). Local local-echo applies (`_applyAndRecordLocal`, `emitLocalBatch`)
wrap each envelope's apply + record in one executor transaction with one bus
notification per batch, and post-ack `_applyLocalAndRecord` skips derived reapply
for ids already present in `relay_operations` (repairing only missing echoes). A non-`StoreError` `DatabaseException` maps to `CheckConstraintError`
(CHECK failure) or `StoreError` (`_applyApplier`), matching TS `translateSqliteError`.
Own local echoes already in `relay_operations` with `is_local = 1` are deduped on
server echo without re-applying but marked server-confirmed (`is_local = 0`,
`server_seq`, `seq_source = 'relay'`). `disposition_policy.dart` is the 1:1 port
of `packages/store/src/dispositions.ts` (`dispositionErrorClass`, halt/park
predicates, `extractMissingTargetId`, `validateRemoteEnvelopePreflight` which
rejects unknown/retired opTypes via `isKnownOpType` before `RelayAppliers` legacy
ignore arms can run). Missing property-ref target existence now throws
`NodeNotFoundError` (parks remotely) instead of `PropertyValueShapeError`,
matching TS `assertRefTargetForSchema` `NotFoundError`.

**Cross-client conformance corpus (`packages/protocol/conformance/sync/`).**
Language-neutral `vectorVersion: 1` vectors (`manifest.json` sha256 + count pins,
`README.md` normative spec for `computeProjectionSemanticDigest`/`projectionSemanticDigest`,
disposition classes, halt codes, outbox `stateClass` mapping, and upload-gate
fields) live OUTSIDE `packages/protocol/fixtures/` so the wire `fixture-drift`
gate is untouched. They pin cross-stack deterministic materialization, sibling
byte-identical `expected` invariance across `catchUpLimit`/`applySubBatchSize`/
`useSnapshotOnPull`/crash-reopen variants, `not_found_unresolved` terminalization,
non-`NotFound` dispositions with surviving sibling ops, property-ref parking,
whole-page preflight halts on unknown opType / strict payload / tampered `$e`
decrypt failures, and mid-pull relay head advances. Expected outcomes are
hand-authored from contract rules and cross-checked against a pure spec
scheduler in `scripts/generate-sync-conformance-vectors.mts` (construction/review
only; tests and CI never regenerate expected digests — digest materializes the
oracle's clean-apply sequence via primitive single-envelope `store.apply`).
Runners: `packages/sync/test/conformance.test.ts` (TS `SyncEngine` + real store)
and `clients/flutter/test/sync_conformance_test.dart` (Flutter `SyncV2Service` +
sqflite ffi file DBs) both verify manifest sha256, execute every vector file,
and assert identical fields. CI workflow `.github/workflows/sync-conformance.yml`
runs `node scripts/gates/check-sync-conformance-manifest.mjs` plus both runners.
Building the corpus caught and fixed real Flutter applier bugs: missing
`rebuildEdges` on `property.set`/`property.unset`/`property.empty` and divergent
property-edge `created_at`/ref-range/date-ancestor rules (now 1:1 with TS
`edges.ts`).

**restoreEpoch.** A per-workspace server counter; a change tells clients the server was
restored/rebuilt: park un-synced ops, wipe local state, resync from seq 0, requeue parked,
push+pull (`resyncFromEpochChange`). Before wiping on an epoch change, clients fail
closed: plaintext (`sealed=false`) snapshot metadata refuses before any wipe, and a
pruned new-epoch log with no sealed checkpoint refuses (`SnapshotCheckpointError`) with
the local store and outbox intact. The epoch stays at 0 by contract, but the full client
mechanism is implemented and tested.

**Conflicts — reported, never blocking.** `detectConflicts` (`conflicts.ts`) maps the
op registry to four kinds: `move_move` (concurrent `object.create` with differing
`parentId` — a create on an existing node is the reparent carrier),
`node_deleted` (`object.delete` vs a mutation), `class_conflict` (concurrent creates
seeding different `classIds` — the OR-Set unions, intent is ambiguous),
`property_conflict` (`property.set` vs `property.unset` on the same slot). CRDT-merged
edits and set-vs-set LWW are deliberately *not* conflicts; the merge is authoritative.
Conflicts surface through callbacks/subscriptions; apply proceeds regardless.

**Isolated shared-space mirroring.** `packages/sync/src/shared-space-bootstrap.ts`
and `shared-space-runner.ts` drive live collaboration between two independently
keyed workspaces. Bootstrap projects the authored source subtree and its explicit
class/schema/collection support set into the target. The runner then pulls
plaintext envelopes from keyed source and target sessions, converts them through
`packages/domain/src/shared-space-mirror.ts`, and submits the result to the other
session's durable local outbox; each session seals its own outgoing log entries.
Mirrored node ids are stable, but every converted envelope gets a fresh id.
Durable input/output mappings provide retry idempotency and reflection
suppression, and durable cursors, incoming/outgoing queues, rejected inputs, and
scope state resume interrupted work without reconverting under a new identity.
`read` mode suppresses target-to-source conversion; `read-write` converts both
ways. Target workspace roles independently authorize writes.

The shared root is detached in the target. The converter preserves attribution,
HLC, timestamps, order, and ordered affected-node ids; checks new reverse creates
against the authoritative full `sourceNodeIds` set; remaps typed references to
shared ids or stable neutral placeholders; and keeps deletion/restoration and
support definitions source-authoritative. Referenced assets are decrypted and
independently re-encrypted by the keyed client under copied ids; destination-keyed
`assetMetadata` persists their post-encryption hash/size in runner scope and
rewrites copied attachments. Unsupported operations, opaque `contentDeltaB64`,
`trash.empty`, root escapes, unknown reverse references, and unmapped assets
reject without a partial plan and remain available for explicit retry. The
initial mirror mode is persisted; explicit options then override persisted mode,
and mode-less legacy state is read-only. Link creation requires the caller to own
both workspaces; either owner can manage/revoke the link and its 30-second leader lease.
Offline edits converge after clients and a leader reconnect under the normal
LWW/OR-set rules.

**WebSocket acceleration.** `/ws/{workspaceId}` (framing version 2, versioned
independently of the envelope `protocolVersion`): server sends `hello` (restoreEpoch,
latestSeq), then `ops` frames with `seqs` (envelope id → server seq) so clients can
advance the cursor from the live stream alone; clients send `batch` frames. The socket is
an **acceleration path only** — frames buffer while a pull runs, drops are recovered by
the seq cursor on the next pull, and a `hello`/`ops` with a newer framing version fails
loud (connection closed with 1002). `SyncEngine.onRemoteBatch`/`startRealtime` are the
engine hook surface; `HttpTransport.subscribe` is the browser/Node WS client (runs
inside the web store worker, minting a single-use ticket per connect and reconnecting
with backoff). WS frames are acceleration only: the web session also runs a periodic
HTTP push+pull fallback (`engine.startAutoSync`, 15 s, started with realtime and
stopped with it) and triggers an immediate `client.sync()` on browser `online` and
return-to-visible `visibilitychange` (overlapping cycles coalesce through the
engine's `inFlightSync` latch). Applied remote `object.create`/`object.move`/safe
`object.update` batches carry `scopeComplete` so main refreshes only affected scopes
plus content/listing globals instead of re-serving every cached row read; WS frames
whose visible state changed (including `stateChanged` re-create membership carriers
with `applied === 0` counted by LWW flags) always fire `onRemoteBatch`.

## 8. The server and the one-write-path invariant

*Implemented.*

`apps/server` is a Fastify 5 app (`src/app.ts`, version `2.0.0-m6`). Route groups:

- **Relay API** — prefix `/api/relay/v2` (`src/routes-relay.ts`), exactly per WIRE.md:
  `POST /batch`, `POST /catch-up`, `GET /snapshot`, `GET|PUT /snapshot/data`
  (single/part/commit require producer-covered `upToSeq`; stale checkpoints cannot
  displace newer ones, multipart binds workspace/principal/watermark, and
  `?mode=import` is retired with 404). Keyed workspaces reject plaintext
  envelopes with 409 `e2ee_required`. `POST /compact` is retired with 404,
  and `GET /stats` returns pure relay metadata. WS `/ws/:workspaceId` uses
  `X-API-Key` or `Authorization: Bearer`, with browser admission through a
  single-use `?ticket=` (`src/identity.ts`).
- **Coordination/assets API** — prefix `/api` with an API-key preHandler
  (`src/assets.ts`): the server has no content routes or derived workspace
  database. Clients read and mutate their local derived stores through the
  sealed relay log. The metadata resolver (`GET /resolve`, `POST /resolve/pdf`)
  is the remaining external-content lookup. Asset upload/download/info uses
  client-sealed bytes with declared `encrypted=1`, mime type, IV, and current
  `keyEpoch`, size caps (50MB media / 100MB documents), and Range requests.
  Undeclared plaintext uploads refuse 422 (or 409 `e2ee_required` for an
  already-keyed workspace), the retired `objectId` field refuses 422, and
  keyed clients author `asset.attach` themselves. Downloads expose the IV and
  epoch so historical assets open with their own key. Auth/account routes
  (`src/routes-auth.ts`, same `/api` prefix): setup
  (first account only), env-gated signup (`NOTEES_SIGNUP_ENABLED`, default off —
  404 when disabled, advertised via `GET /server-info`'s `signupEnabled`),
  login/logout/me, workspaces CRUD (the export zip is CLIENT-side since
  plan 07 — built from the connected workspace's local store), API-key management
  (`GET/POST/DELETE /api-keys`, optional per-key scope sets),
  `GET /server-info`. Per-user prefs ride ONE opaque blob, always wrapped
  under the account master key (the unwrapped keyless read retired with the
  E2EE-only removal; the web client passes the ADS credential via the
  `x-ads-api-token` header); workflow rules + run audit stay coordination data — probes
  retired with plan 07, and the WEB client now evaluates the rules itself
  (the plan-07 recorded debt shipped 2026-11-05: `apps/web/src/core/
  workflow-evaluator.ts`, a verbatim port of the retired probe semantics,
  hooked to every freshly-applied remote batch via the engine's
  `onBatchApplied`; run rows sync up through `POST /api/workflows/:id/runs`).
  Workspace selection via `X-Workspace-Id` header, else a deterministic default
  workspace derived from the API key (`identity.ts`).
- **Prefs channel** (`src/routes-prefs.ts`, `src/routes-section-views.ts`,
  prefix `/api`, `requireUser` — any user principal, the operator key is not a
  user): cross-device **UI** state lives beside the account in `relay.db`,
  never the op log ("device state is never an op"). `user_prefs` carries
  favorites/recents (`GET/PUT /me/prefs`, per-user); `node_view` carries the
  hosted custom views — a collection surface's tabs (a page's
  `linked-references` / `unlinked-mentions`, a class's `classed-nodes`, a
  query node's main query under the empty section key, the `"-"` URL
  sentinel): `GET/POST/PATCH/PUT/DELETE /nodes/:nodeId/sections/:sectionKey/views[/...]`
  with the (node, section, name) unique key and a dense sequence the
  reorder endpoint rewrites. Views are NODE-scoped, not per-user (every user of the deployment shares a node's tabs,
  applied to system sections too); the retired per-user `section_view`
  table migrates at boot (rows copied, `user_id`/`view_mode` dropped).
  A tab is a stored query AST only — there is deliberately no `view_mode`
  anywhere (view modes are transient surface state). The default view is
  derived-not-stored (no `is_default`, no default row) — emptying the table
  restores factory behavior. `query_ast` validates against the QueryAST v1
  zod schema at the route; the PATCH endpoint renames and/or rewrites a
  view's query (the per-tab builder commit); resolution (the web's
  `sectionViewResolve`) refines the surface's base row set with it —
  base-column predicates on the materialized rows, joined metadata
  (property/fts/linkedTo) through one `runQueryAst` membership probe per
  leaf, scope and aggregation ignored (a tab refines rows; the AST
  round-trips verbatim).
- **Advisory edit leases** (`src/edit-leases.ts`, `src/routes-edit-leases.ts`,
  prefix `/api`, `requireUser` + workspace membership — non-members 404, the
  operator key 401): ephemeral per-device "editing this node right now" hints
  (`edit_lease` on relay.db — coordination state, never op-log state) that
  only drive the web client's peer-editing notice. `PUT/DELETE
  /workspaces/:id/edit-leases/:nodeId` acquire-renew (upsert keeping
  `acquired_at`, extending a 45 s server-side TTL) / release (idempotent);
  `GET /workspaces/:id/edit-leases?nodes=…&deviceId=…` batch-reads (≤100 ids)
  returning only FRESH rows and excluding the caller's device; expired rows
  sweep opportunistically on every acquire/read. Payloads are node + device
  ids only (no content — keyed-workspace safe); a dedicated fixed-window
  limiter (240 req/min per workspace+device) bounds the renew traffic. The
  advisory contract is law: no route refuses a content write over a lease —
  the op log stays the only authority and LWW the merge semantic.
- **Sharing, member key custody, and shared spaces** (`src/routes-shares.ts`,
  `routes-confidential.ts`, `routes-sharing.ts`, `routes-grants.ts`,
  `routes-auth.ts`, `routes-shared-spaces.ts`): public snapshot/live links and
  confidential publications store client-sealed artifacts and lifecycle metadata;
  public tokens are digest-only and fragment keys/passwords never reach a
  route. Account key-distribution identities are X25519, with raw 32-byte seeds
  wrapped by the account master key (`GET/PUT /api/auth/me/keys`) and workspace
  epoch keys sealed per member (`ephPub‖iv‖tag‖ct`, X25519 + HKDF-SHA256 +
  AES-256-GCM). Invitations (`POST /api/workspaces/:id/members`) install target
  membership plus sealed wraps covering every retained epoch; monotonic rotation
  (`POST /:id/keys/rotate`) and remove-and-rotate (`DELETE /:id/members/:userId`)
  cover every remaining member and close removed members' sockets. Keyed
  workspaces reject plaintext envelopes and non-`encrypted=1` asset uploads;
  writes declaring `keyEpoch > activeEpoch` fail 409 while historical-epoch
  outboxes drain. Owners/editors write the whole workspace; restricted members
  (`role: "member"`) write only under a single subtree `keyId` bearing a valid
  `X-Write-Capability` token, and clients enforce the sealed
  `workspace.capability.set` closure (`SubtreeScopeError`).
  `shared-spaces.ts` stores only source/root/target ids, ownership,
  lifecycle, leader lease, and leader/history metadata (up to 500 entries per
  history read). The keyed
  client performs all bootstrap, reference/asset mapping, encryption, and
  mirroring; recipients join only the independent target workspace. The relay
  holds no plaintext keys/content or mirror mappings. See
  [sharing-threat-model.md](sharing-threat-model.md).
- **Developer self-description** (`src/routes-meta.ts`, prefix
  `/api`, per-route auth): `GET /meta` (version, wire protocol versions, default
  workspace, setup state — auth-free), `GET /openapi.json` (the OpenAPI 3.1
  contract built by `src/openapi.ts`, auth-free; CI's `openapi-coverage` job fails
  when the route table drifts from the registered routes), `GET /operations`
  (paginated relay-log read — the agent audit feed; read membership +
  `objects.read` scope for scoped keys).
- **Agent-safety middleware** (`src/idempotency.ts`): the
  object/assets group replays the first 2xx response for a replayed
  `Idempotency-Key` (24h window, 409 `idempotency_replay` on key collision;
  multipart excluded — CAS dedupes bytes). Scoped API keys (`src/scopes.ts`)
  are enforced per route from the OpenAPI table's
  `requiredScope` and rejected on the relay surface with 403 `scope_denied`;
  the error-code taxonomy is pinned in `src/errors.ts` (`ERROR_TAXONOMY`,
  exposed as the doc's `x-error-codes`).
- **Workflow rules** (issue #13, `src/workflows.ts`, `src/routes-workflows.ts`,
  runbook: [workflows.md](workflows.md)): server-side "when X on nodes
  matching Y, do Z". Rule definitions + the append-only run audit are
  coordination state in relay.db (the prefs/shares/plugins ruling); the
  engine evaluates every ingest post-apply and writes action envelopes as a
  server actor (client `rules-engine`) through the same funnel — effects are
  ordinary ops, no wire change. Read: any authenticated principal; write:
  owner/admin (the shares idiom). Loop policy: re-entrant ingest capped at
  depth 1, same-rule re-trigger broken by the `firedRuleIds` chain set, both
  skips audited.
- Public, auth-free probes: `GET /healthz`, `GET /api/version`.

**The one-write-path invariant (zero-knowledge relay).** Every write is a sealed v4
envelope flowing through `ServerContext.ingestBatch` (`src/context.ts`):

1. validate the strict v4 wire stub + `$e` shape, writer membership/role, and the
   current `keyEpoch` (409 on a stale epoch; 422 on any plaintext/retired envelope),
   plus the restricted-writer subtree capability check (`X-Write-Capability` / WS
   `writeCapability`);
2. persist the fresh envelopes to `relay.db` (`relay.ingest`, idempotent by
   `envelope.id`, inside a per-workspace exclusive lock) — the log is the ONLY
   server-side persistence boundary; the server holds **no derived workspace DB**;
3. broadcast an `ops` frame (carrying server `seqs`) to that workspace's WS
   subscribers (`src/bus.ts`) and its filtered live-share SSE listeners.

Semantic validation and all projections run on keyed clients (`@notees/store`
appliers). Keyed clients seed empty workspaces (`buildSystemSeedEnvelopes` sealed
under the workspace key), evaluate workflow rules, and publish sealed checkpoints via
`PUT /snapshot/data`. Ephemeral caret presence arrives on the same WS as
`{"type": "presence", ...}` frames and fans out from memory only — never entering
`relay.db` or the op log.

**Limits** (`config.ts`, WIRE.md): relay batch ≤ 1000 envelopes / ≤ 1 MB per payload;
relay ingest ≤ 30k envelopes/min/workspace; global fallback 10k req/min/IP; request body
limit 128 MB. Every failure answer uses the WIRE error envelope
(`{"error": {code, message, status}}`, stable machine codes).

**Assets** are content-addressed by sha256: bytes at
`<dataDir>/workspaces/<ws>/assets/<hash[:4]>/<hash>`, metadata rows in `relay.db`
(`asset`, `asset_ref` for dedupe refcounts). `asset.attach`/`asset.detach` ops record
node→asset assertions in the derived store (`node_asset`).

## 9. Clients

*Implemented — the web client is the full editor; Flutter is a lockstep client (see below).*

**Web** (`apps/web`). `src/core/workspace-client/` is the whole data path: a `Store`
in the Web Worker (sqlite-wasm over the OPFS VFS when the VFS initializes — DB pages
in OPFS, staged snapshot restores; sql.js with whole-file OPFS persistence as the
fallback), a `SyncEngine`
(outbox push + seq-cursor pull + snapshot shortcut), and a `Transport`
(`HttpTransport` against a relay server in the app; `MemoryTransport` over a `MemoryRelay`
in tests — both in `packages/sync/src/transport.ts`). Reads always hit the local store —
the render-path list reads (`listClasses`/`listPages`/`roots`/`getBlockTree`/`classIcons`)
are **revision-cached**: `notify()` (the single write/refresh funnel) clears
the memo, so within one store version every caller shares one query result, and callers
must treat the returned arrays as read-only. On top of that, a per-row identity cache
keeps `ClientNode` instances for unchanged rows across revisions (the stamp hashes the
mapped columns, not hlc/updated_at — membership recomputes touch `class_ids`/`tag_ids`
without bumping either), so a single keystroke's op doesn't re-map the workspace.
`classIcons()` is the narrow `id, icon` read the icon maps consume (no content blob, no
sort). The derived schema is at **v16** — the composite `idx_node_list_reads`
(`workspace_id, is_class, is_active, name, id`) serves the list WHERE + ORDER BY; it is
version-gated DDL (pre-v8 node tables can't parse it), re-asserted on the snapshot-repair
path; the wire node fields project as the nullable `node.cover_asset_id` /
`node.banner_asset_id` / `node.aliased_node_id` columns (mapped by `object.update`). When the Web Worker store is unavailable and the app falls back to the in-process
client, `detectStoreMode()` warns in the console (naming the missing capability) and the
UI shows the dismissible `InProcessStoreBanner`;
writes build envelopes (`newEnvelope`, deviceId `web`), apply optimistically via
`enqueue`, then push best-effort (`push()` awaits delivery when it must be
deterministic). Best-effort background pushes coalesce for 25 ms, run one
flight, and allow one queued drain; deliberate offline transport never starts
sync, realtime, or background-push attempts. Every local write funnels through
the `enqueueLocal` seam, which
captures the op's inverse intent (pre-apply snapshot) into the session-local undo
journal (`src/core/undo-journal.ts`) — undo/redo compose existing ops back
through the same seam; the journal is in-memory per tab and never touches the wire.
`apps/web/src/ui/` is slice 1: a bootstrap screen (server URL + API key +
workspace id, remembered in localStorage), a page-list sidebar, and a PageView with block
rows and inline token rendering (`App.tsx`, `PageView.tsx`, `BlockRow.tsx`,
`InlineTokens.tsx`). Display names come from `deriveDisplayName` (`packages/domain/src/node.ts`) —
**title-is-content (2026-10-01)**: the content excerpt for EVERY node type (pages,
blocks AND classes; there is no stored `name`), capped at 80 chars for dense chrome.
**Date formatting applies only to date-classed nodes:** a
deterministic year/month/day id formats from the id (`dateNodeDisplayLabel`,
canonical `YYYY/MM(/DD)`), and a compact date-label content (`YYYYMMDD…`) formats
only when the node carries a year/month/day class — an ordinary page whose title
happens to be 8 digits keeps its literal title. Node links and mention chips
read `fullTitleOf` — the same derivation without the slice (a link renders the page's complete title, never a truncation). A page's own content MAY carry inline rich
tokens (mentions; external links ride as markdown spans in `text` tokens per the
SCHEMA.md render grammar — the `external_link` token is retired,
the header title is a bullet-less BlockRow with
the full block editor, display and edit;); class content
stays text-only (`stringifyContentAst`), and the appliers keep flattening rich
tokens on create-as-main and on block→page/class promotion — `object.update`
content writes preserve the token stream they are sent. Display-name derivation
flattens to text regardless, so labels/breadcrumbs/export titles never change. **Presentation mode (2026-10-03)** rides the same
read seam: `ui/presentation/deck.ts` is a pure page-subtree → slide-list builder (title
slide, one section slide per standalone (`is_embedded = 0`) child, density-chunked intro runs for
inline-body runs, trailing-image layouts, embed expansion with a visited-set cycle
guard); `ui/presentation/DeckView.tsx` renders slides live (read-only, `InlineTokens` +
`EmbedView` over a full `OutlinerContext`, top level read via `getChildren` + zone
membership since `getBlockTree` is inline-body-only) inside the
`ui/components/ui/PresentationOverlay` kit primitive (fullscreen host, auto-hiding
toolbar, edge zones, Esc/focus-trap via the overlay stack, owned keymap); entry points
thread `onPresent` from App through `NodeView` → `NodeMenuButton` / `PageView` →
`NodeContextMenu`, plus the global Ctrl/Cmd+Alt+Enter chord; the slide index resumes from
`presentationSession.ts` — module memory, session-only, never an op.

**The block editor's four layers (2026-12-02).** The per-block contentEditable
editor is organized as a testable kernel under the React shell, behavior
preserved behind the existing `BlockTextEditor` entry point: **(1) the token
kernel** — pure `prose ⇄ contentAst` (`src/editor/prose.ts`), the structural
diff (`edit-apply.ts`), mark splitting (`marks.ts`), capture metadata
(`capture.ts`), and the atomic-token rules (mentions and class chips are
never cut by a splice boundary); **(2) the intent engine**
(`src/editor/intents.ts`) — every structural keyboard gesture (Enter split,
Backspace merge/promote/delete, Delete merge, Tab/Shift+Tab, Alt+Shift
reorder) plans as a pure `(tree snapshot, caret, gesture) → { ops,
inverseOps, caret } | Noop(reason)`: ids are allocated BEFORE the planning
call, guards reuse the domain predicates (the date-chain lock is a typed
`Noop("date-chain-locked")`, with the store's `MoveGuardError` as the
fail-loud backstop), and the inverse ops are computed from the same
before-state snapshot — production undo still rides the session journal
above, which captures the same inverses at apply time; **(3) the DOM
adapter** — one contentEditable per block, prose-offset selection mapping
(`selection.ts`, `editable-dom.ts`), IME composition (composition suspends
the save pipeline and the remote-edit rehydration — intermediate composition
text never reaches the op log), the capture-trigger registry
(`triggers.ts` — `@`/`#`/`+`/`/` as registry entries under one
char/boundary/availability contract), and paste normalization
(`paste.ts` — text/html clipboards sanitize to honest plain text before they
can touch the editable); **(4) the React shell** — rows, cross-row focus
hand-off, popups, and kit-only chrome. The characterization record lives in
`apps/web/test/editor-kernel-roundtrip.test.ts` (golden token round trips),
`editor-gestures-golden.test.tsx` (gesture → op batch → replayed tree through
the real write path), `editor-intents.test.ts` (the planner contract,
including inverse replay restoring the before-state), and
`apps/web/test/browser/` (a real-browser matrix — esbuild-bundled fixture
driven by playwright over route interception, no dev server — covering caret
boundaries, IME composition/cancel, paste, blur flush, and remote refresh on
Chromium and Firefox).

**The transient filter layer (2026-10-07; the panel is the v1 block builder
2026-10-08)** rides the section data contract:
`useSectionData` accepts a `SectionRowFilter` (`{ group, nodeOf }` — components/
filterQuery.ts) and applies the composed query-AST group to the resolved rows
post-resolution, pre-windowing — windowing sees the filtered set, the lazy
cache is untouched (a query change re-derives, never re-queries), and the
eager count stays unfiltered ("0 of N", the section never vanishes). The
bar's state is a `FilterQuery` — the quick-search text plus a DRAFT query-AST
root group the structured panel's `FilterBlockBuilder` edits (the v1
query-builder block UI ported over the AST: condition rows, nested Match
ALL/ANY groups, NOT wrappers, per-row reorder, the add menu; v1's per-type
accent colors are gone — token-only CSS). The draft prunes into the
schema-valid composed root (`filterQueryToGroup` — half-typed rows drop, the
text unshifts as content-contains, null when nothing survives), and the ONE
evaluation implementation consumes it: `sectionViewResolve`'s
`createSectionViewMatcher` plans the group through `planSectionView` and
matches rows with the same `conditionMatches`/`groupMatches` the hosted-view
resolution uses — property conditions evaluate synchronously over the
effective-values read model (the one-evaluation ruling), so
only content-fts/linkedTo remain probe leaves; the builder deliberately does
not offer them (the transient layer must evaluate on every keystroke), and a
plan needing the probe channel keeps rows unfiltered and warns once. State is
component state, one instance per section view/tab, lost on reload. The bar
chrome (NodeCollectionToolbar.tsx) rides the hosted topbar's right cluster
(NodeCollectionTopBar — the classed-nodes
table and the linked-references / unlinked-mentions sections): every button
on the row sits right (the add-view + left the tablist for the cluster), the
quick search COLLAPSES to a ghost magnifier (the kit CollapsibleSearchField),
and the structured panel PORTALS into a boxless full-width slot the topbar
owns beneath the chrome row — a `flex-basis: 100%` flex item of the bar, so
the capped 46ch cluster never squeezes it (the views' own toolbars portal
into a ViewChromeSlot the cluster owns, see viewChrome.tsx; where a panel
renders IN PLACE instead the toolbar rides LAST in its cluster, so the
panel's line never moves the row's other controls).
The hub surfaces ride the same seam one level up (CollectionHub): the
toolbar lifts into the SurfaceTopBar's actions cluster FIRST, then the
view-chrome slot, then the header actions, the view switcher, and the "⋮
More actions" overflow of the secondary action tier — ONE owner's register
shared by every collection bar (viewChrome.tsx) — and the hub's FilterQuery
(component
state at the hub, `useQueryRun`-composed) narrows the items before
NodeCollection sees them — ranked quick text, then the structured group —
while the bar's count and the mode gate read the unfiltered set, and the
structured panel portals into a full-width seat beneath the bar
(PanelHostContext, the NodeCollectionTopBar precedent). The Cards hub's
buckets/review ride the filtered-set report (`onFilterChange`).
The live count moved OFF the panel: the ACTIVE hosted tab carries a total-count
badge beside its name (NodeCollection computes the open tab's displayed row
count post-refinement and hands it to NodeCollectionTabs;, replacing the "N of M nodes match" foot line).

**Flutter** (in-tree at `clients/flutter` — formerly the `notees-flutter` sibling repo). Lockstep client: strict payload validators + local appliers mirroring `packages/store` (same OR-Set gating, same LWW rules), releasing with CI-published `flutter-v*` tags. Any new op requires the same TS + Flutter lockstep. (The Python/GTK4 client formerly at `clients/gtk` was retired and removed from the tree.)

**CLI** (in-tree at `clients/cli` — merged 2026-11-17, formerly the standalone
`notees-cli` repo split from `apps/cli` 2026-10-05; a root pnpm workspace
project consuming this repo's packages directly — the `vendor/notees`
submodule is retired).
**Local-first since the plan-07 rewrite (shipped):** the CLI syncs a
workspace through the `@notees/sync` engine into a per-workspace derived
SQLite store (better-sqlite3 backend), serves every content read from that
store, and pushes writes as protocol-v4 sealed envelopes through the engine's
outbox — the retired content-API debt this paragraph once tracked is gone,
and CLI releases no longer pin a server generation. The server's content
reads refuse unconditionally (404 for every workspace); the CLI reads its
local derived store exclusively. Commander-based (`src/cli.ts`,
exported `run()` for tests). Commands:
`object get|create|update|delete|restore|list|children|upsert|search` (`create --batch`
takes a JSON array of bodies on stdin and creates them with per-parent ordering
preserved; `upsert` is find-or-create by exact title in `--class`/`--parent` scopes;
`list` filters `--parent <id>` and `--trashed` — the trash listing; `restore <id>…`
rides the `object.restore` op, whole-tree), `object property set|delete <id> <schema
uuid|name> <value> [--idx N]` (typed values — JSON-parsed when possible), `class
list|assign|unassign|remap|empty|delete-members` (class arg: uuid or title; `remap`/
`delete-members` are preview-first with `--yes`/`--dry-run`, `empty` unassigns without
confirmation),
`backlinks <id>`,
`export markdown --ids … | --linked-to <id> | --class <id|title> [--depth N|fixpoint] [--output-dir | --stdout]`
(bundle engine in `src/markdown-export.ts` — children fetched position-aware via
`GET /objects/:id/children`), `export bibtex`, `import bibtex|csl-json|zotero-rdf <file>`
(citekey upsert with title adoption, Notees-wins fills, re-run idempotent; the
bibliographic imports never create person nodes and never write Linked authors —
creators ride the text Authors/Editors properties), `import logseq-db <file.sqlite>`
(the uuid-preserving drift reconcile, dry-run default), `asset add|attach|list|get`
(`add` takes files and/or directories, recursively; `attach` links an existing asset,
idempotent), `ops [opType]` (the op
catalog behind the shell's `submitOp`), `sync status`, `doctor`, `auth login|logout|status`
(stored per-profile CLI API keys), and `shell` (scripted Node REPL over the object API;
piped stdin runs as a script). Global flags: `--json` (stable machine
output), `--server`/`--key` (env `NOTEES_SERVER` / `NOTEES_API_KEY` as fallbacks),
`--profile`; destructive commands require `--yes` (otherwise a blast-radius preview and
exit 2 — never an interactive prompt under `--json` or non-tty). Exit codes: 0 ok,
1 domain, 2 usage, 3 auth, 4 conflict, 5 network (`src/exit-codes.ts`). Local state at
`$XDG_DATA_HOME/notees/state.json` (default `~/.local/share/notees/state.json`, overridable
via `NOTEES_STATE_FILE`) holds per-server workspace cursors, credentials, and cached
master keys; the per-profile defaults (the config half) live in
`$XDG_CONFIG_HOME/notees/config.json` (`NOTEES_CONFIG_FILE`); writes are atomic
(tmp + rename); a legacy `~/.notees/` home migrates itself on first use.

## 10. File map

| Path | Responsibility | Key entry points |
|---|---|---|
| `packages/protocol` | Wire format: HLC, v4 sealed envelope, op registry, content grammar, X25519 key wraps and key epochs, subtree capability helpers; canonical fixtures | `src/index.ts` (`hlc`, `envelope`, `op-types`, `content-mark`, `crypto`); specs `SCHEMA.md`, `WIRE.md`; `fixtures/`; gate `test/protocol.test.ts` |
| `packages/domain` | System seeds (fixed UUIDs), node helpers; the source-library family grouped as the `src/sources/` internal module (citekey + derive + migration, source-class-bindings, source-display, source-duplicates, source-fill, source-input — the extraction seam against the domain's public surface; a standalone package is the next step only once the seam proves independent ownership) | `src/index.ts` (`seeds.ts`, `node.ts` — `deriveDisplayName`, `plainTextExcerpt`, `text-crdt.ts` RGA), `src/sources/index.ts` |
| `packages/store` | Derived store: schema, appliers (one module per op family behind the central dispatcher in `src/appliers/index.ts` — the dispatcher owns the contract: transaction boundary, log-order delivery, LWW/OR-Set/RGA conflict semantics, projection consistency in-transaction, error translation at the dispatch seam, subtree-scope for every op), edge index, stats, search, merge planner, adapter interface + all three adapters | `src/index.ts`; `src/schema.ts` (DDL + `migrate`), `src/appliers/` (`shared.ts` helpers + LWW/validation, `object.ts`, `class.ts`, `property-schema.ts`, `property.ts`, `asset.ts`, `collection.ts`, `workspace.ts`, `external-ref.ts`, `card.ts`, `index.ts` dispatch), `src/edges.ts`, `src/merge.ts` (`planMerge` — the node-merge planner, SCHEMA.md "Node merge"), `src/db.ts`, `src/store.ts`, `src/adapters/better-sqlite3.ts`, `src/adapters/sqljs.ts` (export `@notees/store/sqljs`), `src/adapters/sqlitewasm.ts` (export `@notees/store/sqlitewasm`) |
| `packages/sync` | SyncEngine, outbox, conflicts, watermark persistence, transports, shared-space bootstrap + durable mirror runner + the pure mirror conversion planner (`shared-space-mirror.ts` — single TS owner: state, plans, reference remap, error taxonomy) | `src/index.ts`; `src/sync-engine.ts`, `src/outbox.ts`, `src/conflicts.ts`, `src/meta.ts`, `src/transport.ts` (`HttpTransport`, `MemoryTransport`, `MemoryRelay`), `src/shared-space-mirror.ts`, `src/shared-space-bootstrap.ts`, `src/shared-space-runner.ts` |
| `packages/query` | QueryAST model + SQLite compiler over the derived store (live queries) + the v1→v2 AST read-path mapper (`map-query-ast-v1-v2.ts` — the device-migration half of the query-AST v2 convergence; owned here, NOT in protocol: the v2 AST itself is wire schema and stays canonical in `packages/protocol/src/query-ast.ts` because the content grammar's `query` token embeds it) | `src/index.ts` (`ast.ts` zod model, `compiler.ts` `compile(ast)`, `execute.ts` `runQuery`/`countQuery`/`matches`, `map-query-ast-v1-v2.ts` `mapQueryAstV1ToV2`/`isQueryAstV1`); 7 condition types; deferred set in README |
| `packages/export` | Export projections over the object graph: `ExportDocument` IR + serializers (markdown/html/docx/latex package-side — options bag with per-format gating, escaping, full-closure outline, whiteboard sidecars, id8 filename policy, `linkTarget`/`assetPath` hooks, LaTeX CSL bibliography; pdf renders client-side in the web app), format registry (`SerializedExport` union), bundles + manifest v2, BibTeX/CSL; plus the two view-shaped serializers beside the IR registry: `csv.ts` (RFC-4180 view export — the web table toolbar downloads the visible columns × current results) and `json-archive.ts` (the Tier-1 `notees-json-archive` v1 envelope; `notees export json` + the web modal's JSON card) | `src/index.ts`; `document.ts` (IR + context hooks), `markdown.ts`, `html.ts`, `docx.ts`, `latex.ts`, `options.ts`, `formats.ts`, `bundle.ts`, `bibtex.ts`, `csl.ts` — the public contract is per-format subpath exports (`@notees/export/csv`, `/xlsx`, `/markdown`, `/docx`, `/latex`, `/html`, `/bibtex`, `/csl`, `/json-archive`, `/vcard`, `/table-import`, `/options`, `/document`, `/bundle`, `/formats`, `/import/*`), not the barrel: consumers import the narrowest subpath so a future per-format package split changes import specifiers only. The `.` barrel still re-exports everything for external consumers |
| `apps/server` | Zero-knowledge Fastify relay + sealed assets + sharing/recipient/shared-space coordination | `src/server.ts` (entry), `src/app.ts` (assembly), `src/config.ts`, `src/context.ts` (`ingestBatch`/`submit`), `src/relay-storage.ts`, `src/routes-relay.ts`, `src/routes-objects.ts`, `src/assets.ts`, `src/routes-custody.ts`, `src/routes-shared-spaces.ts`, `src/shared-spaces.ts`, `src/share-envelope.ts`, `src/identity.ts`, `src/validate.ts`, `src/rate-limit.ts`, `src/bus.ts` |
| `apps/web` | Browser client: workspace data path + outliner UI + export delivery (modal, workspace zip, PDF renderer) + presentation mode + the session undo journal | `src/core/workspace-client/` (folder module), `src/core/undo-journal.ts` (the op-inverse journal + inversion matrix), `src/main.tsx`, `src/ui/{App,PageView,BlockRow,InlineTokens}.tsx`, `src/ui/presentation/` (deck builder + `DeckView` + session resume), `src/ui/export-pdf/` (client-side PDF — `@react-pdf/renderer`, code-split, vendored OFL Gentium), `src/shims/` (node built-ins stubbed for the browser bundle) |
| `packages/protocol/fixtures` | Canonical op fixtures — the blocking gate | JSON fixture corpus (byte-identical sha256-locked with `clients/flutter/test/fixtures/wire/`), validated by `packages/protocol/test` and replayed by the store suite |

## 11. Code vs design discrepancies

Flagged per the code-wins rule; the design docs are not wrong about intent, but the
code is narrower in these places:

1. ~~**`extends` is single-parent in code.**~~ RECONCILED 2026-09-26: `class.setExtends`
   takes `parentClassIds: string[]` (replace semantics, m2m); direct edges
   live in `class_extends`, `class_hierarchy` is the m2m transitive closure, and cycles
   (self-parent, multi-hop) fail loud. ~~Binding resolution (own → shortest extends-path →
   earliest HLC) remains owed work — it happens at read time in the bindings read model.~~
   **DONE 2026-10-03**: the diamond rule is implemented read-time in
   `effective.ts` (shortest-path walk over `class_extends`; own binding → shortest
   extends-path → earliest class-assignment HLC; `boundBy` names the supplying
   ancestor).
2. ~~**Backlinks are direct edges only.**~~ RECONCILED 2026-09-26:
   `Store.backlinksWithRollup(id)` rolls up at query time (the
   fan-out-vs-traversal choice resolved as traversal) with **source-side
   containment**: direct edges on the node plus outward links from inside its
   subtree (source ∈ subtree, resolved target outside it — a block inside
   France linking Paris references France; intra-subtree links excluded),
   plus the **node-alias family** (edges whose target is a live page alias of
   the node, `kind: "alias"` — riding the applier-materialized
   `edge.resolved_target_id` column since store schema v17, the carrier
   filter mirroring the SCHEMA.md page restriction), one row per
   (source, kind) annotated `kind: direct|alias|containment` + depth,
   direct/containment first, alias rows last. `backlinks(id)` and the
   `node_stats.backlink_count` badge stay RAW-DIRECT (an alias- or
   containment-heavy page's list can exceed its badge); `refset`
   filter inheritance is still owed. **Invalidation contract** (the badge is
   a stored number, the list is a live query — a persistent divergence means
   a stale count): every edge-affecting write rebuilds `node_stats` for the
   source and the gained/lost targets (`rebuildEdges`), and the permanent
   purge rebuilds the subtree's edge targets plus its ancestors
   (`permanentlyDeleteSubtree` — the 2026-10-21 fix; previously
   `object.delete {permanent: true}` / `trash.empty` left both
   `backlink_count` and the ancestors' `descendant_count` counting dead
   rows). The counts are a derived projection: a `rebuildNodeStats` pass
   converges them to the edge index.
3. ~~**FTS search misses page titles.**~~ RECONCILED 2026-09-26, SUPERSEDED
   2026-10-01 (title-is-content): the indexed text is the content plaintext —
   the title lives in the content, so title search rides the same index
   (`search.ts`); the name prefix is gone with the retired column.
4. ~~**`contentAst`, not `contentDeltaB64`, is the live carrier.**~~ RECONCILED
   2026-12-15: `object.text.merge` ships the per-node RGA sequence CRDT over
   `contentAst` atoms (`packages/domain/src/text-crdt.ts`, store v41 `node_text_crdt`,
   TS + Flutter lockstep); no `contentDeltaB64` / Yjs carrier exists on the wire.
5. **`class_list` read model.** SCHEMA.md describes the class listing as a derived
   `class_list` read model; the code lists classes from the `class` registry table joined with
   `class_member_set` (`routes-objects.ts`), with the node row as structural authority.
6. **Outbox durability.** The designed local-first flow assumes a durable client op log
   re-feeding the outbox; the outbox is in-memory and the browser store rides the OPFS
   file (sqlite-wasm VFS or whole-file sql.js export), so recovery after a full page
   reload is a server re-sync.
7. ~~**Editor / sequence CRDT.**~~ RECONCILED: the Logseq-style outliner ships in
   `apps/web` (bullets, indent/outdent, marks, capture gestures, drag reorder over
   fractional string positions); concurrent inline text editing converges via
   `object.text.merge` (RGA) with ephemeral WS caret presence, while structural
   gestures and block reorder stay LWW / fractional-position by design.
8. **Property write path is schema-blind** (2026-10-02). The `property.set`
   applier never consults `property_schema` — no type/shape/cardinality/
   `targetClassFilter`/`datePrecision`/target-existence validation; all value
   conventions are UI-enforced only.
9. **Multi-value properties are positional idx slots, not elements** (2026-10-02).
   LWW per (node, schema, idx) + per-slot tombstones; `unset` leaves permanent
   gaps (no reindex, readers don't assume density); the designed element-identity
   / OR-Set semantics (SCHEMA.md owed item "m2m tombstones") are not reached.
10. **Broken-target property values** (2026-10-02). No referential rule: values
    referencing a deleted node survive, and the source's next `rebuildEdges`
    re-derives the edge (no target-existence check) — backlinks to nonexistent
    nodes resurrect.
11. **Text-carrier convention is client-side only** (2026-10-02). Unset orphans
    the carrier back into the body (spec says trash, SCHEMA.md:134); `text` values
    coexist in three shapes (`{"nodeId": …}` / plain string / bare uuid) depending
    on which editor wrote them.
12. **Spec↔wire arrears** (2026-10-02). `class_property.active` is specced
    (SCHEMA.md:122) but absent from wire+DDL; `scope` semantics are undefined in
    any design doc; `propertySchema.update` converges by relay apply-order, not
    per-field HLC (SCHEMA.md:19 follow-up).

Items 8–12 were surfaced by the 2026-10-02 property-layer audit; like items 1–7
they are code-narrower-than-design (or design-lagging-code), none touches sync
authority — the operation log, appliers, and convergence machinery implement the
designed model as specced.
13. ~~**`object.restore` is TS-reference-only**~~ RECONCILED 2026-10-03: the
    three-way lockstep shipped same day — `notees-gtk` v2.0.0-m4 and
    `notees-flutter` v2.0.0-m14 both implement `object.restore` with the
    four-semantics coverage (whole-tree, independent-trash exclusion,
    dangling-parent reparent, fail-loud on permanent delete). Flutter's
    cache-based store gained the `trash_root` table (app DB v21) as its
    trash-tracking home — before this its soft delete archived the subtree
    with no root-level record, so the independent-trash exclusion was
    unrepresentable there.
