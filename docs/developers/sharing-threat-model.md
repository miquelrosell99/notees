# Sharing threat model

This is the security contract for public snapshots, confidential snapshots,
isolated shared spaces, recipient key custody, and restricted-member grants.
The user-facing summary is [../features/sharing.md](../features/sharing.md);
route shapes are in [../api.md](../api.md) and the OpenAPI document.

## Trust models

| Surface | Authorization | Server-held payload | Freshness and coverage |
|---|---|---|---|
| Public `link` | Possession of the complete URL; no account | Sealed artifact plus token digest and lifecycle metadata | Static exported subtree; later edits require a client reseal |
| Confidential `sealed` | Matching account plus an out-of-band password | Password-sealed artifact, recipient/display metadata, KDF parameters, and lifecycle state | Static exported subtree addressed to one recipient |
| Shared space | Membership and role in an independent target workspace | Sealed target log/snapshots/assets, opaque recipient wraps, and shared-space coordination metadata | Live mirrored subtree in a separately keyed operation log |
| Per-node `grant` | Workspace membership plus grant role; restricted write guard | Coordination metadata only | Dynamic descendant closure inside the source workspace |

Public and confidential artifacts are immutable snapshots. The relay cannot
refresh or reseal them because it has neither plaintext nor the artifact key.
A public refresh is a keyed-client export plus an atomic replacement-link mint
and predecessor revocation. Confidential updates require another sealed
snapshot. Downloaded plaintext is outside revocation for every surface.

Sharing and shared-space links are coordination state, never semantic op-log
state. A shared target's ordinary content operations live only in that target's
own log.

## Public capability links

- Tokens contain 24 random bytes (192 bits, base64url). Only the SHA-256 digest
  is stored; the raw token appears once in the mint or replacement response.
  A coordination-database disclosure does not disclose existing bearer URLs.
- The fragment decryption key never reaches a route. The URL path token and
  fragment key are both required by the reader, while the relay sees only the
  token and ciphertext.
- Token lookup is by digest. There is no directory listing. Unknown, revoked,
  expired, exhausted, and purged links return the same 404 and body.
- A captured complete URL replays until revocation, expiry, or its access limit.
  Optional expiry and positive maximum-access counts are evaluated and claimed
  transactionally by the relay.
- Artifact reads return `cache-control: no-store`, `x-content-type-options:
  nosniff`, `referrer-policy: no-referrer`, and a strict CSP. The viewer
  authenticates GCM before rendering and sandboxes decrypted content.
- Artifact payloads are capped at 5 MiB by the route schema. Version 2
  artifacts authenticate workspace id, root id, source revision, and export
  time as AES-GCM associated data.

## Confidential password-sealed snapshots

- The publisher derives the artifact key locally with scrypt and seals with
  AES-GCM. The password never reaches the server. The relay stores ciphertext,
  salt, KDF parameters, recipient email, display label, and lifecycle metadata.
- Artifact download requires an authenticated account whose email matches the
  recipient case-insensitively. Unknown, revoked, expired, exhausted, purged,
  and not-addressed-to-the-caller rows return the same 404 to the recipient.
- The recipient still needs the out-of-band password. Authentication failure
  occurs locally before any plaintext render. There is no snapshot write path.
- Recipient addressing and the display label are coordination metadata, not
  secret artifact contents; they must not be treated as encrypted fields.

## Recipient custody and key epochs

Account agreement identities are P-256 ECDH keypairs. The account private JWK
is wrapped under the account master key. Public fingerprints are
`b64u(SHA-256(JSON canonical public JWK))` over lexicographically ordered
`crv`, `kty`, `x`, and `y`; the relay validates that binding and never receives
the unwrapped private identity.

Each workspace-key recipient wrap uses a fresh ephemeral P-256 keypair, a
16-byte salt, HKDF-SHA256, and AES-256-GCM. The HKDF context binds the suite,
version, workspace id, recipient id, and key epoch. The relay validates the
wrap's shape and declared context but cannot open it. These wraps are opaque
ciphertext custody records, not plaintext keys.

