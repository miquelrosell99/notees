# Development workflow

Canonical: `docs/developers/development.md`. Commands assume repo root, Node
22 + pnpm 9 (corepack).

## Commands

```sh
pnpm install                                   # setup
pnpm test                                      # = pnpm -r test (vitest) — the blocking gate
pnpm typecheck                                 # = pnpm -r typecheck (tsc --noEmit)
pnpm -r build                                  # build all dists (CI-equivalent gate runs all three)
pnpm --filter @notees/store test               # one package (-F alias)
pnpm --filter @notees/server dev               # tsx watch dev server
pnpm --filter @notees/web dev                  # vite dev
```

CI-equivalent gate (run before claiming done on anything non-trivial):
`pnpm install && pnpm typecheck && pnpm test`.

**Dev-condition exports:** vitest resolves `src`; `tsc` and spawned bundles
resolve `dist`. After changing a package's public API or store schema: build
that package's dist first, then typecheck/test dependents — and rebuild
`clients/cli` too (`dist/cli.js` inlines `@notees/store` and is spawned by
`mcp.test.ts` / `notees mcp serve`). `store schema vX cannot open database at
user_version Y` means an old vX store binary opened a derived store already
migrated to vY: rebuild or update that binary (`notees update` for
`~/.local/bin/notees`, never lower `PRAGMA user_version` by hand). Diagnostic
steps: `docs/developers/development.md` §2 "Diagnosing `store schema vX cannot
open database at user_version Y`". When `pnpm` is absent from `PATH`, run
`npm exec --yes --package=pnpm@9 -- pnpm <args>`.

**Worktrees live in `.worktrees/`** (gitignored): `git worktree add
.worktrees/<slug> -b <slug> main`. Concurrent sessions on unrelated tasks
each default to their own worktree — own branch, own `pnpm install` (shared
store makes it cheap), own gate runs — so one session's half-done slice
cannot break another's typecheck or tests; the main checkout is where slices
land, not where concurrent development happens. Reused worktrees keep stale
gitignored `dist/` across branch switches and rebases — run
`pnpm -r --workspace-concurrency=1 build` after updating a worktree across a
store-schema bump before `pnpm test` or running `dist/cli.js` (install +
typecheck + test never rebuilds `dist/`; check sibling sessions' running
gates before building). Dev servers are NOT
isolated: each session's dev commands take distinct ports (Vite
auto-increments). A solo session or a trivial docs-only slice may stay in
the main checkout — commit promptly. Never a random sibling folder — a
shared host accumulates checkouts otherwise, and a forgotten sibling is
invisible to `git worktree list` hygiene.

**Landing + shared record files**: slices land one at a
time in the main checkout — fetch, rebase the session branch onto the
freshest main, fast-forward merge, push — promptly after the gate is green;
if main moved or `.git/index.lock` is present, another landing is in flight:
wait, re-fetch, redo the rebase. Then clean up: `git worktree remove
.worktrees/<slug>` + `git branch -d <slug>` (the safe delete only succeeds
once the slice is fully merged). Changelog entries live under `## [Unreleased]` in root `CHANGELOG.md` — append to their `###` group and keep both sides' bullets on rebase conflict. `README.md`, `docs/README.md`, `docs/`, and `AGENTS.md` are touched by many slices: keep edits minimal and anchored and resolve conflicts by keeping both blocks — never drop another slice's text. Full rules:
`docs/developers/development.md` (Parallel sessions).

**Retire shipped plans**: `.plans/` holds in-flight proposals only. When a
proposal's implementable work has landed — shipped slices recorded in
root `CHANGELOG.md` + `docs/`, deferred leftovers dropped or moved to
`.agents/parked-decisions.md` — delete the proposal folder
(`git rm -r .plans/<folder>`) in the same pass. Never keep completed plans in
the tree or mark them `Status: SHIPPED`; git history keeps the proposal text,
root `CHANGELOG.md` keeps the record. Confirm with the owner before retiring a
proposal folder you did not create.

**Parallel sessions**: other sessions may be working in this repo
— and against the same dev environment — concurrently. Assume it by default.

Detect: `git status --porcelain` + `git log --oneline -5` at session start,
`git worktree list` (a stale entry from a crashed session gets pruned once
confirmed dead — never a live sibling), a present `.git/index.lock`, `docker
compose ps`, plus a `.plans/` and root `CHANGELOG.md` (`## [Unreleased]`) skim.

