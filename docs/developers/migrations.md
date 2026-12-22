# Notees — Live Data Migrations (developer runbook)

How to converge data the live relay log already carries. Read this before writing
or running any content migration. Companion docs: `architecture.md` (the log/derived
split), `development.md` (the fixture gate + the client lockstep law).

**E2EE is the only mode.** The sync server holds no derived workspace database, never
opens `$e` payloads, and exposes no server-side write/append admin route
(`POST /api/admin/append`, `POST /api/relay/v2/compact`, and the plaintext `migrate-*`
scripts + `migrate-pending.mts` + `scratch-store.ts` + `verify-migration.mts` are all
retired). Every content- or schema-level migration runs through a **keyed client** —
either the opening client's built-in reconcile loop or an operator script riding the
CLI's keyed local session.

## 0. The law that creates migrations

**No backward compatibility**: strict payload schemas reject retired keys outright —
there is no wire compat of any kind. When the model changes, stored state converges by
one of two paths:

| Change shape | Path | Replay cost |
|---|---|---|
| Additive **inside options/metadata JSON** (option `icon`, option `color`) | Old parsers STRIP unknown keys (the option record is non-strict) — syncs through old clients | None |
| Additive **optional field on a strict payload** (`display`, `pinned`, `showInNodeRows`) | New payload key; pre-batch clients **reject** envelopes carrying it → client lockstep first, then append | None |
| **Retired key / moved field** | Fail-loud model bump + client lockstep; any stored-log rewrite runs on a keyed replica (never a server-side plaintext rewrite) | One re-sync |
| **Seed content change** (names, option styles, family shape) | The client seed reconcile loop (below) for missing rows; per-case call for mutating existing seeded rows | None |

**A purely additive store column rides no log migration at all.** When the derived
schema alone gains a column with a convergent default, the change ships as a
`SCHEMA_VERSION` bump + a guarded ALTER in `packages/store/src/schema.ts` (and the
the Flutter schema ladder) — no script, no backup, no epoch bump.

## 1. The two migration kinds

### A. Append-only convergence (no log edit)

The immutable log gains sealed envelopes; every replica applies them in order.

- **Client seed reconcile loop** (`planSeedSweep` in `packages/domain/src/seed-sweep.ts`):
  runs on every keyed client's workspace open. It diffs the full seed manifest
  (system classes, system pages, property schemas, extends edges, `class_property`
  bindings) against the local derived store and authors **only the missing rows**
  through the normal write path, sealed under the workspace key.
  - **Full-manifest coverage is mandatory**: a classes/pages-only sweep leaves
    schema/binding gaps (the 2026-12-10 incident class).
  - **Conflict-preserving**: `class.create`'s conflict arm preserves stored title/icon
    on re-issue; user-authored titles/values are reported as drift, never clobbered.
  - **Mutating EXISTING seeded state is a per-case design-time call** (`.agents/parked-decisions.md`):
    default to a one-time keyed migration script (auditable, dry-run first); a client
    boot self-heal is reserved for exact-label, id-preserving shapes (the
    `styleTaskStatusOptions` precedent).
- **One-time keyed script**: plans from the CLI's synced local store (decrypted in
  memory by the engine), validates every envelope against the strict payload schemas,
  test-applies the batch in order against a scratch `Store` before writing, and
  submits through `LocalWorkspace.submitEnvelope` → sealed `/api/relay/v2/batch`.
  Dry-run by default; `--apply` writes; idempotent (a second run plans nothing).
  Inside the web app, the same pattern powers Workspace settings → General →
  **Migrations** (`apps/web/src/core/migrations/registry.ts`).

### B. In-place rewrite (retired keys / structural log repair)

Reserved for retired wire keys or poison/ghost envelopes that can never apply under the
strict appliers. Because payloads are sealed, an in-place rewrite requires the
workspace key and an **offline replica** — never the live `relay.db` under a running
server:

1. **Back up** `relay.db` + `snapshots/` (stopped stack) to a timestamped copy.
2. **Open every envelope with the workspace key** (`decryptEnvelope`) on the offline
   replica; plaintext envelopes are refused loud.
3. **Rewrite / delete** in one transaction, re-validating every rewritten payload
   against `payloadSchemaFor(opType)`; survivors stay byte-identical (ciphertext
   untouched).
4. **Bump `restore_epoch`** and drop stale snapshots for affected workspaces so every
   client wipes and re-syncs from the migrated log + fresh sealed checkpoint.
5. **Verify** with a fresh full keyed replay (zero `StoreError` throws) before swapping
   the replica back in.

## 2. The surviving operational scripts

