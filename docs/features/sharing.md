# Sharing

Sharing a page seals a point-in-time snapshot of its subtree into an unguessable link: your client renders the page, seals the HTML artifact, and uploads only ciphertext — revocation or expiry ends it immediately on the next request. Public sharing is **read-only by design**: anyone holding the link reads that sealed render in a self-contained viewer — no account, no app, no write path. Sharing **with people** is the other half: per-node grants give a workspace member read or edit access to a node and its whole subtree (below). The HTTP endpoints are [api.md](../api.md)'s.

## Create

The node menu (context menu / page header / "…" button) → **Share…** → choose **Snapshot** or **Live** → **Create link**. Your client renders the page's current subtree, seals it with a fresh random key (the key rides only in the URL's `#fragment`, which browsers never send to the server), and attaches the ciphertext to the minted token. The modal shows the full URL with a **Copy** button; every link ever minted for the page lists there (newest first), each revocable on its own. **The link is the whole contract.** No viewer accounts, no permissions matrix — possession of the unguessable URL (with its fragment key) is the capability. No directory listing (unknown, revoked, expired, and unsealed links answer the identical 404), optional expiry, immediate revocation.

- **Snapshot** publishes a sealed, point-in-time HTML copy of the page.
- **Live** registers a **subtree capability key** for that page, seals an initial `{ html, nodes }` bundle under it, and streams subsequent edits to the page and its blocks in real time over a read-only event stream. Revoking the link — or rotating/revoking the subtree key — cuts off future reads immediately.

## What the visitor gets

`GET /s/<token>` answers one self-contained HTML viewer (inline JavaScript + WebCrypto, zero external dependencies) under a strict content-security-policy, `no-store` caching, and a no-referrer policy. The viewer decrypts the sealed artifact locally with the key from the link's `#fragment` and renders the page title, its block tree as nested lists, and its properties — the same projection the HTML export uses ([exporting.md](exporting.md)). A missing key, wrong key, or tampered artifact shows a clear error page, never a partial render; asset tokens stay placeholders (the artifact is text-only by construction). The viewer gets a document, not the app — no app chrome, no write surface of any kind.

**References to nodes outside the shared subtree are redacted before sealing.** A mention, class link, or relation value pointing at anything that is not a descendant of the shared node renders as the neutral "not shared" label — never the target's title, never its raw uuid. A link to a node inside the subtree (including standalone subpages, which the single-file render does not otherwise include) resolves normally. This closes the title-leak a shared page's link into a private node used to be.

## The Shares hub and the manager

Every share in the workspace rides the **Shares** hub (the account popup → Shares, deep-linkable at `/shares`): public links, people grants, and confidential shares in one list — the shared node's icon and name, the kind and capability, created/expiry stamps, the **snapshot export time** for sealed artifacts (or an honest "No sealed artifact (404s)" marker for links that predate sealing), **Open**, and the same inline-confirmed **Revoke**. Top-bar tabs separate this list from **Activity**, which presents the audit trail as its own view and loads it on demand. The hub reads the unified digest-only API: **a link's full URL is shown once, when it is created** (the Share dialog shows it with Copy) — tokens are stored only as cryptographic digests, so older links stay listed and revocable but cannot be re-copied; re-mint instead. **The manager is deliberately small.** No per-link analytics exist beyond the audit trail: the server records share lifecycle and artifact-access events (never viewers, never content), and the UI doesn't pretend otherwise.

## Sharing with people — per-node grants (trusted-circle v1)

The Share dialog's **People with access** section grants a workspace member **read or edit** access to one node and **everything under it** — coverage is the grant root's whole descendant closure, derived at read time over parentage, so children created later are covered automatically (share a project node and the whiteboard child inside it is shared with zero extra grants). **Read is the default role**; edit is an explicit choice. The grantee needs an account on this server: the owner demotes her membership to role **"member"** (restricted) via the workspace's member settings, and an email that matches no account yet rides as a **pending** grant — it starts working the moment someone registers with that email (no invite tokens).

Two enforcement levels, stated honestly (envelope v4):

- **Write is a cryptographic boundary, with zero plaintext routing metadata.** Granting edit access seals a random **subtree key** to the member's X25519 public key and stores only its SHA-256 write-token digest on the server. A restricted member's batch is admitted only when every envelope carries that subtree's `keyId` AND the request presents the matching `X-Write-Capability` bearer token (403 otherwise). After opening `$e`, every receiving client independently checks the sealed `workspace.capability.set` binding and rejects (`SubtreeScopeError`, never applied) any subtree-keyed op whose targets — or create/move destination parent — fall outside the granted root's descendant closure.
- **View is a UX boundary.** A restricted member holds the workspace key (the op log is the sync boundary), so hiding is not confidentiality: the app shows her the **Shares hub's "Shared with me"** list, gates hover previews of out-of-closure nodes to an honest "not shared with you" chip, and the server + client appliers stop her WRITES outside the closures.