Handle: never revert/stage/commit files outside your task (per-file staging
only — no `git add -A` / `git commit -a`); treat red tests in untouched files
as another session's in-flight work (report, don't fix); avoid stack-wide
commands (`compose down`, rebuilds, DB resets under `config/notees/`) without
checking; re-read files that change under you; snapshot-commit your own
verified states — uncommitted work is one rebase away from gone. Base
discipline: the `agent-repo-workflow` user skill.

**Commit and push when done**: a finished slice — gate green, changelog
entry in — is committed (per-file staging, Conventional Commits) and pushed
to the current branch before the session ends. Pushing is standing
authorization in this repo; the `agent-repo-workflow` per-push confirmation
rule does not apply here. If the remote moved, integrate (`git pull --rebase`)
first — never force.

**No transient-internal-doc pointers in the tree:** code, tests, docs, and
changelog entries never reference `.plans/` proposal folders,
design docs, or other internal transient documentation — the durable text
stands alone. Internal cross-references live inside the internal docs themselves.
`pnpm docs:check` verifies every relative link + GitHub heading anchor and fails on
Markdown links into `.plans/` or `.audits/`.

## The test workspace

All agent work that touches a live workspace — API calls, browser probes
(with their `localStorage` seeds), CLI writes, verification data — happens
in the TEST workspace, never the personal default. Fixed uuids:

- test: the fixed seed workspace (unnamed, disposable)
- personal default (never touch): the owner's live workspace

Browser probes seed `notees.workspaceId` with the test uuid (the
`class-probe.mjs` pattern) rather than clicking through the workspace
picker into the default. Probe objects are created in the test workspace and
deleted when the verification is done — the test workspace absorbs the mess;
the live workspace never does. Canonical: `docs/developers/development.md` (Parallel
sessions).

**Visual verification (the default):** drive the live app through
playwright-mcp (the `playwright` MCP server, `mcp__playwright__*` tools) —
one long-lived headless browser, snapshots for structure, screenshots for
visual claims. NEW self-launching probe scripts must use
`scripts/screenshots/probe-lib.mjs` (`launchProbeBrowser`, guaranteed
teardown); `reap-orphan-chrome.mjs` (cron, every 15 min) reaps leaks older
than 30 min. Canonical: `docs/developers/development.md` (Visual verification).

**Live UI measurement:** `scripts/screenshots/measure-probe.mjs` (run from
that folder) signs in — `NOTEES_ADMIN_PASSWORD` or an automatic temporary
session minted into the relay DB — opens the test workspace, and dumps the
chrome surfaces' rects/paddings/gaps as JSON plus a screenshot. Ground
BEFORE numbers against the live stack, redeploy, run again for AFTER.
Canonical: `docs/developers/ui-debugging.md` (Live measurement + Auth).

