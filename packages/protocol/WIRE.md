# Notees Protocol v2 — Wire Spec

Status: **v2.0-draft, 2026-09-26.** Companion to `SCHEMA.md` (payloads/content grammar — normative there) and the envelope/op schemas in `src/` (executable form).

Base path: `/api/relay/v2`. Auth: `X-API-Key` or `Authorization: Bearer` carrying the operator key, an account session token, or an API key — actor identity is derived from the authenticated principal only. Credentials NEVER ride a URL: browser WebSocket clients use the admission-ticket flow below. All request/response bodies are camelCase JSON; envelopes travel inside bodies as defined in `envelope.ts` (`seq` never appears inside an envelope — it rides on catch-up responses and WS frames).

**Envelope v4 — sealed metadata (the only wire mode).** Every envelope submitted over HTTP or WebSocket is a strict v4 wire stub (`wireEnvelopeSchema`):

```json
{
  "id": "<uuidv7>",
  "protocolVersion": 4,
  "workspaceId": "<uuid>",
  "keyEpoch": 0,
  "keyId": "<optional subtree capability key id>",
  "payload": { "$e": { "iv": "<b64u 12B>", "ct": "<b64u tag(16)‖ct>" } }
}
```

Only `id`, `protocolVersion`, `workspaceId`, `keyEpoch`, `keyId?`, and the `$e` slot stay clear. `actorId`, `deviceId`, `client?`, `hlc`, `timestamp`, `opType`, `affectedNodeIds`, and the op `payload` seal inside the inner record (`innerEnvelopeV4Schema`):

```json
{
  "actorId": "<uuid>",
  "deviceId": "<1..128 chars>",
  "client": "<optional client claim>",
  "hlc": { "physical": 0, "logical": 0 },
  "timestamp": "<RFC 3339>",
  "opType": "<op type>",
  "affectedNodeIds": ["<uuid>"],
  "payload": {},
  "pad": "<optional b64u random padding>"
}
```

- **AAD:** `envelopeAad(stub)` = `${id}.${workspaceId}.${keyEpoch ?? 0}.${keyId ?? ""}` (AES-256-GCM, 12-byte IV, 16-byte tag prepended to `ct`).
- **Size padding (optional per workspace):** when `paddingBucket > 0` (one of 256 / 1024 / 4096 / 16384 bytes), `padInnerEnvelope` appends a random `pad` field so the serialized inner JSON reaches `ceil((baseBytes + 10) / bucket) * bucket` bytes before sealing.
- **Key selection:** `keyEpoch` selects the workspace epoch key (`0` until rotated); `keyId` selects a subtree capability key for scoped writes and live links. Outgoing writes always seal under the keyring's `activeEpoch`.
- **Local vs wire:** inside a keyed client, `decryptEnvelope` reassembles the flat local `Envelope` (`envelopeSchema`, which rejects `$e`); the local store, conflict detector, and undo journal only ever see that opened shape. Plaintext envelopes, v3 envelopes, extra clear keys on the stub, and malformed inner records are rejected 422 on ingest and fail loud on pull/realtime.
- **Actor attribution:** because per-envelope `actorId` is sealed, a user principal may send `X-Actor-Id: <uuid>` on `/batch` or the WS upgrade to register its own device actor (`GET /api/actors`, first claim wins).

## 1. Endpoints

### `POST /batch`
Submit a batch of v4 sealed envelopes. Request `{"envelopes": [...]}` (≤ 1000; each `$e` payload ≤ 1 MB). Optional `X-Actor-Id: <uuid>` claims the caller's own device actor. Response 200 `{"savedCount": n, "savedIds": [...]}`; duplicate ids silently ignored (idempotent retry). Restricted members (`role: "member"`) must present a subtree capability `keyId` (unscoped writes are refused 403). Errors: 401, 403, 422 (validation), 429. A 429 carries `Retry-After` seconds until the fixed window resets (also exposed to browser CORS clients); keyed clients wait for that deadline and use 60 seconds when it is absent.

