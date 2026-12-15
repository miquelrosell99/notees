# E2EE metadata sealing, keyring rotation, and collaboration parity — proposal

Date: 2026-12-15. Status: **proposed — awaiting owner decisions (§6).**
Supersedes `.plans/2026-12-01-1512-key-rotation/proposal.md` (folded into Phase 2 with two safety fixes: no in-place history rewrite, and no new-key wrap inside the shared log).

## 1. Goal

Bring Notees to parity with Anytype (and ahead of Joplin) on the four gaps left after the E2EE-only cutover:

1. **Metadata privacy** — stop exposing `opType`, `affectedNodeIds`, `actorId`, `deviceId`, `client`, `timestamp`, and `hlc` on the wire.
2. **Key rotation & member revocation** — rotate workspace keys by epoch so removing a member (or losing a device) cryptographically cuts off *future* content, and retire the old key completely behind a sealed checkpoint.
3. **Scoped cryptographic sharing** — live read-only subtree links and server-enforceable write scopes without plaintext routing metadata.
4. **Live collaboration** — concurrent plain-text editing that merges instead of overwriting, plus ephemeral presence/cursors.

**Non-goals:** replacing the op log with a general-purpose CRDT store (Automerge/Yjs); Syncthing-style P2P NAT traversal; any server-side plaintext indexing.

## 2. Why metadata is plaintext today (and what actually has to stay visible)

The v2/v3 envelope schema predates E2EE: when `$e` was added, only `payload` moved inside the ciphertext. Four consumers kept the rest of the header readable:

1. **Blind-relay routing & sequencing** — which workspace log to append to, idempotent dedupe, total order, WebSocket fan-out.
2. **Restricted-member write guard** (`apps/server/src/routes-grants.ts` `guardRestrictedWrite`) — checks declared `affectedNodeIds` against edit-grant roots.
3. **Sync & ops metadata** — `hlc` for `/stats.maxHlc` and snapshot HLC watermarks; `opType` for quarantine errors and `/api/operations`; `actorId`/`deviceId`/`timestamp` for attribution and debugging.
4. **Client convenience** — conflict detection and targeted cache invalidation read `opType`/`affectedNodeIds` (already *after* decrypt on clients).

| Field | Needed by the blind relay? | Disposition in Envelope v4 |
|---|---|---|
| `workspaceId` | Yes — log routing + WS room | **Stays clear** (a rotated routing alias is a later option) |
| `id` | Yes — idempotent dedupe | **Stays clear** (UUIDv7; could later become a keyed hash of the ciphertext) |
| `seq`, `restoreEpoch` | Server-assigned total order + wipe signal | **Server-assigned** (never trusted from clients) |
| `keyEpoch` (new) | Keyring lookup for decryption | **Stays clear** (non-secret monotonic integer) |
| `actorId`, `deviceId`, `client`, `timestamp` | No — the server already authenticates the principal from the credential; rate limits key on workspace/principal | **Move inside `$e`** |
| `hlc` | No — LWW/OR-Set/tag tiebreaks all run on decrypted clients; `/stats` and snapshots can watermark by `seq` | **Move inside `$e`** |
| `opType`, `affectedNodeIds`, `payload` | Only `guardRestrictedWrite` reads `affectedNodeIds` — and that guard is already best-effort (a modified client can under-declare today) | **Move inside `$e`** (see §3.3 for the write-guard transition) |
| Ciphertext length, arrival time | Inherent to online store-and-forward | **Optional size-bucket padding + push coalescing** (raises traffic-analysis cost; never claims to eliminate timing) |

**Key leverage:** every client already calls `decryptEnvelope` *before* `validateEnvelope`, `Store.applyMany`, conflict detection, and sync-queue summaries. Sealing the metadata header changes only the push/pull/WS boundary and `RelayStorage` — the appliers, query compiler, and UI read models stay untouched.

## 3. Phase 1 — Envelope v4: sealed envelope metadata

### 3.1 Wire shape

Clear routing stub (`packages/protocol/src/envelope.ts` `wireEnvelopeV4Schema`):

```json
{
  "protocolVersion": 4,
  "workspaceId": "<uuid>",
  "id": "<uuidv7>",
  "keyEpoch": 0,
  "payload": { "$e": { "iv": "<b64u 12B>", "ct": "<b64u tag(16)‖ct>" } }
}
```

Sealed inner record (`innerEnvelopeV4Schema`, strict):

```json
{
  "actorId": "<uuid>",
  "deviceId": "<device-id>",
  "client": "web",
  "hlc": { "physical": 1727200000000, "logical": 0 },
  "timestamp": "<iso-8601>",
  "opType": "object.create",
  "affectedNodeIds": ["<uuid>"],
  "payload": { "objectId": "<uuid>", "contentAst": [{ "type": "text", "text": "…" }] },
  "pad": "<optional b64u random bytes for size bucketing>"
}
```

