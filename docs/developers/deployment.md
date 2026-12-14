# Notees — Deployment (developer)

Self-hosting the Notees server (`@notees/sync`): a single-binary Fastify server with an
embedded SQLite relay log and per-workspace derived databases. Companion docs:
[architecture.md](architecture.md) (the system), [development.md](development.md)
(hacking), [README.md](README.md) (the companion clients — each owns its releases).

**Security posture.** The server carries accounts and sessions (the web app signs in;
the initial setup creates the admin account), an operator API key for headless access,
and per-user coordination state. Workspace content is end-to-end encrypted, and
**workspace keying is unconditional**: `POST /workspaces` and the clone route always
answer 422 `keying_required` without a `wrappedKey` bundle — the `NOTEES_REQUIRE_KEYED`
env is retired (setting it is a no-op) and there is no plaintext-creation path; only
Clients seal envelopes and snapshots
under the workspace key before upload (the `{"$e": …}` envelope slot), and the server
stores only the opaque wrapped key: server-side content reads answer 404 for every
workspace, so the operator can never read content. History written before keying
stays plaintext until the one-time `scripts/migrate-e2ee.mts` seals it in place —
the operation log is immutable, and keying applies from a workspace's creation,
never retroactively. Everything below was verified against
`apps/server/src/config.ts`, `auth.ts`, `relay-storage.ts`, `assets.ts`, and
`workspace-store.ts`.

## 1. Requirements

- **Node 22** (`engines.node >=22`). There is no published package — you run
  from source, from a local tsup build, or as a container (see the Docker + Compose
  section below).
- **pnpm 9** (`packageManager: pnpm@9.0.0`) for install/build; enable via Corepack.
- **better-sqlite3** is a native module. Prebuilt binaries cover common glibc platforms;
  on musl/alpine or exotic arches you need Python 3, make, and g++ for node-gyp.
- The **web client** (`@notees/web`) is a vite dev app today — the server does not serve
  a built frontend. Run `pnpm --filter @notees/web dev` and point it at the server, or
  use the CLI.

## 2. Running

From source (development):

```sh
pnpm install
pnpm --filter @notees/server dev        # tsx watch src/server.ts
```

Directly (single run from source, no watcher):

```sh
pnpm --filter @notees/server exec tsx src/server.ts
```

Via tsup build (how a deployment would run it):

```sh
pnpm install
pnpm --filter @notees/server build      # tsup → apps/server/dist/server.js (bundled,
                                        # better-sqlite3 kept external)
node apps/server/dist/server.js
# or: pnpm --filter @notees/server start
```

The CLI (`clients/cli`, a root workspace project) builds the same way:
`pnpm --filter @notees/cli build` → `clients/cli/dist/cli.js` (exposed as
the `notees` bin).

First boot prints the generated API key once to stderr and persists it (see the
Data directory layout section).

## 3. Configuration

All server configuration is environment variables (`apps/server/src/config.ts`,
`loadConfig`). No config file exists.