### `POST /catch-up`
Request `{"workspaceId": "...", "afterSeq": 0, "limit": 1000}` (limit clamped [1, 10000]). Response 200:
```
{"envelopes": [...], "nextAfterSeq": int|null, "hasMore": bool, "restoreEpoch": int, "totalRemaining": int}
```
Envelopes ascending by server-assigned `seq` (the only ordering authority; envelope HLCs are causality metadata, never ordering). `afterSeq` is an exclusive lower bound; the final page's `nextAfterSeq` covers the tail. `restoreEpoch` change ⇒ clients wipe local state and resync.

### `POST /legacy-catch-up`
Request `{"workspaceId": "...", "afterSeq": 0, "limit": 1000}` (limit clamped [1, 10000]). Members only. Response 200:
```
{"envelopes": [{"seq", "id", "workspaceId", "keyEpoch", "actorId", "deviceId", "client?", "hlc", "timestamp", "opType", "affectedNodeIds", "payload"}], "nextAfterSeq": int|null, "hasMore": bool, "totalRemaining": int}
```
Serves the pre-v4 envelopes archived by the relay v4 schema migration (`legacy_envelope_v3`) in ascending `seq` order. Sealed rows carry their original `{"$e": {iv, ct}}` payload under the legacy AAD `${id}.${workspaceId}` (no `keyEpoch`/`keyId` segment). When `GET /snapshot` reports `legacyEnvelopeCount > 0` and `legacyMaxSeq > cursorSeq`, any member client (existing or brand-new — no old-device-first ordering) pages `afterSeq` from its cursor up to `legacyMaxSeq`, opens each row locally under its epoch key (pre-E2EE plaintext rows pass through for re-sealing), applies it through the normal dedupe + applier path, persists the cursor per page, and then publishes a v4 checkpoint via `PUT /snapshot/data`. The vector `test-vectors/e2ee.json` `legacyEnvelopeV3` pins the legacy AAD open + wrong-id/wrong-workspace rejection across TS and Flutter.

### `GET /snapshot?workspaceId=…`
Latest snapshot metadata: `{"snapshotId", "hasSnapshot", "restoreEpoch", "upToSeq", "keyEpoch", "sealed", "storeSchemaVersion", "oldestSeq", "prunedEnvelopeCount", "legacyEnvelopeCount", "legacyMaxSeq", "latestSeq"}`. `storeSchemaVersion` (`int|null`, additive) is the opaque canonical checkpoint format version: `1` = a canonical `@notees/store` semantic image at `PRAGMA user_version = SCHEMA_VERSION` (currently 43) carrying only the 28 canonical semantic tables, `app_meta` restricted to `workspace:<id>:activeKeyEpoch`, and zero `local_op_log`/`sync_state`/FTS/`node_stats` bytes (`packages/protocol/conformance/snapshot/manifest-v1.json` is the cross-client manifest). `null` means a pre-canonical checkpoint — TS (`@notees/sync`) and Flutter clients **refuse `storeSchemaVersion != 1` (including `null`) before downloading the blob**, with local store, cursor, and outbox untouched. Members only. `upToSeq` is the server seq watermark the checkpoint covers; `keyEpoch` is the keyring epoch the blob was sealed under (default `0` when empty). `sealed` declares what the blob IS: `true` = a SEALED image (sealed client-side under the workspace epoch key — the only mode); `false` = no sealed checkpoint. The restore contract: a client decrypts and restores ONLY a `sealed: true` blob under its `keyEpoch` key, and **refuses `sealed: false` loud** when `hasSnapshot` is true (never restored, and never skipped into a from-scratch replay of a potentially pruned log). Sealed snapshots are checkpoints a keyed client published; the server never builds or inspects snapshot content. Client-side checkpoint contract: a producer publishes a checkpoint only when its image is a pure materialization of relay envelopes with `seq <= upToSeq` (contiguously verified apply, zero unacknowledged local outbox/`local_op_log` entries, zero remote quarantined/deferred envelopes) and carries a declared non-zero store schema version (`PRAGMA user_version`). Before restoring a newer checkpoint, a client preflights the decrypted SQLite image (header magic and supported non-zero schema version) and fails loud with local store, cursor, and outbox untouched on refusal — never an automatic catch-up fallback, because pre-v4 history may exist only in that checkpoint after `legacy_envelope_v3` rows are deleted. Explicit `rebuildFromServer()` (`ignoreSnapshot: true`) is the log-replay recovery path on complete logs and refuses on pruned logs. An epoch change validates and restores the new epoch's sealed checkpoint before wiping local state (or requires a complete new-epoch log when no checkpoint exists), and never wipes on an incomplete pruned epoch without a checkpoint.