- AAD binds the inner record to `{id}.{workspaceId}` (and `keyEpoch` once Phase 2 lands), exactly as today.
- `encryptEnvelope` seals the inner record; `decryptEnvelope` opens it and reassembles the flat `Envelope` shape the store appliers, conflict detector, and sync-queue summaries already consume.
- **Size padding (optional per workspace):** pad `pad` so total plaintext length lands in 256 B / 1 KiB / 4 KiB / 16 KiB buckets before sealing, hiding exact note sizes at a modest bandwidth/storage cost.

### 3.2 Server changes

- `envelope` table (`apps/server/src/relay-storage.ts`): drop `actor_id`, `device_id`, `client`, `physical`, `logical`, `affected_node_ids`, `op_type`, `timestamp`; add `received_at INTEGER NOT NULL` (retention/rate windows) and `byte_size INTEGER NOT NULL` (quota accounting). Keep `seq`, `id`, `workspace_id`, `key_epoch`, `payload`, `protocol_version`.
- `GET /stats`: replace `maxHlc` / `latestSnapshotHlc` with `latestSeq` / `latestSnapshotSeq` (restore already keys off `upToSeq`).
- `GET /api/operations`: serves v4 sealed envelopes; clients decrypt locally for audit.
- `POST /api/admin/prune`: unchanged semantics (`upToSeq` + retention window over `received_at`).
- WS `hello` / `ops`: unchanged framing (`wsProtocolVersion = 2`), carrying v4 envelopes.

### 3.3 Restricted-member write guard during Phase 1

With `affectedNodeIds` inside `$e`, the relay cannot inspect write targets. Two options (owner decision §6.1):

- **4a (recommended interim):** restricted members attach a clear `routingHint: { affectedNodeIds }` on their envelopes; the server enforces `routingHint ⊆ edit-grant roots` as today and rejects missing hints from restricted principals. Security posture is identical to today (honest-client boundary); normal owners write with zero clear metadata.
- **4b:** skip the interim hint and land Phase 3 subtree capability keys in the same window (cleaner wire, larger lockstep blast radius).

### 3.4 Cutover & lockstep

Single `protocolVersion: 4` hard cutover (repo no-backcompat rule; single owner). New canonical fixture `envelope-v4-sealed-metadata.json` + committed seal/open test vectors; TS reference + `@notees/sync` + server + web + CLI first, then GTK (`RelayEnvelope` v4 + `crypto.py`) and Flutter (`OperationEnvelope` v4 + `payload_crypto.dart`) over byte-identical fixtures before the slice counts as complete.

## 4. Phase 2 — Workspace keyring, epoch rotation, and member revocation

### 4.1 Why the 2026-12-01 draft is superseded (two safety fixes)

1. **No in-place history re-seal:** rewriting old envelopes under K2 cannot ride `POST /batch` (`RelayStorage.ingest` ignores duplicate `id`s) and would require a new live history-rewrite route plus a fleet-wide `restore_epoch` wipe. Instead, old envelopes stay immutable under their original epoch; retiring an old key uses the **existing** sealed-checkpoint + `POST /api/admin/prune` path.
2. **Never put the new-key wrap inside the shared log:** the Dec 1 draft sealed `prevWrapB64u` (K2 wrapped under K1) *inside the log*. Anyone who ever held K1 — including a removed member or a thief who copied K1 — could read the rotation op from the log and unwrap K2, defeating both member revocation and compromise recovery. Instead, the log carries a **key-free rotation marker**; actual K2 wraps go **only** to current members through the authenticated key route.

### 4.2 Design

- **Keyring:** `workspace_key` rows gain `epoch` (`(workspace_id, user_id, epoch)`); each client holds `{ 0: K0, 1: K1, … }`. `EnvelopeCrypto` becomes a keyring provider (`activeEpoch` seals; `keyEpoch` on the v4 stub selects the decrypt key). GTK `WorkspaceKeyCrypto`, Flutter `SyncV2Service`, and CLI custody carry the same keyring.
- **Rotate** (`POST /api/workspaces/:id/keys/rotate`, owner-only):
  1. Mint K_{n+1}; upload wraps for **every current member**'s master key in one transaction (`epoch = n+1`); server bumps the workspace's active epoch.
  2. Author a sealed marker op `workspace.key.rotate { newEpoch, reason: "manual" | "member_removed" | "compromise" }` — **no key material** — so clients converge on the new active epoch through the normal log.
  3. Offline current members fetch their K_{n+1} wrap from `GET /api/workspaces/:id/keys` on reconnect; removed members fail membership/404 and never receive K_{n+1}.
- **Member removal = remove membership + rotate** (automatic by default): the ex-member keeps only what they already synced under ≤ K_n (unavoidable, same as Anytype/Signal) and can never open K_{n+1} content.
- **Compromise recovery / old-key retirement:** after rotating, any keyed client seals a fresh checkpoint under K_{n+1} and runs `POST /api/admin/prune` past the rotation boundary. Pre-rotation ciphertext is physically deleted from the relay; new devices restore the K_{n+1} checkpoint + tail. Snapshots never mix epochs (the snapshot writer uses the active epoch at seal time).
- **UI:** Settings → Security → **Rotate workspace key** (+ guided checkpoint/prune retirement); Settings → Members → **Remove & rotate**.
- **Verification:** `scripts/verify-e2ee-wire.mts` resolves the member's keyring and proves every surviving envelope opens under the epoch in its `keyEpoch`.

