# Sharing

Notees has four sharing surfaces with different security and freshness guarantees:

- **Snapshot links** publish a static, client-sealed HTML snapshot to anyone holding the URL.
- **Live links** stream one subtree's edits to anyone holding the URL, sealed under a dedicated subtree key.
- **Confidential shares** publish a static, password-sealed snapshot to a matching account.
- **Shared spaces** provide live collaboration through an isolated, independently keyed target workspace.

```mermaid
flowchart TB
    Q{"What does the recipient get, and do they need an account?"}
    Q --> S1["Snapshot link"]
    S1 --> S1D["Anyone with URL + #fragment key<br>read-only sealed HTML copy · static<br>no account needed"]
    Q --> L1["Live link"]
    L1 --> L1D["Anyone with URL + subtree key in #fragment<br>read-only subtree stream (keyId scope)<br>revoking closes SSE and catch-up"]
    Q --> C1["Confidential share"]
    C1 --> C1D["Named account + out-of-band password<br>static password-sealed snapshot<br>scrypt key derivation is local"]
    Q --> G1["Member grant / shared space"]
    G1 --> G1D["Grant: workspace member, subtree write-guard<br>receives workspace log wraps<br>Shared space: separate target workspace<br>target keys only, never source log/key"]
```

Per-node grants additionally restrict selected members inside a workspace; a restricted member's writes are cryptographically bound to a granted subtree key. The HTTP endpoints are listed in [api.md](../api.md), and the security contract is detailed in [the sharing threat model](../developers/sharing-threat-model.md).

From the node menu (context menu / page header / **…**) → **Share…**, choose **Snapshot** or **Live** and **Create link**. Your client renders the page's current subtree, seals it on-device, and mints the link in one atomic request. The decryption key rides only in the URL's `#fragment`, which browsers never send to the server. The modal shows the full URL once, when created; every link ever minted for the page lists there (newest first), each revocable on its own.

## Public links — sealed snapshots and live streams

### Snapshot links

A **Snapshot** link publishes a sealed, point-in-time HTML copy of the page. Later edits do not appear implicitly. **Refresh** renders and seals the current subtree, mints a replacement URL, and revokes its predecessor.

Anyone holding the complete unguessable URL (with its fragment key) can read that one snapshot without an account. Expiry (24 hours, 7 days, 30 days, or never) and an optional positive maximum view count apply at the server. Only the token's SHA-256 digest is stored, so an existing URL cannot be copied again from the Shares hub — re-mint instead.

`GET /s/<token>` answers a self-contained viewer. Decryption is local, a wrong or missing fragment key fails without a partial render, and the decrypted document is sandboxed. The response carries a strict content-security policy, `no-store`, `nosniff`, and `no-referrer`. There is no app chrome, directory listing, or write path. Unknown, revoked, expired, exhausted, and purged links answer the same 404.

Versioned artifacts authenticate the workspace id, root id, source revision, and export time as AES-GCM associated data. References to nodes outside the exported subtree—including mentions, class links, embeds, relation values, and qualifiers—are redacted without revealing the target's title or private id. In-subtree references resolve normally.