`legacyEnvelopeCount` (`int`, default `0`) and `legacyMaxSeq` (`int`, default `0`) are additive optional fields reporting how many pre-v4 envelopes the boot migration archived and their highest server seq. Both are `0` on a fresh or fully re-checkpointed v4 relay. Because the boot migration preserves the server-wide `seq` high-water mark (`sqlite_sequence.envelope`), post-upgrade ingests continue above every pre-upgrade cursor and checkpoint.

`latestSeq` (`int`, default `0`) is the newest server-assigned envelope seq for the workspace. **Rewound-log guard:** if a client reads `latestSeq < cursorSeq` while `restoreEpoch` is unchanged, the relay's log was reset or restored from an older backup without bumping `restore_epoch`; the client MUST fail loud (`error` status, never a false `synced`) rather than silently pulling zero rows forever. Correspondingly, `RelayStorage` refuses to boot when any stored checkpoint's `up_to_seq` exceeds `MAX(sqlite_sequence.envelope, MAX(envelope.seq), MAX(legacy_envelope_v3.seq))`, naming the workspace and the `restore_epoch` remedy. When an epoch-bump resync wipes the local store, restores a kept sealed checkpoint, and then applies every surviving post-checkpoint envelope (legacy archive + v4 tail) with zero quarantined envelopes, the client marks the head verified and publishes a fresh v4 checkpoint so the legacy archive is retired instead of leaving every device pinned to the pre-migration checkpoint.

