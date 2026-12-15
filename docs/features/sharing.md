# Sharing

Notees has three sharing surfaces with different security and freshness guarantees:

- **Public links** publish a static, client-sealed snapshot to anyone holding the URL.
- **Confidential shares** publish a static, password-sealed snapshot to a matching account.
- **Shared spaces** provide live collaboration through an isolated, independently keyed target workspace.

Per-node grants additionally restrict selected members inside a workspace; they are not a confidentiality boundary. The HTTP endpoints are listed in [api.md](../api.md), and the security contract is detailed in [the sharing threat model](../developers/sharing-threat-model.md).

## Public links — static read-only snapshots

The node menu (context menu / page header / **…**) → **Share…** → **Create link** renders the current subtree on your client, encrypts it with a fresh key, and mints the link in one atomic request. The key travels in the URL fragment and never reaches the server. Later edits do not appear implicitly. **Refresh** renders and seals the current subtree, mints a replacement URL, and revokes its predecessor.

Anyone holding the complete unguessable URL can read that one snapshot without an account. Expiry (24 hours, 7 days, 30 days, or never) and an optional positive maximum view count apply at the server. The full URL is shown once, when created; only its token digest is stored, so an existing URL cannot be copied again from the Shares hub.

`GET /s/<token>` answers a self-contained viewer. Decryption is local, a wrong or missing fragment key fails without a partial render, and the decrypted document is sandboxed. The response carries a strict content-security policy, `no-store`, `nosniff`, and `no-referrer`. There is no app chrome, directory listing, or write path. Unknown, revoked, expired, exhausted, and purged links answer the same 404.

Versioned artifacts authenticate the workspace id, root id, source revision, and export time as AES-GCM associated data. References to nodes outside the exported subtree—including mentions, class links, embeds, relation values, and qualifiers—are redacted without revealing the target's title or private id. In-subtree references resolve normally.

## Confidential shares — static password-sealed reads

**Confidential share** is for a recipient who has no workspace membership or workspace key. Your client seals the subtree with a key derived from a password you deliver separately (scrypt → AES-GCM). The dialog can generate and copy a 130-bit unambiguous passphrase; a custom password is also supported. The server stores the sealed artifact, recipient addressing, display label, lifecycle state, and KDF salt/parameters, but never the password or plaintext.

The recipient opens the row under **Shared with me**, authenticates with the account matching the recipient email, and enters the password. Ciphertext is released only to that account; decryption and GCM authentication happen locally, and a wrong password fails without rendering partial plaintext. Expiry and maximum-view controls work as they do for public links.

Confidential shares are read-only point-in-time snapshots. Publishing newer content means creating another sealed snapshot; the confidential artifact is not a live collaboration channel.

## Shared spaces — live collaboration in an isolated workspace

A shared space mirrors one source subtree into a **separate target workspace with its own operation log, workspace key, key epochs, memberships, and sealed assets**. From the source page's **Share… → Live shared space**, choose Reader or Editor and **Create shared space**. Creating the link requires ownership of both source and target workspaces; the client can create that target during the flow. Invited collaborators join the target workspace only: they receive recipient wraps for every retained target epoch, not source membership, the source key, or access to the source log. This is the confidential live-editing path. **Open target** switches to the shared workspace; confirmed **Revoke** stops mirroring without deleting the target.

### Bootstrap and mirroring

A keyed client builds the initial authored projection of the root and its descendants, including required classes, property schemas, bindings, extends edges, collections, properties, and assets. It then runs the bidirectional mirror:

- Mirrored node ids are preserved. The shared root is detached in the target; its source parent and sibling anchors are not exposed.
- Every converted operation receives a **fresh envelope id**. Durable source ↔ target envelope mappings make retries idempotent and suppress reflections, while actor/device/client attribution, HLC, timestamps, and ordered affected-node ids are preserved.
- An authoritative `sourceNodeIds` check prevents a target-side create from capturing an existing private source node. New descendants must remain beneath the shared root. Moving an existing unshared node into the root is rejected without creating a partial subtree or blocking later valid edits; moves of already mirrored nodes remain supported.
- References inside the shared scope stay intact. References outside it become stable neutral placeholders; the leader's private mapping restores the original reference on reverse conversion without exposing the private title to target members.
- Node-, class-, schema-, collection-, alias-, query-, whiteboard-, property-, and asset references are remapped where required. Scalar values, including UUID-shaped text, pass through unchanged.
- Assets are decrypted by the keyed leader and uploaded again under the target workspace's encryption, with copied-asset ids and durable source ↔ target mappings. Destination `assetMetadata` records each copy's post-encryption hash and size in the runner scope so mirrored attachments never reuse source CAS metadata. The relay never performs this conversion.
- Deletion and restoration are source-authoritative. Class, schema, and collection support definitions are also source-authoritative; target-side lifecycle and support-definition writes are not converted back to the source.

The mirror uses existing protocol operations. Opaque `contentDeltaB64`, `trash.empty`, unsupported operations, root escapes, unknown reverse references, and unmapped assets fail conversion loudly. Rejected inputs are recorded durably for inspection and retry; a rejected conversion produces no partial output envelope.

### Read-only publication and edit authorization

A shared space created in **`read` mode** mirrors source changes to the target while a leader runs but suppresses target-to-source conversion. **`read-write` mode** enables both directions. Mirror mode is separate from workspace permission: an editor can still write the target locally in `read` mode, although those edits do not propagate to the source. For server-enforced read-only publication, invite recipients as **readers**.

