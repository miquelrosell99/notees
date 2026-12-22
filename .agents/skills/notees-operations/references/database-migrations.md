# Database migrations

Canonical: `docs/developers/migrations.md` — read it before touching live
data. Two distinct kinds:

## 1. Derived-store schema migrations (code)

`packages/store/src/schema.ts` `SCHEMA_VERSION`, gated by
`PRAGMA user_version`, plus the Flutter local schema ladder. Additive is
safe; **newer-than-code = hard error at open on that client — re-deploy the
newer client or wipe + re-sync**. A breaking wire change additionally bumps
PROTOCOL_VERSION + WS_PROTOCOL_VERSION + fixtures with the client lockstep.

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
     StoreError) + `scripts/gates/verify-e2ee-wire.mts` + `verify-min.mjs`.

## Pre-v4 → v4 relay schema cutover (automatic at boot)

`RelayStorage` auto-detects a pre-v4 `relay.db` (`envelope.op_type`,
`snapshot.hlc_physical`, `compaction_segment.up_to_hlc_physical`) before
opening the log, backs up `relay.db` (`VACUUM INTO`) + rewritten blobs to
`<data-dir>/pre-v4-backup-<ts>/`, preserves all coordination tables + wrapped
epoch-0 keys + valid `sealed = 1` checkpoints (stripping retired rotated-blob
epoch headers), preserves the `seq` high-water mark, and moves pre-v4
envelopes into `legacy_envelope_v3`. Normal `docker compose pull && docker
compose up -d` / `deploy-prod.sh` needs no manual step. **No old-device-first
ordering:** any member client (existing or brand-new) seeing `legacyMaxSeq >
cursorSeq` pulls `POST /legacy-catch-up`, decrypts locally under the legacy
`<id>.<workspaceId>` AAD, applies the rows, and uploads a v4 sealed checkpoint
that clears the archive for all future devices. `NOTEES_RELAY_AUTO_MIGRATE=false`
opts out (fail loud); `scripts/migrations/migrate-relay-to-v4.mts --data-dir <dir> [--apply]`
is the stopped-stack manual/dry-run path. **Never delete `relay.db` on a host
with live accounts**, and never roll back to a pre-v4 binary without restoring
its pre-v4 backup. Note that `:latest` on ghcr only moves on stable `v*` tags —
hosts tracking `:latest` stay on the prior stable release until a new `v*` tag
publishes, whereas `:nightly` carries every merged main push.

## Surviving scripts

`scripts/gates/verify-e2ee-wire.mts`, `scripts/migrations/migrate-inbox-title-keyed.mts`,
`scripts/migrations/repair-quarantined-node-refs.mts`,
`scripts/migrations/sweep-reference-ghosts-keyed.mts`,
`scripts/migrations/migrate-relay-to-v4.mts` — catalogued in
`docs/developers/migrations.md` (the plaintext `migrate-*` scripts and
`migrate-pending.mts` are retired).

## Lockstep ordering

TS reference change → Flutter port + tag → **then** the live
migration. Option-record additions may migrate before the clients land.
