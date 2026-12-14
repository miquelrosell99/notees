# Backups

Canonical: `docs/developers/deployment.md`.

## What the dataset is

`relay.db` (the authority: sealed envelope log + snapshot metadata + asset
index + coordination tables + restore_epoch) + `snapshots/<id>.db` (opaque
client-sealed checkpoints — **required once a log is pruned**) +
`workspaces/<ws>/assets/…` (sealed CAS bytes) + `api_key.txt` (mode 0600).
There is no `derived/` directory on the server.

## File-level backup (the operator path)

**Server stopped** (never copy `relay.db` live):

```sh
docker compose stop notees-sync
ts=$(date +%Y%m%d-%H%M%S)
cp -a config/notees/sync "/tmp/notees-backup-$ts"        # or your backup target
docker compose start notees-sync
```

Restore = the reverse (server stopped), then `docker compose up -d` and run
the smoke. After restoring a pre-migration backup, see rollback.md.

## Client-sealed checkpoints

- Keyed clients upload sealed checkpoints automatically (`PUT /snapshot/data`,
  single or multipart part+commit; `sealed = 1` always).
- `GET /api/relay/v2/snapshot/data?workspaceId=…` downloads the sealed blob.
- `POST /api/admin/prune` prunes log envelopes already covered by a sealed
  checkpoint (retention tail). Never prune without a verified sealed
  checkpoint in `snapshots/` — pre-prune history is unrecoverable without it.
- `POST /api/relay/v2/compact`, `POST /api/workspaces/:id/clone`, and
  `PUT /snapshot/data?mode=import` are retired (404 / 422). Duplicating and
  importing ride keyed clients (the web Import modal / clone engine, the CLI).

The `restoreEpoch` mechanism is implemented but has **no operator route yet**
— plain file restore is the documented path.

## Not backups

- There is **no `notees export` backup command**; the web UI's JSON archive
  export is a view-shaped exchange format, not a dataset backup.
- `docker compose exec notees-sync cat /data/api_key.txt` — back the key up
  with the dataset; losing it means new bootstrap generates a new key and the
  actor identity changes.