`oldestSeq` (`int|null`, the oldest surviving envelope seq for the workspace, `null` when its log is empty) and `prunedEnvelopeCount` (`int`, envelopes pruned from this workspace's log) are additive optional fields describing log completeness. Because `seq` is a server-wide `AUTOINCREMENT` shared by every workspace in `relay.db`, `oldestSeq > 1` alone does NOT mean a workspace was pruned — `prunedEnvelopeCount === 0` is authoritative when present (falling back to `oldestSeq <= 1` when only `oldestSeq` is served, and to unpruned when a legacy relay serves neither). **Pruned-log rebuild guard:** when `prunedEnvelopeCount > 0`, a replay from seq 0 (`ignoreSnapshot: true`) cannot rebuild pre-prune state, so a client MUST NOT wipe a valid restored sealed snapshot for a full-log rebuild (neither the automatic stale-snapshot self-heal nor a manual rebuild); it keeps the restored snapshot + tail replay and surfaces a non-destructive diagnostic (`onError`/console warning). A pending/crashed rebuild flag (`rebuildPending`) on a pruned log clears so the checkpoint restores instead of replaying only the post-prune tail.

### `GET /snapshot/data?workspaceId=…[&snapshotId=…]`
Snapshot bytes (`application/octet-stream`) — an opaque client-sealed image (`iv(12) ‖ tag(16) ‖ ct`), as `GET /snapshot` meta's `sealed: true` declares. Keyed clients decrypt, restore, then catch up from `upToSeq`. 404 when absent. An optional `snapshotId` query param PINS the fetch to that snapshot: the relay serves exactly that image or 404s (superseded by retention or an epoch bump — the caller retries from a fresh meta). Without the pin the latest image is served; the snapshot row only moves forward, so an unpinned fetch can be NEWER than the caller's meta, never older (idempotent replay covers the overlap). Content-Encoding negotiation (transfer only): when the request's `Accept-Encoding` advertises `gzip`, the blob crosses gzipped with `Content-Encoding: gzip` (SQLite images compress ~4–5×); identity otherwise — clients that parse the body themselves without advertising gzip are unaffected. Browser fetches advertise gzip automatically and decompress transparently, so no client change is needed on this direction.

### `PUT /snapshot/data?workspaceId=…&upToSeq=…[&keyEpoch=…][&storeSchemaVersion=…]`
Upload a client-produced sealed checkpoint covering server seq `upToSeq` under keyring epoch `keyEpoch` (default `0`). Optional `storeSchemaVersion` (positive integer, opaque to the relay) records the canonical format version on `snapshot.store_schema_version` (nullable column, added via idempotent guarded `ALTER TABLE`); omitting it stores `NULL`. `upToSeq` must not exceed the relay's `latestSeq` for the workspace (422 otherwise). Raw body bytes, ALWAYS a sealed image — the stored row carries `sealed: true` and `key_epoch = keyEpoch` by construction and the server never inspects the bytes. Saving a new checkpoint prunes older checkpoints for the workspace (rows + files), and — when `upToSeq >= legacyMaxSeq` — deletes the workspace's superseded `legacy_envelope_v3` archive rows so future devices bootstrap from the v4 checkpoint alone. A corrupt sealed image fails loudly at client restore; only a keyed client can mint an honest one. Body cap: **512 MiB route-local** — the app-global request cap is 128 MiB, and this route is the one deliberate exception. Over-cap answers `413 entity_too_large`; a client that sees it reports once and keeps syncing normally. A body carrying `Content-Encoding: gzip` is transparently decompressed before the store — the 512 MiB cap bounds the COMPRESSED size — and invalid gzip is rejected 400 with nothing stored. 201 returns `{snapshotId, workspaceId, upToSeq, keyEpoch, storeSchemaVersion}` (`storeSchemaVersion: int|null`).

`&mode=import` is RETIRED (422) and `POST /api/workspaces/:id/clone` is RETIRED (404): both installed or copied server-side derived images by construction, which a zero-knowledge server cannot honestly produce. Importing and duplicating ride keyed clients (the web client's Import modal / clone engine, the CLI's sealed import), which author sealed envelopes through `/batch`.

**Multipart uploads (large checkpoints).** When the sealed image is past the single-body comfort threshold (the reference client chunks above 48 MiB), the client uploads it in parts and commits:

### `PUT /snapshot/data/part?workspaceId=…&upload=…&index=N`
Stage one chunk of a multipart upload. `upload` is a client-generated uuid; `index` is zero-based and each index stages exactly once — a duplicate index is rejected 422. The part body is binary, ≤64 MiB, and rides the same transfer-only gzip Content-Encoding as the single PUT (decompressed before staging, so committed bytes reassemble exactly). Parts are staged under the server's data dir and wiped at boot (stale-part hygiene for torn uploads). 201 returns `{upload, index}`.

### `POST /snapshot/data/commit?workspaceId=…&upload=…&parts=N&upToSeq=…[&keyEpoch=…][&storeSchemaVersion=…]`
Concatenate the upload's parts 0..N-1 in order and store the result as the sealed checkpoint covering `upToSeq` under `keyEpoch` — the 201 body mirrors the single PUT (`upToSeq` ahead of `latestSeq` is 422). An unknown upload is 404; a `parts` count that does not match the staged indexes (missing or extra) is 422; a malformed body is 422 with the staged parts left in place. Successful commits delete the staged parts.

### `POST /compact` — RETIRED (404)
The server holds no derived workspace projection, so it cannot compact content. Keyed clients publish sealed checkpoints via `PUT /snapshot/data` (which prunes older snapshots under retention) and prune covered log envelopes via `POST /api/admin/prune`.

### Workspace keyring & account X25519 keypairs (user custody)

Each account holds an **X25519 key-distribution keypair**: the raw 32-byte public key is published so any workspace owner can seal epoch keys to a member without knowing their password; the raw 32-byte private seed is stored only wrapped under the account master key (`wrapWorkspaceKey`).

- **`GET /api/auth/me/keys`** → `{ publicKey, wrappedPrivateKey }` (b64u raw 32B public key; b64u `iv(12)‖tag(16)‖ct(32)` seed wrap). 404 when not yet installed.
- **`PUT /api/auth/me/keys`** `{ publicKey, wrappedPrivateKey }` → 204. First write wins (409 on a differing reinstall; identical reinstall is idempotent). Session required.
- **`GET /api/users/lookup?email=…`** → `{ id, email, displayName, keyPublic, self }` (session required; 404 unknown account).
- **`GET /api/workspaces/:id/keys`** (member-only; 404 non-member) → `{ activeEpoch, keys: [{ epoch, wrappedKey }] }` ascending by `epoch`. Each wrap is either a **60-byte** master-key wrap (`iv‖tag‖ct`) or a **92-byte** X25519 sealed wrap:
  `b64u(ephemeralPublic(32) ‖ iv(12) ‖ tag(16) ‖ ct(32))`, where `wrapKey = HKDF-SHA256(X25519(ephPriv, recipientPub), salt = ephPub ‖ recipientPub, info = "notees-sealed-key-v1", len = 32)` and `AES-256-GCM(wrapKey, iv, keyBytes32, aad = recipientPub)`. Known-answer vector: `test-vectors/e2ee.json` `sealedKeyWrap`.
- **`GET /api/workspaces/:id/members`** (member-only) → `{ activeEpoch, members: [{ userId, email, displayName, role, keyPublic, hasKey }] }`.
- **`POST /api/workspaces/:id/members`** (owner-only) `{ email, role: "owner"|"member", keys: [{ epoch, wrappedKey }] }` → 201. Requires the invitee to have an X25519 keypair (422 `keypair_required`) and a wrap for every epoch `0..activeEpoch` (422 otherwise).
- **`POST /api/workspaces/:id/keys/rotate`** (owner-only) `{ reason: "manual"|"member_removed"|"compromise", removeUserId?, keys: [{ userId, wrappedKey }] }` → `{ activeEpoch, removedUserId }`. Atomic: requires exact wrap coverage of every remaining member at `activeEpoch + 1` (422 with no partial state change otherwise); when `removeUserId` is set, deletes their membership + wraps and revokes their `node_grant`s in the same transaction.
- **`DELETE /api/workspaces/:id/members/:userId`** (owner-only) `{ keys: [{ userId, wrappedKey }] }` → `{ ok, activeEpoch, removedUserId }`. On a keyed workspace, fresh wraps for all remaining members are mandatory (422 without them) — **member removal IS remove + rotate**, so the ex-member can never open post-rotation content.
- **`GET /api/workspaces/:id/key`** (single-key compatibility read) returns the caller's highest-epoch wrap, falling back to the epoch-0 `workspace_key` row. `PUT /api/workspaces/:id/key` remains first-write-wins epoch-0 keying.

After rotating, the owner client authors the key-free marker op **`workspace.key.rotate { newEpoch, reason }`** sealed under the new epoch. Receiving clients fire `onKeyEpochRotate`, refetch `GET /workspaces/:id/keys`, and swap `engine.setCrypto(keyringCryptoProvider(...))`. To retire pre-rotation ciphertext completely, a keyed client syncs until the stored checkpoint's `keyEpoch` equals the new `activeEpoch` (snapshots never mix epochs), then runs `POST /api/admin/prune { workspaceId, retentionDays: 0 }` — old-epoch envelopes are physically deleted from `relay.db` and new devices restore the new-epoch checkpoint + tail.

### Subtree capability keys & live read-only E2EE share links

Scoped writes and live public links use a random 256-bit **subtree key** `S` bound to a root node `R`. Its clear routing id is `keyId = b64u(SHA-256(S))[0..32]`. The relay never holds `S`.

- **`GET /api/workspaces/:id/subtree-keys`** (member-only) → `{ keys: [{ keyId, rootNodeId, role: "read"|"edit", wrappedKey, canWrite }] }` — `wrappedKey` is the 92-byte X25519 sealed wrap of `S`.
- **`PUT /api/workspaces/:id/subtree-keys/:keyId`** (owner-only) `{ rootNodeId, wraps: [{ userId, wrappedKey, role, writeTokenHash? }] }` → `{ ok, keyId }`. `edit` wraps MUST carry `writeTokenHash = writeCapabilityHashOf(deriveSubtreeWriteToken(S))` (`deriveSubtreeWriteToken(S) = HMAC-SHA256(S, "notees-subtree-write-token-v1")`). Rebinding a live `keyId` to a different `rootNodeId` fails 422 — rotate to a fresh key instead.
- **`DELETE /api/workspaces/:id/subtree-keys/:keyId`** (owner-only) revokes the grant + wraps immediately.
- **Restricted writes:** a restricted member (`role: "member"`) may only push batches where every envelope carries the SAME `keyId` AND the request presents `X-Write-Capability: <b64u 32-byte token>` (HTTP `/batch`) or `writeCapability` (WS `batch` frame) matching `write_token_hash` for `(workspaceId, userId, keyId)` — else 403. Receiving keyed clients verify `workspace.capability.set { keyId, rootNodeId, role: "edit" }` is live (LWW by `(hlc, actor)`) and that every `affectedNodeIds` entry plus any `object.create`/`object.move` destination `parentId` lies inside `R`'s descendant closure (else `SubtreeScopeError`, never applied).
- **`POST /api/shares { nodeId, mode: "snapshot" | "live", keyId?, expiresAt? }`:** `live` requires an active subtree grant bound to `nodeId`. The publisher seals `{ v: 1, rootNodeId, html, nodes }` under `S` (`iv(12)‖tag(16)‖ct`) and attaches it via `PUT /api/shares/:token/artifact { ciphertext, upToSeq? }`, and places `S` in the link `#fragment` (`/s/<token>#<b64u S>`).
- **`POST /api/shares/:token/catch-up { afterSeq?, limit? }`** (UNAUTHENTICATED, uniform 404 on unknown/revoked/expired/non-live) → `{ envelopes, nextAfterSeq, hasMore, totalRemaining, latestSeq }` containing ONLY envelopes whose clear `key_id` equals the share's `keyId`.
- **`GET /api/shares/:token/events`** (UNAUTHENTICATED SSE) → `text/event-stream` `ops` frames filtered to the share's `keyId`; revocation or expiry closes the stream on the next frame or 15 s heartbeat.

### `GET /stats?workspaceId=…`
`{"envelopeCount", "snapshotCount", "compactedOperationCount", "oldestSeq", "latestSeq", "prunedEnvelopeCount", "restoreEpoch", "latestSnapshotSeq", "latestSnapshotKeyEpoch", "storeSchemaVersion"}`.
Pure seq-based relay metadata — HLC watermarks (`maxHlc`, `latestSnapshotHlc`) moved inside `$e` and retired from relay storage, and the `projection*` fields retired with the server derived projection. Content readiness and search indexing live exclusively on keyed clients.

### `POST /tickets`
Mint a WebSocket admission ticket (below). Request `{"workspaceId": "..."}`; response 200 `{"ticket": "ntk_...", "expiresAt": epoch-ms}`. Authenticated with the normal credential headers; scoped API keys are refused (403 `scope_denied`) as on the rest of the relay surface.

## 2. WebSocket — `/ws/{workspaceId}`

Auth at the upgrade: `Authorization: Bearer` (native clients set headers normally) or `?ticket=ntk_…` with a ticket minted at `POST /tickets` (browsers cannot set upgrade headers). Tickets are single-use, 60 s valid, and bound to the workspace they were minted for — consuming one dies it, and an unknown/expired/wrong-workspace ticket refuses the upgrade with the 401 JSON envelope. Clients mint a FRESH ticket per connect (including backoff reconnects); the bearer credential itself never appears in a URL, so logs along the path record at most a seconds-lived admission token. The `?token=` credential fallback is retired. Framing version `wsProtocolVersion = 2`, independent of the envelope `protocolVersion`.

- Server → client on connect: `{"type": "hello", "wsProtocolVersion": 2, "restoreEpoch": int, "latestSeq": int}`.
- Client → server: `{"type": "batch", "envelopes": [...]}` (same path and limits as HTTP `/batch`).
- Server → client per committed batch: `{"type": "ops", "wsProtocolVersion": 2, "envelopes": [...], "seqs": {"<envelopeId>": int}}` — `seqs` maps envelope id → server seq so clients can advance their cursor from the live stream alone.
- Server → client: `{"type": "ack", "savedIds": [...]}` · `{"type": "error", "message": "..."}`.
- **Ephemeral presence (never persisted):**
  - Client → server: `{"type": "presence", "nodeId": "<uuid>|null", "anchor": int|null, "head": int|null, "typing"?: bool, "deviceId"?: string}` (strict `presenceClientFrameSchema`; `anchor`/`head` are UTF-16 prose offsets `0..10_000_000`, `null` clears the caret on blur/dialog open). Requires workspace membership, re-checked per frame.
  - Server → other room sockets (never echoed to the sender): `{"type": "presence", "workspaceId", "actorId", "userId": "<uuid>|null", "displayName": string|null, "deviceId", "nodeId", "anchor", "head", "typing"?, "left"?: bool, "at": epoch-ms}` (`remotePresenceSchema`). `actorId` (the principal's actor id), `userId`, and `displayName` are **stamped by the server from the authenticated socket principal** and `deviceId` defaults to `"unknown"` when omitted — client-supplied identity fields fail strict validation. When a socket that published presence closes, the server broadcasts `{ ...lastFrame, "nodeId": null, "anchor": null, "head": null, "left": true }` to the remaining room sockets.
  - Presence frames live **only in server memory** (`src/bus.ts`): they are never written to `relay.db`, the operation log, snapshots, or `/api/shares/:token/events` SSE streams, and `SyncEngine.sendPresence` never queues them while offline.
- Unknown frame types are ignored; a `hello`/`ops` with a newer framing version fails loud (clients must not silently apply newer framing).

The socket is an acceleration path only: a dropped socket is indistinguishable from a delayed one — the seq cursor remains the authoritative recovery mechanism (buffer `ops` while catch-up runs; id-dedupe makes overlap harmless).

## 3. Errors, limits, versioning

- Error envelope (all endpoints): `{"error": {"code": string, "message": string, "status": int}}` — stable machine codes (`unauthenticated`, `forbidden`, `validation_failed`, `not_found`, `rate_limited`, `conflict`, `idempotency_replay`).
- Limits: batch ≤ 1000 envelopes / 1 MB per payload; catch-up page ≤ 10000; global fallback 10 000 req/min per IP; per-endpoint buckets documented at implementation.
- `PROTOCOL_VERSION = 4` (envelope schema; v4 accepts only 4 — sealed metadata) and `WS_PROTOCOL_VERSION = 2` (framing) are versioned independently. Additive changes (optional fields, new op types) do not bump either; breaking changes bump the workspace + fixtures together. Envelopes without `protocolVersion` are rejected; receivers fail loud on a newer version. **No backward compatibility:** v3 envelopes and retired payload keys are rejected outright, never replayed or bridged. A `relay.db` still carrying the v3 `envelope`/`snapshot`/`compaction_segment` columns is upgraded automatically at server boot (`NOTEES_RELAY_AUTO_MIGRATE=true` default; backs up to `<data-dir>/pre-v4-backup-<ts>/` first): coordination tables, wrapped keys, `restore_epoch`, valid sealed checkpoints, and the `seq` high-water mark are preserved, and pre-v4 envelopes move to `legacy_envelope_v3` until a member client re-checkpoints them under v4. Never delete `relay.db` on a host with live accounts or keys.
- **Envelope v4 (sealed metadata + keyring epochs):** `actorId`, `deviceId`, `client`, `hlc`, `timestamp`, `opType`, and `affectedNodeIds` move inside `$e` (`innerEnvelopeV4Schema`); the clear stub keeps `{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?, payload: { $e } }`. AAD binds `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ""}`; optional bucket padding (`pad`); checkpoints and `/stats` watermark by server `seq` + `keyEpoch`; `X-Actor-Id` carries self-attributed device claims. Canonical fixtures: `envelope-encrypted.json`, `workspace-key-rotate.json`; known-answer vectors: `test-vectors/e2ee.json` (`envelopeV4`, `subtreeKeys`, `sealedKeyWrap`).
- **2026-10-07 additive batch (the wire node fields):** `object.update` gains the optional nullable `coverAssetId` / `bannerAssetId` / `aliasedNodeId` (SCHEMA.md "Node structure"). No version bump, but the payload is strict — pre-batch clients reject envelopes carrying the new keys. Canonical fixture: `object-wire-fields.json`.
- **2026-10-07 second batch (the class-class retirement + the asset type):** (1) `class.create` on an EXISTING node id is now the conversion capability — the applier flips `is_class`, cuts a parented node to a root, and the registry adopts the node's title; no payload keys change. (2) `propertySchema.create`'s type enum gains `"asset"` — a strict-payload change (pre-batch clients reject the retype envelope). Canonical fixtures: `class-convert.json`, `property-asset-type.json`.
- **2026-10-16 additive batch (the per-block list style):** `object.create`/`object.update` gain the optional nullable `listStyle` (`"numbered" | "alpha" | "roman"`; absent/null = bullet — SCHEMA.md "Node structure"). No version bump; strict-payload additive, so the GTK/Flutter ports accept the key before the LOCKSTEP-PENDING marker clears (no log migration — pre-existing nodes default to the bullet). The marker number is render-time derivation, never stored. Canonical fixture: `object-list-style.json`.
- **2026-11-08 additive batch (the binding row's node-row preview flag):** `class.property.set` gains the optional `showInNodeRows` boolean (absent = false — the binding's property value renders in the node's row, not only in the properties panel — SCHEMA.md "Class properties"). No version bump; strict-payload additive, so the GTK/Flutter ports accept the key before the LOCKSTEP-PENDING marker clears (no log migration — old binding rows default to no preview, store v37's column converges by default). Patch semantics identical to `active`/`pinned` (omitted keeps the stored flag; row LWW by envelope HLC). Canonical fixture: `class-property-node-rows.json`.
- **2026-12-15 additive batch (concurrent rich text):** new op `object.text.merge { objectId, lamport, edits }` (RGA sequence CRDT over code points + atomic rich tokens) and optional `object.update.textSplice { prefixAnchors, delete, after, atoms, suffixAnchors }` (author-observed RGA splice commuting whole-content updates with concurrent merges), plus ephemeral WS `presence` frames (§2). No version bump; sealed inside `$e`. Canonical fixture: `object-text-merge.json`.
- **2026-12-21 semantic link/verb marks + RGA `mark` edit:** `text` run `marks` accept parameterized `{ "type": "link", "href" }` and `{ "type": "verb", verb, metadata? }` objects alongside the five boolean strings; `object.text.merge` `edits` gain `{ "type": "mark", targets, ops }` (per-key LWW registers resolved by `(envelope.hlc, envelope.id)` on existing character atoms — never re-minting characters). The legacy `typed_link` token is retired from `contentTokenSchema`/`inlineTokenSchema` (strict content schemas reject it; op-payload `contentAst` stays loose for historical log replay and converges via the keyed migration). Fixtures: `rich-text-marks.json` and `object-text-mark-merge.json`.

## 4. Trust model

Workspace membership and grant rows are the authorization boundary. Under v4 the relay sees only `{ workspaceId, id, keyEpoch, keyId?, seq, received_at, byte_size }` — it cannot read authorship, timestamps, op types, affected node ids, or content. Restricted members (`role: "member"`) cannot write unscoped envelopes: they must seal under a subtree capability key (`keyId`) backed by an unexpired, unrevoked write capability, and receiving keyed clients verify that every opened `affectedNodeIds` entry lies inside that key's subtree. Semi-trusted server: every workspace is E2EE — the operator can never read contents or per-op metadata, only workspace routing ids, key epochs/ids, sizes, and timing; the server has no derived workspace database and no content routes.
