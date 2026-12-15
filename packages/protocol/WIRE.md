# Notees Protocol v2 — Wire Spec

Status: **v2.0-draft, 2026-09-26.** Companion to `SCHEMA.md` (payloads/content grammar — normative there) and the envelope/op schemas in `src/` (executable form).

Base path: `/api/relay/v2`. Auth: `X-API-Key` or `Authorization: Bearer` carrying the operator key, an account session token, or an API key — actor identity is derived from the authenticated principal only. Credentials NEVER ride a URL: the `?token=` query fallback was retired 2026-10-22 (a bearer token in a URL lands in every log along the path); browser WebSocket clients use the admission-ticket flow below. All request/response bodies are camelCase JSON; envelopes travel inside bodies as defined in `envelope.ts` (`seq` never appears inside an envelope — it rides on catch-up responses and WS frames). **E2EE is the only wire mode:** every envelope submitted over HTTP or WebSocket MUST carry a sealed `{"$e": {iv, ct}}` payload (`wireEnvelopeSchema`); plaintext payload objects are rejected 422 on ingest, and clients refuse plaintext envelopes on pull/realtime loud. Decrypted payloads exist only inside keyed clients (and the local store appliers).

## 1. Endpoints

### `POST /batch`
Submit a batch of envelopes. Request `{"envelopes": [...]}` (≤ 1000; each payload ≤ 1 MB). Response 200 `{"savedCount": n, "savedIds": [...]}`; duplicate ids silently ignored (idempotent retry). Keyed workspaces (recipient/legacy custody, a sealed checkpoint, or sealed `$e` history) reject any plaintext envelope in a fresh batch with 409 `e2ee_required`; sealed writes must use the current key epoch (409 `conflict` on mismatch). Readers receive 403 on writes. Errors: 401, 403, 409, 422 (validation), 429. WebSocket batches follow the same rules.

### `POST /catch-up`
Request `{"workspaceId": "...", "afterSeq": 0, "limit": 1000}` (limit clamped [1, 10000]). Response 200:
```
{"envelopes": [...], "nextAfterSeq": int|null, "hasMore": bool, "restoreEpoch": int, "totalRemaining": int}
```
Envelopes ascending by server-assigned `seq` (the only ordering authority; envelope HLCs are causality metadata, never ordering). `afterSeq` is an exclusive lower bound; the final page's `nextAfterSeq` covers the tail. `restoreEpoch` change ⇒ clients wipe local state and resync.

### `GET /snapshot?workspaceId=…`
Latest snapshot metadata: `{"snapshotId", "hlc": {physical, logical}, "hasSnapshot", "restoreEpoch", "upToSeq", "sealed", "keyEpoch", "oldestSeq", "prunedEnvelopeCount"}`. Members only. `sealed` declares what the blob IS: `true` = a SEALED image (sealed client-side under the workspace key — the only mode); `false` = an unsealed blob. The restore contract: a client decrypts and restores ONLY a `sealed: true` blob under its workspace key, and **refuses `sealed: false` loud** (an error surfaced through `onError`/the sync phase — never restored, and never skipped into a from-scratch replay of a potentially pruned log). Sealed snapshots are checkpoints a keyed client published; the server never builds or inspects snapshot content.

