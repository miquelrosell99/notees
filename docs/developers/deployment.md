# Notees — Deployment (developer)

Self-hosting Notees: the `notees-sync` Fastify server (zero-knowledge SQLite relay
log + coordination tables) and, when you want a browser client, the `notees-web` static client. Companion docs:
[architecture.md](architecture.md) (the system), [development.md](development.md)
(hacking), [README.md](README.md) (the companion clients — each owns its releases).

**Security posture.** The server carries accounts and sessions (the web app signs in;
the initial setup creates the admin account), an operator API key for headless access,
and per-user coordination state. Workspace content is end-to-end encrypted, and
**E2EE is the only mode**: `POST /workspaces` always answers 422 `keying_required`
without a `wrappedKey` bundle, and the server has **no derived workspace database and
no content routes**. Clients seal envelopes, snapshots, and CAS assets under the
workspace key before upload (the `{"$e": …}` envelope slot), and the server stores only
ciphertext plus the opaque wrapped keys. Pre-E2EE plaintext logs and the plaintext
history migrator (`scripts/migrate-e2ee.mts`) are retired — this codebase reads and
writes sealed workspaces only. Everything below was verified against
`apps/server/src/config.ts`, `auth.ts`, `relay-storage.ts`, and `assets.ts`.

## 1. Requirements

- **Node 22** (`engines.node >=22`). There is no published package — you run
  from source, from a local tsup build, or as a container (see the Docker + Compose
  section below).
- **pnpm 9** (`packageManager: pnpm@9.0.0`) for install/build; enable via Corepack.
- **better-sqlite3** is a native module. Prebuilt binaries cover common glibc platforms;
  on musl/alpine or exotic arches you need Python 3, make, and g++ for node-gyp.
- The sync server does not serve a built frontend. For a browser client either run
  the `notees-web` container image (serves the built SPA and proxies `/api/*` to `notees-sync`)
  or run `pnpm --filter @notees/web dev` from source.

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
| `NOTEES_DATA_DIR` | `./data` (resolved cwd-relative) | Root for the relay log (`relay.db` incl. coordination tables), client-sealed snapshot blobs, sealed CAS asset bytes, and the bootstrap key file (no derived workspace DBs) |
| `NOTEES_API_KEY` | — | Bootstrap key, shape `nk_` + 32 base64url chars (`/^nk_[A-Za-z0-9_-]{32}$/`). When absent, the key file is used; when that is absent, a key is generated and persisted. An invalid value is a fatal startup error |
| `NOTEES_PORT` | `8377` | Listen port |
| `NOTEES_HOST` | `0.0.0.0` | Listen host. For a single machine, set `127.0.0.1` (see the Security notes) |
| `NOTEES_LOG` | `true` | pino request logging; `false` disables |
| `NOTEES_RELAY_BATCH_PER_MINUTE` | `30000` | Envelopes per workspace per minute accepted by the relay (429 past it) |
| `NOTEES_GLOBAL_REQ_PER_MINUTE` | `10000` | Global fallback limit, requests/min/IP (WIRE.md) |
| `NOTEES_MAX_MEDIA_BYTES` | `52428800` (50 MB) | Sealed upload cap for media (by declared `mimeType`) |
| `NOTEES_MAX_DOCUMENT_BYTES` | `104857600` (100 MB) | Sealed upload cap for documents (`application/pdf`, `application/epub+zip`) |
| `NOTEES_CORS_ORIGIN` | — (desktop origins only) | Comma-separated browser origins allowed to call the API cross-origin (web client served from another origin/port). The Tauri desktop shell's webview origins (`http://tauri.localhost`, `tauri://localhost`) are ALWAYS allowed — fixed, unspoofable, header-auth — no config needed for the desktop app. `*` allows any origin — LAN-trusted deployments only. Beyond the desktop origins, absent → no CORS headers: same-origin and CLI clients unaffected, browsers denied |
| `NOTEES_SIGNUP_ENABLED` | off | Open registration: `POST /api/auth/signup` creates non-admin accounts and the login screen shows "Create one". Accepts `1`/`true`/`yes`/`on`. Off → the route answers 404 and the client hides the link |