Invitations name reader, editor, or restricted-member access. A recipient
without a registered account or agreement identity remains `awaiting-key`.
Invitation requests and responses use `wraps[]`; a complete handoff covers every
retained epoch exactly once, including the current epoch. Acceptance revalidates
that coverage and atomically installs membership plus the whole set. An
incomplete pending invitation requires a fresh handoff. An invitation to a
shared space names its target workspace, so acceptance grants no source
membership or source wrap.

Every workspace key epoch has an independent random 256-bit key. Envelopes and
sealed snapshots select their own epoch for replay; new writes and asset
uploads must declare the current epoch. Keyed workspaces reject plaintext
envelopes and asset uploads without `encrypted=1` with `409 e2ee_required`.
Rotation is monotonic and requires
exactly one new-epoch wrap per retained member. It can remove members
atomically, deletes their stored wraps, and closes their live subscriptions.
Retained members keep earlier wraps needed for mixed-epoch history. Removed
members receive no later wraps, but already downloaded or decrypted content is
not recoverable.

## Isolated shared-space boundary

A shared space links a source workspace/root to a different target workspace.
The target has its own operation log, random key epochs, memberships,
snapshots, and sealed CAS assets. Creation requires ownership of both sides;
either source or target owner can subsequently manage or revoke the link.
Collaborators are invited to the target. The shared-space flow never
adds them to the source or hands them a source-key wrap. Source-log
confidentiality therefore rests on ordinary workspace membership and E2EE key
isolation, not UI filtering.

The shared-space tables contain only the shared-space id, source/root/target
ids, owner, creation/revocation state, current leader lease, and
lifecycle/leader history. History reads return at most 500 entries. The tables
contain no node titles, plaintext content,
plaintext workspace keys, envelope mappings, reference mappings, placeholder
mappings, or asset mappings. Those mappings live in the keyed leader's durable
client state. As elsewhere, the relay stores sealed content and opaque wraps
without the means to decrypt them.

### Conversion and reference safety

`packages/domain/src/shared-space-mirror.ts` converts decrypted envelopes only;
keyed sessions own decryption on input and encryption on submission.

- Node ids are preserved within the mirrored scope. The target root is detached
  and cannot be moved. Reverse conversion never recovers its source parent or
  sibling anchors.
- Converted envelopes receive fresh UUIDs because relay envelope ids are
  globally unique and ciphertext authenticates envelope id + workspace id.
  Durable input/output mappings provide retry idempotency and reflection
  suppression. Attribution, HLC, timestamps, sibling order, and affected-id
  order are preserved.
- The full authoritative `sourceNodeIds` set rejects a reverse create whose id
  belongs to an existing private source node. Parent, sibling, subject, support,
  and root checks reject out-of-scope writes before an output plan exists.
- References outside the authorized scope map to stable neutral placeholder
  UUIDs. The leader's private reverse map restores them on target-to-source
  conversion. A placeholder does not resolve to the private target's title in
  the shared workspace. Unknown reverse references fail instead of guessing.
- Classes, property schemas, and collections require explicit support ids;
  extends parents must be included support definitions. Support-definition
  writes are source-authoritative. Deletion and restoration are also
  source-authoritative, and target-side lifecycle operations are not converted
  back to the source.
- Typed references in content, properties and qualifiers, QueryASTs,
  whiteboards, aliases, covers/banners, and asset attachments are remapped.
  Scalar strings—including UUID-shaped text—remain unchanged. Extends,
  attachment, asset, and support cases that cannot be mapped safely fail loud.
- The leader downloads sealed source assets, decrypts them locally, and uploads
  independently sealed copies to the target with copied asset ids and durable
  mappings. Destination-keyed `assetMetadata` persists each copy's post-encryption
  hash and size in runner scope and rewrites copied attachments; missing metadata
  fails loudly. The relay never sees plaintext asset bytes, mappings, or metadata.

The converter supports the existing object, class, property, asset, and
collection operation families enumerated by
`SHARED_SPACE_MIRROR_SUPPORTED_OP_TYPES`. It introduces no sharing op.
`contentDeltaB64`, `trash.empty`, unsupported operation types, root escapes,
unknown references, and unmapped assets reject conversion without a partial
plan. The runner records rejected inputs durably for inspection and explicit
retry after their cause is fixed.