The Flutter editor's **Share** action publishes the same versioned static public and confidential snapshots. It flushes pending edits first, renders the subtree locally, supports the same expiry and optional view caps, and opens the operating system's share sheet for public fragment-bearing URLs. Confidential publishing derives keys with scrypt, seals with AES-256-GCM, and sends only ciphertext plus KDF metadata to the recipient-scoped API. Live publication registers or reuses an X25519-wrapped subtree key, installs its write capability, authors and flushes `workspace.capability.set`, then seals a deterministic `{v, rootNodeId, html, nodes}` bundle under that key and mints a `mode: live` URL. The native share sheet receives the one-time fragment-bearing URL for the web's live read-only stream. The native `/shares` inbox opens confidential recipient rows only after the out-of-band password authenticates locally, then renders inert HTML without executing scripts; wrong passwords and tampering render nothing. Owners can revoke public and confidential rows. Shared-space mirror conversion is also ported with JSON-durable state, reference/asset/QueryAST/property/CRDT remapping, duplicate suppression, and failure atomicity. The serializable bootstrap planner validates and converts support definitions, the ordered subtree and collections, and maps historical content ids. The durable single-leader runner adds independently keyed submission, bidirectional/read-only queues, cursor persistence, reconnects, rejected-input retry, automatic subscriptions, and restored modes. The native authored projection reads ordered content, node fields, assignments, typed values, inherited class definitions/bindings, collections, and all referenced assets from the real derived store. Flutter persists attachment metadata locally and through snapshots, and refuses missing roots or asset metadata before copying. The native Share sheet creates Reader or Editor spaces in independently keyed target workspaces, re-encrypts referenced assets, resumes durable creation/mirroring state, renews a single leader, opens the target, and revokes without deleting it. TS and Flutter converters accept reserved date-chain UUIDs.

### Live links

A **Live** link registers (or reuses) a random **subtree capability key** bound to that page, records the binding in the sealed log (`workspace.capability.set`), seals an initial `{ v: 1, rootNodeId, html, nodes }` bundle under the subtree key, and mints a `mode: "live"` link whose `#fragment` carries the subtree key.

The viewer at `/s/<token>` decrypts locally, catches up over `POST /api/shares/:token/catch-up` (which returns only envelopes stamped with that `keyId`), and applies live `ops` frames from the read-only server-sent event stream `GET /api/shares/:token/events`. Revoking the link — or revoking/rotating the subtree key — closes the stream immediately. A live link is read-only: it never grants write access to the workspace.

## Confidential shares — static password-sealed reads

**Confidential share** is for a recipient who has no workspace membership or workspace key. Your client seals the subtree with a key derived from a password you deliver separately (scrypt → AES-GCM). The dialog can generate and copy a 130-bit unambiguous passphrase; a custom password is also supported. The server stores the sealed artifact, recipient addressing, display label, lifecycle state, and KDF salt/parameters, but never the password or plaintext.

The recipient opens the row under **Shared with me**, authenticates with the account matching the recipient email, and enters the password. Ciphertext is released only to that account; decryption and GCM authentication happen locally, and a wrong password fails without rendering partial plaintext. Expiry and maximum-view controls work as they do for public links.

Confidential shares are read-only point-in-time snapshots. Publishing newer content means creating another sealed snapshot; the confidential artifact is not a live collaboration channel.

## Shared spaces — live collaboration in an isolated workspace

A shared space mirrors one source subtree into a **separate target workspace with its own operation log, workspace key, key epochs, memberships, and sealed assets**. From the source page's **Share… → Live shared space**, choose Reader or Editor and **Create shared space**. Creating the link requires ownership of both source and target workspaces; the client can create that target during the flow. Invited collaborators join the target workspace only: they receive sealed target epoch keys, not source membership, the source key, or access to the source log. **Open target** switches to the shared workspace; confirmed **Revoke** stops mirroring without deleting the target.

### Bootstrap and mirroring

A keyed client builds the initial authored projection of the root and its descendants, including required classes, property schemas, bindings, extends edges, collections, properties, and assets. It then runs the bidirectional mirror:

- Mirrored node ids are preserved. The shared root is detached in the target; its source parent and sibling anchors are not exposed.
- Every converted operation receives a **fresh envelope id** and seals under the destination workspace's active epoch. Durable source ↔ target envelope mappings make retries idempotent and suppress reflections, while actor/device/client attribution, HLC, timestamps, and ordered affected-node ids are preserved inside the v4 sealed payload.
- An authoritative `sourceNodeIds` check prevents a target-side create from capturing an existing private source node. New descendants must remain beneath the shared root. Moving an existing unshared node into the root is rejected without creating a partial subtree or blocking later valid edits; moves of already mirrored nodes remain supported.
- References inside the shared scope stay intact. References outside it become stable neutral placeholders; the leader's private mapping restores the original reference on reverse conversion without exposing the private title to target members.
- Node-, class-, schema-, collection-, alias-, query-, whiteboard-, property-, and asset references are remapped where required. Scalar values, including UUID-shaped text, pass through unchanged.
- Assets are decrypted by the keyed leader and uploaded again under the target workspace's active key epoch, with copied-asset ids and durable source ↔ target mappings. Destination `assetMetadata` records each copy's post-encryption hash and size in the runner scope so mirrored attachments never reuse source CAS metadata. The relay never performs this conversion.
- Deletion and restoration are source-authoritative. Class, schema, and collection support definitions are also source-authoritative; target-side lifecycle and support-definition writes are not converted back to the source.

