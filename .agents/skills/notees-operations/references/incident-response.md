# Incident response

Canonical: `docs/developers/migrations.md` + `deployment.md`.
Escalation discipline (when to roll back, postmortem) per the
`deployment-runbook` skill; these are the Notees-specific failure modes.

## First moves

1. `docker compose ps` — are both containers up/(healthy)? Web down but sync
   healthy ⇒ web image/config; both down ⇒ data or host.
2. `docker compose logs --tail=200 notees-sync` (errors reach stderr even with
   `NOTEES_LOG=false`).
3. What changed? Last deploy / last migration / disk pressure on
   `./config/notees`.

## Known failure modes + fixes

- **Client "Derived DB newer than code" hard error at open** — a client
  rollback crossed a store migration. Fix: re-deploy the newer client or wipe
  the client-local store and re-sync from the relay (if unpruned) / re-open
  from the sealed checkpoint.
- **Clients keep old state after a log rewrite** — the restore epoch was not
  bumped on the offline replica. Fix: bump `restore_epoch` +
  `docker compose restart notees-sync` (migrations.md).
- **Client local store corrupted / poisoned** — use **Resync now** in the
  client's Sync details (wipes the client-local projection and rebuilds from
  the relay). If the relay log is pruned (`prunedEnvelopeCount > 0`), a
  from-scratch rebuild refuses by design — restore the sealed checkpoint +
  tail instead; never wipe `relay.db`.
- **Clients out of sync after any of the above** — the restoreEpoch change
  triggers full client resync (`resyncFromEpochChange`); check the sync dot /
  conflict history modal.
- **Lost API key** — bootstrap regenerates only when no env var and no
  `api_key.txt` exist; restore from backup or set `NOTEES_API_KEY` explicitly.
  Rotation = set the new env var (actor id derives from the key).
- **429 / ingest rejects** — rate limits: ≤30 k envelopes/min/workspace,
  10 k req/min/IP; relay batch ≤1000 envelopes/≤1 MB. Back off, chunk
  smaller. Plaintext envelopes 422 (`$e` required) and plaintext CAS uploads
  422 (`encrypted=1` + `mimeType` + `iv` required) — update any old client.
- **Snapshot restore misbehaving** — a `sealed: false` snapshot meta is
  refused loud by E2EE clients; confirm clients hold the workspace key and
  that `snapshots/<id>.db` matches the `snapshot` row in `relay.db`.

## Hard don'ts

- Never edit or copy `relay.db` with the server running.
- Never run a migration script without the dry-run first (they default to it;
  `--apply` is explicit).
- Never bump/reset anything (restore epoch, snapshots) without the backups.md
  backup taken first.
