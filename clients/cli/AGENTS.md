# AGENTS.md

Notees CLI — the `notees` command-line client for Notees: the
object/property/search surface, plus markdown / JSON-archive export and a
scripting REPL (`notees shell`). **Local-first like the other clients**
since the server retired its content API (plan 07): the CLI syncs a
workspace through the `@notees/sync` engine into a per-workspace
derived SQLite store (the `@notees/store` package, better-sqlite3 backend,
one file under `<state-dir>/stores/<workspace-id>.db`), serves every content
read from that store, and pushes writes as protocol-v4 sealed envelopes through the
engine's outbox. Since the ADR-002 reunification this CLI is a **workspace
project of the Notees monorepo** (`clients/cli`, Node 22 or 26, pnpm 9,
TypeScript, vitest): it consumes the monorepo's TypeScript packages
(`@notees/protocol`, `@notees/domain`, `@notees/store`, `@notees/sync`,
`@notees/query`, `@notees/export`; `@notees/server` for the test suite)
directly from `packages/*` — there is no `vendor/notees` submodule and no
vendor bump; the lockstep boundary is the monorepo workspace itself plus the
fixture gate.

The CLI is the fleet's **keyed-operator tool**: since keying is
unconditional, any operation that reads or rewrites workspace content or
the log (repairs, sweeps, reconciles, quarantine work) rides the CLI's
local-first session — the key-custody chain (`resolveKeyedCrypto`: cached
master key → machine-key → password unlock) whose derived store carries
plaintext — never a keyless server path. The reference patterns are
`scripts/migrations/repair-quarantined-node-refs.mts` (Path A) and
`scripts/migrations/sweep-reference-ghosts-keyed.mts` (Path B); detail:
`docs/developers/migrations.md` §1.A.

## Skills (mandatory)

```
AGENTS.md
    │
    ├── notees-development        (root project skill — ../../.agents/skills/notees-development/)
    │      └── CLI client workflow → references/cli-client.md
    └── notees-cli-operations     (root project skill — ../../.agents/skills/notees-cli-operations/)
           └── releases & packaging → references/releases.md
```

(The graph-data manipulation playbook — class migrations, carrier blocks,
bulk jobs — lives in the **user-scope** `notees-workflows` skill,
host-global at `~/.agents/skills/`; repo scope stays for development and
operations.)

- **Any code, test, or doc change → invoke the `notees-development` skill
  first** (`references/cli-client.md`) and follow its laws (workspace lockstep,
  gate-before-done, changelog-as-record, docs-in-the-same-pass).
- **Any release or versioning task → invoke the
  `notees-cli-operations` skill first.**
- **Any task that edits graph data through the CLI (retagging, Description
  links, batch node edits) → the user-scope `notees-workflows`
  skill** (host-global; its model facts — carrier-block refs, the
  root-flatten invariant, idempotent membership — decide whether a script
  is safe to re-run).
- The skills summarize and enforce; their references point at the canonical
  homes (README.md here, and the monorepo root's `docs/developers/`
  runbooks). Content is referenced, not duplicated —
  update skill + doc in the same pass.

## Layout

- `src/` — the CLI (`cli.ts` commander program + `notees` bin entry;
  `shell.ts` the scripting REPL; per-concern modules: `local-workspace.ts`
  the local-first session — sync engine bootstrap, the E2EE custody probe,
  the retired server read projections ported over the local store, the
  envelope write seam, the durable restore backend; `client.ts` the fetch
  client (surviving coordination routes only), `exit-codes.ts` the
  exit-code contract, `state.ts` the local state file,
  `json-export.ts` / `markdown-export.ts` the exporters, `util.ts`,
  `uuid.ts`)
