# E2EE sharing overhaul

Status: approved for end-to-end implementation by the owner on 2026-12-14.

Revision 1: rotation uses random keys per epoch with `keyEpoch` on encrypted
envelopes, snapshots, and assets, plus per-recipient wraps for every readable
epoch. This supersedes rotate-and-reseal for this work: sealing a later key in
the old log would disclose it to removed members, while rewriting history is
unnecessary. Recipient wrapping uses P-256 ECDH, HKDF-SHA256 with workspace /
recipient / epoch context, the existing AES-256-GCM key seal, and SHA-256 public
key fingerprints, with fixed cross-runtime known-answer vectors.

## Goal

Make every Notees sharing mode work with mandatory E2EE, with explicit snapshot
lifecycle, secure recipient key delivery, and live collaboration isolated from
the source workspace's operation log.

## User stories and acceptance criteria

- As an owner, I can publish from a keyed workspace and a reader can decrypt the
  result without the relay ever receiving plaintext or the fragment/password.
- As an owner, shared mentions and relations never resolve titles or ids outside
  the exported subtree, in both public-link and confidential artifacts.
- As an owner, refresh, expiry, revocation, source deletion, workspace deletion,
  access limits, and artifact purging have deterministic server-side behavior.
- As an owner, I can generate a strong confidential-share passphrase and deliver
  it separately from the share.
- As a recipient, I can verify my public-key fingerprint and receive a workspace
  key wrapped specifically for my account; another account's wrap is useless to
  me.
- As an owner, I can rotate a workspace to a new key epoch and remove a member
  from future epochs without changing what they could already read.
- As a collaborator, I can open and edit an isolated shared subtree online and
  offline. Its log carries only shared content and uses an independent key;
  changes converge back to the source through the keyed client mirror without
  granting access to the source log.
- As a user of CLI, GTK, or Flutter, I can open workspaces shared through the
  recipient-key model and continue syncing after epoch changes.
- Every shipped behavior has regression coverage, user and developer docs, a
  changelog entry, and the applicable cross-client gates.

## Target architecture

### Published snapshots

One atomic owner-authenticated publish request carries ciphertext and lifecycle
policy. The relay stores no plaintext node projection dependency and no raw
bearer token. The client generates a fresh artifact key, binds authenticated
metadata to the artifact, and distributes the key only in the URL fragment or
through the confidential passphrase KDF. Updates rotate the capability by
default. The source revision is explicit. Expiry denies access; purge deletes
ciphertext while preserving the minimal audit tombstone.

### Recipient key custody

Accounts generate encryption keypairs client-side. Private keys remain wrapped
under the account master key; public keys are fingerprint-verifiable. Workspace
keys are wrapped per recipient and epoch. Membership/authorization and key
delivery are separate states. Existing single-wrap workspaces migrate without
changing their current key or log. Rotation is forward-only: removed members
retain whatever they already synced and receive no later epoch wrap.

### Live shared spaces

A shared subtree becomes a separate workspace and operation log with an
independent key. Recipients sync only that log. A keyed owner-side mirror maps
source and shared node ids and reconciles changes in both directions, preserving
op identity where possible and preventing reflection loops. The source log and
key never become available to recipients. Edit authorization is enforced at the
shared workspace boundary; read-only recipients receive no write capability.

### Legacy retirement

Backfill and verify the consolidated share records, remove the raw-token table
and transition aliases, and update every caller to the unified API. Legacy
plaintext publications are resealed or revoked by the cutoff; no plaintext
publishing path remains.

## Implementation slices

1. Keyed publish, complete redaction, delete/workspace lifecycle, and real E2EE
   integration tests.
2. Atomic digest-only publication, old-path retirement, source revision,
   authenticated metadata, refresh, expiry/deletion, access limits, generated
   passphrases, and purge.
3. Account encryption identities, per-recipient/epoch key wraps, fingerprint
   verification, invitation handoff, removal, and rotation.
4. Isolated shared-space creation, recipient onboarding, bidirectional keyed
   mirror, offline convergence, and management UI.
5. CLI/GTK/Flutter custody and epoch lockstep, all workspace documentation,
   full gates, visual QA at 1440/768/390, deployment smoke, and publish watch.

## Decisions and tradeoffs

- Keep snapshot publication and live collaboration as separate products; their
  freshness and revocation semantics differ by design.
- Prefer isolated shared logs over filtered access to one workspace-wide log;
  the mirror complexity buys actual read isolation and a meaningful write
  boundary.
- Prefer forward-only revocation over attempts to erase downloaded plaintext or
  previously synced history.
- Preserve the current single-wrap workspace as the owner's migration path;
  recipient grants are additive coordination records, not semantic graph ops.
- Reject server-side resealing, plaintext node validation for sealed publishes,
  and client-declared ids as a confidential per-node authorization model.

## Assumptions

- "100%" covers the five implementation stages in the approved summary and the
  concrete defects found in the assessment, including companion-client custody
  compatibility and end-to-end verification.
- Public artifacts remain static, scriptless HTML; live rich collaboration uses
  shared spaces.
- Snapshot refresh rotates the link by default so old capabilities cannot fetch
  later revisions.
- Envelope v3 gains an additive `keyEpoch` (legacy ciphertext means epoch 0),
  with a mixed-epoch canonical fixture and TS/GTK/Flutter/CLI lockstep. Payload,
  snapshot, and asset AEAD layouts stay unchanged; epoch selection rides the
  outer metadata.

## Verification and landing

Run focused red-green tests per slice, then the complete TS gate, GTK and
Flutter suites, CLI tests, and protocol fixture/conformance checks. Exercise a
real two-account keyed flow from invitation through publication, offline edit,
rotation, and revocation. Capture changed sharing surfaces at the three fleet
viewports. Land from the worktree onto the freshest main, redeploy only the
changed dev services, run `verify-min.mjs`, follow the publish run to terminal
status, and remove this proposal and worktree once all work has shipped.