| Variable | Default | Meaning |
|---|---|---|
| `NOTEES_DATA_DIR` | `./data` (resolved cwd-relative) | Root for the relay log, snapshots, derived DBs, CAS asset bytes, and the bootstrap key file |
| `NOTEES_API_KEY` | — | Bootstrap key, shape `nk_` + 32 base64url chars (`/^nk_[A-Za-z0-9_-]{32}$/`). When absent, the key file is used; when that is absent, a key is generated and persisted. An invalid value is a fatal startup error |
| `NOTEES_PORT` | `8377` | Listen port |
| `NOTEES_HOST` | `0.0.0.0` | Listen host. For a single machine, set `127.0.0.1` (see the Security notes) |
| `NOTEES_LOG` | `true` | pino request logging; `false` disables |
| `NOTEES_RELAY_BATCH_PER_MINUTE` | `30000` | Envelopes per workspace per minute accepted by the relay (429 past it) |
| `NOTEES_GLOBAL_REQ_PER_MINUTE` | `10000` | Global fallback limit, requests/min/IP (WIRE.md) |
| `NOTEES_MAX_MEDIA_BYTES` | `52428800` (50 MB) | Upload cap, media sniffed by magic bytes (jpeg/png/webp/audio) |
| `NOTEES_MAX_DOCUMENT_BYTES` | `104857600` (100 MB) | Upload cap, documents (pdf/epub) |
| `NOTEES_CORS_ORIGIN` | — (desktop origins only) | Comma-separated browser origins allowed to call the API cross-origin (web client served from another origin/port). The Tauri desktop shell's webview origins (`http://tauri.localhost`, `tauri://localhost`) are ALWAYS allowed — fixed, unspoofable, header-auth — no config needed for the desktop app. `*` allows any origin — LAN-trusted deployments only. Beyond the desktop origins, absent → no CORS headers: same-origin and CLI clients unaffected, browsers denied |
| `NOTEES_SIGNUP_ENABLED` | off | Open registration: `POST /api/auth/signup` creates non-admin accounts and the login screen shows "Create one". Accepts `1`/`true`/`yes`/`on`. Off → the route answers 404 and the client hides the link |
| `NOTEES_SHARE_READS` | `envelope` | The share read source: `envelope` serves the unified share surface from the consolidated digest-only table; `legacy` is the rollback switch — reads come from the retained legacy tables while dual-write stays active, so flipping back is zero-data-movement |
| `NOTEES_LEGACY_SHARE_CUTOFF` | — (none announced) | Epoch millis. Past it, link shares still serving server-rendered PLAINTEXT are revoked (never deleted) and listed to the owner at `GET /api/sharing/legacy-plaintext` — the sealed-only migration's enforcement arm. Resealing is client-side (`POST /api/sharing/shares/:id/reseal`); the server never reseals E2EE content |

Workspace keying has **no** env row: `POST /workspaces` and the clone route always
require a `wrappedKey` bundle (422 `keying_required` before anything is minted — the
retired `NOTEES_REQUIRE_KEYED` env is ignored in every spelling). Bundles are minted
client-side in the browser's Web Crypto — a secure context: plain-http clients cannot
mint one (§10). The exemption allowlist and the internal test seam retired with the
E2EE-only removal — `keying-gate.test.ts` pins their absence in every spelling.