**Throwaway-stack probes** (custom fixtures, owner-screenshot repros, the
RUNNING build): boot the capture pair from the locally-built images
(`run.sh` pins `:2.0.0-m1` — hand-roll the two containers instead; the web
image needs the `notees-sync` network alias), seed via the object API
(operator key, workspace scoped by the `x-workspace-id` header), and probe
with playwright. Throwaway auth is its own path: `NOTEES_SIGNUP_ENABLED=true`
→ signup + login for a real session → one session-authed WRITE claims the
unclaimed test workspace (the app's default seed) before any read —
reads 403 without membership (`authorizeWorkspace`, routes-relay.ts). The
fetch-binding + OPFS-neutralization init-script shims are required. Full
recipe: `docs/developers/ui-debugging.md` (Throwaway-stack probes).

## The fixture gate (blocking)

Op fixtures live in `packages/protocol/fixtures/` (envelope-minimal,
object-create, object-move, property-set-lww, typed-link-mark,
typed-link-mark-deleted, class-extends-m2m, class-extends-cycle).
`packages/protocol/test/protocol.test.ts` asserts the **exact file list** —
never silently drop or rename a fixture — plus envelope schema, KNOWN_OP_TYPES,
`payloadSchemaFor` validation, and semantic pins.
Separate sync/projection conformance vectors live in `packages/protocol/conformance/sync/` (outside wire `fixtures/`; gate `node scripts/gates/check-sync-conformance-manifest.mjs`, TS `test/conformance.test.ts`, Flutter `test/sync_conformance_test.dart`).

`packages/store/test/store.test.ts` replays ALL fixtures through
`Store.apply` on BOTH adapters (better-sqlite3 + sql.js).

**Cross-implementation parity:** the same fixtures are vendored byte-identical
(sha256-verified) to `clients/flutter` (`test/fixtures/wire/`, flutter_test).
A semantic wire change is not done until the TS reference and the Flutter
implementation converge.

## Adding an op type (order matters)

1. Spec it in `packages/protocol/SCHEMA.md`.
2. zod payload in `packages/protocol/src/op-types.ts`, registered in
   `OP_PAYLOAD_SCHEMAS` (relay `validateRelayEnvelope` rejects unknown/invalid
   with 422).
3. Applier in `packages/store/src/appliers.ts` preserving
   wipe → replay → identical.
4. Fixture + update the exact-list assertion in the protocol gate.
5. Tests: protocol gate, store on both adapters, sync/server where it crosses
   the wire.

Additive = no `PROTOCOL_VERSION` bump (WIRE.md). A breaking change bumps the
version + fixtures + all clients together (lockstep law,
`docs/developers/development.md`'s fixture gate — the clients themselves are
listed in `docs/developers/README.md`): **TS reference with fixtures → Flutter
port and tag → live migration.**

## Seed-manifest changes (client alignment)

A change to the system seed manifest (`packages/domain/src/seeds.ts` — UUIDs,
`SYSTEM_PROPERTY_SPECS`, `SYSTEM_EXTRA_CLASS_BINDINGS`, extends edges, icons,
display names) checks the sibling seed manifests in the same slice:

- `clients/flutter` — `lib/core/constants/system.dart` +
  `lib/domain/services/local_workspace_seed.dart`
- `clients/cli` — consumes `@notees/domain` directly in-tree; no separate
  seed manifest of its own, converges with the workspace.

A client that carries the touched slice is aligned in the same pass (own
changelog + gate). A change received purely through the log (e.g. a
binding-row move — ordinary `class.property.set` envelopes) needs no client
code — record in the slice's changelog that the check ran. Live workspaces
converge by a Path A migration script (dry-run first, `scripts/migrate-*.mts`,
`docs/developers/migrations.md`) or an idempotent client ensure
(`deploySystemClass` / the family ensures); the sync server does NOT back-fill
existing workspaces — seeds shape new workspaces only.

## The v1 archive (v1 ports read from here)

The pre-rewrite v1 app (React + Lexical frontend, Python FastAPI backend) is
preserved as the **`v1-archive` git tag** on this repo (`miquelrosell99/notees`).
Fetch and read it without checkout noise:

```sh
git fetch origin tag v1-archive
git show v1-archive:frontend/src/features/content/components/nodes/NodeCollection.tsx
```

Map of the register (v1 paths under the tag):

| v1 surface | Tag path |
|---|---|
| The universal dispatcher (props incl. the children/depth family, toolbar, grouping) | `frontend/src/features/content/components/nodes/NodeCollection.tsx` |
| View registry (viewMode → component, capabilities) | `frontend/src/features/views/components/registry.ts` + `lazyViews.tsx` |
| Card view (registered as `kanban`) + the card component | `frontend/src/features/views/components/KanbanView.tsx`, `KanbanCard.tsx` (the NodeCard body), `CardItem.css` |
| List / document / table views | `ListView.tsx`, `DocumentView.tsx`, `TableView.tsx` + `NodeTable.tsx` |
| Immersive views (gantt/calendar/chart/pivot/timeline/graph) | `frontend/src/features/views/components/` |
| Node chrome (pills, breadcrumbs, metadata, selectors, context menus) | `frontend/src/features/content/components/nodes/` |
| Design-system primitives (Card, buttons, …) | `frontend/src/components/ui/` |
| Backend (derived reads, plugins) | `app/` (FastAPI) |

Law 0 (below) governs any v1 port: enumerate the ENTIRE v1 register from the
tag before adapting — a reduced subset is a proposal to the owner, never a
silent default.

## Conflict-semantics cheat sheet

Scalars + property values: LWW by HLC. Class/collection membership: OR-Set
add-wins (per-pair `(hlc, actor)`). Tag membership: mirrors the OR-Set but the
add tiebreak is **strictly greater** (deliberate asymmetry). Deletion:
tombstone-wins, subtree trashes. Replay is idempotent. Conflicts are
detection-only (`detectConflicts`, 4 kinds) — reported, never blocking.

## Visual verification against the running stack

jsdom has no layout — a chrome/CSS change is not verified by the suite
alone. When a visual bug needs a real browser, probe the **deployed stack**
against the **test workspace** (law: never the owner's live workspace):

- Boot pattern (copy from any `scripts/screenshots/*-probe.mjs`): login via
  `POST /api/auth/login` on `:8377` (credentials self-locate from
  the stack's `config/notees/.admin_password` — env `NOTEES_STACK_DIR`
  overrides the repo-relative default), then seed
  `localStorage` in an init script: `notees.serverUrl`, `notees.sessionToken`,
  `notees.workspaceId` (the fixed test-workspace seed — probes read it from
  the existing scripts), `notees.theme`.
- **Routing is path-based**: open a node at `${WEB}/${nodeId}`
  (`http://localhost:8378/<id>`). There is no hash route — `pushState` +
  synthetic `popstate` silently renders nothing (diagnosed 2026-10-28); goto
  the path and let the app's own router boot it.
- Seed scenario data through the object API (`POST /api/objects` with
  `contentAst` mentions/classes per `docs/api.md`), screenshot the surface,
  dump `getBoundingClientRect` boxes for the disputed chrome, and **delete
  the probe objects in a `finally`** — probe data is created in the test
  workspace and removed when done.
- Home for the scripts: `scripts/screenshots/` (the `.playwright-mcp/`
  browser tool works too, but scripts are reproducible and diffable).

## Testing strategy

Convergence is asserted by **full database dumps, not row samples** (the
sync suite runs a two-device MemoryRelay and compares ordered full dumps).
Server tests use fastify inject with `test/helpers.ts`; web tests run over
MemoryTransport + jsdom; the CLI has its own vitest/e2e suite in `clients/cli/test/` (root workspace project).

## The changelog ritual (Keep a Changelog in root `CHANGELOG.md`)

In the same commit as any slice, use the `changelog` skill to add one concise
bullet under `## [Unreleased]` in root `CHANGELOG.md` inside one of `### Added` /
`Changed` / `Deprecated` / `Removed` / `Fixed` / `Security` (omit empty groups):

```
- Preserve current content during background refresh, eliminating unnecessary skeleton flashes.
```

Describe user-visible impact in plain language. Never add per-change
`Verification:` or `Files:` sections; routine proof stays in PRs/CI.

At core `v*` release time, promote the filled `## [Unreleased]` entries into
`## [X.Y.Z] - YYYY-MM-DD` in a `chore(release): vX.Y.Z` commit and leave a fresh
empty `## [Unreleased]` above it. Client releases with prefixed tags
(`cli-v*`, `flutter-v*`, etc.) also update their `clients/<name>/CHANGELOG.md`.
The `## YYYY-MM` monthly sections below are condensed summaries of the retired
fragment archive (full detail in git history) — never edit or delete them. Never
create fragment files, `docs/changelog/` pages, or a `changelog:build` script.
On rebase conflict in `[Unreleased]`, keep both sides' bullets. `pnpm docs:check` runs
`scripts/gates/check-docs-links.mjs` and `scripts/gates/check-changelog.mjs`
(Keep a Changelog format gate + rejects leftover `docs/changelog/entries/`).

- Same pass: update the docs the change touches (`docs/`, `SCHEMA.md`, the
  runbooks) and follow the docs schema in `AGENTS.md` Working rules (one page per
  feature, short Today/Designed cells in `feature-status.md` with detail on the
  feature page, front-door README without deep runbook prose, Mermaid diagrams for
  system/flow explanations, relative links only, internal notes never in `docs/`);
  a change without its `CHANGELOG.md` entry + doc updates is not done.

## Fleet-agnostic artifacts

Never hardcode machine names, IPs, or tailnet names in code, templates, docs,
or notes — write `<host>`, `<tailnet>`, `<lan-ip>`, `<tailscale-ip>`, or
"the host". Concrete values live only in gitignored host-local files
(`.env`) and per-host operator config.

## Gate economics + host memory discipline

Scoped gates by default; the full gate (`pnpm install && pnpm typecheck &&
pnpm test` from the root) is blocking at exactly three moments — pre-landing,
after a rebase onto a moved main, and when the change touches
protocol/store/query or a cross-package public API. Per-task loop:
typecheck the changed packages, build the dists typecheck reads, run the
covering test files; red-green rides those files. Canonical:
`docs/developers/development.md` "Gate economics".

Host discipline (15Gi host; two concurrent full gates OOM'd it 2026-10-30):
one suite at a time, never parallel full gates; sequential dispatches whose
gates overlap; batch same-shape work into one dispatch; cap workers under
pressure (vitest `--maxWorkers=2`, pytest `-n 2`); a red that vanishes on an
unloaded re-run is a load symptom — root-cause before retrying.