Workspace keying has **no** env row: `POST /workspaces` always
require a `wrappedKey` bundle (422 `keying_required` before anything is minted — the
retired `NOTEES_REQUIRE_KEYED` env is ignored in every spelling). Bundles are minted
client-side in the browser's Web Crypto — a secure context: plain-http clients cannot
mint one (§10). The exemption allowlist and the internal test seam retired with the
E2EE-only removal — `keying-gate.test.ts` pins their absence in every spelling.

The web image also sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: credentialless`. These are required for the
sqlite-wasm OPFS backend's SharedArrayBuffer/Atomics working-set storage and
must survive any custom reverse proxy. The sql.js fallback remains available
for contexts without cross-origin isolation; the Tauri shell uses that path.

CLI environment (for clients, `clients/cli`'s `src/cli.ts`): `NOTEES_SERVER` (server URL),
`NOTEES_API_KEY` (the same `nk_` key; flags `--server`/`--key` override),
`NOTEES_STATE_FILE` / `NOTEES_CONFIG_FILE` (default homes
`~/.local/share/notees/state.json` and `~/.config/notees/config.json` — the XDG split;
a legacy `~/.notees/` migrates on first use).

## 4. Data directory layout

Everything the server owns lives under `NOTEES_DATA_DIR`:

```
<NOTEES_DATA_DIR>/
├── relay.db                          # THE authority: sealed envelope log (seq-ordered),
│                                     # snapshot metadata, asset index, coordination
│                                     # tables (accounts, wrapped keys, shares/grants,
│                                     # prefs, workflows), per-workspace restore_epoch
├── api_key.txt                       # bootstrap key, mode 0600
├── snapshots/
│   └── <snapshotId>.db               # opaque client-sealed checkpoint blobs
│                                     # (flat, keyed by the metadata rows in relay.db)
└── workspaces/
    └── <workspaceId>/
        └── assets/
            └── <hash[:4]>/
                └── <hash>            # sealed CAS asset bytes, ciphertext-sha256-addressed