The mirror uses existing protocol operations. Opaque `contentDeltaB64`, `trash.empty`, unsupported operations, root escapes, unknown reverse references, and unmapped assets fail conversion loudly. Rejected inputs are recorded durably for inspection and retry; a rejected conversion produces no partial output envelope.

### Read-only publication and edit authorization

A shared space created in **`read` mode** mirrors source changes to the target while a leader runs but suppresses target-to-source conversion. **`read-write` mode** enables both directions. Mirror mode is separate from workspace permission: an editor can still write the target locally in `read` mode, although those edits do not propagate to the source. For server-enforced read-only publication, invite recipients with a read-only grant rather than an editor role.

Target **editors** and **owners** can read and write target content and upload sealed assets. Target owners manage the target's members and key epochs. A restricted **member** can instead be limited by per-node grants, subject to the subtree write guard described below.

Public and confidential snapshots have no editing path. Live editing belongs to the target workspace's membership and role checks, not to a public link or password-sealed artifact.

### Leader, offline work, and convergence

Either the source or target owner can manage or revoke shared-space coordination. Only the source owner can acquire, renew, or release its mirror-leader lease. One leader at a time holds the lease, which expires after at most 30 seconds unless renewed; a different live leader cannot acquire it. The lease serializes conversion, not ordinary editing.

The leader durably stores its cursors, envelope/reference/asset mappings, destination asset metadata, incoming and outgoing queues, rejected inputs, bootstrap state, and initial mirror mode. An explicit mode option overrides the persisted mode on a later open; state without a mode is read-only. A converted envelope is accepted into the target's durable local outbox or acknowledged by the relay before the runner advances its queue. After a restart or disconnect, catch-up and queued submissions resume from that state without reusing envelope ids. Offline edits therefore converge after the relevant clients and a mirror leader reconnect, using the normal LWW and OR-set operation semantics. This is eventual convergence, not a sequence-CRDT coediting guarantee.

Revoking a shared space clears its leader lease and prevents further leader acquisition. It does not delete the target log or target membership, and it cannot erase content already synchronized or downloaded. Remove target members and rotate the target key epoch separately when forward access must change.

Headless operation is available through `notees workspace share create <source> <root> [--mode read|read-write]` and `notees workspace share run <shared-space> [--once]`. The API exposes shared-space lifecycle, state, bounded history, and leader acquire/renew/release routes; it never exposes mirror mappings or plaintext content.

## Workspace members and key epochs

Each account has an **X25519 key-distribution keypair** whose 32-byte private seed is wrapped under the account master key (`GET/PUT /api/auth/me/keys`). Owners invite an existing account by email (`POST /api/workspaces/:id/members`) with a role — **Editor** (full-workspace read/write), **Owner** (full peer + member/key management), or **Restricted member** (subtree-scoped writes) — sealing every retained workspace epoch key to the invitee's X25519 public key (`ephPub‖iv‖tag‖ct`, X25519 + HKDF-SHA256 + AES-256-GCM). The invitee must have signed in once with a key-capable client so its public key exists (`422 keypair_required` otherwise).

