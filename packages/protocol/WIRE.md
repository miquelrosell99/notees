# Notees Protocol v2 — Wire Spec

Status: **v2.0-draft, 2026-09-26.** Companion to `SCHEMA.md` (payloads/content grammar — normative there) and the envelope/op schemas in `src/` (executable form).

Base path: `/api/relay/v2`. Auth: `X-API-Key` or `Authorization: Bearer` carrying the operator key, an account session token, or an API key — actor identity is derived from the authenticated principal only. Credentials NEVER ride a URL: the `?token=` query fallback was retired 2026-10-22 (a bearer token in a URL lands in every log along the path); browser WebSocket clients use the admission-ticket flow below. All request/response bodies are camelCase JSON; envelopes travel inside bodies as defined in `envelope.ts` (`seq` never appears inside an envelope — it rides on catch-up responses and WS frames).

## 1. Endpoints

### `POST /batch`
Submit a batch of envelopes. Request `{"envelopes": [...]}` (≤ 1000; each payload ≤ 1 MB). Response 200 `{"savedCount": n, "savedIds": [...]}`; duplicate ids silently ignored (idempotent retry). Errors: 401, 422 (validation), 429.

### `POST /catch-up`
Request `{"workspaceId": "...", "afterSeq": 0, "limit": 1000}` (limit clamped [1, 10000]). Response 200:
```
{"envelopes": [...], "nextAfterSeq": int|null, "hasMore": bool, "restoreEpoch": int, "totalRemaining": int}
```
Envelopes ascending by server-assigned `seq` (the only ordering authority; envelope HLCs are causality metadata, never ordering). `afterSeq` is an exclusive lower bound; the final page's `nextAfterSeq` covers the tail. `restoreEpoch` change ⇒ clients wipe local state and resync.

