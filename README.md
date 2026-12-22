# Notees

**Self-hosted, local-first, end-to-end-encrypted personal knowledge environment.**

Every workspace is end-to-end encrypted with no opt-out, and every client keeps a derived SQLite projection of an immutable, sealed operation log. The sync relay stores only ciphertext, client-sealed snapshots, sealed file bytes, and opaque wrapped keys — search, queries, and editing all run on your devices, online or offline.

[![CI](https://github.com/miquelrosell99/notees/actions/workflows/ci.yml/badge.svg)](https://github.com/miquelrosell99/notees/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/screenshots/hero-dark.png">
  <img alt="Notees web client: a page with nested outline blocks, inline mention chips, and a Backlinks section" src="docs/img/screenshots/hero-light.png">
</picture>

- [Quick start (Docker)](#quick-start-docker)
- [Run from source](#run-from-source)
- [Features](#features)
- [Clients and agent tools](#clients-and-agent-tools)
- [Documentation](#documentation)
- [Project status](#project-status)
- [Repository layout](#repository-layout)
- [Contributing, security, and license](#contributing-security-and-license)

## How it works

One object graph (pages, blocks, classes, tags, and typed properties on one node model) is backed by a single authority: an append-only **operation log** (envelope v4, sealed metadata and `$e` payload). Clients apply ops into local SQLite stores that can be wiped and rebuilt from the log. The relay orders and fans out sealed envelopes — it never holds a plaintext workspace database.

```mermaid
flowchart LR
    subgraph Clients["Keyed clients — plaintext exists only here"]
        W["Web app / Tauri desktop<br>SQLite WASM or sql.js in worker"]
        F["Flutter app<br>mobile and Linux desktop"]
        C["CLI and MCP server<br>local SQLite projection"]
    end

    R["notees-sync relay (zero-knowledge)<br>sealed envelope log · sealed snapshots<br>sealed CAS assets · accounts, wrapped keys, shares"]

    W -- "sealed envelopes ($e)<br>WebSocket / HTTPS" --> R
    F -- "sealed envelopes ($e)<br>WebSocket / HTTPS" --> R
    C -- "sealed envelopes ($e)<br>WebSocket / HTTPS" --> R
    R -- "ciphertext catch-up + live fan-out" --> W
    R -- "ciphertext catch-up + live fan-out" --> F
    R -- "ciphertext catch-up + live fan-out" --> C
```

## Quick start (Docker)

Requires Docker with the Compose plugin. `compose.example.yaml` defaults to the **`:nightly`** channel (Envelope v4), because the current `:latest` stable tag (`v4.8.0`) still serves `protocolVersion: 3` until a post-v4 stable release ships. Details: [deployment runbook](docs/developers/deployment.md).

```bash
git clone --recurse-submodules https://github.com/miquelrosell99/notees.git
cd notees

cp compose.example.yaml compose.yaml
docker compose --profile web up -d
curl -s http://localhost:8377/api/version    # must report "protocolVersion":4
```

By default data binds to `./config/notees/sync` — for a durable install set `NOTEES_DATA_DIR` in a gitignored `.env` file next to `compose.yaml`. To pin an immutable rollback build instead of moving `:nightly`, set both `NOTEES_SYNC_IMAGE` and `NOTEES_WEB_IMAGE` in `.env` to the `nightly-YYYYMMDD` tag.

1. Open **http://localhost:8378**. The web container serves the UI and proxies `/api/*` to the relay, so server URL is `http://localhost:8378` (same origin).
2. On **Initial setup**, create the admin account (name, email, password).
3. Enter `http://localhost:8378` as the server URL if asked, sign in, and create a workspace (the client generates its encryption key automatically).

**Compose profiles and ports.** Omit `--profile web` to run only the relay on port `8377` (server-only stacks). `NOTEES_WEB_HTTP` and `NOTEES_SYNC_HTTP` remap published ports in full `ip:port` form (e.g. `127.0.0.1:8378`). Data defaults to `./config/notees/sync` (`NOTEES_DATA_DIR`). Do not rely on `docker compose down` to back up — back up `NOTEES_DATA_DIR` per [deployment.md §6](docs/developers/deployment.md#6-backups).

**Use `localhost` or HTTPS to create workspaces.** Browser `Web Crypto` key minting and OPFS storage require a secure context. Plain HTTP on a LAN or Tailscale IP can sign in and sync, but cannot create a new keyed workspace and falls back to an in-process store. For LAN, Tailscale, or remote access, put the stack behind HTTPS — either the bundled Tailscale `edge` compose profile or your own reverse proxy ([deployment.md §10](docs/developers/deployment.md#10-https--the-optional-caddy-edge-tailnet-or-bring-your-own)).

## Run from source

Requires Node 22+ and pnpm 9 (`corepack enable && corepack prepare pnpm@9.0.0 --activate`). `brand/` is a git submodule — clone with `--recurse-submodules` or run `git submodule update --init`.

```bash
pnpm install
pnpm --filter @notees/server dev   # sync relay on :8377 (logs bootstrap API key once)
pnpm --filter @notees/web dev      # Vite dev server on :5173, /api proxied to :8377
```

For building and testing from source (note `dist/` build requirements for `tsc` and spawned CLI bundles), see [CONTRIBUTING.md](CONTRIBUTING.md). The Tauri desktop shell runs with `pnpm tauri:dev` or builds an installer with `pnpm tauri:build` (Rust toolchain required; OS-level builds are unsigned). Desktop binaries are published via `v*` tags and the rolling `desktop-nightly` prerelease on [GitHub Releases](https://github.com/miquelrosell99/notees/releases).

## Features

Labels (**Today** vs **Designed**) and honest limits for every row: [docs/feature-status.md](docs/feature-status.md). Ideas behind the model: [docs/philosophy.md](docs/philosophy.md).

- **End-to-end encryption by construction** — X25519 member keyrings and epochs, key rotation and remove-and-rotate, recovery codes and machine keys with custody. Public links, password-sealed confidential snapshots, member grants, and isolated live shared spaces. [E2EE](docs/features/e2ee.md) · [Sharing](docs/features/sharing.md)
- **Outliner + knowledge graph** — block tree editing, inline marks, `@` mentions, `#` tags, `+` classes, embeds (live transclusion), aliases, backlinks, and unlinked mentions. [Outliner](docs/features/outliner.md) · [Links](docs/features/links.md)
- **Local-first sync that converges** — durable offline outbox, HLC + server sequence ordering, RGA CRDT concurrent text merging (`object.text.merge`), and ephemeral memory-only caret presence. [Offline and sync](docs/features/offline-and-sync.md)
- **Classes, typed properties, and queries** — classes are nodes with `extends` inheritance, scope-aware typed properties, a SQLite-compiled query AST, and list/cards/board/table views with custom filter tabs. [Classes](docs/features/classes.md) · [Properties](docs/features/properties.md) · [Queries](docs/features/queries.md)
- **Surfaces beyond the outliner** — whiteboards (cards are child blocks), spaced-repetition cards (SM-2 or FSRS), calendar and tasks, contacts with vCard 3.x/4.0 import/export. [Whiteboards](docs/features/whiteboards.md) · [Cards](docs/features/cards.md) · [Tasks](docs/features/tasks.md) · [Contacts](docs/features/contacts.md)
- **Research and publishing pipeline** — Zotero-shaped sources (39 source type-classes, DOI/ISBN/arXiv/PMID/ADS resolver, BibTeX and CSL-JSON round-trip) and export to Markdown, HTML, Word, LaTeX, PDF, CSV, and JSON archive, with Logseq import. [Sources](docs/features/sources.md) · [Exporting](docs/features/exporting.md) · [Importing](docs/features/import.md)

## Clients and agent tools

All clients sync through the same sealed envelope wire protocol and converge over byte-identical protocol fixtures.

| Surface | Location | Install / notes |
|---|---|---|
| **Web client** | `apps/web/` | `notees-web` image (or Vite dev server). Browser outliner, OPFS/sql.js store, command palette, hubs. |
| **Desktop (Tauri)** | `src-tauri/` | Native shell bundling the web client with device-local storage; keeps working when the web server is unreachable. Releases on [GitHub Releases](https://github.com/miquelrosell99/notees/releases) (`v*` and `desktop-nightly`). |
| **Flutter mobile / desktop** | `clients/flutter/` | Android APK on [GitHub Releases](https://github.com/miquelrosell99/notees/releases/tag/flutter-v3.1.2) (`flutter-v*` tags); Linux desktop and mobile from source in [clients/flutter](clients/flutter/). |
| **CLI (`notees`)** | `clients/cli/` | `curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh \| bash` (`notees update` self-maintains). Docs: [docs/cli.md](docs/cli.md). |
| **MCP server** | `clients/cli/` | Built into the CLI as `notees mcp serve` (stdio JSON-RPC, 16 object/property/search/import/merge tools, `dry_run` on every mutation). [MCP section](docs/cli.md#mcp-server-notees-mcp-serve). |
| **Word add-in** | `clients/word/` | Office.js task pane with live citations and bibliographies, served locally by `notees word serve` and paired with the `notees serve` bridge. [Word guide](docs/features/word.md) · [sideload instructions](clients/word/README.md). |
| **Firefox connector** | `clients/connector/` | Captures URL + `<head>` metadata (never page body) into sources or Read later — via an open Notees tab for E2EE workspaces. Unsigned XPI sideload; see [Connector](docs/features/connector.md). |

## Documentation

- **Users:** [docs/README.md](docs/README.md) (front door, grouped by feature) · [Getting started](docs/getting-started.md) · [Feature status](docs/feature-status.md) · [CLI reference](docs/cli.md)
- **Scripting and automation:** [HTTP API reference](docs/api.md) (OpenAPI 3.1 served at `/api/openapi.json`, CI-gated against routes) · [MCP server](docs/cli.md#mcp-server-notees-mcp-serve)
- **Self-hosters:** [Deployment runbook](docs/developers/deployment.md) (compose, env vars, backups, upgrades, HTTPS edge) · [Sharing threat model](docs/developers/sharing-threat-model.md)
- **Developers:** [CONTRIBUTING.md](CONTRIBUTING.md) · [Developer runbooks](docs/developers/README.md) · [Architecture](docs/developers/architecture.md) · [Protocol model](packages/protocol/SCHEMA.md) · [Wire spec](packages/protocol/WIRE.md)
- **Record:** [CHANGELOG](CHANGELOG.md) → [per-change entries and monthly pages](docs/changelog/README.md) (one Markdown file per change, zero merge conflicts) · [Feature status](docs/feature-status.md)

## Project status

**Alpha — actively developed.** The wire protocol is envelope **v4** (`protocolVersion: 4`, sealed metadata mandatory) and the derived SQLite schema is versioned; retired wire keys are rejected outright rather than silently tolerated. Pre-v4 relay databases upgrade automatically at relay boot with a pre-migration backup (`NOTEES_RELAY_AUTO_MIGRATE`, default on). Every feature page and the [feature status table](docs/feature-status.md) state what works today and what is still designed-only.

## Repository layout

- `packages/protocol` — wire envelopes (v4), HLC, op schemas, content grammar, X25519 crypto, canonical fixtures (`SCHEMA.md`, `WIRE.md`)
- `packages/domain` — system seeds, display-name derivation, RGA text CRDT, internal source-library family (`src/sources/`)
- `packages/store` — derived SQLite schema and appliers (better-sqlite3, sql.js, sqlite-wasm backends)
- `packages/sync` — SyncEngine (push/pull, WebSocket, snapshots, compaction) and shared-space mirror runner
- `packages/query` — query AST and SQLite compiler (plus v1→v2 AST read mapper)
- `packages/export` — per-format export/import projections (`@notees/export/<format>` subpath exports)
- `apps/server` — `notees-sync` zero-knowledge relay + sealed CAS + coordination state
- `apps/web` — `notees-web` client (outliner, hubs, `src/components/ui/kit/` component library, worker store)
- `clients/` — `cli`, `flutter`, `word` (Office.js add-in), `connector` (Firefox extension), each with its own README, `AGENTS.md`, and component-prefixed release tags
- `src-tauri/` — Tauri v2 desktop shell
- `scripts/` — `gates/` (durable conformance gates + co-located self-tests), `migrations/` (keyed data migrations), `screenshots/` (UI probe suite)
- `docs/` — person-facing docs: one page per feature in `features/`, runbooks in `developers/`, changelog in `changelog/`
- `brand/` — brand tokens and logo assets (git submodule)

## Contributing, security, and license

- **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md) — worktree workflow, fixture gate + Flutter/CLI lockstep, dev-condition `dist/` builds, docs schema, and the per-change changelog ritual. Notees is developed with AI coding agents alongside human direction and review; contributions from people and agents follow the same gates.
- **Security:** see [SECURITY.md](SECURITY.md) for private vulnerability reporting, the threat-model summary, and known design boundaries. Read [E2EE threat model](docs/features/e2ee.md) for what the relay sees and how to verify the seal yourself.
- **License:** [AGPL-3.0](LICENSE), with third-party notices in [NOTICE](NOTICE). Brand assets are in the `brand` submodule with their own terms.
