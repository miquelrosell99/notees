# Contributing to Notees

Thanks for working on Notees — whether as a person or an AI coding agent. The rules below keep parallel contributions convergent in a codebase where **the operation log is the only authority** and **end-to-end encryption is the only mode**.

Canonical runbooks (deeper than this page — read before editing what they govern):

- [docs/developers/development.md](docs/developers/development.md) — full command table, add-an-op recipe, conflict-semantics cheat sheet, test conventions, gate economics.
- [docs/developers/architecture.md](docs/developers/architecture.md) — system model and data flow.
- [packages/protocol/SCHEMA.md](packages/protocol/SCHEMA.md) and [WIRE.md](packages/protocol/WIRE.md) — normative model and wire spec. When docs disagree with code, code wins and the doc must be fixed in the same pass.
- [AGENTS.md](AGENTS.md) and [`.agents/skills/`](.agents/skills/) — binding agent/project rules (including per-client `AGENTS.md` files under `clients/` and `clients/<name>/.agents/skills/`).

## Non-negotiable design laws

1. **The op log is the only authority.** SQLite stores on clients are derived, wipe-rebuildable projections. Semantic state goes in ops; device-local state never becomes an op. Sealed snapshots are checkpoints, never a second authority.
2. **E2EE is the only mode.** The relay is zero-knowledge: sealed `$e` envelopes, client-sealed snapshots, sealed CAS assets, and opaque key wraps only — never a plaintext workspace DB, server-side seed, or content route. Any operation that reads or rewrites content runs through a keyed client.
3. **Impossible states are write-time impossible.** Structural invariants (extends DAG, alias acyclicity, class parenting, date-chain locks, Inbox delete/archive locks) fail loud at operation validation, never silently in render.
4. **No backward compatibility on retired wire keys.** Wire is envelope v4 (`protocolVersion: 4`); retired keys and strict payload deviations are rejected outright.
5. **The fixture gate is blocking for op changes.** A new op type or strict payload change needs fixtures in `packages/protocol/fixtures/` that pass every client applier — the TypeScript reference **and** Flutter **and** the CLI — over byte-identical fixture copies (`fixture-drift` CI checks sha256 parity with `clients/flutter/test/fixtures/wire/`). Recipe: [development.md §4](docs/developers/development.md#4-adding-a-new-op-type--the-order-matters).
6. **Client-visible behavior is lockstep.** Clients live in-tree under `clients/` (`cli`, `flutter`, `word`, `connector`). A client-facing core change is a lockstep change across them, never a per-client wire deviation. For a v1 port, port the full register 1:1 before adapting (source at `git tag v1-archive`).
7. **Web chrome composes from the ui-kit.** Use `apps/web/src/components/ui/kit/` primitives with token-only CSS (`src/ui/variables.css`); one-off surfaces become an independent component built from kit primitives, not ad-hoc styled markup. Law: [docs/developers/ui-primitives.md](docs/developers/ui-primitives.md) and [`.agents/design-overrides.md`](.agents/design-overrides.md).
8. **Fleet-agnostic artifacts.** Never hardcode machine names, tailnet names, or real IPs in code, templates, or docs — use `<host>`, `<tailnet>`, `<lan-ip>`, or generic examples like `192.168.1.10`.

## Development setup

Requirements: **Node 22+**, **pnpm 9** (`packageManager: pnpm@9.0.0`), git. `better-sqlite3` prebuilt binaries cover common glibc platforms (build from source needs Python 3, make, g++ on musl/other arches). `brand/` and client brand folders are git submodules.

```bash
git clone --recurse-submodules https://github.com/miquelrosell99/notees.git
cd notees
corepack enable && corepack prepare pnpm@9.0.0 --activate
pnpm install
pnpm build          # root script: pnpm -r --workspace-concurrency=1 build (TS dists + app bundles)
```

### The `dist/` rule (read this before running tests)

Dev-condition exports mean **vitest reads `src` while `tsc` and spawned bundles read `dist`**. `pnpm install && pnpm typecheck && pnpm test` does **not** rebuild `dist/`.

- After changing a package's public API or store schema, rebuild with `pnpm -r --workspace-concurrency=1 build` before typechecking or testing dependents.
- `clients/cli/dist/cli.js` inlines `@notees/store` via tsup and is spawned directly by tests such as `mcp.test.ts` and `release-bundle.test.ts` (and by `notees mcp serve`) — rebuild CLI after store-schema bumps.
- A fresh or reused worktree crossing a store-schema version must rebuild dists before testing. A `store schema vX cannot open database at user_version Y` refusal means an old binary opened a newer derived store — rebuild/update that binary, never lower `PRAGMA user_version` by hand.

### Running locally, tests, and gates

| Command | What it does |
|---|---|
| `pnpm --filter @notees/server dev` | Relay dev server with reload on `:8377` (bootstrap key generated to `<dataDir>/api_key.txt` and logged once) |
| `pnpm --filter @notees/web dev` | Vite dev server on `:5173` proxying `/api` (and WS) to `:8377` |
| `pnpm --filter @notees/cli dev -- <args>` | Run the `notees` CLI from source via tsx |
| `pnpm -r --workspace-concurrency=1 build` (`pnpm build`) | Build all TS dists and deployable bundles |
| `pnpm typecheck` | `tsc` across workspace projects |
| `pnpm test` | Every workspace vitest suite (all green = blocking gate) |
| `pnpm gates` | Self-tests of every durable gate in `scripts/gates/` (pure Node + tsx) |
| `pnpm docs:check` | Link/anchor gate over root docs + `docs/` (including `CHANGELOG.md`) + Keep a Changelog format gate |

Run individual suites scoped while iterating (`pnpm --filter @notees/store test`). Full `pnpm install && pnpm typecheck && pnpm test` is required before landing, after a rebase onto moved main, or when touching protocol/store/query or cross-package public APIs. On memory-constrained machines run heavy suites sequentially rather than in parallel.

Tests must be independent: a test never depends on leftovers from another test or on execution order, and restores any module singleton, clock mock, or timer it mutates. New tests must assert a real behavior or regression — no render-smoke or tautological tests. Canonical: [development.md](docs/developers/development.md) §6.

If `pnpm` is not on your shell `PATH`, run `npm exec --yes --package=pnpm@9 -- pnpm <args>`.

## Worktrees, parallel sessions, and commits

Multiple agent and human sessions work in this repo at the same time.

- **Use a worktree for code or non-trivial work:** `git worktree add .worktrees/<slug> -b <slug> main`. Keep dev ports distinct across sessions. **Never build or deploy Docker stack images from a worktree** — stack builds and deploys run from the live checkout/stack folder. (Building TypeScript dists for tests inside a worktree is expected.)
- **Detect sibling sessions before shared-state actions:** `git status --porcelain`, `git log --oneline -5`, `git worktree list`, `.git/index.lock`, and `docker compose ps`. Never revert, reformat, or stage files outside your task; never run stack-wide `compose down` or delete shared `config/` data without checking who is using it.
- **Per-file staging only:** never `git add -A` or `git commit -a`. Commit Conventional Commits (`type(scope): summary`, e.g. `feat(query): …`, `fix(cli): …`) with verification noted in the commit body. Commit coherent, verified checkpoints early rather than leaving work uncommitted across rebases.
- **Code comments and test names state rules and facts directly:** no plan numbers (`plan-07`, `task 3`), spec section references from internal proposals, or narrative calendar dates (`2026-10-09`). Calendar dates as fixture/test data and live version identifiers (`v4`, `/api/relay/v2`) are fine. Code, tests, and `docs/` never reference `.plans/` proposal folders or other transient design notes.
- **Landing a branch:** fetch, rebase onto the freshest `main`, fast-forward merge in the main checkout, push — if `.git/index.lock` is present or `main` moved, wait and redo the rebase. Never force-push `main`. Remove merged worktrees and branches afterwards (`git worktree remove .worktrees/<slug>` + `git branch -d <slug>`).
- **Pull requests:** branches and PRs are welcome; CI (`ci.yml` and path-filtered component workflows) runs on pull requests. Pushing to a shared branch follows `git pull --rebase` on divergence — never force.
- **Redeploy only runtime changes from the live checkout:** docs-only and repo-only changes need no redeploy or container rebuild.

## Changelog ritual: Keep a Changelog in root `CHANGELOG.md`

Root `CHANGELOG.md` is the single changelog, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). There are no fragment files or generated month pages.