```

There is **no `derived/` directory** — derived SQLite projections live exclusively on
keyed clients. Snapshot **retention is one per workspace**: every accepted
`saveSnapshot` (single PUT and multipart commit alike) writes `sealed = 1` and prunes
the workspace's older snapshots — rows and files — after the new blob is written,
because a checkpoint is a FULL derived image and only the newest is ever served.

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

- **Client-sealed checkpoints** — `POST /api/relay/v2/compact` and
  `POST /api/workspaces/:id/clone` are retired (404), and `PUT /snapshot/data?mode=import`
  is retired (422). Keyed clients upload sealed checkpoints (`PUT /snapshot/data`, single
  or multipart part+commit); `GET /snapshot/data?workspaceId=…` downloads the blob; and
  `POST /api/admin/prune` prunes log envelopes already covered by a sealed checkpoint.
  Because pruning drops pre-checkpoint history, **`snapshots/` (and the `snapshot` table
  inside `relay.db`) is load-bearing once a log is pruned** — never prune without a
  verified sealed checkpoint, and never restore `relay.db` without its matching
  `snapshots/`.
- **File-level backup** — copy `relay.db` + `snapshots/` + `workspaces/` (there is no
  `derived/` directory) while the server is stopped (simplest consistent option; SQLite
  file copies are safe when idle). An unpruned log rebuilds any client's local store by
  replaying `relay.db`; a pruned log restores from `snapshots/` + the surviving tail.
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

- **Pre-v4 → Envelope v4 relay cutover (automatic at boot):** builds before the
  v4 sealed-metadata cutover stored clear `envelope.op_type` / `actor_id` /
  `physical` columns and `snapshot.hlc_physical`. On boot, `RelayStorage` detects
  that retired schema **before opening the log**, backs up `relay.db` (via
  `VACUUM INTO`) plus any rewritten snapshot blobs to
  `<data-dir>/pre-v4-backup-<timestamp>/`, and migrates in place before the HTTP
  server listens — so a normal `docker compose pull && docker compose up -d`
  (or `scripts/deploy-prod.sh` / Komodo) upgrades with **no manual step and no
  host tooling**. What it preserves: every coordination table (accounts,
  password KDF records, API keys, recovery codes, workspace directory/members,
  epoch-0 wrapped keys — backfilled into `workspace_member_key` — prefs, views,
  shares/grants, workflows, `restore_epoch`, asset index) and every valid
  `sealed = 1` checkpoint (stripping the retired `notees-key-epoch:v1:<epoch>\n`
  prefix on rotated blobs so v4 opens them under `snapshot.key_epoch`; plaintext
  or missing-blob checkpoint rows are dropped). The migration also preserves
  the server-wide `seq` high-water mark (`sqlite_sequence.envelope`) so new
  writes continue above every existing client cursor and checkpoint, and
  **archives** pre-v4 envelope rows into `legacy_envelope_v3` rather than
  discarding them. Watch `docker compose logs -f notees-sync` for
  `[notees-sync] relay.db v4 migration complete`, then run
  `node scripts/screenshots/verify-min.mjs`.
  - **Automatic zero-knowledge re-checkpoint (no old-device-first step):**
    whenever `legacy_envelope_v3` holds rows for a workspace (`GET /snapshot`
    reports `legacyEnvelopeCount > 0` and `legacyMaxSeq > cursorSeq`), **any**
    member client — an already-synced device or a brand-new install, in any
    order — pulls `POST /api/relay/v2/legacy-catch-up`, decrypts the archived
    rows locally under its workspace epoch key (legacy `${id}.${workspaceId}`
    AAD), applies them through the normal dedupe + applier path, and publishes
    a fresh v4 sealed checkpoint (`PUT /snapshot/data`) covering `legacyMaxSeq`.
    That checkpoint clears the archive for every future device, which then
    bootstraps straight from the v4 checkpoint. Plaintext or keys never reach
    the server; an existing device whose cursor already covers `legacyMaxSeq`
    skips the import entirely. A device that restores a kept sealed checkpoint
    during the epoch-bump resync and applies the full surviving post-checkpoint
    log with zero quarantines marks the head verified and uploads the fresh v4
    checkpoint immediately.
  - **Rewound-log boot guard:** the server refuses to start if any stored
    checkpoint's `up_to_seq` sits above the highest envelope seq across
    `envelope`, `legacy_envelope_v3`, and `sqlite_sequence.envelope` (a log
    reset or backup restore that forgot to bump `restore_epoch` would
    otherwise silently freeze every client past the new head). Clients also
    fail loud when `GET /snapshot`'s `latestSeq` falls below their cursor
    without a `restore_epoch` change.
  - **Never delete `relay.db`** on a host with real accounts — it holds the
    account records and wrapped workspace keys.
  - **Opt out / run offline:** set `NOTEES_RELAY_AUTO_MIGRATE=false` to make boot
    fail loud on a pre-v4 file instead. To inspect or migrate by hand with the
    stack stopped (`docker compose stop notees-sync`), run
    `pnpm --filter @notees/server exec tsx ../../scripts/migrations/migrate-relay-to-v4.mts
    --data-dir <data-dir>` (dry run) and append `--apply`.
  - **Rollback note:** a pre-v4 binary cannot open a v4-migrated `relay.db`.
    Rolling back past the v4 cutover means restoring
    `<data-dir>/pre-v4-backup-<timestamp>/relay.db` (and any backed-up
    `snapshots/<id>.db`) with the stack stopped, alongside the pinned prior image.
  - **Post-upgrade check:** if a workspace had been rotated past epoch 0 under
    the retired P-256 build (`workspace_recipient_key` warning), re-wrap it from
    a device holding its key in custody (Settings → Members / rotate). If boot
    warns that a workspace had no sealed checkpoint, no action is needed: the
    first member client to sync re-checkpoints it automatically from
    `legacy_envelope_v3`.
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
- **Upload safety:** clients seal assets before upload and declare `encrypted=1`,
  mime type, IV, and current `keyEpoch`; undeclared plaintext is refused. The relay
  enforces per-category size caps (50 MB media / 100 MB documents), the 128 MB
  request-body limit, and rate limits at two levels (per-workspace relay ingest,
  global per-IP fallback).
- **No secrets in the log.** Envelopes carry actor/device/client provenance, not the key.
  `api_key.txt` is written `0600`; keep `NOTEES_DATA_DIR` permissions tight for the same
  reason.
- **E2EE only.** Workspace keying is required at creation (§3 — no env switch): clients
  seal envelopes, snapshots, and CAS assets under the workspace key before upload, the
  server stores only ciphertext plus the opaque wrapped keys, and there are no server
  content routes or derived workspace DB. Still designed, not present: JWT sessions.

### Verifying the seal

Two checks, both read-only against a running stack. The full guide — including a
one-command trustless verifier and a standalone manual decryption that runs no Notees
code — lives in [docs/features/e2ee.md](../features/e2ee.md); this is the operator's
quick version.

1. **The operator can't read.** With the operator key, `GET /api/workspaces/<id>/key`
   answers 403 (the key route is user custody), every server content route
   (`/classes`, `/objects…`, `/properties/:id/values`, `/search`) answers 404, and no
   route returns envelope payloads except the relay catch-up — where every payload is
   the `{"$e": {iv, ct}}` slot, never plaintext.
2. **The wire is sealed.** Run `scripts/gates/verify-e2ee-wire.mts` against the stack (see
   `docs/features/e2ee.md`): it logs in, unwraps each workspace key from your password,
   pages the whole log, and decrypts + schema-validates every envelope, failing on any
   plaintext or undecryptable payload. Also confirm `POST /api/relay/v2/batch` rejects
   a plaintext payload with 422 and `POST /api/assets` without `encrypted=1` with 422.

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
a positive server answer; **(4)** the resolver never writes custody (persistence is the open's job). Every `locked` row (or a missing key without `plaintext`) throws `EncryptedWorkspaceLockedError` at the open boundary — a workspace never opens without its key.

| Credential arm | Server knowledge | Device custody | Resolution |
|---|---|---|---|
| offline | (no server) | hit | key restored — sealed open |
| offline | (no server) | miss | **locked** (fail closed) |
| session + master | `/keys` 200 with epoch rows, all unwrap (60B master wrap / 92B X25519 sealed wrap) | — | active-epoch key + full `workspaceKeyring` |
| session + master | `/keys` 404 or empty → `/key` wrap 200, unwraps | — | epoch-0 key (+ single-epoch keyring) |
| session + master | wrap present (`/keys` or `/key`), unwrap fails | hit or miss | **locked** (fail loud — positive answer beats custody) |
| session + master | network failure | hit | key restored (sealed outage reopen) |
| session + master | network failure / HTTP error | miss | **locked** |
| session + master | key route 404 | — | adoption offer (device key + content) or plaintext → **open refusal** |
| session, no master | wrap 200 | hit | key restored (no unlock re-prompt) |
| session, no master | wrap 200 | miss | **locked** (the unlock modal's home) |
| session, no master | network failure | hit | key restored |
| session, no master | network failure | miss | **locked** (fail closed) |
| session, no master | key route 404 | — | plaintext → **open refusal** |
| API key | listing: encrypted | hit or miss | **locked** (no password path) |
| API key | listing: unencrypted | hit or miss | plaintext → **open refusal** |
| API key | listing: unknown | hit + content | adoption offer (confirm needs a password session) |
| API key | listing unreachable | — | **locked** (a miss is not knowledge) |

Pinned across `key-resolution-table`, `keying-unconditional`, `device-key-custody`,
`offline-keying`, `adoption-offer`, `key-workspace-modal`, `workspace-keyring`,
and `unlock-flow` in `apps/web/test/`. On the open path the account keypair
fetch (`GET /auth/me/keys`) is strictly READ-ONLY — provisioning
(`ensureAccountPrivateSeed`) runs only on deliberate key-management actions
(rotate / invite / publish).


## 9. Docker + Compose (shipped 2026-09-26; plain-Docker deploy since 2026-10-04)

Two images build the stack from this monorepo (build context = the repo root; bring up the web service with `--profile web`, or use a compose file without profiles):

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

- `:latest` — the latest **stable** semver release tag, published by
  `release-docker.yml` on a `v*` tag push. Prereleases (any tag with a `-`,
  e.g. `v2.0.0-m2`) never move `:latest`. Publish requires a pushed tag:
  the workflow's manual dispatch is build-verify only and never pushes images.
  **Caveat during the Envelope v4 transition:** the currently published `:latest`
  image (OCI version label `4.8.0`, built 2026-12-10) reports `protocolVersion: 3`
  at `/api/version` — a fresh self-host must use `:nightly` (or a dated
  `nightly-YYYYMMDD` snapshot) until a post-v4 stable tag publishes cleanly —
  `compose.example.yaml` therefore defaults `NOTEES_*_IMAGE` to `:nightly` rather than `:latest`.
  Verify after `up`: `curl -s localhost:8377/api/version` must show `"protocolVersion":4`.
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
builds). The server has no derived workspace store to rehydrate after a
migration — keyed clients converge from the sealed checkpoint + log tail (see
`migrations.md`). Smoke:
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
  workspaces/, `api_key.txt`).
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
# .env: NOTEES_EDGE_NAME=<host>.<tailnet>.ts.net  (the machine's tailnet name; REQUIRED for the edge container to start)
docker compose -f compose.example.yaml --profile web --profile edge up -d   # or COMPOSE_PROFILES=web,edge
```