CLI environment (for clients, `clients/cli`'s `src/cli.ts`): `NOTEES_SERVER` (server URL),
`NOTEES_API_KEY` (the same `nk_` key; flags `--server`/`--key` override),
`NOTEES_STATE_FILE` / `NOTEES_CONFIG_FILE` (default homes
`~/.local/share/notees/state.json` and `~/.config/notees/config.json` — the XDG split;
a legacy `~/.notees/` migrates on first use).

## 4. Data directory layout

Everything the server owns lives under `NOTEES_DATA_DIR`:

```
<NOTEES_DATA_DIR>/
├── relay.db                          # THE authority: envelope log (seq-ordered),
│                                     # snapshot/compaction metadata, asset index,
│                                     # per-workspace restore_epoch
├── api_key.txt                       # bootstrap key, mode 0600
├── snapshots/
│   └── <snapshotId>.db               # snapshot blobs: serialized derived-state
│                                     # SQLite bytes (flat, keyed by the metadata
│                                     # rows inside relay.db)
├── derived/
│   └── <workspaceId>.db              # per-workspace derived store (rebuildable
│                                     # from relay.db by replay)
└── workspaces/
    └── <workspaceId>/
        └── assets/
            └── <hash[:4]>/
                └── <hash>            # CAS asset bytes, sha256-addressed
```

Two properties fall out of the layout:

- **`derived/` is a cache.** Deleting it changes nothing semantically — the server
  rehydrates each workspace by replaying the log from seq 0 (skipping sealed `$e`
  envelopes, which only keyed clients can open) on next access
  (`apps/server/src/workspace-store.ts`). Never copy `derived/*.db` into `snapshots/`
  or save it as a snapshot: `saveSnapshot` refuses plaintext writes on sealed
  workspaces and stripped/empty projections.
- **`relay.db` plus `workspaces/` is the whole dataset.** `snapshots/` is optional
  acceleration; asset *metadata* (hashes, mime, names, refcounts) is rows in `relay.db`,
  so asset files are integrity-checkable against it. Snapshot **retention is one
  per workspace**: every accepted `saveSnapshot` (the `/compact`
  and client-upload paths alike) prunes the workspace's older snapshots — rows
  and files — because a snapshot is a FULL derived checkpoint and only the
  newest is ever served. The prune runs ONLY after the incoming image passes
  the sealed-lineage and sanity gates (`SnapshotGuardError` keeps the prior
  checkpoint intact). Before that ruling the corpus accumulated unboundedly
  (418 personal snapshots ≈ 49 GB); manual cleanup is only needed for
  pre-ruling leftovers.

## 5. The bootstrap key flow

`resolveApiKey` (`config.ts`) picks the active key in this order:

1. `NOTEES_API_KEY` — validated against the `nk_` pattern; a malformed value aborts
   startup (the message shows only the first 8 characters).
2. `<dataDir>/api_key.txt` — read and shape-validated; a corrupt file is a fatal error
   (the server refuses to guess).
3. Otherwise generate `nk_` + 24 random bytes as base64url (exactly 32 chars), write the
   file with mode `0o600`, and return `generated: true` so the entrypoint logs it once
   (`server.ts`: the one-time bootstrap notice goes to stderr).

Key properties: the key **is** the principal — the server's actor id is derived
deterministically from it (`actorIdForKey`, uuid5-layout over sha256), so envelope
provenance is stable across restarts; comparison at the auth boundary is constant-time
(`identity.ts`). Rotation means: set a new `NOTEES_API_KEY`, update clients; the old file
is ignored while the env var is set.

## 6. Backups

What ships today:

- **Snapshot endpoint** — `POST /api/relay/v2/compact` with
  `{"workspaceId", "upToHlc", "prune", "dataBase64"}` snapshots an UNKEYED workspace's
  derived state up to an HLC and optionally prunes covered envelopes (non-empty
  seed-parity-checked `dataBase64` required; sealed/E2EE workspaces refuse `409
  e2ee_required` — upload a sealed checkpoint from a keyed client via `PUT
  /snapshot/data` and prune via `POST /api/admin/prune`);
  `GET /snapshot/data?workspaceId=…` downloads the blob; keyed clients upload
  sealed checkpoints (`PUT /snapshot/data`, single or multipart part+commit).
  `POST /api/workspaces/:id/clone` duplicates an UNKEYED legacy workspace server-side
  (consistent online backup of the live derived store, `workspace_id` rewrite,
  installed as the clone's derived file + snapshot); sealed/E2EE sources refuse `409
  e2ee_required` — clone through a keyed client. `PUT /snapshot/data?mode=import` is
  RETIRED (404): the server never installs a plaintext image. Cloned workspaces are
  checkpoint-based: the target's log starts empty and the installed snapshot is
  load-bearing for rebuilds, so `snapshots/` must be in the backup. Per-envelope
  `POST /batch` remains the log-faithful path for history.
- **File-level backup** — copy `relay.db` + `snapshots/` + `derived/` + `workspaces/`
  while the server is stopped (simplest consistent option; SQLite file copies are safe
  when idle). A log-faithful workspace rebuilds `derived/` by replaying `relay.db`, so
  skipping `derived/` only costs a slower first boot — but an **imported/cloned**
  workspace's log is empty by design: its content lives in the snapshot blob +
  derived file, so `snapshots/` (and the `snapshot` table inside `relay.db`) must be
  in the backup for those workspaces.
- **restoreEpoch** — the resync contract for restores is implemented end-to-end:
  `RelayStorage.bumpRestoreEpoch` bumps the per-workspace counter and clients wipe +
  resync on change. Nothing calls it from an operator-facing surface today (no admin
  route; it is exercised in tests), so a plain file restore also works without any epoch
  bookkeeping — clients converge by idempotent replay.

Designed, **not implemented**: the JSON archive export (Tier 1 full-fidelity
workspace dump slated as the backup-grade format, Tier 2 Markdown projection).
Until it ships, the snapshot endpoint plus the file layout above are the backup story;
there is no `notees export`.

### Log pruning (compaction)

The operation log grows forever by design; pruning bounds it. `POST
/api/admin/prune` (operator key) deletes envelopes a stored snapshot already
covers — the snapshot's sealed bytes rebuild everything pruned — keeping a
retention tail (default 30 days) so recent value history stays readable, then
VACUUMs the file:

```bash
curl -s -X POST -H "X-API-Key: $(cat <data-dir>/api_key.txt)" \
  -H "content-type: application/json" \
  -d '{"workspaceId": "<workspace-id>"}' \
  http://localhost:8377/api/admin/prune
# optional: "retentionDays": 0 (prune everything covered), "vacuum": false
```

The route refuses with `409 no_snapshot` when no restore point covers the
workspace — upload one first (the client's restore-point upload runs every
≥6 h while the app is open; the sync details panel shows its freshness). The
route also accepts the workspace **owner's** session, and the web client uses
exactly that path to **auto-prune after every successful restore-point
upload** (30-day retention tail — `autoPrune` on the sync engine, on by
default in the web client), so an active workspace's log stays bounded
without any operator action; the manual route above remains the lever for
retention overrides and older clients.
Pruning is safe for lagging devices: they bootstrap from the snapshot plus
the surviving tail, exactly the designed catch-up path. What pruning costs is
**deep value history** — the per-property write history older than the
retention tail is gone with the envelopes. Run it before log-rewriting
migrations (they replay the log — pruning first makes that replay short) and
whenever `relay.db` hygiene matters.

## 7. Upgrades

- **Store schema migrations** are `PRAGMA user_version`-gated
  (`packages/store/src/schema.ts`, `migrate()`; `SCHEMA_VERSION = 17`). Opening a database
  newer than the code supports is a hard error ("newer store required") — downgrade by
  restoring a backup, not by forcing it.
- **Additive changes are safe.** New optional fields and new op types do not bump
  `PROTOCOL_VERSION` (WIRE.md), and old envelopes keep replaying identically
  (`applied_envelope` idempotency is per-envelope-id). A schema change that alters
  derived tables ships as a `SCHEMA_VERSION` bump; the wipe → replay → identical
  property means rebuild-after-migration converges by construction.
- **Breaking changes** bump `PROTOCOL_VERSION` (envelopes) and `WS_PROTOCOL_VERSION`
  (framing) independently, and the fixtures with them. Receivers fail loud on newer
  versions, so mixed-version fleets surface immediately rather than diverging.

## 8. Security notes (single-user)

- **Credentials:** the operator API key, account session tokens, and API keys
  all authenticate as `X-API-Key` or `Authorization: Bearer`, compared in
  constant time; the retired `?token=` query fallback was removed 2026-10-22 —
  bearer tokens in URLs land in every proxy/access/error log along the path,
  so browser WebSocket clients mint single-use 60 s tickets at
  `POST /api/relay/v2/tickets` instead (WIRE.md §2; native clients set the
  Authorization header on the upgrade). Anyone holding a full-access
  credential can read and write everything; scoped API keys are object-API
  credentials (the relay surface refuses them, 403 `scope_denied`). Treat
  `api_key.txt`, session tokens, and the env var accordingly.
- **No TLS in the server.** Terminate TLS in a reverse proxy (or use an SSH tunnel /
  WireGuard) for anything leaving the machine. The `0.0.0.0` default bind exposes the
  server on all interfaces — for a strictly local deployment set `NOTEES_HOST=127.0.0.1`.
- **Upload safety** is shape-based, not trust-based: magic-byte sniffing (no
  extension/MIME trust), per-category size caps (50 MB media / 100 MB documents),
  request-body limit 128 MB, and rate limits at two levels (per-workspace relay ingest,
  global per-IP fallback).
- **No secrets in the log.** Envelopes carry actor/device/client provenance, not the key.
  `api_key.txt` is written `0600`; keep `NOTEES_DATA_DIR` permissions tight for the same
  reason.
- **E2EE shipped (2026-11), keying unconditional.** Workspace keying is required at
  creation (§3 — no env switch; the `NOTEES_REQUIRE_KEYED` hatch retired): clients seal
  envelopes and
  snapshots under the workspace key before upload, the server stores only the opaque
  wrapped key, and server-side content reads answer 404 for every workspace — the
  operator can never read content. History written before keying stays plaintext
  (the log is immutable) until the one-time `scripts/migrate-e2ee.mts` seals it —
  the mandatory remediation for pre-E2EE deployments. Still designed, not present:
  JWT sessions and multi-user authorization.

### Verifying the seal

Three checks, cheapest first — every one is read-only against a running stack.
The full guide — including a one-command trustless verifier and a standalone
manual decryption that runs no Notees code — lives in
[docs/features/e2ee.md](../../features/e2ee.md); this is the operator's quick
version.

1. **The operator can't read.** With the operator key, `GET /api/workspaces/<id>/key`
   answers 403 (the key route is user custody), the surviving content reads
   (`/resolve?name=`, `/classes`, `/properties/:id/values`) answer 404 for EVERY
   workspace (unconditional since the E2EE-only removal), and no route returns
   envelope payloads except the relay catch-up — where every payload is the
   `{"$e": {iv, ct}}` slot, never plaintext.
2. **The wire is sealed.** Page `GET /api/relay/v2/catch-up` with a workspace
   credential and inspect `envelopes[].payload`: every workspace shows ONLY
   the `$e` slot, from seq 1 (keying is unconditional at creation). History
   written before keying shows plaintext payloads — the honest immutable-log
   boundary, visible rather than hidden — until the one-time
   `scripts/migrate-e2ee.mts` run seals it.
3. **The deep pass.** `scripts/migrate-e2ee.mts --verify --data-dir <dir> --email
   <you>` (account password; see `docs/developers/migrations.md`) decrypts and
   strictly validates every sealed envelope and reopens every sealed asset in a
   read-only pass — a green verify is the only "the seal is sound" signal that
   covers the ciphertext itself, not just its shape.

### Key-resolution decision table

`resolveWorkspaceKey` (`apps/web/src/ui/app/store-connection.ts`) is the ONE
place an open answers "what key, if any, does this workspace have?". The table
is normative — a behavior change here is a table change, and every row is
pinned by the suites named in the last column. The four invariants under it
are never violated: **(1)** a `key` in the resolution implies real key
material (a server wrap that unwrapped, or device custody); **(2)**
`plaintext` is positive knowledge only (a key-route 404 or an API-key listing
row reporting `encrypted: false`) — never a guess, so a network failure can
never trigger the plaintext refusal; **(3)** custody restores never override
a positive server answer; **(4)** the resolver never writes custody (persistence is the open's job).

| Credential arm | Server knowledge | Device custody | Resolution |
|---|---|---|---|
| offline | (no server) | hit | key restored — sealed open |
| offline | (no server) | miss | indeterminate (keyless local open) |
| session + master | wrap 200, unwraps | — | key |
| session + master | wrap present, unwrap fails | hit or miss | **locked** (fail loud — positive answer beats custody) |
| session + master | network failure | hit | key restored (sealed outage reopen) |
| session + master | network failure | miss | locked if the failure wasn't an HTTP error, else indeterminate |
| session + master | key route 404 | — | keyless → adoption offer (device key + content) or plaintext → **open refusal** |
| session, no master | wrap 200 | hit | key restored (no unlock re-prompt) |
| session, no master | wrap 200 | miss | **locked** (the unlock modal's home) |
| session, no master | network failure | hit | key restored |
| session, no master | network failure | miss | indeterminate (local-first outage fallback) |
| session, no master | key route 404 | — | plaintext → **open refusal** |
| API key | listing: encrypted | hit or miss | **locked** (no password path) |
| API key | listing: unencrypted | hit or miss | plaintext → **open refusal** |
| API key | listing: unknown | hit + content | adoption offer (confirm needs a password session) |
| API key | listing unreachable | — | indeterminate (a miss is not knowledge) |

Pinned across `keying-unconditional`, `device-key-custody`, `offline-keying`,
`adoption-offer`, `key-workspace-modal`, and `unlock-flow` in `apps/web/test/`.


## 9. Docker + Compose (shipped 2026-09-26; plain-Docker deploy since 2026-10-04)

Two images build the stack — since the 2026-11-05 repo split, each from its
own repo (context = that repo's root):

- **`apps/server/Dockerfile`** (this repo, `notees-sync`) — multi-stage: `deps` (frozen workspace install;
  toolchain for the better-sqlite3 musl build), `build` (`pnpm --filter
  @notees/server... build` → tsup bundle, workspace TS inlined), `deploy`
  (`pnpm --filter @notees/server deploy --prod /out` pruned copy), `runtime`
  (`node:22-alpine`, `USER node`, `VOLUME /data`, `EXPOSE 8377`, wget
  `/healthz` healthcheck).
- **`apps/web/Dockerfile`** — `deps` + `build` (`pnpm --filter @notees/web... build` → vite dist: static assets + worker chunk + sql.js wasm; the core packages resolve from this repo's workspace — the build context must carry `packages/`, which `COPY . .` does; initialize the `brand` submodule before building), then
  `nginx:1.27-alpine`. The stock `/docker-entrypoint.d` mechanism runs
  `50-notees-config.sh`, which writes `/config.js`
  (`window.NOTEES_CONFIG = { serverUrl: … }`) from `NOTEES_SERVER_URL`
  (baked as a build ARG, overridable at runtime with `-e`) before nginx
  starts; `index.html` loads it first and the App bootstrap prefills the
  server URL from it (manual form remains the fallback). Two conf.d snippets
  ship in the image: `00-gzip` extends gzip to js/css/wasm (stock nginx gzips
  text/html only); `01-log` disables `access_log` so the 30s container
  healthcheck doesn't write one log line per poll forever.

**Image channels + the CI publish path.** All ghcr publishes use the
workflow's `GITHUB_TOKEN` (`packages: write`) — no personal registry token
(the host's ghcr login stays read-only). Three tag shapes, two workflows:

- `:latest` — the latest **stable** semver release, published by
  `release-docker.yml` on a `v*` tag push. Prereleases (any tag with a `-`,
  e.g. `v2.0.0-m2`) never move `:latest`. Publish requires a pushed tag —
  sonarly semantics (fleet ruling): the workflow's manual dispatch is
  build-verify only and never pushes images.
- `:vX.Y.Z` (+ `X.Y`) — the release tags from the same tag push.
- `:nightly` — the moving development channel: published **per main push**
  by `publish-docker.yml` (paths-filtered to shippable source, gated on the
  thin tier — typecheck + the fast package suites), so a host tracking
  `:nightly` sees every merged slice as soon as its publish run is green.
  The OCI labels (`org.opencontainers.image.revision`) carry the source
  commit for traceability. The per-commit `sha-*` tags retired
  2026-11-20 — the dated nightly snapshot is the immutable pin.
- `nightly-YYYYMMDD` — the scheduled fully-gated snapshot of main's head
  (`nightly-docker.yml`, cron `47 3 * * *`, manual dispatch too): the
  nightly CI's heavy web/server suites gate it, and it no longer shares
  its publish with a SHA tag. It is the **immutable, roll-back-able pin** —
  a host sets `NOTEES_*_IMAGE=…:nightly-YYYYMMDD` to freeze a build (the
  newest 10 dated snapshots are kept; older rollback is a checkout rebuild
  at the commit, which the compose build contexts always allow). Rapid
  merges coalesce into one per-push build at the newest head (concurrency
  cancels the stale run; a cancelled run never half-pushes). The heavy
  per-push CI trigger stays retired — the thin publish gate plus the
  nightly cron's full gate are the aligned budget endpoint.

**Deploy: plain Docker Compose.** The baseline is the `docker` CLI — every
operation below is a plain `docker compose` command from the checkout.
Compose-compatible orchestrators (Komodo, Portainer, Dockge, …) can run the
same stack, but none is required.

**Deployment files are host-local artifacts (enforced fleet-wide by the `rosellramos-coding-standards` skill):** the live
`compose.yaml` and `.env` are **gitignored, never committed**. The repo ships
only the templates — `compose.example.yaml` (production shape), a dev variant
(`compose.dev.example.yaml`: ports 8379/8380, its own data dir, no tailscale
edge), and `.env.example`. Bootstrap a fresh host from a checkout:

```sh
cp compose.example.yaml compose.yaml && cp .env.example .env   # then adjust .env
```

The compose **project name derives from the folder name** (convention — no
`name:` pin), so keep the repo folder named `notees` on production hosts
(the dev box's checkout carries the same name — it lives on its own host,
so the two projects never collide; a host running both would give the dev
instance its own folder). Keep `compose.example.yaml` in sync with the live
file by hand. The **data dir** binds `${NOTEES_DATA_DIR:-./config/notees/sync}` —
fresh hosts default repo-local; a host that keeps its data outside the
checkout sets `NOTEES_DATA_DIR=<stack-data-dir>` in `.env` (e.g.
`/opt/notees/config/notees/sync` — the borgmatic backup source), keeping
the live dataset outside the dev repo where a `git clean` could never
reach `relay.db`. The old source/stack split (a compose copy outside the
checkout) and its hijack incident (2026-10-20) retired with
the collapse — one live file, living beside the source it builds. On a host
managed by an orchestrator, point the stack resource at your clone of the
repo (run directory = the checkout path, project name `notees`, env file
`.env`) and give the orchestrator's agent a same-path view of the checkout
so it can build and deploy there (validated — `VERIFY-PASS`). Build/up from
the repo root:

```sh
# both images build from this repo (2026-11-12 re-merge, ADR-001):
docker build -f apps/server/Dockerfile -t ghcr.io/miquelrosell99/notees-sync:latest . \
&& docker build -f apps/web/Dockerfile -t ghcr.io/miquelrosell99/notees-web:latest . \
&& docker compose up -d
```

(For the HTTPS edge too: `docker compose --profile edge up -d`.)

The compose file carries `build:` contexts pinning the images to the local
codebase (`NOTEES_SYNC_IMAGE`/`NOTEES_WEB_IMAGE` env overrides cut over to a
released ghcr tag — the host docker login is read-only, so
`docker pull ghcr.io/…:vX.Y.Z` + the override is the alternative to local
builds). After a data migration that rewrites the log,
`docker compose restart notees-sync` rehydrates the server's derived store
from snapshot+tail (`RelayStorage.ingest` alone does not apply to the
running store — see `migrations.md`). Smoke:
`node scripts/screenshots/verify-min.mjs` from the repo root (the script
ships at `scripts/screenshots/`), run against the live stack,
with `NOTEES_ADMIN_EMAIL`/`NOTEES_ADMIN_PASSWORD` (`NOTEES_ADMIN_PASSWORD`, or
`.admin_password` inside the stack's `config/` on a split host; `config/notees/.admin_password` on a repo-root deployment).

**The dev pair on a development box is not verify-min-shaped.** The
dev-variant stack (`compose.dev.example.yaml`: ports 8379/8380, data under
`config/notees-dev/`) carries no admin password and no `.admin_password`
file, and the smoke's password read is unconditional — so verify-min runs
against the production-shaped stack only. Against the dev pair, verify with
what exists: both containers' healthchecks, `GET /healthz` on the sync port,
the authenticated canary (`GET /api/workspaces` with the operator key from
the dev data dir's `api_key.txt` — a file pointer, never printed), and the
web root + its referenced JS bundle. To run the smoke shape anyway, point
`NOTEES_API`/`NOTEES_WEB` at the dev ports and `NOTEES_API_KEY_FILE` at the
dev data dir's key. When a parallel session rebuilt the stack before you
could, prove your commit is in the running image without a rebuild:
`docker image inspect notees-web:dev --format '{{.Created}}'` against the
commit timestamps, plus `git merge-base --is-ancestor <your-commit> <built-HEAD>` —
an image built from a HEAD that has your commit as an ancestor contains it.

Headless UI probes (playwright; the screenshot tooling in
`scripts/screenshots/`): sign in through the bootstrap's **API-key tab** with
the operator key when the admin password is not at hand, and never
brute-force the sign-in — repeated bad passwords trip a per-email rate limit
(429, 15-minute lockout). A pinned `NOTEES_CORS_ORIGIN` is origin-exact:
browse `http://localhost:8378`, not `127.0.0.1` (CORS preflight fails
otherwise). A throwaway probe stack must put the sync and web containers on
a user-defined network with the sync container aliased `notees-sync` — the
web image's nginx upstream is that fixed host name and the default bridge
does not resolve container names.

- Ports: `NOTEES_SYNC_HTTP` / `NOTEES_WEB_HTTP` (full `ip:port` per publish, defaults `0.0.0.0:8377` / `0.0.0.0:8378` — zero-config wildcard).
- Data: bind mount `./config/notees/sync` → `/data` (relay.db, snapshots,
  derived/, workspaces/, `api_key.txt`).
- CORS: compose defaults `NOTEES_CORS_ORIGIN=*` (safe: header-based auth, no
  cookies); LAN/domain deployments can pin a comma-separated origin list via
  `.env`.
- Signup: `NOTEES_SIGNUP_ENABLED=false` by default — set it in `.env` to open
  self-registration (non-admin accounts; the route 404s and the login screen
  hides the link while it is off).
- Logging: the sync container sets `NOTEES_LOG=false` (no per-request pino
  lines); nginx `access_log` is off in the web image. Errors still reach
  stderr in both.
- First boot generates the API key; read it with
  `docker compose exec notees-sync cat /data/api_key.txt` (also logged once).
- `NOTEES_SERVER_URL` is baked into the web image at build time
  (`http://localhost:8377` by default) as a last-resort prefill; compose
  overrides it at runtime, **empty by default** — the web
  client's same-host `:8377` guess covers every standard topology, so set it
  only for non-standard sync placements (see the Tailscale HTTPS section).

Operator caveats: the server binds `0.0.0.0` (right inside a container); put
a reverse proxy in front for TLS. Bind-mounting `/data` instead of the named
volume needs the mount owned by uid 1000 (`node`).

## 10. HTTPS — the optional Caddy edge (tailnet or bring-your-own)

The core stack has **no HTTPS dependency**: plain http on the remappable app
ports works for everything except two secure-context browser requirements —
browser-persistent storage (OPFS requires a secure context — browsers without
https run the app on the in-process store with the loud warning banner; fully
functional otherwise) and **workspace keying** (Web Crypto's `subtle` surface
is secure-context-gated: an http-served client can read, edit, and sync
existing workspaces but cannot key a workspace or create one — a keyed
workspace whose key is not already in device custody is opened by re-signing
in with email + password over https or localhost; custody-restored opens need
no keying at all). The sync server itself is unaffected — keying is a client-side
custody matter; only the creation gate's 422 assumes a client that could mint
a bundle. When a deployment
wants https, the compose **edge profile** turns it on in one step — a Caddy
container with the tailscale plugin:

```sh
docker build -t notees-edge:local -f deploy/Dockerfile.caddy deploy/
# .env: NOTEES_EDGE_NAME=<host>.<tailnet>.ts.net  (the machine's tailnet name)
docker compose --profile edge up -d              # or COMPOSE_PROFILES=edge
```

- **Certificates**: issued and renewed automatically for the tailnet
  hostname via the mounted tailscaled socket (`tls { get_certificate
  tailscale }`) — real, device-trusted certs with no DNS challenge, no cert
  files, no per-device root installs. The edge publishes ONE port
  (`NOTEES_EDGE_HTTP`, default 8443 — :443 stays free for a shared edge) and proxies over the compose network:
  `/api/*` → `notees-sync:8377`, everything else → `notees-web:80` — the https
  page calls its API **same-origin**, so no CORS and no mixed content.
- **Logging**: the edge writes human-readable one-line logs — Caddy's console
  encoder with the request/response header dumps filtered out (`log {
  format filter { wrap console … } }` in `deploy/Caddyfile`), so a proxy
  error is one glanceable line (client, method, URI, status, duration) instead
  of a screen-filling JSON dump. One-shot startup lines stay JSON.
- **Remapping**: every published port is one env in full `ip:port` form
  (`NOTEES_SYNC_HTTP`, `NOTEES_WEB_HTTP`, the `*_LAN_HTTP` loopback
  high-ports, `NOTEES_EDGE_HTTP`). Container ports are fixed, so host remaps
  never touch the edge config. A remapped sync port is pointed out from the
  **web UI's server field** (the client default is same-host:8377); deploys
  can also prefill `NOTEES_SERVER_URL`.
- **No edge / no tailnet**: run your own reverse proxy instead — the contract
  is two routes: `/api/*` → the sync port, `/*` → the web port; set the web
  client's `NOTEES_SERVER_URL` (or sign in through the UI's server field).
- **Loopback-pinned host shape** (gitignored `.env`): `NOTEES_SYNC_HTTP=127.0.0.1:8377`,
  `NOTEES_WEB_HTTP=127.0.0.1:8378`, LAN http via `*_LAN_HTTP=<lan-ip>:…` if
  wanted, `COMPOSE_PROFILES=edge` + `NOTEES_EDGE_NAME`. Loopback app binds keep
  the tailnet/LAN edges as the only listeners on their port numbers — the
  lesson of 2026-10-07, when a wildcard app bind collided with the edge and
  the stack could not start.
- **Operator caveats**: hosts with `accept-dns=false` cannot resolve ts.net
  names — verify from the host with
  `curl --resolve <host>.<tailnet>.ts.net:443:<tailscale-ip> https://<host>.<tailnet>.ts.net/`;
  tailnet clients with MagicDNS resolve normally. The web client guesses
  same-origin for any https page and same-host:8377 for plain http — both
  paths need no configuration on a standard deployment.
