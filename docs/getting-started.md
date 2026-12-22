# Getting started

Prerequisites, install, running the stack (Docker or from source), and first boot. For what the ideas behind the model are, read [philosophy.md](philosophy.md); for deploying and operating a server long-term (backups, upgrades, HTTPS, threat model), read [developers/deployment.md](developers/deployment.md).

## Choose your path

- **Self-host with Docker (recommended)** — two published images from GitHub Container Registry: `notees-sync` (zero-knowledge relay) and `notees-web` (browser client, serves the UI and proxies `/api/*` to the relay).
- **Run from source** — Node 22+ and pnpm 9, two dev processes (relay on `:8377`, Vite web dev server on `:5173` proxying `/api` to `:8377`).

## Path A — self-host with Docker

Requirements: Docker with the Compose plugin. Clone the repo (only `compose.example.yaml` and `.env` are needed to pull images; the `edge` profile optionally builds `deploy/Dockerfile.caddy`):

```bash
git clone https://github.com/miquelrosell99/notees.git
cd notees

cp compose.example.yaml compose.yaml
docker compose --profile web up -d
```

Image channels: `compose.example.yaml` defaults to `:latest` (the stable `v*` release channel, on Envelope v4 since `v4.9.0`). To run main's head between stable tags, set `NOTEES_SYNC_IMAGE=ghcr.io/miquelrosell99/notees-sync:nightly` and `NOTEES_WEB_IMAGE=ghcr.io/miquelrosell99/notees-web:nightly` in a gitignored `.env` next to `compose.yaml`; pin `nightly-YYYYMMDD` tags for an immutable rollback build. `NOTEES_DATA_DIR` also goes in `.env` to keep data outside the checkout ([deployment.md §9](developers/deployment.md#9-docker--compose-shipped-2026-09-26-plain-docker-deploy-since-2026-10-04)).

**Check it is up:**

```bash
docker compose ps                        # notees-sync and notees-web healthy
curl -s http://localhost:8377/api/version
# {"name":"notees-server","version":"...","protocolVersion":4,...}  — must say protocolVersion 4
curl -s http://localhost:8377/healthz    # {"ok":true}
```

Open **http://localhost:8378** and follow the [first-run boot](#first-run-account-and-workspace-boot) below. Enter `http://localhost:8378` as the server URL if asked — the web container proxies `/api` (and share streams) to `notees-sync` over the compose network.

### Compose profiles, ports, and variables

- **Profiles:** the default profile runs `notees-sync` alone on port `8377` (server-only stacks). `--profile web` (or `COMPOSE_PROFILES=web`) adds `notees-web` on `8378`. `--profile edge` adds the optional Tailscale HTTPS edge (needs `NOTEES_EDGE_NAME` in `.env`, a local `notees-edge:local` image build, and a host `tailscaled` socket at `/var/run/tailscale`; with the edge enabled and `NOTEES_EDGE_NAME` unset, Caddy fails closed on an empty site address — non-edge compose commands run without `NOTEES_EDGE_NAME`).
- **Compose interpolation variables (host `.env` → `ports:` / `image:` / container `environment:`):**