- **Certificates**: issued and renewed automatically for the tailnet
  hostname via the mounted tailscaled socket (`tls { get_certificate
  tailscale }`) — real, device-trusted certs with no DNS challenge, no cert
  files, no per-device root installs. The edge publishes ONE port
  (`NOTEES_EDGE_HTTP`, default 8443 — :443 stays free for a shared edge) and reverse-proxies to
  `notees-web:80`; the web container proxies `/api/*` and `/s/*` to `notees-sync:8377`, so the https
  page calls its API **same-origin**, with no CORS and no mixed content. The edge also needs the host
  `tailscaled` socket at `/var/run/tailscale` and `NOTEES_EDGE_NAME` in `.env` — `compose.example.yaml`
  leaves `NOTEES_EDGE_NAME` default empty so non-edge compose commands run without it; with the `edge`
  profile enabled and `NOTEES_EDGE_NAME` unset, Caddy refuses the empty site address and the edge container fails closed.
- **Logging**: the edge writes human-readable one-line logs — Caddy's console
  encoder with the request/response header dumps filtered out (`log {
  format filter { wrap console … } }` in `deploy/Caddyfile`), so a proxy
  error is one glanceable line (client, method, URI, status, duration) instead
  of a screen-filling JSON dump. One-shot startup lines stay JSON.