| Script | What it does |
|---|---|
| `scripts/gates/verify-e2ee-wire.mts` | Read-only proof of the seal against a running server: logs in, derives the master key from the account password, unwraps each workspace key, pages the relay log, and decrypts + strict-schema-validates every envelope (`VERIFY-E2EE-PASS` / `VERIFY-E2EE-FAIL` naming any plaintext or undecryptable seq) |
| `scripts/migrations/migrate-inbox-title-keyed.mts` | Keyed Path A rename of the bare legacy lowercase `"inbox"` seed literal to `"Inbox"` (`SYSTEM_PAGE_DISPLAY_NAMES`); exact-content match only — a user-authored title is reported as drift, never touched. Dry-run first |
| `scripts/migrations/migrate-rich-text-marks-keyed.mts` | Keyed Path A conversion of explicit `[label](href)` spans and legacy `typed_link` tokens into semantic `link`/`verb` marks on text runs (`migrateAstToRichTextMarks`). Never linkifies bare URLs on existing nodes; idempotent and dry-run first |
| `scripts/migrations/repair-quarantined-node-refs.mts` | Keyed Path A repair for quarantined envelopes with dangling node references: reads the synced local quarantine table (plaintext after engine decrypt) and authors the repair ops through the keyed session |
| `scripts/migrations/sweep-reference-ghosts-keyed.mts` | Keyed Path B ghost-envelope sweep on an **offline replica** (`--data-dir` required, no env default): opens the replica's sealed log via the CLI's custody (`resolveKeyedCrypto`), deletes reference-ghost rows (`scripts/lib/log-refs.ts`), bumps `restore_epoch`, and verifies zero ghosts on re-scan. Live swap is a stopped-container file copy |
| `scripts/reset-test-workspace.mjs` | Disposable test-workspace lifecycle for probes/smokes: default ensures the fixed test workspace exists (minting a fresh wrapped key when absent); `--force` deletes + re-mints it; `--dry-run` prints the plan |
| `scripts/migrations/migrate-relay-to-v4.mts` | Manual offline pre-v4 → v4 `relay.db` upgrade on a **stopped** stack (`--data-dir` required, no env default; dry-run by default, `--apply` writes). Same engine `RelayStorage` runs **automatically at boot** (`NOTEES_RELAY_AUTO_MIGRATE=true` default): backs up `relay.db` + rewritten blobs, preserves all coordination tables + wrapped keys + valid sealed checkpoints + the `seq` high-water mark, and moves pre-v4 envelopes into `legacy_envelope_v3`. Any member client (old or new, no ordering requirement) decrypts them locally via `POST /legacy-catch-up` and publishes a v4 checkpoint that clears the archive (`deployment.md` §7) |

Run migration TS scripts from the repo root with `pnpm --filter @notees/server exec tsx ../../scripts/migrations/<name>.mts …`
(or the CLI's tsx). Content judgments never run on the server.

## 3. Coordination-state migrations: the share-envelope consolidation

Share/grant/confidential rows are relay **coordination** state (never op-log state), so
their consolidation rides no log migration, no epoch bump, and no snapshot patch:

1. **Additive schema.** The unified `share_envelope` table (one row per share across
   `link` / `grant` / `sealed`, CHECK constraints making invalid combinations
   unrepresentable, digest-only tokens) and `share_audit` live alongside the legacy
   `share_tokens` / `node_grant` / `confidential_share` tables.
2. **Dual-write.** Every legacy storage write path also writes the envelope in the same
   call (the sink is constructor-injected into `ShareStorage` / `AuthStorage`).
3. **Idempotent boot backfill.** Server start imports any legacy row the envelope lacks
   (`(legacy_source, legacy_id)` unique index + `INSERT OR IGNORE`), recording no
   duplicate audit events; invariant violations are reported, never inserted.
4. **Read-compare.** `ShareEnvelopeStorage.compareWithLegacy` diffs the stores
   field-by-field; the consolidation suites assert an empty mismatch list across reboots.
5. **Reads are envelope-only.** `GET /s/:token` serves client-sealed artifacts from the
   envelope only (artifact-less links 404); the `NOTEES_SHARE_READS=legacy` plaintext
   rollback switch and `GET /api/sharing/legacy-plaintext` are retired. Revocation
   mirrors into the retained legacy tables so coordination state stays consistent.
6. **Client-side reseal.** `POST /api/sharing/shares/:id/reseal` mints a replacement
   link from client-sealed ciphertext, revokes the predecessor, and chains them via
   `replaces_id`. The server never renders or reseals content.
7. **The table-drop gate.** Dropping `share_tokens` / `node_grant` /
   `confidential_share` and the legacy alias routes is a separate, reversible slice
   gated on: a clean verification window (`compareWithLegacy` empty across reboots with
   dual-write active), all clients on the unified API, and a fresh `relay.db` backup.

The security contract the schema enforces (digest-only tokens, the audit privacy column
set, the honest write-guard boundary) lives in
[sharing-threat-model.md](sharing-threat-model.md).

## Separate durable outbox and pre-separate-outbox downgrade bridge

Client unsent write intent lives in a durable outbox store outside the derived projection:
CLI `<state-dir>/outbox/<workspace-id>.db` (`SqliteOutboxPersistence`, `sync_outbox` +
`outbox_meta`), web OPFS-VFS second database `<workspaceId>-outbox.db` (sql.js fallback:
`notees-outbox/<fileName>.outbox` OPFS sidecar), and Flutter `relay_outbox` (DB v52
`envelope_id`/`error_class` columns). Projection wipes, `reset`, snapshot restores, and
projection file deletion never touch these stores; `local_op_log` in `@notees/store` is
retained solely as a legacy bridge.

When opening with the separate durable outbox, `SyncEngine` runs `migrateLegacyLocalOpLog`: read unpushed `local_op_log` rows →
`insertIgnore` into outbox + re-read id-set verification + `outboxMigratedTo` marker in one
outbox-DB transaction → separate post-verify `local_op_log` cleanup. Every crash cut leaves
`source ∪ destination` unpushed ids unchanged and re-entry idempotent.

**Downgrade to a legacy `local_op_log`-reading binary (rollback):** stop all CLI/`serve` processes on that state
directory first, then export every unacknowledged outbox row (including quarantined ones)
back to `local_op_log` with verified id-set equality:

```bash
node scripts/migrations/export-outbox-to-local-op-log.mjs --state-dir <state-dir> [--workspace <uuid>]
# or explicit pair:
node scripts/migrations/export-outbox-to-local-op-log.mjs --store <store.db> --outbox <outbox.db>
```

The export is non-destructive to the outbox DB and idempotent (`ON CONFLICT` update +
`pushed_at = NULL`). After switching back to the legacy binary, that binary pushes from
`local_op_log` as before (relay and `applied_envelope` envelope-id dedupe prevent duplicate
logical effects).