- `test/` — vitest suite; boots a **real** server from `@notees/server`
  against a temp workspace (`vitest.config.ts` deliberately excludes the
  core packages' own suites); `test/fake-relay.ts` implements the relay
  wire over an in-memory envelope log for the mocked unit specs (the
  retired content REST API can no longer be mocked — there is nothing left
  to mock it with)
- `scripts/install.sh` — release-bundle installer (resolves the newest
  `cli-v*` release, fetches its `cli.mjs` + checksum, links `notees` into
  `~/.local/bin`); `notees update` maintains an install.sh layout in place
  (newest or `--to` tag, checksum-verified, atomic swap with a `.bak`
  rollback; pacman-managed paths are refused — the pacman/PKGBUILD channel
  retired with cli-v4.6.10, install.sh is the single distribution)
- `word-snapshot/` — committed snapshot of the notees-word add-in's
  localhost build (the fallback that keeps fresh checkouts and CI green);
  `notees word serve` resolves its statics `NOTEES_WORD_DIST` > a built
  `clients/word/dist` > `word-snapshot/dist` > the copy embedded in the
  bundle at build time
- the monorepo root's `.github/workflows/ci-cli.yml` — install
  (`--frozen-lockfile`) + build + test on pushes/PRs touching `clients/cli/`
  or `packages/**`; `.github/workflows/release-cli.yml` — on `cli-v*` tags:
  a guard job fails a tag that does not touch `clients/cli/`, then gate +
  build, an artifact smoke (the staged `cli.mjs` must run standalone and
  answer `--version` with the tag's version), attaching the bundle
  (`cli.mjs` + sha256) to the tag's GitHub Release (consumed by
  `scripts/install.sh` and verified by `notees update`)

## Commands

- Setup: from the monorepo root, `corepack enable && corepack prepare pnpm@9.0.0 --activate` → `pnpm install` (the CLI is a workspace project — running `pnpm install` inside `clients/cli` resolves the root workspace too). There are no submodules to init.
- Build: `pnpm build` (tsup bundle → `dist/cli.js`, the `notees` bin). After changing a `packages/*` public API, first `pnpm -r --filter "@notees/*" build` to rebuild the core packages' dists (dev-condition exports: tsc reads `dist`).
- Test: `pnpm test` (vitest) · Typecheck: `pnpm typecheck` (`tsc --noEmit`)
- **Gate before declaring done: `pnpm typecheck && pnpm test` — all green.**
- Run from source: `pnpm dev -- --help` (tsx).

## Invariants / conventions

- **The monorepo workspace is the lockstep boundary.** Wire/applier/model
  changes land in `packages/*` in this repo, and a wire change is not done
  until the monorepo's fixture gate has converged (TS reference + Flutter
  over byte-identical, sha256-pinned fixtures) — the
  `fixture-drift` workflow at the repo root fails any commit that changes
  the canonical corpus (`packages/protocol/fixtures/`) without updating the
  Flutter (`clients/flutter/test/fixtures/wire/`) copy in the same commit. The CLI
  consumes the core packages as workspace projects — there is no vendor pin
  to bump. Never edit fixture bytes anywhere.
  The `word-snapshot/` copy of the Word add-in is outside this law — it
  follows the add-in's own build, not the fixture gate.
- **The CLI's only authoritative state is the relay log** — the per-workspace
  derived store (`<state-dir>/stores/<workspace-id>.db`) is a disposable
  projection (delete it any time; the next command re-syncs). The state file
  keeps the session credential + the resolved name→workspace-id cache (mode
  0600); the sync cursor lives in the store's `app_meta`, not the state
  file. Unsent write intent lives in a SEPARATE durable outbox SQLite file
  (`<state-dir>/outbox/<workspace-id>.db`, `SqliteOutboxPersistence` via
  `@notees/sync` `SyncEngine` `outboxPersistence`) outside projection
  lifetime — persisted before local echo, deleted on relay ack, surviving
  projection reset/snapshot restore/store-file deletion; the projection's
  `local_op_log` table is legacy/migration-only (never write new intent there
  on normal paths). Network/5xx/timeout/auth/429/key-missing push failures
  NEVER quarantine outbox rows (infinite backoff; 429 honors `Retry-After`);
  only bisected deterministic 4xx singletons quarantine (explicit user
  requeue only). Verifiable `object property set` / `--batch` additionally
  require slot read-back + relay ack online (`--offline` opt-out).
- **Exit-code contract** (`src/exit-codes.ts`): 0 ok, 1 domain, 2 usage,
  3 auth, 4 conflict, 5 network. Wire errors map onto these codes.
- **`--json` is the stable machine surface**: the JSON output shape is
  additive-only (agents consume it); human-readable text may change freely.
- **No client-side shape checks on credentials** — the client sends the
  credential verbatim and maps the server's 401.