| Variable | Default in `compose.example.yaml` | Meaning |
|---|---|---|
| `NOTEES_SYNC_IMAGE` | `ghcr.io/miquelrosell99/notees-sync:latest` | Relay image (`:latest` is Envelope v4 since `v4.9.0`; use `:nightly` or `nightly-YYYYMMDD` for main's head or a dated pin) |
| `NOTEES_WEB_IMAGE` | `ghcr.io/miquelrosell99/notees-web:latest` | Web image (override together with the sync image so client and relay match) |
| `NOTEES_SYNC_HTTP` | `0.0.0.0:8377` | Host publish in `ip:port` form (pin `127.0.0.1:8377` behind a reverse proxy) |
| `NOTEES_WEB_HTTP` | `0.0.0.0:8378` | Host publish in `ip:port` form |
| `NOTEES_DATA_DIR` | `./config/notees/sync` | Host directory bind-mounted to `/data` on the relay |
| `NOTEES_CORS_ORIGIN` | `*` | Browser origins allowed cross-origin (the web container is same-origin, so default works; pin explicit origins when exposing API cross-origin) |
| `NOTEES_SIGNUP_ENABLED` | `false` | Open self-registration toggle (forwarded to container) |
| `NOTEES_RELAY_AUTO_MIGRATE` | `true` | Automatic pre-v4 → v4 relay DB migration with backup at boot (forwarded to container) |
| `NOTEES_SERVER_URL` | *(empty)* | Optional `window.NOTEES_CONFIG.serverUrl` prefill written into `/config.js` by the web container |
| `NOTEES_EDGE_NAME` | *(empty)* | Tailnet hostname for the `edge` profile only |
| `NOTEES_EDGE_HTTP` | `0.0.0.0:8443` (published port) | Host port for the optional HTTPS edge |

Any other server process environment variable (table below) is read **inside the `notees-sync` container** — to pass one that `compose.example.yaml` does not forward, add it under `services.notees-sync.environment` in your local `compose.yaml`. Never edit a git-tracked compose file with host secrets; `compose.yaml` and `.env` are gitignored host-local files. Keep backups of `NOTEES_DATA_DIR` ([deployment.md §6](developers/deployment.md#6-backups)) — Docker volumes are not your backup.

**Secure context rule (important for LAN/Tailscale installs):** creating a workspace mints its encryption key in browser `Web Crypto`, and persistent OPFS storage also requires a **secure context** — `https://` or `http://localhost`. Over plain `http://<lan-ip>:8378`, you can sign in and edit existing workspaces, but key creation is blocked by the browser and the client falls back to an in-process store ([deployment.md §10](developers/deployment.md#10-https--the-optional-caddy-edge-tailnet-or-bring-your-own)). Use `localhost` for first local setup or put the stack behind HTTPS.

## Path B — run from source

Prerequisites:

- **Node 22 or newer** and **pnpm 9** (`packageManager` pinned to `pnpm@9.0.0` in `package.json`; run `corepack enable && corepack prepare pnpm@9.0.0 --activate`).
- `better-sqlite3` prebuilt binaries cover common glibc platforms; on musl or exotic arches install Python 3, make, and g++.

```bash
git clone --recurse-submodules https://github.com/miquelrosell99/notees.git   # brand/ is a submodule
cd notees
pnpm install
pnpm build          # builds package dists — needed before typecheck or spawned CLI tests
```

Run in two terminals:

```bash
# Terminal 1 — sync relay on :8377
pnpm --filter @notees/server dev

# Terminal 2 — web client (Vite on :5173, /api and WS proxied to http://localhost:8377)
pnpm --filter @notees/web dev
```

Without `NOTEES_API_KEY` or an existing `data/api_key.txt`, the relay generates an operator key (`nk_` + 32 base64url characters), saves it to `<dataDir>/api_key.txt` (mode `0600`), and logs it once. Browser sign-in normally uses an **email + password account** (initial setup below), not the operator key.

### Server process environment variables

All server configuration is environment variables (`apps/server/src/config.ts`, `loadConfig`); there is no config file.

| Variable | Default | Meaning |
|---|---|---|
| `NOTEES_DATA_DIR` | `./data` (resolved cwd-relative) | `relay.db` (envelope log + coordination tables), client-sealed snapshot blobs, sealed CAS bytes, and `api_key.txt` live here. Never a plaintext workspace DB |
| `NOTEES_API_KEY` | *(generated on first boot)* | Bootstrap operator key (`nk_` + 32 base64url chars); persisted to `<dataDir>/api_key.txt` (`0600`) and logged once. Invalid shape fails startup |
| `NOTEES_PORT` | `8377` | Listen port |
| `NOTEES_HOST` | `0.0.0.0` | Listen host (set `127.0.0.1` when a reverse proxy fronts the port) |
| `NOTEES_LOG` | `true` | pino request logging (`false` silences it; compose sets `false` by default) |
| `NOTEES_RELAY_BATCH_PER_MINUTE` | `30000` | Sealed envelope ingest rate limit per workspace (429 past it) |
| `NOTEES_GLOBAL_REQ_PER_MINUTE` | `10000` | Global fallback request rate limit per IP |
| `NOTEES_LOGIN_PER_MINUTE` | `10` | Login attempts per minute per IP (account routes) |
| `NOTEES_MAX_MEDIA_BYTES` | `52428800` (50 MiB) | Sealed media upload byte cap (by declared `mimeType`) |
| `NOTEES_MAX_DOCUMENT_BYTES` | `104857600` (100 MiB) | Sealed document upload byte cap (`application/pdf` / `application/epub+zip`) |
| `NOTEES_CORS_ORIGIN` | *(empty — desktop origins only)* | Comma/whitespace-separated browser origins for cross-origin API calls. Tauri webview origins are always allowed; `*` allows any origin (trusted LAN only; auth is header-based, no ambient cookies) |
| `NOTEES_SIGNUP_ENABLED` | `false` | Open `POST /api/auth/signup` for non-admin accounts (`1`/`true`/`yes`/`on` enables); off → route answers 404 and login screen hides "Create one" |
| `NOTEES_RELAY_AUTO_MIGRATE` | `true` | Automatic pre-v4 → v4 `relay.db` migration at boot, backing up under `<dataDir>/pre-v4-backup-<ts>/` first; `false` fails loud instead |
| `NOTEES_RESOLVER_TIMEOUT_MS` | `10000` | Metadata resolver per-provider upstream timeout (ms) |
| `NOTEES_WORD_ADDIN_DIR` | *(empty — disabled)* | Optional directory of Word add-in statics served read-only (`GET` only, no auth) under `/word/`; normal local use is `notees word serve` ([features/word.md](features/word.md)) |

Sanity probes (no auth required for either):

```bash
curl -s localhost:8377/healthz          # {"ok":true}
curl -s localhost:8377/api/version      # reports protocolVersion: 4
```

## First-run account and workspace boot

The flow below is identical whether the client is the web container on `:8378`, the Vite dev server on `:5173`, or the desktop shell.

1. **Server URL** — enter your sync server's URL. On `http://localhost:8378` enter `http://localhost:8378` (same origin through nginx). On the Vite dev server (`http://localhost:5173`) enter `http://localhost:5173` or `http://localhost:8377` — Vite proxies `/api` (and WebSocket) to `:8377`. Click **Continue**. To skip accounts entirely, choose **Work offline**: edits stay keyed on the device and push as a backlog when you later connect and adopt that device.
2. **Sign in or initial setup** — on a server with no users yet, **Initial setup** creates the admin account (name optional, email, password). Afterwards the sign-in screen has two tabs:
   - **Account** (default): email + password. The client derives your account master key via scrypt locally — the server receives password authentication / a key-check record, never the master key or workspace keys in plaintext.
   - **API key**: a per-user API key minted in Settings (can carry scopes like read-only, or custody for machine keys) or the operator `nk_` key. Operator key covers workspace directory + relay sync with owner identity, but **cannot unwrap user-custody workspace keys**. Creating a *new* workspace requires an email + password session because the client must wrap the new workspace key under your account master key — an API-key session without custody cannot wrap one and the server refuses with `422 keying_required`.
   - With `NOTEES_SIGNUP_ENABLED=true`, the login screen also offers **No account yet? Create one** for non-admin self-registration.
3. **Workspace picker** — pick a workspace card or create a new one. Each card's **⋯** menu can set it as your **default** (a flag pill marks it — a per-account preference; launch then opens it directly until you clear the flag or open the switcher). Creating a workspace is unconditional E2EE: the client generates the workspace key and uploads only its sealed wrap; no opt-out exists. A workspace you open without its key in custody fails closed into an **unlock prompt** (re-enter email + password to re-derive your master key) — it never silently opens an unencrypted copy.
4. **Save your recovery codes.** Recovery codes are the **only** account-recovery path: the server stores only code-wrapped key blobs and HMAC verifiers, never the codes or keys. **Lost password with no recovery code = lost content** ([api.md](api.md)).
5. **Session and offline work** — the session is remembered (sign out from the account menu / profile circle at the sidebar's foot). Every client replays sealed envelopes into a local derived SQLite store, so reads, search, queries, and edits keep working offline; offline edits queue in a durable local outbox and sync on reconnect. Server-outage banner and ladder: [features/offline-and-sync.md](features/offline-and-sync.md).

### How your keys and envelopes relate

```mermaid
flowchart TD
    P["Account password"] -->|"scrypt (server KDF record)"| MK["Account master key (client only)"]
    RC["Recovery code / custody machine key"] -->|"client-built key wrap"| MK
    MK -->|"unwraps private seed"| X["Account X25519 keypair"]
    X -->|"unseals epoch wrap"| WK["Workspace epoch key (random 256-bit)"]
    WK -->|"AES-256-GCM seals ops + metadata"| E["Envelope v4: clear routing fields + $e ciphertext"]
    WK -->|"seals snapshots and file bytes"| S["Sealed snapshots + sealed CAS assets"]
    E --> R["Zero-knowledge relay stores ciphertext"]
    S --> R
```

### What a new workspace contains

The first keyed client to open a workspace seeds it locally (and converges existing ones through the client-side `planSeedSweep` reconcile loop — the server never authors envelopes). Seed vocabulary includes a starter class catalog (`person`, `organization`, the `source` tree with `book`/`journal_article`/`document`/`film`/`thesis` children, `task`, `event`, `meeting` and `birthday` subclasses, `whiteboard`, `collection`, `query`, `template`, `note`, and `day`/`month`/`year` date classes) plus the **Inbox** page — the platform's permanent capture destination (`SYSTEM_PAGE_UUIDS.inbox`, titled `"Inbox"`), which is delete-locked and archive-locked: clear its content, never try to remove the page.

**Not built yet:** KaTeX math rendering (math tokens render with a plain-code fallback today), an executing plugin runtime (the plugin registry stores manifests and enablement flags only — [features/plugins.md](features/plugins.md)), in-editor `cites` citations, and a built-in PDF reader. The local store, outbox, and catch-up data path underneath is the same engine every surface uses ([features/offline-and-sync.md](features/offline-and-sync.md)).

## Scope: accounts, keys, and sharing

- **Accounts and membership:** accounts use email + password (scrypt-hashed); initial setup creates the admin. Workspace access is membership-based (`owner` / `editor` full-workspace writers, restricted `member` role with subtree write-guards; [api.md](api.md)). Registration is off by default (`NOTEES_SIGNUP_ENABLED`).
- **API keys and sessions:** header auth (`X-API-Key` or `Authorization: Bearer`) with no ambient cookies; per-user API keys support server-enforced scopes ([api.md](api.md)). Tauri desktop webview origins are always CORS-allowed by the server.
- **Sharing is shipped in several distinct modes** ([features/sharing.md](features/sharing.md)): public links (sealed snapshot or live stream with fragment key), confidential password-sealed static snapshots for non-members, per-node grants for workspace members (trusted-circle), and **isolated live shared spaces** (mirror into an independently keyed target workspace so recipients get neither source membership nor source keys).
- **Network posture:** the relay is zero-knowledge, but transport metadata (membership, timing, sizes, clear routing fields) is visible on the wire — put deployments on loopback, a trusted network, or HTTPS. Deployment security notes: [developers/deployment.md §8](developers/deployment.md#8-security-notes-single-user).