### `GET /snapshot?workspaceId=…`
Latest snapshot metadata: `{"snapshotId", "hlc": {physical, logical}, "hasSnapshot", "restoreEpoch", "upToSeq", "sealed"}`. Members only. `sealed` declares what the blob IS: `true` = a SEALED image (a keyed client sealed it — the only mode); `false` = a plaintext derived store (a pre-E2EE legacy client upload, or the server's own snapshot built from its derived state — sealed envelopes skip the apply there, so the image is content-empty while claiming `upToSeq` = latest). The restore contract: a client decrypts and restores ONLY a `sealed: true` blob — a plaintext snapshot is ALWAYS skipped (restoring a content-empty image and jumping the cursor to `upToSeq` would blank the workspace; catch-up replays the log from the current cursor instead, and a counted warning is logged). Sealed snapshots are checkpoints a keyed client published; the one-time `scripts/migrate-e2ee.mts` is the remediation that seals a pre-E2EE deployment's history.

### `GET /snapshot/data?workspaceId=…[&snapshotId=…]`
Snapshot bytes (`application/octet-stream`) — either a plaintext serialized derived-state SQLite database or a sealed image, as `GET /snapshot` meta's `sealed` declares. Clients restore, then catch up from `upToSeq`. 404 when absent. An optional `snapshotId` query param PINS the fetch to that snapshot: the relay serves exactly that image or 404s (superseded by retention or an epoch bump — the caller retries from a fresh meta). Without the pin the latest image is served; the snapshot row only moves forward, so an unpinned fetch can be NEWER than the caller's meta, never older (idempotent replay covers the overlap). Content-Encoding negotiation (transfer only): when the request's `Accept-Encoding` advertises `gzip`, the blob crosses gzipped with `Content-Encoding: gzip` (SQLite images compress ~4–5×); identity otherwise — clients that parse the body themselves without advertising gzip are unaffected. Browser fetches advertise gzip automatically and decompress transparently, so no client change is needed on this direction.

### `PUT /snapshot/data?workspaceId=…&physical=…&logical=…`
Upload a client-produced snapshot (owner-only in multi-user; single-user today: any key with write scope). Raw body bytes, ALWAYS a sealed image — a keyed client's opaque blob is the only shape (the `sealed` query param retired with the plaintext upload: the stored row carries `sealed: true` by construction and the server never inspects the bytes). A corrupt sealed image fails loudly at client restore; only a keyed client can mint an honest one. Body cap: **512 MiB route-local** — the app-global request cap is 128 MiB, and this route is the one deliberate exception (an authenticated, workspace-scoped full projection is the largest body the API carries). Over-cap answers `413 entity_too_large` (the error envelope); a client that sees it reports once and keeps syncing normally (the server-side snapshot covers restore) — it MUST NOT treat the refusal as sync failure. Content-Encoding negotiation (transfer only): a body carrying `Content-Encoding: gzip` is transparently decompressed before the store — the 512 MiB cap and every downstream check bound the COMPRESSED size — and invalid gzip is rejected 400 with nothing stored. The reference client (`packages/sync` HttpTransport) gzips via the built-in `CompressionStream` when available, identity otherwise.

`&mode=import` is RETIRED — the route answers 404 naming the delegation: the branch installed a plaintext derived image by construction, exactly what a sealed log's server cannot honestly accept. The owner-side import flows are the only honest path (the web client's Import modal, the CLI's sealed import); `POST /api/workspaces/:id/clone` (account API, owner-only) remains the server-side equivalent for duplicating an existing workspace.

**Multipart uploads (large checkpoints).** When the sealed image is past the single-body comfort threshold (the reference client chunks above 48 MiB), the client uploads it in parts and commits:

### `PUT /snapshot/data/part?workspaceId=…&upload=…&index=N`
Stage one chunk of a multipart upload. `upload` is a client-generated uuid; `index` is zero-based and each index stages exactly once — a duplicate index is rejected 422. The part body is binary, ≤64 MiB, and rides the same transfer-only gzip Content-Encoding as the single PUT (decompressed before staging, so committed bytes reassemble exactly). Parts are staged under the server's data dir and wiped at boot (stale-part hygiene for torn uploads). 201 returns `{upload, index}`.

### `POST /snapshot/data/commit?workspaceId=…&upload=…&parts=N&physical=…&logical=…`
Concatenate the upload's parts 0..N-1 in order and store the result as the checkpoint — always sealed by construction (the retired plaintext gates and the `sealed` flag died with the plaintext upload) — and the 201 body mirrors the single PUT. An unknown upload is 404; a `parts` count that does not match the staged indexes (missing or extra) is 422; a malformed body is 422 with the staged parts left in place. Successful commits delete the staged parts.

### `POST /compact`
Owner/admin: `{"workspaceId", "upToHlc": {physical, logical}, "prune": true, "dataBase64": "..."}` — snapshot the derived state up to an HLC and optionally prune covered envelopes. `prune: true` requires non-empty `dataBase64`. Single checkpoint flow (replacing the three divergent snapshot endpoints of the first system).

### `GET /stats?workspaceId=…`
`{"envelopeCount", "snapshotCount", "compactedOperationCount", "maxHlc", "restoreEpoch", "latestSnapshotHlc", "projectionReady", "projectionPending", "projectionDiverged", "projectionPhase", "projectionAppliedSeq", "projectionTargetSeq", "projectionStartedAt"}`.
`projectionReady` is `false` while the derived projection hydrates/rebuilds from the log (content reads through the server projection may be incomplete). While not ready, `projectionPhase` names the stage (`"replaying"` the log pages, `"indexing"` the end-of-bulk stats + search-index tail, `"verifying"` the drift audit, or `null` once ready); `projectionAppliedSeq` / `projectionTargetSeq` measure the current phase against the log watermark captured when the pass began, and `projectionStartedAt` is the pass's epoch-ms start time.

### `POST /tickets`
Mint a WebSocket admission ticket (below). Request `{"workspaceId": "..."}`; response 200 `{"ticket": "ntk_...", "expiresAt": epoch-ms}`. Authenticated with the normal credential headers; scoped API keys are refused (403 `scope_denied`) as on the rest of the relay surface.

## 2. WebSocket — `/ws/{workspaceId}`

Auth at the upgrade: `Authorization: Bearer` (native clients set headers normally) or `?ticket=ntk_…` with a ticket minted at `POST /tickets` (browsers cannot set upgrade headers). Tickets are single-use, 60 s valid, and bound to the workspace they were minted for — consuming one dies it, and an unknown/expired/wrong-workspace ticket refuses the upgrade with the 401 JSON envelope. Clients mint a FRESH ticket per connect (including backoff reconnects); the bearer credential itself never appears in a URL, so logs along the path record at most a seconds-lived admission token. The `?token=` credential fallback is retired. Framing version `wsProtocolVersion = 2`, independent of the envelope `protocolVersion`.

- Server → client on connect: `{"type": "hello", "wsProtocolVersion": 2, "restoreEpoch": int, "latestSeq": int}`.
- Client → server: `{"type": "batch", "envelopes": [...]}` (same path and limits as HTTP `/batch`).
- Server → client per committed batch: `{"type": "ops", "wsProtocolVersion": 2, "envelopes": [...], "seqs": {"<envelopeId>": int}}` — `seqs` maps envelope id → server seq so clients can advance their cursor from the live stream alone.
- Server → client: `{"type": "ack", "savedIds": [...]}` · `{"type": "error", "message": "..."}`.
- Unknown frame types are ignored; a `hello`/`ops` with a newer framing version fails loud (clients must not silently apply newer framing).

The socket is an acceleration path only: a dropped socket is indistinguishable from a delayed one — the seq cursor remains the authoritative recovery mechanism (buffer `ops` while catch-up runs; id-dedupe makes overlap harmless).

## 3. Errors, limits, versioning

- Error envelope (all endpoints): `{"error": {"code": string, "message": string, "status": int}}` — stable machine codes (`unauthenticated`, `forbidden`, `validation_failed`, `not_found`, `rate_limited`, `conflict`, `idempotency_replay`).
- Limits: batch ≤ 1000 envelopes / 1 MB per payload; catch-up page ≤ 10000; global fallback 10 000 req/min per IP; per-endpoint buckets documented at implementation.
- `PROTOCOL_VERSION = 3` (envelope schema; v3 accepts only 3 — Revision 11's render-state model) and `WS_PROTOCOL_VERSION = 2` (framing) are versioned independently. Additive changes (optional fields, new op types) do not bump either; breaking changes bump both repos + fixtures together. Envelopes without `protocolVersion` are rejected; receivers fail loud on a newer version. **No backward compatibility:** retired payload keys (e.g. v2's `nodeType`) are rejected outright, and previously stored v2 rows are rewritten in place once by the one-time migration script (`scripts/migrate-node-type.mts`, planned) — not replayed, not bridged.
- **2026-10-07 additive batch (the wire node fields):** `object.update` gains the optional nullable `coverAssetId` / `bannerAssetId` / `aliasedNodeId` (SCHEMA.md "Node structure"). No version bump, but the payload is strict — pre-batch clients reject envelopes carrying the new keys, so the GTK/Flutter ports accept them before the live migration runs (`scripts/migrate-cover-banner-alias.mts`); the client alignment is a follow-up in the clients repo. Canonical fixture: `object-wire-fields.json`.
- **2026-10-07 second batch (the class-class retirement + the asset type):** (1) `class.create` on an EXISTING node id is now the conversion capability — the applier flips `is_class`, cuts a parented node to a root, and the registry adopts the node's title; no payload keys change (the schema always accepted the id — pre-batch clients build the registry row but never flip the bit, the inconsistent half-state, so the live migration `scripts/migrate-retire-class-class.mts` gates on the GTK/Flutter ports). (2) `propertySchema.create`'s type enum gains `"asset"` — a strict-payload change (pre-batch clients reject the retype envelope; `scripts/migrate-attachments-asset-type.mts` gates on the ports). Canonical fixtures: `class-convert.json`, `property-asset-type.json`.
- **2026-10-16 additive batch (the per-block list style):** `object.create`/`object.update` gain the optional nullable `listStyle` (`"numbered" | "alpha" | "roman"`; absent/null = bullet — SCHEMA.md "Node structure"). No version bump; strict-payload additive, so the GTK/Flutter ports accept the key before the LOCKSTEP-PENDING marker clears (no log migration — pre-existing nodes default to the bullet). The marker number is render-time derivation, never stored. Canonical fixture: `object-list-style.json`.
- **2026-11-08 additive batch (the binding row's node-row preview flag):** `class.property.set` gains the optional `showInNodeRows` boolean (absent = false — the binding's property value renders in the node's row, not only in the properties panel — SCHEMA.md "Class properties"). No version bump; strict-payload additive, so the GTK/Flutter ports accept the key before the LOCKSTEP-PENDING marker clears (no log migration — old binding rows default to no preview, store v37's column converges by default). Patch semantics identical to `active`/`pinned` (omitted keeps the stored flag; row LWW by envelope HLC). Canonical fixture: `class-property-node-rows.json`.

## 4. Trust model

Routing metadata (`affectedNodeIds`) is client-supplied and best-effort; workspace membership is the real security boundary. Payloads are opaque to the relay except the E2EE slot (`{"$e": …}`), which skips payload validation. Semi-trusted server: every workspace is E2EE — the operator can never read contents, only routing metadata, sizes, timing (content reads refuse unconditionally; the plaintext era ended with the E2EE-only removal).