## 5. Phase 3 & Phase 4 — Scoped live sharing and concurrent text editing

### 5.1 Phase 3 — Subtree capability keys and live E2EE share links

- **Subtree keys:** a shared or granted root `R` gets a random `subtreeKey(R)` (wrapped for grantees, or placed in a public link's `#fragment`). Clients seal ops touching `R`'s subtree with `subtreeKey(R)` and stamp `keyId` on the clear stub.
- **Cryptographic write scope (replaces `routingHint`):** the owner issues a signed capability cert `{ workspaceId, rootNodeId, granteeUserId, subtreeKeyId, role, expiresAt }`. The blind relay checks that a restricted writer's envelope `keyId` names a valid write cert *and* authenticates under that subtree key — so a writer without `subtreeKey(R)` cannot forge a valid write into `R`'s scope, without any plaintext `affectedNodeIds`.
- **Live read-only public links:** `POST /api/shares` gains `mode: "snapshot" | "live"`. A live link wraps `subtreeKey(R)` in the `#fragment`; `/s/:token` serves a viewer that pulls `/api/shares/:token/catch-up` (only envelopes tagged `keyId = subtreeKeyId(R)`) + a read-only WS stream, decrypts locally, and renders updates with out-of-subtree redaction. Revoking kills the token on the next request; rotating `subtreeKey(R)` cuts off a leaked live link's future reads.

### 5.2 Phase 4 — Concurrent plain-text editing + presence

- **Why not off-the-shelf Yjs/Automerge:** the lockstep law requires byte-identical convergence across TypeScript, Python (GTK), and Dart (Flutter); no mature byte-identical Yjs/Automerge implementation exists across all three.
- **Recommended:** a small, purpose-built **sequence CRDT (RGA/LSEQ-style) for plain-text runs** inside the existing op log:
  - Additive op `object.text.merge { objectId, edits: [...] }` (character/run elements identified by `(lamport, deviceId)`); the projection materializes merged plain text deterministically.
  - Rich tokens (mentions, class links, embeds) remain atomic tokens under existing LWW/OR-Set semantics (owner decision §6.4).
  - Golden merge-vector fixtures (concurrent insert/insert, insert/delete, delete/delete, multi-week offline divergence) replayed byte-identically across TS, GTK, and Flutter.
- **Presence & cursors:** ephemeral WS `presence` frames (caret, selection, typing — routed to the workspace room, never written to `relay.db` or the op log), upgrading today's advisory edit-lease notice into live remote carets.

## 6. Owner decisions needed before implementation

1. **Phase 1 restricted-member guard:** 4a interim clear `routingHint` for restricted members only (recommended) vs 4b straight to Phase 3 subtree keys.
2. **Size padding:** default off with per-workspace opt-in (recommended) vs always-on bucket padding (~10–25% size overhead).
3. **Rotation policy:** automatic epoch rotation on member removal + manual button for compromise (recommended) vs manual-only.
4. **Text CRDT scope:** plain-text runs only, mentions/links stay atomic tokens (recommended) vs full rich-token CRDT.
5. **Cutover:** single hard `protocolVersion: 4` maintenance window (recommended, matches repo no-backcompat norm) vs staged dual-stack rollout.

## 7. Sequenced delivery & gates

| Slice | Scope | Done when |
|---|---|---|
| **1. Envelope v4 (TS + server + web + CLI)** | `envelope.ts`, `crypto.ts`, `WIRE.md`, fixtures/vectors, `@notees/sync`, `RelayStorage`, `/stats`, `/api/operations`, web + CLI | TS gate green; `verify-e2ee-wire.mts` passes on v4 |
| **2. Envelope v4 (GTK + Flutter lockstep)** | GTK v4 models/crypto, Flutter v4 models/crypto, `fixture-drift` | Byte-identical fixtures pass in all 3 languages; full GTK + Flutter gates green |
| **3. Keyring + epoch rotation + revocation** | `keyringCryptoProvider` (TS/GTK/Flutter/CLI), `/keys/rotate`, member-removal rotate, checkpoint retirement UI | Removed member cannot decrypt post-rotation ops; `verify-e2ee-wire.mts` green |
| **4. Subtree keys + live share links** | Subtree keyring, signed write certs, `/s/:token` live viewer | Revoked live link 404s + old key reads nothing new; write cert rejects out-of-scope key |
| **5. Text CRDT + presence** | `object.text.merge` + golden vectors (TS/GTK/Flutter), ephemeral WS cursors | Concurrent offline edits merge identically in all 3 clients; cursors never hit `relay.db` |

Every slice updates `WIRE.md` / `SCHEMA.md` / `docs/` / `AGENTS.md` / skills + `CHANGELOG.md` in the same pass, runs the full TS + GTK + Flutter gates sequentially, and verifies on the live stack with `verify-e2ee-wire.mts` + `verify-min.mjs` after deploy.