- **No-legacy-version-names**: live version identifiers (`/api/relay/v2`,
  envelope v4, the `notees-json-archive` v1 envelope, `v2.0.0-mN` git tags)
  are wire/format facts and stay exact — never use v1/v2 as prose qualifiers
  for history, and no milestone labels (M1–M5).
- **Fleet-agnostic artifacts**: never hardcode host names, IPs, or tailnet
  names in code or docs — write `<host>`, `<tailnet>`, "the fleet host".
  Concrete values live only in gitignored env files / operator config.

## Records index (scan, don't embed)

| Record | Home |
|--------|------|
| Shipped work | Monorepo Keep a Changelog record at root `CHANGELOG.md`; versioned CLI release notes in `clients/cli/CHANGELOG.md` |
| In-flight proposals | `.plans/YYYY-MM-DD-HHMM-<slug>/` at the monorepo root (date-stamped proposal folders, created on demand) |
| Project skills | `.agents/skills/` |

## Working rules (owner)

- **The changelog is the record — root `CHANGELOG.md` (Keep a Changelog)**: monorepo
  shipped slices add an entry under `## [Unreleased]` in root `CHANGELOG.md` inside
  the matching `### Added` / `Changed` / `Fixed` (etc.) group in the same commit
  (one concise top-level bullet describing user-visible impact, authored and
  validated with the `changelog` skill; never create per-change
  `Verification:`/`Files:` sections, fragment files, or `docs/changelog/` pages). Versioned CLI releases also promote/write
  their versioned release notes in `clients/cli/CHANGELOG.md` on the release commit
  (and promote root `[Unreleased]` on core `v*` releases). App changes only — never
  operations on a personal workspace or its specifics (workspace names/ids, data sizes,
  per-workspace counts, personal node samples); data work is reported to the
  owner, not recorded in the repo's public record. `AGENTS.md` itself is static guidance: never append history, dates,
  or work-record entries to it; edit it only when the guidance changes.
  Before implementing, skim recent entries under `[Unreleased]` in root `CHANGELOG.md` and
  `clients/cli/CHANGELOG.md`, and check `.plans/` for an in-flight proposal folder.
  A change without its `CHANGELOG.md` entry + doc updates is not done.
- **Docs are part of the change**: any behavior, command, or flag change
  updates README.md (and the help text) in the same pass.

<!-- fleet-workflow:start -->
## Fleet application workflow

- Start by invoking `using-superpowers`; use relevant installed process skills, including Superpowers when available. For any coding, app, CI, release, refactor, or repo-work request also invoke `app-development`, which owns app-specific orchestration.
- Build from a lightweight outcome/assumptions/acceptance/slice contract and proceed through routine choices without approval gates. Use `prd-writer` only when a PRD itself is requested.
- For an existing-project audit or realignment, follow `app-development/references/realignment.md`: assess actual code, live UI, this file, architecture, component reuse, tests, docs, and operations before making incremental changes.
- For any UI work invoke `design-system`. Before creating a component, search `design-system/components/catalog.md` plus this project's primitive and feature inventories; reuse, compose, or extend a canonical component and register every genuinely new primitive. Keep UI style, accent, and light/dark/OLED mode independent.
- Preserve concurrent working-tree changes, use the project's real verification gates, and exercise the original scenario before claiming completion.
- After verified non-trivial debugging or discovery, invoke `self-learning`. Store project-only knowledge in this file or project skills and reusable knowledge in the owning user skill; include the passing check, failure pattern, and ruled-out dead end. Never store secrets or transient task logs.
- Learning updates to `AGENTS.md` and skill files may be committed and pushed automatically with a Conventional Commit after validation, using explicit paths only. Do not include any pre-existing or unrelated change; if the target is dirty, has no upstream, or validation fails, leave it local and report why.
- Keep this root file current with project architecture, structure, commands, required skills, component inventories, docs/changelog, Git safety, and operations. Run `app-development/scripts/audit_project_agents.py --write` after relevant structural changes and initialize new projects with `--init-missing`.
<!-- fleet-workflow:end -->

## Architecture and technology stack

Detected from project manifests: Node/TypeScript. Existing project-specific architecture and domain rules elsewhere in this file remain authoritative.
