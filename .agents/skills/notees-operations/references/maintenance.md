# Maintenance

Canonical: `docs/developers/deployment.md`.

## Routine

- **Image updates:** pull/build → `docker compose up -d` → smoke
  (`references/health-checks.md`). Version = the checkout: `git checkout <release> && docker compose build`
  when you don't want `:latest`.
- **Re-check `.env`** against `.env.example` after pulls — LAN ports and
  `NOTEES_CORS_ORIGIN` defaults changed meaning over time; loopback-only
  defaults are intentional on a host shared with other services.
- **Disk:** watch `config/notees/sync/relay.db` (append-only — bound it with
  `POST /api/admin/prune`, the snapshot-covered log prune with a retention
  tail; runbook: `docs/developers/deployment.md` "Log pruning") and
  `workspaces/*/assets/` (CAS growth); clean up `/tmp` migration backups
  (`/tmp/notees-backup-*`) once a restore is no longer plausible.
- **Compose hygiene:** both services `restart: unless-stopped`; after host
  reboots verify `tailscale serve status` still maps the tailnet ports
  (8378/443 → web, 8377/8443 → sync).

## Key rotation

Set a new `NOTEES_API_KEY` (shape `/^nk_[A-Za-z0-9_-]{32}$/`) and recreate the
container, or replace `api_key.txt` (mode 0600) with the server stopped.
Actor identity derives from the key — rotation changes the actor id for
future API writes.

## Snapshots + pruning

Keyed clients upload sealed snapshots (`PUT /snapshot/data`); `POST
/api/relay/v2/compact` is retired (404). **Retention is one per workspace**:
every accepted `saveSnapshot` writes `sealed = 1` and prunes the workspace's
older snapshots (rows + files) at save time. Once a log is pruned via
`POST /api/admin/prune`, `snapshots/<id>.db` is load-bearing (pre-prune state
cannot replay from seq 0) — never delete a pruned workspace's checkpoint, and
keep `snapshots/` in every backup. `relay.db` deletion is data loss, full stop.

## Health of the law

Any change to how the stack is deployed, backed up, or migrated updates
`docs/developers/deployment.md` / `migrations.md` and this
skill's references in the same pass — docs and skills are part of the change.
