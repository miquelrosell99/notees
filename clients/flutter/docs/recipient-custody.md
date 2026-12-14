# Recipient custody

Flutter uses the relay's recipient-key API for account and workspace encryption.
The account master key still unlocks all local custody; private agreement keys
and plaintext workspace keys never leave the client.

## Account identity and fingerprints

Opening the encryption-identity section lazily reads `GET /auth/keys`. If the
account has no identity, Flutter generates a P-256 ECDH pair, wraps the private
JWK under the account master key, and publishes it with `POST /auth/keys`.
Existing private bundles must open under the current master key and the public
fingerprint must match the canonical-JWK SHA-256 value.

The workspace manager displays the account's public fingerprint and each
inviter's fingerprint. Verification is an explicit per-server, per-account
choice stored against the exact fingerprint. Accepting an invitation requires
that verified inviter fingerprint; changing a key returns the row to
**Unverified**.

## Invitations and workspace creation

Incoming invitations show **Waiting for the owner to hand off your key** while
`awaiting-key` has no recipient wrap. Acceptance stays disabled in that state
and while the inviter is unverified. A valid wrap is opened locally before
`POST /invitations/:id/accept`; acceptance then refreshes workspace custody and
membership.

Creating a workspace generates a fresh workspace key and a client-chosen id.
`POST /workspaces` includes the mandatory epoch-0 `recipientWrap` for the
creator. The raw key enters only the in-memory keyring.

## Epoch keyrings and removal

`GET /workspaces/:id/keys` opens every caller wrap with its own workspace,
recipient, and epoch context. A creator's legacy singleton `wrappedKey` also
opens as epoch 0 when present, including alongside later recipient wraps.
Relays without the recipient endpoint use the singleton endpoint directly.

New envelopes, snapshots, and assets refresh custody before writing and seal
under the relay's current epoch. Removed members therefore fail closed instead
of reusing a cached old key. Historical envelopes, snapshots, and assets select
the key named by their own epoch. A live read that encounters an unknown new
epoch refreshes once and retries.

Snapshot metadata and asset metadata carry `keyEpoch`; asset downloads also
honor `x-notees-asset-key-epoch`. Asset API paths are relative to the configured
`/api` base URL (`/assets`, not `/api/assets`).

## Live verification

`test/recipient_live_server_test.dart` spawns the real Node relay on an
ephemeral loopback port with a fresh data directory. It drives two accounts
with distinct master and identity keys through pending invitation, identity
publication, owner handoff, acceptance, epoch-0 and epoch-1 writes, rotation,
snapshot and asset sealing, and removal at epoch 2.

Run from `clients/flutter` after building the monorepo server:

```sh
flutter test test/recipient_live_server_test.dart
```

The test uses real loopback HTTP and skips only when the built server or the
Linux runtime is unavailable.