### Leader, durability, and offline convergence

Shared-space management and leader operations require either the source or
target owner (or an administrative/operator principal). One mirror leader holds
a lease with a bounded 30-second TTL. A different live leader conflicts; only
the current leader can renew, and release is restricted to that leader. The
lease serializes conversion and is unrelated to advisory per-node edit leases.

`packages/sync/src/shared-space-runner.ts` persists bootstrap state, cursors,
scope (including destination asset metadata), envelope/reference/asset mappings,
incoming and outgoing queues, rejected inputs, and the initial mirror mode
through one atomic durable-store interface. Explicit mode options override
persisted mode on later opens; mode-less legacy state is read-only. Converted
output is submitted to the target's durable local outbox or acknowledged by
the relay before the runner advances its queue. Sessions flush their own
encrypted transport and retries. Catch-up
must be repeatable until its next cursor is committed.

A disconnect can therefore leave ordinary local edits and converted outputs
queued, but restart/reconnect resumes without allocating a second id for the
same conversion. Reflection suppression prevents a converted operation from
ping-ponging between logs. Convergence uses the protocol's existing LWW and
OR-set semantics; the mirror is not a sequence CRDT and does not provide
simultaneous character-level merge semantics.

## Edit authorization and read-only modes

- Public and confidential snapshots expose no content-write route.
- Target readers can sync the target and decrypt epochs for which they hold
  wraps, but the relay rejects their envelope writes and asset uploads. Target editors can
  write and upload; target owners manage membership and epochs.
- Mirror `read` mode drops target-to-source inputs. Mirror `read-write` mode
  converts both directions. This setting is not a workspace role: a target
  editor can still make target-local edits in `read` mode. Read-only
  publication combines one-way mirroring with reader memberships.
- Restricted target or source members use per-node edit grants. The write guard
  requires nonempty `affectedNodeIds` and checks them against the union of
  edit-grant descendant closures over the derived store's parentage.

### Restricted-member grants are not confidential isolation

A restricted member holds the workspace key and syncs its log. Grant-based
view filtering is consequently a UX boundary, not confidentiality against that
member. The write guard is also an honest-client declaration boundary:
`affectedNodeIds` is visible outside the seal, but a modified client can
under-declare it, and an unknown create id is accepted because its placement
is not yet materialized. Per-node grants target a trusted circle; isolated
shared spaces are the boundary for a recipient who must not have the source
log or key.

## Revocation and lifecycle

- Public and confidential revocation is synchronous and affects the next
  request; an already in-flight read may complete. Expiry and access exhaustion
  are evaluated per request and produce the same 404 as unknown/revoked rows.
- Trashing or permanently deleting a static share root revokes its public and
  confidential artifacts through outer operation metadata. Restoration does
  not reactivate them. Artifact purge deletes ciphertext while retaining the
  minimal audit events.
- Shared-space revocation clears the leader lease and prevents subsequent
  leader acquisition. It does not delete the target workspace, target log,
  target memberships, or recipient wraps. Those require their own lifecycle
  actions; rotate the target epoch when retained recipients must move to a new
  forward key.
- Workspace deletion purges share artifacts and shared-space coordination
  records. No revocation mechanism erases recipient devices or previously
  downloaded plaintext.

## Audit and privacy

Static-share and grant audit rows contain share id, kind, workspace id, event,
actor where known, timestamp, and outcome. The schema has no columns for raw
tokens, token digests, fragment keys, passwords, IP addresses, user agents,
node titles, display names, plaintext, or ciphertext. Audit access is
owner/admin only; export is `GET /api/sharing/audit`. Rows are retained for the
deployment's life and have no per-row deletion surface.

Shared-space history is a separate record of creation, revocation, and leader
acquire/renew/release events with actor/leader ids and timestamps; one API read
returns at most 500 entries. It contains no content, titles, keys, or mirror mappings. Recipient and
shared-space APIs return custody/coordination metadata only within their
membership or source-owner authorization boundaries.