Workspace keys rotate by monotonically increasing epoch (`POST /api/workspaces/:id/keys/rotate`). Rotation installs exactly one new-epoch wrap for every remaining member. Retained members keep earlier wraps needed to read mixed-epoch history and to drain pre-rotation outbox backlogs (`keyEpoch <= activeEpoch`); envelopes or asset uploads declaring `keyEpoch > activeEpoch` are refused with 409. Removing a member (`DELETE /api/workspaces/:id/members/:userId`) requires fresh wraps for every remaining member, revokes the removed member's grants, and closes their live sockets in one step. Revocation is forward-only: previously synchronized ciphertext, downloaded plaintext, and content a former member already decrypted remain outside revocation.

## Per-node grants for restricted members

The Share dialog's **People with access** section can give a workspace member read or edit access to one node and its descendant closure. Coverage is derived from current parentage, so later children are included automatically. Read is the default role; edit is explicit. Classes are not grant roots.

Grants target members of the same workspace. An email without an account remains pending until that account exists. Every workspace member holds the workspace epoch keys (the op log is the sync boundary), so hiding out-of-scope nodes in the UI is a user-experience boundary, not confidentiality. Use an isolated shared space when the recipient must not receive the source log or key.

Two enforcement levels, stated honestly (envelope v4):

- **Write is a cryptographic boundary, with zero plaintext routing metadata.** Granting edit access seals a random **subtree key** to the member's X25519 public key and stores only its SHA-256 write-token digest on the server. A restricted member's batch is admitted only when every envelope carries that subtree's `keyId` AND the request presents the matching `X-Write-Capability` bearer token (403 otherwise). After opening `$e`, every receiving client independently checks the sealed `workspace.capability.set` binding and rejects (`SubtreeScopeError`, never applied) any subtree-keyed op whose targets — or create/move destination parent — fall outside the granted root's descendant closure.
- **View is a UX boundary.** The app shows the restricted member the **Shares hub's "Shared with me"** list and gates hover previews of out-of-closure nodes to an honest "not shared with you" chip.

Grant state is coordination state, not operation-log state. Revoking a grant removes it from the write guard and inbox immediately; it does not revoke workspace membership or any key epoch by itself.

## Shares hub, revocation, and audit

The **Shares** hub (account popup → Shares, `/shares`) lists public links, per-node grants, and confidential shares with their kind, capability, lifecycle timestamps, snapshot metadata, and view counters. **Shared with me** shows incoming grants and confidential snapshots. **Activity** loads the audit trail on demand. Members without share-management rights see guidance to ask a workspace owner or admin, rather than a failed-load retry. Live shared-space coordination and leader history use their own API rather than snapshot-artifact rows.

Flutter's `/shares` surface provides the same management hub: outgoing rows across all three kinds with local titles/icons and lifecycle metadata, Open, confirmed Delete copy and Revoke, and the aggregated incoming grant/confidential inbox. Node titles resolve after the server rows render, so cache latency never blocks the hub. Activity is fetched only when selected. Confirmation sheets remain scrollable on short screens.

Static-share revocation takes effect on the next request. Trashing or permanently deleting a share root revokes its public and confidential artifacts (the deleting client reports the full pre-delete / pre-empty subtree to `POST /api/sharing/revoke-deleted`); restoring the node does not reactivate them. **Delete copy** purges the stored ciphertext while retaining minimal audit history. Workspace deletion purges share artifacts and shared-space coordination metadata. Previously downloaded plaintext is outside revocation in every sharing model.

Share audit rows contain the share id, kind, actor where known, timestamp, event, and outcome. They do not contain tokens, token digests, fragment keys, passwords, IP addresses, user agents, titles, or content. Shared-space history separately records creation, revocation, and leader acquire/renew/release metadata.

## Calendar feeds

Published ICS feeds have the same bearer-capability shape as public links, aimed at calendar applications rather than browsers. Feed tokens are stored only as digests, rotation and revocation take effect on the next request, and unknown, revoked, and expired URLs answer the same 404. Feeds expose only supported event fields, never notes, backlinks, or unrelated properties.

Calendar-feed minting is unavailable for keyed workspaces (`409 e2ee_required`), and the server does not render plaintext workspace content as a feed.
