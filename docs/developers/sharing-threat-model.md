# Sharing threat model

The normative security contract for Notees sharing: public links, per-node
member grants, and confidential (password-sealed) shares. The user-facing
summary lives in [../features/sharing.md](../features/sharing.md); the route
shapes live in [../api.md](../api.md) and the OpenAPI document. This page is
the register the consolidation slices are held against — every claim below
was revalidated against the code at the time of writing, and every change to
the share surface updates this page in the same pass.

## The three trust models (never conflated)

| Kind | Capability | Subject | Payload | Coverage |
|------|-----------|---------|---------|----------|
| `link` (public link) | read-only | none — possession of the URL is the capability | sealed artifact only (fragment key never reaches the server; artifact-less links 404) | **snapshot** — the client exported and sealed a specific subtree revision; later children do NOT appear |
| `grant` (member grant) | read or edit | a workspace user id, or a pending email | none — the grantee syncs the op log like any member | **dynamic** — the grant root's current descendant closure, derived at read time over parentage; later children are covered automatically |
| `sealed` (confidential) | read-only | a recipient email (an account on this server) | password-sealed artifact (scrypt → AES-GCM; the password never reaches any route) | **snapshot** — same immutability as links |

The server can NEVER refresh or reseal E2EE content: for `link` and `sealed`
rows the server stores ciphertext only. Refresh means an authorized owner
CLIENT re-exports the live subtree, seals a replacement artifact, and rotates
or updates the share under a new audit event. Snapshot artifacts are
immutable and labeled with their export time; previously downloaded
plaintext is outside the revocation threat model (revocation kills access to
the stored artifact, it cannot claw back bytes a reader already saved).

Shares are relay **coordination state**, never op-log state: no envelope, no
op type, nothing in the semantic graph every client converges on.

## Threat register

### Token theft

- Public-link tokens are 24 random bytes (base64url, 192 bits) — the token
  IS the capability. At rest, only a SHA-256 digest is stored (unique index);
  the raw token is returned exactly once, in the mint response. A relay.db
  leak therefore no longer leaks live link capabilities. (The pre-consolidation
  schema stored tokens verbatim; the consolidated envelope is digest-only and
  the legacy table is retired by the sealed-only migration.)
- Fragment keys (link artifacts) and passwords (sealed artifacts) NEVER
  reach the server: the key rides the URL `#fragment`, the password is
  shared out of band. Neither appears in any route, log line, or audit row.
- Token lookup is by digest; a presented token is hashed and compared, so
  timing oracles against stored values learn nothing about the token space.

### Replay

- A captured link URL replays until revocation or expiry — that is what a
  bearer capability is. Mitigations: optional server-side expiry, immediate
  revocation, and the audit trail (`access_ok` rows) that makes unexpected
  use visible to the owner. Sealed artifacts replay as ciphertext only; the
  fragment key is the second factor the server never holds.

### Enumeration

- There is no directory listing. Unknown, revoked, and expired tokens answer
  the SAME 404 with the same error body — the route never distinguishes
  them, so probing learns nothing. Confidential artifact reads answer the
  same 404 for unknown, revoked, and not-addressed-to-you ids.
- The 192-bit token space makes brute-force enumeration infeasible; the
  global rate limiter rides the public route like any other.

### Revocation races

- Revocation is a synchronous write that takes effect on the NEXT request:
  the public route and the artifact route re-check liveness per request
  (no caching of liveness). A request already in flight when the revoke
  lands may complete — the threat model accepts in-flight reads, never
  post-revoke reads.
- Expiry is server-side: `expires_at` is evaluated at request time against
  the server clock; clients cannot extend it.

### Artifact downloads

- Artifact-serving responses carry privacy-sane headers: `cache-control:
  no-store`, `x-content-type-options: nosniff`, `referrer-policy:
  no-referrer`, and a CSP of `default-src 'none'` (the sealed viewer adds
  only the inline script/style it needs and sandboxes the decrypted document
  in a scriptless iframe). GCM auth runs before any render — a tampered
  artifact renders an error page, never partial plaintext.
- Artifacts are capped (5 MiB) and are ciphertext at rest; the server never
  holds the means to read them.

### Malicious restricted members — the honest boundary

- WRITE validation checks that `affectedNodeIds` is PRESENT, correctly
  shaped, and every id names one of the writer's edit-grant root ids
  directly (the zero-knowledge server holds no derived store and runs no
  parentage walk; descendant coverage is derived on keyed clients). Empty
  declarations are refused outright for restricted writers.
- **This remains an honest-client declaration boundary.** The ids travel
  outside the seal so the check holds for sealed payloads, but required
  fields do not prove completeness: a modified client can under-declare
  `affectedNodeIds` (or declare a grant root id while mutating other nodes)
  and write outside its grants.