Grants are coordination state, not op-log state, and manage like shares: the Share dialog lists them per node with per-grant Revoke; revocation drops the grant from the write-guard and every inbox immediately.

## Confidential shares — password-sealed reads for non-members

The Share dialog's **Confidential share** section is for someone with **no access to this workspace at all**: the subtree render is sealed client-side with a key derived from a **password you share out of band** (scrypt → AES-GCM — the Bitwarden-Send / Proton link-password pattern). The server stores only the ciphertext and the KDF salt/params; **the password never reaches any route**, and the addressee needs nothing but an account matching the recipient email and the password — the **Shares hub's "Shared with me"** carries the row under a lock, and opening prompts for the password: decryption happens locally, GCM auth fails loudly on a wrong password (never a partial render), and the render rides a sandboxed iframe. Honest limits: it is a point-in-time seal (re-publish to refresh), and **edit** over confidential shares stays parked (the shadow-workspace bridge).

Headless: `POST /api/confidential-shares {nodeId, recipientEmail, displayName, artifact, salt, kdf}` → `{share}`, `GET /api/confidential-shares/inbox`, `GET /api/confidential-shares/:id/artifact` (ciphertext + salt + kdf, addressee only), `DELETE /api/confidential-shares/:id`. The grant routes above ride the same file. See [api.md](../api.md).

## Revoke and expiry

Revocation is immediate: the next request on that link 404s. Because the server never reads workspace content, trashing a page in the app does **not** revoke its links automatically — revoke the link in the Share dialog or the Shares hub. Minting may also set an `expiresAt` (API/CLI option) after which a link dies on its own.

## Links without a sealed artifact

Server-rendered plaintext shares are retired: `/s/<token>` serves **only client-sealed artifacts**, and artifact-less links answer 404. The Shares hub marks them ("No sealed artifact (404s)") and offers **Re-publish sealed**: your client re-renders the live subtree, seals a replacement artifact, and the server mints the replacement link (its full URL is shown once) and revokes the predecessor — the refresh is always client-side, because the server cannot read or reseal encrypted content. Snapshot artifacts are immutable and labeled with their export time in the hub; refreshing one means re-publishing the same way.

## The threat model, honestly

Possession of the link IS the capability — treat a shared URL like a password: anyone it reaches can read the page until you revoke. There is no directory listing: tokens are 24 random bytes (base64url) stored only as SHA-256 digests (a server-database leak does not leak live links), and unknown, revoked, expired, and unsealed links answer the *same* 404, so nothing can be enumerated or probed. Share state lives in the sync server's coordination database — it is deliberately NOT operation-log state (nothing about an expiry or a revocation belongs in the semantic graph every client converges on). Only the server's default workspace can be shared, and only its owner/admin (or the operator key) can mint, list, or revoke. The full normative contract — including the audit privacy rules and the honest limits of the restricted-member write guard — is the developer runbook `docs/developers/sharing-threat-model.md`.

**The audit trail.** Every share lifecycle event — created, refreshed, revoked, expired, artifact opened, access denied, migrated — is recorded with the share's id, kind, actor (where known), timestamp, and outcome, and NOTHING else: never tokens, keys, passwords, IPs, user agents, titles, or content (there is no column that could hold them). The hub's **Activity** tab reads it (`GET /api/sharing/audit`, owner/admin only); events are kept for the deployment's life, export is that route, and deletion rides workspace deletion — there is no per-row deletion, so the trail cannot be selectively laundered.

**What is parked.** **Edit** over confidential shares (the shadow-workspace bridge: a mirrored subtree in its own workspace, kept in step by a bidirectional client-side converter) stays parked: the read half above ships the confidential-delivery story, and the trusted-circle grants cover collaborative editing for members. Collaborative editing over public links stays parked with it: the public link is read-only, people grants are the members' write path.

Headless: `POST /api/shares {nodeId, expiresAt?}` → `{share: {token, urlPath, …}}`, `PUT /api/shares/:token/artifact {ciphertext}`, `GET /api/shares?nodeId=`, `DELETE /api/shares/:token` (see [api.md](../api.md)).