`oldestSeq` (`int|null`, the oldest surviving envelope seq for the workspace, `null` when its log is empty) and `prunedEnvelopeCount` (`int`, envelopes pruned from this workspace's log) are additive optional fields describing log completeness. Because `seq` is a server-wide `AUTOINCREMENT` shared by every workspace in `relay.db`, `oldestSeq > 1` alone does NOT mean a workspace was pruned — `prunedEnvelopeCount === 0` is authoritative when present (falling back to `oldestSeq <= 1` when only `oldestSeq` is served, and to unpruned when a legacy relay serves neither). **Pruned-log rebuild guard:** when `prunedEnvelopeCount > 0`, a replay from seq 0 (`ignoreSnapshot: true`) cannot rebuild pre-prune state, so a client MUST NOT wipe a valid restored sealed snapshot for a full-log rebuild (neither the automatic stale-snapshot self-heal nor a manual rebuild); it keeps the restored snapshot + tail replay and surfaces a non-destructive diagnostic (`onError`/console warning). A pending/crashed rebuild flag (`rebuildPending`) on a pruned log clears so the checkpoint restores instead of replaying only the post-prune tail.

### `GET /snapshot/data?workspaceId=…[&snapshotId=…]`
Snapshot bytes (`application/octet-stream`) — an opaque client-sealed image (`iv(12) ‖ tag(16) ‖ ct`), as `GET /snapshot` meta's `sealed: true` declares. Keyed clients decrypt, restore, then catch up from `upToSeq`. 404 when absent. An optional `snapshotId` query param PINS the fetch to that snapshot: the relay serves exactly that image or 404s (superseded by retention or an epoch bump — the caller retries from a fresh meta). Without the pin the latest image is served; the snapshot row only moves forward, so an unpinned fetch can be NEWER than the caller's meta, never older (idempotent replay covers the overlap). Content-Encoding negotiation (transfer only): when the request's `Accept-Encoding` advertises `gzip`, the blob crosses gzipped with `Content-Encoding: gzip` (SQLite images compress ~4–5×); identity otherwise — clients that parse the body themselves without advertising gzip are unaffected. Browser fetches advertise gzip automatically and decompress transparently, so no client change is needed on this direction.

### `PUT /snapshot/data?workspaceId=…&physical=…&logical=…&upToSeq=…[&keyEpoch=…]`
Upload a client-produced snapshot with workspace write access. `upToSeq` is the required producer-declared log-coverage watermark; later operations remain outside the checkpoint and require catch-up. Under the workspace write lock the relay rejects `upToSeq` above the current log tip with 422 `validation_failed`. A checkpoint whose watermark is lower than the current snapshot's is rejected with 409 `conflict` and cannot displace the newer image; the relay does not inspect sealed bytes to prove coverage. `keyEpoch`, when declared, must match both the self-describing snapshot header and the workspace's current epoch (legacy absence/header means epoch 0).

Raw body bytes are ALWAYS a sealed image — a keyed client's opaque blob is the only shape (the `sealed` query param retired with the plaintext upload: the stored row carries `sealed: true` by construction and the server never inspects the bytes). A corrupt sealed image fails loudly at client restore; only a keyed client can mint an honest one. Body cap: **512 MiB route-local** — the app-global request cap is 128 MiB, and this route is the one deliberate exception (an authenticated, workspace-scoped full projection is the largest body the API carries). Over-cap answers `413 entity_too_large` (the error envelope); a client that sees it reports once and keeps syncing normally (the existing server-side checkpoint covers restore) — it MUST NOT treat the refusal as sync failure. Content-Encoding negotiation (transfer only): a body carrying `Content-Encoding: gzip` is transparently decompressed before the store — the 512 MiB cap and every downstream check bound the COMPRESSED size — and invalid gzip is rejected 400 with nothing stored. The reference client (`packages/sync` HttpTransport) gzips via the built-in `CompressionStream` when available, identity otherwise. The 201 response carries `snapshotId`, `workspaceId`, `upToHlc`, `upToSeq`, and `keyEpoch`.

`&mode=import` is RETIRED (422) and `POST /api/workspaces/:id/clone` is RETIRED (404): both installed or copied server-side derived images by construction, which a zero-knowledge server cannot honestly produce. Importing and duplicating ride keyed clients (the web client's Import modal / clone engine, the CLI's sealed import), which author sealed envelopes through `/batch`.

**Multipart uploads (large checkpoints).** When the sealed image is past the single-body comfort threshold (the reference client chunks above 48 MiB), the client uploads it in parts and commits. Every part and the commit carry the same required producer-covered `upToSeq`. The first part binds the upload id to its workspace, authenticated principal, and watermark; later parts and the commit must repeat that exact binding.

### `PUT /snapshot/data/part?workspaceId=…&upload=…&index=N&upToSeq=…`
Stage one chunk of a multipart upload. `upload` is a client-generated uuid; `index` is zero-based and each index stages exactly once — a duplicate index is rejected 422. A workspace, principal, or watermark mismatch with the first part is 403 `forbidden`. The part body is binary, ≤64 MiB, and rides the same transfer-only gzip Content-Encoding as the single PUT (decompressed before staging, so committed bytes reassemble exactly). Parts and their bindings are staged under the server's data dir and wiped at boot (stale-part hygiene for torn uploads). 201 returns `{upload, index}`.

### `POST /snapshot/data/commit?workspaceId=…&upload=…&parts=N&physical=…&logical=…&upToSeq=…[&keyEpoch=…]`
Concatenate the upload's parts 0..N-1 in order and store the result as the checkpoint at the bound watermark — always sealed by construction — and the 201 body mirrors the single PUT. An unknown upload is 404. A workspace or principal mismatch with the first part is 403 `forbidden`; a commit watermark mismatch is 422 `validation_failed`. A `parts` count that does not match the staged indexes (missing or extra) is 422; a malformed body is 422 with the staged parts left in place. The commit rechecks the watermark against the current log tip and the current snapshot under the write lock (422 above the tip; 409 when older than the current checkpoint). Successful commits delete the staged parts.

### `POST /compact` — RETIRED (404)
The server holds no derived workspace projection, so it cannot compact content. Keyed clients publish sealed checkpoints via `PUT /snapshot/data` (which prunes older snapshots under retention) and prune covered log envelopes via `POST /api/admin/prune`.

### `GET /stats?workspaceId=…`
`{"envelopeCount", "snapshotCount", "compactedOperationCount", "oldestSeq", "prunedEnvelopeCount", "maxHlc", "restoreEpoch", "latestSnapshotHlc"}`.
Pure relay metadata — the `projection*` readiness/rebuild fields retired with the server derived projection. Content readiness and search indexing live exclusively on keyed clients.

### `POST /tickets`
Mint a WebSocket admission ticket (below). Request `{"workspaceId": "..."}`; response 200 `{"ticket": "ntk_...", "expiresAt": epoch-ms}`. Authenticated with the normal credential headers; scoped API keys are refused (403 `scope_denied`) as on the rest of the relay surface.

## 2. WebSocket — `/ws/{workspaceId}`

Auth at the upgrade: `Authorization: Bearer` (native clients set headers normally) or `?ticket=ntk_…` with a ticket minted at `POST /tickets` (browsers cannot set upgrade headers). Tickets are single-use, 60 s valid, and bound to the workspace they were minted for — consuming one dies it, and an unknown/expired/wrong-workspace ticket refuses the upgrade with the 401 JSON envelope. Clients mint a FRESH ticket per connect (including backoff reconnects); the bearer credential itself never appears in a URL, so logs along the path record at most a seconds-lived admission token. The `?token=` credential fallback is retired. Framing version `wsProtocolVersion = 2`, independent of the envelope `protocolVersion`.

- Server → client on connect: `{"type": "hello", "wsProtocolVersion": 2, "restoreEpoch": int, "latestSeq": int, "keyEpoch": int}`.
- Client → server: `{"type": "batch", "envelopes": [...]}` (same path and limits as HTTP `/batch`).
- Server → client per committed batch: `{"type": "ops", "wsProtocolVersion": 2, "envelopes": [...], "seqs": {"<envelopeId>": int}}` — `seqs` maps envelope id → server seq so clients can advance their cursor from the live stream alone.
- Server → client: `{"type": "ack", "savedIds": [...]}` · `{"type": "error", "message": "..."}`.
- Unknown frame types are ignored; a `hello`/`ops` with a newer framing version fails loud (clients must not silently apply newer framing).

The socket is an acceleration path only: a dropped socket is indistinguishable from a delayed one — the seq cursor remains the authoritative recovery mechanism (buffer `ops` while catch-up runs; id-dedupe makes overlap harmless).

## 3. Errors, limits, versioning

- Error envelope (all endpoints): `{"error": {"code": string, "message": string, "status": int}}` — stable machine codes (`unauthenticated`, `forbidden`, `validation_failed`, `not_found`, `rate_limited`, `conflict`, `e2ee_required`, `idempotency_replay`).
- Limits: batch ≤ 1000 envelopes / 1 MB per payload; catch-up page ≤ 10000; global fallback 10 000 req/min per IP; per-endpoint buckets documented at implementation.
- `PROTOCOL_VERSION = 3` (envelope schema; v3 accepts only 3 — Revision 11's render-state model) and `WS_PROTOCOL_VERSION = 2` (framing) are versioned independently. Additive changes (optional fields, new op types) do not bump either; breaking changes bump both repos + fixtures together. Envelopes without `protocolVersion` are rejected; receivers fail loud on a newer version. **No backward compatibility:** retired payload keys (e.g. v2's `nodeType`) are rejected outright, never replayed or bridged. Pre-E2EE plaintext history and the one-time `scripts/migrate-*.mts` plaintext rewrites are retired with the E2EE-only cutover (the sole surviving script is the keyed `scripts/migrate-inbox-title-keyed.mts`).
- **2026-12-14 E2EE-only wire cutover (hard cutover, no envelope version bump):** `/batch` and WS `batch` require `$e` payloads (`wireEnvelopeSchema`); `/compact`, `POST /api/workspaces/:id/clone`, `PUT /snapshot/data?mode=import`, and all server content/property-schema/calendar/capture routes are retired (404); `/stats` drops the `projection*` fields; `PUT /api/assets` requires declared-encrypted multipart fields (`encrypted=1`, `mimeType`, `iv`) and no longer authors `asset.attach` (keyed clients author `asset.attach` through `/batch`); `/s/:token` serves client-sealed artifacts only; `NOTEES_SHARE_READS=legacy` and `GET /api/sharing/legacy-plaintext` are retired. No envelope/payload schema change, no fixture-corpus change.
- **2026-12-14 additive response metadata (log-pruning visibility):** `GET /snapshot` and `GET /stats` gain `oldestSeq` and `prunedEnvelopeCount`; `SnapshotMeta` treats both as optional so older relays and existing clients keep working. Strict clients with `extra="forbid"` response models (GTK `SnapshotMeta`/`RelayStats`) accept the optional keys in lockstep. No envelope/payload change, no fixture-corpus change.
- **2026-10-07 additive batch (the wire node fields):** `object.update` gains the optional nullable `coverAssetId` / `bannerAssetId` / `aliasedNodeId` (SCHEMA.md "Node structure"). No version bump, but the payload is strict — pre-batch clients reject envelopes carrying the new keys. Canonical fixture: `object-wire-fields.json`.
- **2026-10-07 second batch (the class-class retirement + the asset type):** (1) `class.create` on an EXISTING node id is now the conversion capability — the applier flips `is_class`, cuts a parented node to a root, and the registry adopts the node's title; no payload keys change. (2) `propertySchema.create`'s type enum gains `"asset"` — a strict-payload change (pre-batch clients reject the retype envelope). Canonical fixtures: `class-convert.json`, `property-asset-type.json`.
- **2026-10-16 additive batch (the per-block list style):** `object.create`/`object.update` gain the optional nullable `listStyle` (`"numbered" | "alpha" | "roman"`; absent/null = bullet — SCHEMA.md "Node structure"). No version bump; strict-payload additive, so the GTK/Flutter ports accept the key before the LOCKSTEP-PENDING marker clears (no log migration — pre-existing nodes default to the bullet). The marker number is render-time derivation, never stored. Canonical fixture: `object-list-style.json`.
- **2026-11-08 additive batch (the binding row's node-row preview flag):** `class.property.set` gains the optional `showInNodeRows` boolean (absent = false — the binding's property value renders in the node's row, not only in the properties panel — SCHEMA.md "Class properties"). No version bump; strict-payload additive, so the GTK/Flutter ports accept the key before the LOCKSTEP-PENDING marker clears (no log migration — old binding rows default to no preview, store v37's column converges by default). Patch semantics identical to `active`/`pinned` (omitted keeps the stored flag; row LWW by envelope HLC). Canonical fixture: `class-property-node-rows.json`.

## 4. Trust model

Routing metadata (`affectedNodeIds` on envelopes, `nodeId` on share/grant/confidential-share mints) is client-supplied and best-effort; workspace membership and grant rows are the real authorization boundary. Restricted members ("member" role) may only ingest batches whose declared `affectedNodeIds` fall inside their edit-grant roots. Payloads are opaque to the relay: the relay verifies the `$e` envelope shape (`iv`/`ct` b64u) and never opens or validates plaintext payloads. Semi-trusted server: every workspace is E2EE — the operator can never read contents, only routing metadata, sizes, and timing; the server has no derived workspace database and no content routes.

## 5. Key epochs and recipient wrapping

An encrypted envelope MAY carry a top-level `keyEpoch`: a nonnegative integer selecting the independent AES-256 workspace key that seals its payload. Absent `keyEpoch` means epoch 0, so every pre-epoch ciphertext keeps its original meaning. The field is outer metadata, not part of `$e`; the payload's UTF-8 JSON plaintext, `iv`, tag-first `ct`, and AAD (`${envelope.id}.${envelope.workspaceId}`) remain unchanged. Epoch selection never rewrites the operation log. Canonical mixed-epoch corpus: `fixtures/envelope-encrypted-mixed-epochs.json`.

An epoch-aware sealed snapshot carries the UTF-8 prefix `notees-key-epoch:v1:<keyEpoch>\n` immediately before the unchanged `iv(12) ‖ tag(16) ‖ ct` bytes. Epoch 0 snapshots omit the prefix and retain the legacy raw layout. A parser recognizes the `notees-key-epoch:` prefix strictly: an unsupported version or malformed/non-safe-integer epoch fails loudly rather than falling back to epoch 0. The header selects the opening key; it does not alter the snapshot AEAD inputs.

Sealed asset uploads declare `keyEpoch` alongside `encrypted=1`, `mimeType`, and `iv`; new writes use the workspace's current epoch. Downloads expose `x-notees-asset-key-epoch`, and keyed clients select that exact epoch when opening the bytes rather than substituting the newest key.

Each account agreement identity is an ECDH P-256 keypair. Public and private halves use JWK; the private half is wrapped under the account master key with the existing base64url `iv(12) ‖ tag(16) ‖ ct` AES-256-GCM convention (JWK `wrapKey`/`unwrapKey`). Its public fingerprint is base64url(SHA-256(JWK thumbprint)), where the thumbprint input is the UTF-8 canonical public JWK `{"crv":"P-256","kty":"EC","x":"…","y":"…"}`. Fingerprint verification is the active-server defense; wraps are not signed.

A workspace key has one independent wrap per recipient per epoch:

```
{
  "suite": "notees-p256-ecdh-hkdf-sha256-aes-256-gcm",
  "version": 1,
  "workspaceId": "…",
  "recipientId": "…",
  "keyEpoch": 0,
  "ephemeralPublicJwk": {"crv":"P-256","kty":"EC","x":"…","y":"…"},
  "salt": "…",
  "sealedKey": "…"
}
```

The sender generates a fresh ephemeral P-256 ECDH keypair and a random 16-byte salt for every wrap. ECDH(ephemeral private, recipient public) produces the shared secret; HKDF-SHA256 derives the AES-256 wrap key with that salt and this exact UTF-8 JSON `info` array (no whitespace):

```
["notees-recipient-workspace-key","notees-p256-ecdh-hkdf-sha256-aes-256-gcm",1,"<workspaceId>","<recipientId>",<keyEpoch>]
```

`sealedKey` wraps the raw 32-byte workspace key with the existing base64url `iv ‖ tag ‖ ct` AES-GCM layout. Receivers require the exact record fields, suite, version, and expected workspace/recipient/epoch context before opening; a wrong private key, altered ephemeral key/salt, or altered sealed key fails authentication. Fixed known-answer inputs and outputs live in `test-vectors/recipient-crypto.json`.

Workspace invitation handoffs use plural `wraps`: one recipient wrap for every retained workspace epoch exactly once, including the current epoch. Every invitation response carries `wraps[]` (empty while awaiting-key). Acceptance revalidates the complete set before atomically installing membership and all wraps. An incomplete pending set requires a fresh owner handoff: omitting the current epoch is 409 `conflict`; duplicate or otherwise incomplete coverage is 422 `validation_failed`. The account-route shapes are indexed in `docs/api.md`.