- VIEW is client-side filtering and is NOT confidentiality against a member
  holding the workspace key — the op log is the sync boundary, so a
  restricted member can read everything the log carries.
- Closing the write gap requires a separately designed unforgeable binding
  between sealed ops and their affected ids. **No slice of the share
  consolidation claims that gap closed**, and no doc or UI copy may imply
  otherwise. The model targets family/team on your own server, not
  adversarial grantees.

### Expiry

- Expiry is evaluated server-side at request time; expired links answer the
  same 404 as unknown and revoked ones. The first observed expiry is
  recorded as an `expire` audit event (lazily — expiry is passive, there is
  no sweeper deciding content access).

### Cache behavior

- Share responses are `no-store`; nothing about a share (liveness, content,
  headers) may be cached by intermediaries or browsers. The viewer page
  itself is re-served per request so a revocation is never masked by a
  cached shell.

<<<<<<< HEAD
### Artifact-less links (retired plaintext path)

- Server-rendered plaintext shares are retired: the server holds no derived
  store, `GET /s/:token` resolves only through `share_envelope` and serves
  only client-sealed artifacts, and artifact-less links answer the same 404
  as unknown/revoked/expired tokens. The `NOTEES_SHARE_READS=legacy`
  rollback switch and `GET /api/sharing/legacy-plaintext` are retired.
  Authorized owner clients re-publish sealed replacements
  (`POST /api/sharing/shares/:id/reseal`: mint replacement + revoke the
  predecessor, audit-chained via `replaces_id`).
=======
### Retired plaintext and raw-token paths

- New public and confidential publications are atomic sealed-artifact writes.
  There is no plaintext mint, artifact attachment route, or server-rendered
  fallback. Existing legacy rows are backfilled and verified before their raw
  token/confidential tables are dropped; existing public URLs continue by
  digest. Startup aborts without dropping source data if verification fails.
- Version 2 artifacts authenticate workspace id, root id, source revision, and
  export time as AES-GCM associated data. Legacy raw artifacts remain readable.
  Public and confidential lifecycle claims share the same expiry and
  transactional access-count rules.
- Trashing/deleting a share root revokes its artifacts through outer
  `object.delete` metadata only. Workspace deletion and owner purge delete
  ciphertext while preserving the minimal audit history.
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)

## Audit and privacy

- Audit starts with the schema, not the UI: mint, refresh, revoke, expire,
  succeeded/failed artifact access, backfill, and cutoff-revocation events
  are recorded from the first consolidated write.
- An audit row carries: share id, kind, workspace id, event, actor (where
  known), timestamp, outcome. **Excluded by construction** (there is no
  column that could hold them): raw tokens, token digests, fragment keys,
  passwords, IPs, user agents, node titles, display names, and any
  plaintext or ciphertext content.
- Retention: audit rows live in the coordination database alongside the
  share rows and are kept for the life of the deployment (they are small,
  append-only, and the owner's only window into capability use). Owner
  export is the audit read API (`GET /api/sharing/audit`); workspace deletion
  and artifact purge retain these minimal rows while deleting ciphertext.
  There is no per-row audit deletion, so the trail cannot be selectively
  laundered.
- Audit access is owner/admin only (the same gate as share management).
  Audit rows are never exposed on any public or grantee-facing surface.

## Current-state claims (revalidated)

Revalidated against the code before consolidation began; each line names
its evidence:

- The write guard trusts client-declared `affectedNodeIds` — CONFIRMED
  (`guardRestrictedWrite` / `withinGrantClosure` in `routes-grants.ts`;
  unknown ids read as inside, placement of not-yet-materialized nodes is
  client-trusted).
- Public tokens are 24 random bytes stored only as SHA-256 digests — CONFIRMED
  (the consolidated envelope; raw-token tables and list responses are retired).
- Unknown / revoked / expired links answer the same 404 — CONFIRMED
  (the public route's single not-found arm; pinned by the parity suite).
- Expiry is server-side; revocation is immediate — CONFIRMED (liveness is
  evaluated per request; pinned by the parity suite).
- Grant coverage is a read-time descendant closure — CONFIRMED (no stored
  coverage list anywhere).
- Confidential shares are ciphertext-only; the password never reaches a
  route — CONFIRMED (the mint route stores artifact + salt + kdf params
  only).
- Share responses carry `no-store` / `nosniff` / `no-referrer` / strict CSP
  — CONFIRMED (both render arms of the public route; pinned by tests).
- No share audit existed pre-consolidation — CONFIRMED (no audit table or
  event emission anywhere in the share/grant/confidential modules).