- **Remapping**: every published port is one env in full `ip:port` form
  (`NOTEES_SYNC_HTTP`, `NOTEES_WEB_HTTP`, `NOTEES_EDGE_HTTP`). Container ports are fixed, so host remaps
  never touch the edge config. A remapped sync port is pointed out from the
  **web UI's server field** (the client default is same-host:8377); deploys
  can also prefill `NOTEES_SERVER_URL`.
- **No edge / no tailnet**: run your own reverse proxy instead — the contract
  is two routes: `/api/*` → the sync port, `/*` → the web port; set the web
  client's `NOTEES_SERVER_URL` (or sign in through the UI's server field).
- **Loopback-pinned host shape** (gitignored `.env`): `NOTEES_SYNC_HTTP=127.0.0.1:8377`,
  `NOTEES_WEB_HTTP=127.0.0.1:8378`, `COMPOSE_PROFILES=web,edge` (or `edge` behind your own web server) + `NOTEES_EDGE_NAME`. Loopback app binds keep
  the tailnet/LAN edges as the only listeners on their port numbers — the
  lesson of 2026-10-07, when a wildcard app bind collided with the edge and
  the stack could not start.
- **Operator caveats**: hosts with `accept-dns=false` cannot resolve ts.net
  names — verify from the host with
  `curl --resolve <host>.<tailnet>.ts.net:443:<tailscale-ip> https://<host>.<tailnet>.ts.net/`;
  tailnet clients with MagicDNS resolve normally. The web client guesses
  same-origin for any https page and same-host:8377 for plain http — both
  paths need no configuration on a standard deployment.