1. In the same commit as the change, use the `changelog` skill to add one concise bullet under `## [Unreleased]` inside one of `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, or `### Security` (omit empty groups):

   ```markdown
   - Preserve child rows during concurrent property edits, preventing silent data loss.
   ```

   Describe user-visible impact in plain language. Never add per-change `Verification:` or `Files:` sections; routine proof stays in PRs/CI.

2. `node scripts/gates/check-changelog.mjs` (part of `pnpm docs:check` and CI job `docs-and-changelog`) rejects non-standard groups, empty groups, stray bullets outside groups, malformed version/date headings, or leftover `docs/changelog/entries/`.
3. On rebase conflicts inside `[Unreleased]`, keep both sides' bullets (append to your group rather than editing others' entries).
4. **Core release promotion:** on a core `vX.Y.Z` release commit (`chore(release): vX.Y.Z`), move the filled `## [Unreleased]` entries under `## [X.Y.Z] - YYYY-MM-DD` and leave a fresh empty `## [Unreleased]` above it. Historical `## YYYY-MM` monthly sections are condensed summaries of the retired fragment archive (full detail in git history) — never edit or delete them or past version entries.

Record boundaries:

- **App changes only** — never record operations on a personal workspace or its specifics (workspace names/ids, data sizes, per-workspace counts, personal node samples).
- State facts directly: no internal plan numbers, no `.plans/` pointers, no narrative calendar dates inside the prose (the date lives in the filename and generated heading).
- `clients/cli` and `clients/flutter` keep their own component changelogs for client-scoped releases (see each client's `AGENTS.md`).

## Documentation is part of the change

Any change to behavior, the model, the wire, or UX updates its documentation **in the same commit/pass**. Follow this schema — it is enforced by convention and `scripts/gates/check-docs-links.mjs`:

| Where | Rule |
|---|---|
| `README.md` | Front door: one-sentence pitch, working quickstart (Docker first), feature highlights, clients table, docs map, status, license. Deep runbook detail stays linked, not pasted in. |
| `docs/README.md` | Grouped person-facing index (Getting started → Core concepts → Features by area → Workflows → Power & automation → Reference). Every feature page is reachable from it. |
| `docs/getting-started.md` | Runnable first-run path (Docker self-host + from-source path), verified env vars and ports. |
| `docs/features/<feature>.md` | **One page per feature** (named for what a user does or meets, not an implementation layer). Opens with a 1–3 sentence intro + neighbor links; states plainly what is *not* built yet. |
| `docs/feature-status.md` | Honest **Today** vs **Designed** label for every feature — short, scannable cells; deep detail lives on the feature page (one home per ruling). Never oversell designed-only features as shipped. |
| `docs/cli.md`, `docs/api.md` | One machine surface each (`api.md` mirrors the CI-gated `/api/openapi.json` surface). Update when routes, flags, or scopes change. |
| `docs/philosophy.md` | Explanation of the model's principles — must stay consistent with E2EE-only and zero-knowledge relay reality. |
| `docs/developers/` | Runbooks for developers and operators (architecture, development, deployment, migrations, threat models, UI primitives). |
| Root governance | `AGENTS.md` (project rules — never append dated work history), `CONTRIBUTING.md`, `SECURITY.md` — updated whenever they describe changed reality. |

Cross-cutting docs laws:

- **One home per ruling:** a rule or behavior is stated in one canonical place; other pages link to it with at most one summary sentence. Never duplicate a spec into two pages that drift apart.
- **Internal notes never go in `docs/`.** Proposals live in `.plans/YYYY-MM-DD-HHMM-<slug>/` while in flight, and their folder is **deleted** once shipped (after recording the slice in `CHANGELOG.md` and `docs/`, and moving deferred leftovers to `.agents/parked-decisions.md`). `.plans/` and `.audits/` are never Markdown-linked from `docs/` or `README.md`. Confirm with the owner before deleting a proposal folder you did not create.
- **Relative links only, verified mechanically:** run `pnpm docs:check` before committing — it resolves files and GitHub heading anchors across all root docs (including `CHANGELOG.md`) and `docs/`, and rejects Markdown links into `.plans/`/`.audits/`.
- **Mermaid diagrams welcome where structure helps:** GitHub renders fenced ` ```mermaid ` blocks natively — keep diagrams small and accurate to code, never aspirational. No build step is used or required for diagrams.
- When moving or deleting a doc file, update every inbound link in `README.md`, `docs/`, `AGENTS.md`, `.agents/skills/`, and code comments in the same pass.

## Reporting bugs and security issues

- Functional bugs: open a [GitHub issue](https://github.com/miquelrosell99/notees/issues) with the client(s) and version (`/api/version`, `notees --version`, or app version), steps to reproduce, and expected vs actual behavior. Strip any sensitive content from logs.
- Security vulnerabilities: follow [SECURITY.md](SECURITY.md) — never file public issues with exploit details.
