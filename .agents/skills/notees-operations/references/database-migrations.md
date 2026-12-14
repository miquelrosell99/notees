# Database migrations

Canonical: `docs/developers/migrations.md` — read it before touching live
data. Two distinct kinds:

## 1. Derived-store schema migrations (code)

`packages/store/src/schema.ts` `SCHEMA_VERSION`, gated by
`PRAGMA user_version`, plus the GTK/Flutter local schema ladders. Additive is
safe; **newer-than-code = hard error at open on that client — re-deploy the
newer client or wipe + re-sync**. A breaking wire change additionally bumps
PROTOCOL_VERSION + WS_PROTOCOL_VERSION + fixtures with the three-client
lockstep.

## 2. Live-log data migrations (E2EE-only)

The standing law: **no backward compatibility**, and **all content/schema work
runs through a keyed client** — the server has no derived DB and no
`/api/admin/append` route.

**The asymmetry that decides the strategy**: keys inside
option/metadata JSON *strip* safely on old clients (no migration needed);
**new keys on strict payloads are *rejected*** by pre-batch clients →
lockstep first.

- **Kind A — append-only:** the opening client's `planSeedSweep` reconcile
  (missing seeds) or a one-time keyed script riding `LocalWorkspace`
  (`resolveKeyedCrypto` custody, scratch-store test-apply, dry-run default,
  `submitEnvelope` → sealed `/api/relay/v2/batch`). Idempotent.
- **Kind B — in-place rewrite on an offline replica:**
  1. Stop the stack; back up `relay.db` + `snapshots/`.
  2. Open every envelope with the workspace key on the replica
     (`decryptEnvelope` refuses plaintext).
  3. Rewrite/delete in one txn; re-validate through `payloadSchemaFor`;
     survivors byte-untouched.
  4. Bump `restore_epoch` — **without it, `applied_envelope` id-skips the
     rewritten envelopes and clients silently keep the old derivation.**
  5. Drop stale snapshots (or publish a fresh sealed checkpoint from a keyed
     client after re-sync) and swap the replica in (stopped stack).
  6. `docker compose up -d`; verify with a fresh full keyed replay (zero
     StoreError) + `scripts/verify-e2ee-wire.mts` + `verify-min.mjs`.

## Surviving scripts

`scripts/verify-e2ee-wire.mts`, `scripts/migrate-inbox-title-keyed.mts`,
`scripts/repair-quarantined-node-refs.mts`,
`scripts/sweep-reference-ghosts-keyed.mts` — catalogued in
`docs/developers/migrations.md` (the plaintext `migrate-*` scripts and
`migrate-pending.mts` are retired).

## Lockstep ordering

TS reference change → GTK + Flutter ports + tags → **then** the live
migration. Option-record additions may migrate before the clients land.
