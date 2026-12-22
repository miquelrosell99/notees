---
name: notees-operations
description: Operate a Notees deployment — the notees-sync (:8377) + notees-web (:8378) docker compose stack with data under ./config/notees/. Use when deploying, upgrading, restarting, health-checking, rolling back, backing up, migrating, monitoring, or troubleshooting the Notees stack on a host managed by an orchestrator. Covers deployment, health checks, logs, rollback, database migrations, backups, monitoring, incident response, and maintenance.
---

# Notees operations

Production stack = two containers from `compose.yaml`:

- `notees-sync` — image `ghcr.io/miquelrosell99/notees-sync`, host port 8377, volume `./config/notees/sync:/data`
- `notees-web` — image `ghcr.io/miquelrosell99/notees-web`, host port 8378 (nginx :80), `depends_on: service_healthy` on sync

Data layout under the bind-mounted data dir (canonical
`docs/developers/deployment.md`): `relay.db` (**THE authority** — sealed
envelope log, snapshot metadata, asset index, coordination tables,
restore_epoch), `api_key.txt` (mode 0600), `snapshots/<id>.db` (opaque
client-sealed checkpoints — **load-bearing once a log is pruned**),
`workspaces/<ws>/assets/<hash[:4]>/<hash>` (sealed CAS bytes).
**There is NO `derived/` directory** — the server is zero-knowledge; derived
SQLite stores live exclusively on keyed clients.
**`relay.db` + `snapshots/` + `workspaces/` + `api_key.txt` = the whole dataset.**

## Non-negotiable laws

1. **Never edit or copy `relay.db` while the server is running** — stop the
   container first (or use the snapshot endpoints).
2. **Compose carries the build contexts** — development flow: `docker compose
   build && docker compose up -d`, so the deployment always runs the LOCAL
   codebase (no stray tags). Pull-based hosts track `:nightly` (the moving
   per-push channel) or pin `:latest` for stable releases only (default pull
   policy, left alone; channels per `docs/developers/deployment.md`).
   Releases are published to ghcr per `docs/developers/deployment.md` for
   other users; never re-tag.
3. **After any log-rewriting migration (on an offline replica):** bump the
   restore epoch **and** `docker compose restart notees-sync` — clients wipe
   and re-sync on the epoch change (`migrations.md`).
4. **Client store downgrade is unsupported** — a client derived DB newer than
   the client code is a hard error at open; the way back is a backup restore
   or a fresh re-sync from the relay.
5. **Never re-tag a release.** Same-day correction = next patch tag.
6. **Fleet-agnostic artifacts** — never hardcode host names, IPs, or tailnet
   names; write `<host>`, `<tailnet>`, `<lan-ip>`, "the host". Real
   values live only in gitignored `.env`.
7. **Deployment and rollback discipline follows the `deployment-runbook`
   skill** — pre-deployment checklist, health checks before/after, rollback
   triggers and postmortems. If it is not installed in this environment, fetch
   and follow it from GitHub:
   <https://github.com/majiayu000/claude-skill-registry/blob/main/skills/data/deployment-runbook/SKILL.md>

## Read by topic

| Topic | Reference | Canonical runbook |
|---|---|---|
| Deployment | `references/deployment.md` | `docs/developers/deployment.md` |
| Health checks | `references/health-checks.md` | `deployment.md` |
| Logs | `references/logs.md` | `deployment.md` |
| Rollback | `references/rollback.md` | `docs/developers/deployment.md` |
| Database migrations | `references/database-migrations.md` | `docs/developers/migrations.md` |
| Backups | `references/backups.md` | `deployment.md` |
| Monitoring | `references/monitoring.md` | `deployment.md` |
| Incident response | `references/incident-response.md` | `migrations.md`, `deployment.md` |
| Maintenance | `references/maintenance.md` | `deployment.md` |

The end-to-end smoke after any deploy or restart:
`node scripts/screenshots/verify-min.mjs` (runnable from any cwd — it
self-locates the stack dir, API key, admin password, and workspace: env →
repo root) → expect
`VERIFY-PASS`. Env overrides: `NOTEES_STACK_DIR`, `NOTEES_API`/`NOTEES_WEB`,
`NOTEES_API_KEY` (+`_FILE`), `NOTEES_ADMIN_PASSWORD` (+`_FILE`),
`NOTEES_ADMIN_EMAIL`, `NOTEES_WORKSPACE`, `NOTEES_VERIFY_OUT`.

**Migrations run through a keyed client** (`docs/developers/migrations.md`):
the server has no content routes, no derived DB, and no `/api/admin/append`
or `/api/admin/convergence` endpoints. Missing seeds heal automatically via
the opening keyed client's `planSeedSweep` reconcile; surgical Path A
repairs (`scripts/migrations/repair-quarantined-node-refs.mts`,
`scripts/migrations/migrate-inbox-title-keyed.mts`) ride the CLI's keyed
`LocalWorkspace` (`submitEnvelope` → sealed `/api/relay/v2/batch`); Path B
rewrites (`scripts/migrations/sweep-reference-ghosts-keyed.mts`) run on a stopped-stack
replica and verify with a fresh keyed replay. Verify the wire seal with
`scripts/gates/verify-e2ee-wire.mts`.