Target **editors** can read and write target content and upload sealed assets. **Readers** cannot write envelopes or upload assets. Keyed workspaces reject plaintext envelopes and asset uploads without `encrypted=1`. Target owners manage the target's members and key epochs. A restricted **member** can instead be limited by per-node grants, subject to the trusted-client boundary described below.

Public and confidential snapshots have no editing path. Live editing belongs to the target workspace's membership and role checks, not to a public link or password-sealed artifact.

### Leader, offline work, and convergence

Either the source or target owner can manage or revoke shared-space coordination. Only the source owner can acquire, renew, or release its mirror-leader lease. One leader at a time holds the lease, which expires after at most 30 seconds unless renewed; a different live leader cannot acquire it. The lease serializes conversion, not ordinary editing.

The leader durably stores its cursors, envelope/reference/asset mappings, destination asset metadata, incoming and outgoing queues, rejected inputs, bootstrap state, and initial mirror mode. An explicit mode option overrides the persisted mode on a later open; state without a mode is read-only. A converted envelope is accepted into the target's durable local outbox or acknowledged by the relay before the runner advances its queue. After a restart or disconnect, catch-up and queued submissions resume from that state without reusing envelope ids. Offline edits therefore converge after the relevant clients and a mirror leader reconnect, using the normal LWW and OR-set operation semantics. This is eventual convergence, not a sequence-CRDT coediting guarantee.

Revoking a shared space clears its leader lease and prevents further leader acquisition. It does not delete the target log or target membership, and it cannot erase content already synchronized or downloaded. Remove target members and rotate the target key epoch separately when forward access must change.

Headless operation is available through `notees workspace share create <source> <root> [--mode read|read-write]` and `notees workspace share run <shared-space> [--once]`. The API exposes shared-space lifecycle, state, bounded history, and leader acquire/renew/release routes; it never exposes mirror mappings or plaintext content.

## Workspace invitations and key epochs

Each account has a P-256 agreement identity whose private half is wrapped under the account master key. Workspace invitations name a recipient email and a reader, editor, or restricted-member role. The handoff exposes the recipient public fingerprint for verification and carries `wraps[]`: one workspace-key wrap per retained epoch, each created with ephemeral P-256 ECDH, HKDF-SHA256, and AES-256-GCM. Every invitation response carries the array.

An invitation whose recipient has no registered account or agreement identity remains **awaiting-key**. Acceptance requires the matching account and a complete set covering every retained epoch exactly once, including the current epoch; email matching alone grants no key access. If a pending invitation no longer has complete coverage, the owner must provide a fresh handoff before it can be accepted.

Workspace keys rotate by monotonically increasing epoch. Rotation installs exactly one new-epoch wrap for every retained member and can remove members atomically. Retained members keep earlier wraps needed to read mixed-epoch history; new writes must use the current epoch. Removed members lose membership and stored wraps, receive no later wraps, and have their live subscriptions closed. Revocation is forward-only: previously synchronized ciphertext, downloaded plaintext, and content a former member already decrypted remain outside revocation.

## Per-node grants for restricted members

The Share dialog's **People with access** section can give a workspace member read or edit access to one node and its descendant closure. Coverage is derived from current parentage, so later children are included automatically. Read is the default role; edit is explicit. Classes are not grant roots.

Grants target members of the same workspace. An email without an account remains pending until that account exists. The member then syncs the workspace log and holds its workspace key, so grant-based hiding is a user-experience boundary, not confidentiality.

For a restricted member, the relay rejects writes whose declared `affectedNodeIds` fall outside the union of edit-grant closures. This is an honest-client authorization boundary: sealed envelopes expose the declared ids, but a modified client can under-declare them, and placement of a not-yet-materialized create is client-trusted. Use an isolated shared space when the recipient must not receive the source log or key.

Grant state is coordination state, not operation-log state. Revoking a grant removes it from the write guard and inbox immediately; it does not revoke workspace membership or any key epoch by itself.

## Shares hub, revocation, and audit

The **Shares** hub (account popup → Shares, `/shares`) lists public links, per-node grants, and confidential shares with their kind, capability, lifecycle timestamps, snapshot metadata, and view counters. **Shared with me** shows incoming grants and confidential snapshots. **Activity** loads the audit trail on demand. Live shared-space coordination and leader history use their own API rather than snapshot-artifact rows.

Static-share revocation takes effect on the next request. Trashing or permanently deleting a share root revokes its public and confidential artifacts; restoring the node does not reactivate them. **Delete copy** purges the stored ciphertext while retaining minimal audit history. Workspace deletion purges share artifacts and shared-space coordination metadata. Previously downloaded plaintext is outside revocation in every sharing model.

Share audit rows contain the share id, kind, actor where known, timestamp, event, and outcome. They do not contain tokens, token digests, fragment keys, passwords, IP addresses, user agents, titles, or content. Shared-space history separately records creation, revocation, and leader acquire/renew/release metadata.

## Calendar feeds

Published ICS feeds have the same bearer-capability shape as public links, aimed at calendar applications rather than browsers. Feed tokens are stored only as digests, rotation and revocation take effect on the next request, and unknown, revoked, and expired URLs answer the same 404. Feeds expose only supported event fields, never notes, backlinks, or unrelated properties.

Calendar-feed minting is unavailable for keyed workspaces (`409 e2ee_required`), and the server does not render plaintext workspace content as a feed.
