# Notees — Development (developer)

Contributing and hacking guide for this monorepo. For the system's architecture see
[architecture.md](architecture.md); for model authority see
`../../packages/protocol/SCHEMA.md`.

**Status marking.** Commands and paths below were verified against the tree at the time of
writing. Where a feature is *designed* rather than implemented, the designed-not-built
register at the end of this page says so — do not write docs, tests, or UI as if it
exists. In case of disagreement between a design doc and the code, the code wins.

## 1. Prerequisites

- **Node 22** — `engines.node >=22` in `package.json` (host-verified: v22.x).
- **pnpm 9** — pinned via `packageManager: pnpm@9.0.0`; enable with
  `corepack enable` (Corepack ships with Node 22).
- **Toolchain** — TypeScript 5.6 strict, vitest 2, zod 3, Fastify 5, better-sqlite3 11
  (native module; prebuilt binaries are fetched on install), sql.js 1.10 (WASM).

Layout: pnpm workspaces over `packages/*`, `apps/*`, and `clients/cli` (`pnpm-workspace.yaml`;
`clients/{word,connector}` are standalone pnpm projects with their own `pnpm-workspace.yaml`
and lockfiles, and `clients/flutter` uses the Dart toolchain). Packages use dev-condition
exports (vitest reads `src`, `tsc` and spawned bundles read `dist`), build tsup `dist/` for
packages that define a `build` script, and deployables bundle (`apps/server` via tsup,
`apps/web` via vite, `clients/cli` via tsup into `clients/cli/dist/cli.js`).

## 2. Workspace commands

Run from the repo root:

| Command | Effect |
|---|---|
| `pnpm install` | install all workspace deps |
| `pnpm test` | `pnpm -r test` — every package/app's vitest suite |
| `pnpm typecheck` | `pnpm -r typecheck` — `tsc --noEmit` everywhere |
| `pnpm build` | root script: `pnpm -r --workspace-concurrency=1 build` — builds every package that defines `build` plus server, web, and CLI bundles (run before `typecheck`/`test` after changing public APIs or store schema) |
| `pnpm --filter @notees/store test` | run one package's suite (alias `-F`) |
| `pnpm --filter @notees/server typecheck` | typecheck one package |
| `pnpm --filter @notees/server dev` | `tsx watch src/server.ts` — dev server with reload |
| `pnpm --filter @notees/web dev` | vite dev server (browser client against a running server) |
| the CLI | in-tree at `clients/cli` (a root workspace project) — `pnpm --filter @notees/cli dev -- <args>` runs it from source via tsx |
| `node scripts/gates/check-css-tokens.mjs` | the CSS token-drift gate — app CSS must reference `var(--*)` tokens; law-owned literals (colors, motion, spacing, z-index) fail CI. Dependency-free; self-tests at `node --test scripts/gates/check-css-tokens.test.mjs` |
| `node scripts/gates/check-brand-assets.mjs` | the brand snapshot drift gate — `brand/` (the identity submodule) is the single source of truth (`brand/README.md`) and the tracked byte-copies of its logo assets (`apps/web/public/`, `clients/flutter/web/`) must stay sha256-identical to it; resize/re-encode derivatives (tauri icon variants, `pwa-*.png`, maskable icons, `.ico`/`.icns`) are tooling-regenerated and out of scope. Needs the submodule initialized; dependency-free; self-tests at `node --test scripts/gates/check-brand-assets.test.mjs` |
| `pnpm gates` | self-tests for every durable gate in `scripts/gates/` (pure Node `.test.mjs` + tsx `.test.mts`) |
| `pnpm docs:check` | docs link/anchor gate (`node scripts/gates/check-docs-links.mjs`) + changelog fragment sync gate (`node scripts/gates/check-changelog.mjs`) — both dependency-free and CI-enforced in `docs-and-changelog` |
| `pnpm changelog:build` | `node scripts/gates/check-changelog.mjs --write` — regenerates `docs/changelog/YYYY-MM.md` and `docs/changelog/README.md` from per-change fragments in `docs/changelog/entries/` |
| `node scripts/gates/check-web-module-boundaries.mjs` | the web module-boundary gate — `apps/web/src/features/*` dirs are grouped into bounded contexts (records: collection/classview/metadata/cards/record/query-dsl · outliner: block-editor/page-sections · calendar: calendar/date-pickers · sources · sharing · shell: modals/pickers/node-menu/settings/workspaces/command-palette/sidebar/trash/icon-picker/find-in-page/import/export/console/palette-batch/templates/archived/research-lint/connector/search-filters/search/contacts/workflows); imports within a module and INTO shell are free, any other cross-context edge must be in the gate's measured-baseline list — a NEW edge fails until the map is amended deliberately (ratchet). Platform areas (`src/core`, `src/ui`, `src/editor`, `src/worker`, `src/components`, `src/utils`) may import any module. Dependency-free; self-tests at `node --test scripts/gates/check-web-module-boundaries.test.mjs` |

Per-package scripts (`packages/*`): `test` (vitest run), `typecheck` (tsc --noEmit). Apps
add `dev`/`build`/`start` (`apps/server`: `start` = `node dist/server.js`).

Dev-condition exports: vitest reads `src`, `tsc` reads `dist`. After changing
a package's public API, rebuild its dist before typechecking dependents, or
the typecheck sees stale types. Spawned processes also read baked bundles, not
`src`: `clients/cli/dist/cli.js` inlines `@notees/store` via tsup, and suites
such as `clients/cli/test/mcp.test.ts` and `release-bundle.test.ts` (as well as
`notees mcp serve`) execute that file directly. A store-schema bump therefore
requires rebuilding BOTH the package dists and `clients/cli` before running
tests or `dist/cli.js`. If `pnpm` is not on a non-interactive shell's `PATH`,
invoke it as `npm exec --yes --package=pnpm@9 -- pnpm <args>`.

Worktrees: git worktree work lives in
the repo's own gitignored `.worktrees/<slug>/` — `git worktree add
.worktrees/<slug> -b <slug> main`. Concurrent sessions on unrelated tasks
each default to their own worktree: own branch off main, own `pnpm install`
(the shared pnpm store makes repeat installs cheap), own gate runs — a
half-done slice in one worktree cannot break another session's typecheck or
tests. Install alone does not build the packages: `tsc` reads `dist` and some
suites (e.g. the protocol query-AST mapper suite) import it directly, so a
fresh worktree runs `pnpm -r --workspace-concurrency=1 build` before its
first gate run. A REUSED worktree (or checkout after a branch switch or
rebase) keeps its gitignored `dist/` from whenever it was last built: when
the branch has since crossed a store-schema bump, `vitest` on `src` writes
the new `user_version` into test stores while a stale `dist/cli.js` or
`packages/store/dist` still enforces the old schema and refuses them. Always
refresh TypeScript dists with `pnpm -r --workspace-concurrency=1 build` after
updating a worktree across a schema bump — `pnpm install && pnpm typecheck &&
pnpm test` never rebuilds `dist/` ("Never build or deploy from a worktree"
forbids building stack container images there, not these gate-required TS
dists). Check for a sibling session's running install/gate before starting. Dev servers are NOT isolated by worktrees: each session's
`pnpm --filter ... dev` must take distinct ports (Vite auto-increments when
the default is taken; note which ports a session uses). The main checkout is
where slices land, not where concurrent development happens — but a solo
session, or a trivial docs-only slice while others are landing, may work
directly in the main checkout and commit promptly. Never a random sibling
folder: a shared host accumulates checkouts otherwise, and forgotten
siblings escape `git worktree list` hygiene.

Commit and push when done: a finished slice — gate green,
changelog fragment added and `pnpm changelog:build` run — is committed and pushed before the session moves
on. Uncommitted work in a shared repo is one rebase away from gone: commit
coherent per-file snapshots early (Conventional Commits, verification noted
in the body), rather than holding a batch of edits uncommitted while other
sessions operate on the same checkout. Stage per-file (`git add <path>`),
Conventional Commits, then `git push` to
the current branch: pushing is standing authorization in this repo, so the
`agent-repo-workflow` skill's per-push confirmation rule does not apply here.
If the remote has moved, integrate first (`git pull --rebase`) — never force.

Redeploy what you ship: the running stack carries the
local build, not the repo — a code change is not live until the changed
services' images are rebuilt and the stack recreated. Before ending a
session that shipped runtime behavior: invoke the `notees-operations` skill,
then `docker compose build <changed services> && docker compose up -d` from
the repo root, then the `verify-min.mjs` smoke (expect `VERIFY-PASS`). Build
scoped to the changed services (a web-only slice builds `notees-web` only),
per the parallel-session preference for scoped commands. Docs-only or
repo-only slices (no runtime behavior) need no redeploy.

Publish what you ship (ghcr-following hosts): hosts that pull published
images instead of building a checkout see every landed slice as soon as CI
publishes it. Publishing is per-push and paths-filtered: `publish-docker.yml`
runs on every main push that touched shippable source, gates on a thin tier
(typecheck + the fast package suites — deliberately not the heavy web/server
suites, which the local full gate and ci's nightly cover), and moves the
`:nightly` tag for the CHANGED image(s) only — web-only slices build web
alone, rapid merges coalesce into one build at the newest head (concurrency
cancels the stale run; a cancelled run never half-pushes), and docs-only
pushes publish nothing. A host tracking `:nightly` therefore gets every
merged slice the moment its publish run is green; `nightly-YYYYMMDD`
remains the nightly cron's fully-gated dated snapshot — the immutable,
roll-back-able pin (the per-commit `sha-*` tags retired 2026-11-20; the OCI
labels carry the source revision), `:latest` still moves only on a stable
`v*` tag, and the weekly `ghcr-retention` sweep keeps the Packages storage
budget flat (moving + release tags forever, 10 newest dated nightlies, and —
until the backlog drains — the legacy `sha-*` for 30 days). A publish is
never fire-and-forget: follow the push run to completion
(`gh run watch <id> --exit-status`) and report the outcome to the owner
before ending the session — green moves the tags, red is a failed publish:
diagnose from the logs, never re-run blindly over red. The session's local
redeploy above covers this host; fleet hosts update with
`scripts/deploy-prod.sh` (pull + recreate + verify-min as ONE command — the
smoke is non-skippable) or a hand-rolled `docker compose pull && docker
compose up -d` — the pull matters: the default policy is `missing`. A
`NOTEES_*_IMAGE` pin to a dated `nightly-YYYYMMDD` snapshot is the immutable,
roll-back-able ref.

Landing a worktree slice: with several worktree branches
in flight, slices land one at a time in the main checkout — fetch, rebase
the session branch onto the freshest main, fast-forward merge, push. If main
moved between your rebase and your merge — or `.git/index.lock` is present —
another landing is in flight: wait, re-fetch, redo the rebase, try again.
Land promptly after the gate is green; frequent small merges keep divergence
small. Changelog fragments never conflict across parallel slices (each slice
adds its own file under `docs/changelog/entries/`; regenerate month pages after
rebase with `pnpm changelog:build`). When the slice has landed, clean up:
remove the worktree (`git worktree remove .worktrees/<slug>`) and delete the
merged branch (`git branch -d <slug>` — the safe delete only succeeds once
the slice is fully merged), so `git worktree list` stays truthful.

**Retire shipped plans:** `.plans/` holds **in-flight proposals only**. When
a proposal's implementable work has landed — every shipped slice recorded in
`docs/changelog/` and `docs/`, and any deferred leftovers dropped or moved to
`.agents/parked-decisions.md` — **delete the proposal folder (`git rm -r
.plans/<folder>`) in the same pass**. Never leave completed plans in the tree
or stamp them `Status: SHIPPED`; git history keeps the proposal text,
`docs/changelog/` keeps the shipped record. Confirm with the owner before
deleting a proposal folder you did not create.

Shared record files: `README.md`, `docs/README.md`, `docs/developers/development.md`,
and `AGENTS.md` are touched by many slices — keep edits minimal and anchored
(docs edits stay inside the section the change actually touches) and resolve
conflicts by keeping BOTH blocks. Changelog entries never share a file:
write a new fragment in `docs/changelog/entries/YYYY-MM/`, run `pnpm changelog:build`,
and stage the fragment with its regenerated month page and index. Full
documentation schema: `CONTRIBUTING.md` ("Documentation is part of the change")
and the root `AGENTS.md` ("Working rules").

Parallel sessions: more than one agent (or human) session
may be working in this repo — and against the same dev environment — at the
same time. Assume it. Git-tree contention is handled by worktree isolation
(Worktrees and Landing above); the detect/handle rules below cover what
worktrees do NOT isolate — the shared environment (deployed stack, dev
ports, `config/notees/` data) — and any session that shares a checkout.
Never clobber another session's in-flight work.

Detect at session start, and again before any shared-state operation:

- `git status --porcelain` — modified or untracked files you did not make are
  another session's in-flight work.
- `git log --oneline -5` — unfamiliar recent commits mean another session has
  been landing slices.
- `git worktree list` — parallel feature work lives in `.worktrees/<slug>/`;
  a stale entry from a crashed session gets pruned once confirmed dead
  (`git worktree remove --force .worktrees/<slug>` + `git branch -D <slug>`)
  — never against a live, unfamiliar sibling.
- a present `.git/index.lock` — a git operation is in flight right now; wait
  for it to clear (or confirm the owning process is gone), never delete it
  reflexively.
- `docker compose ps` / already-bound dev ports — the shared stack (:8377,
  :8378) or dev servers may belong to another session.
- `.plans/` and the newest fragments in `docs/changelog/entries/<YYYY-MM>/` —
  in-flight proposals and freshly shipped slices you haven't seen yet.

Handle:

- Keep writes inside your task's files; stage per-file (`git add <path>`),
  never `git add -A` / `git commit -a`.
- Never revert, delete, reformat, or "tidy" files you didn't create — even
  when they look broken or leftover.
- Red tests or lint errors in files you didn't touch are presumed to be
  another session's in-progress work: report them, don't fix them.
- If a file changes under you (an edit or typecheck fails on content you
  didn't write), re-read it — another session may have just landed work;
  integrate, don't overwrite.
- Avoid stack-wide actions (`compose down`, image rebuilds, DB resets under
  `config/notees/`, killing processes) without checking who else is using the
  environment; prefer scoped commands (single-service restart, targeted
  tests).
- Snapshot-commit your own verified stable states — per-file, Conventional
  Commits — so your work is recoverable and visible to other sessions;
  uncommitted work is one rebase away from gone.

Base discipline: the `agent-repo-workflow` user skill (concurrent agents,
snapshot commits, verify before finishing).

**Test workspace:** every agent action that touches a live
workspace — API calls, browser probes and their `localStorage` seeds, CLI
writes, verification data — happens in the TEST workspace, never the personal
default. The shared disposable test-workspace helper is
`scripts/lib/test-workspace.mjs` (`DEFAULT_TEST_WORKSPACE`, `ensureTestWorkspace`,
`resetTestWorkspace`) with lifecycle script `scripts/reset-test-workspace.mjs` — the
owner's live workspace is never touched. Better still for destructive or visual
probes, spin an isolated stack on non-default ports with a temporary data dir.
Browser probes seed `notees.workspaceId` with the test uuid (the
`class-probe.mjs` pattern) instead of clicking through the picker into the
default; probe objects are created in the test workspace and deleted when the
run is done. Never create, edit, import, or delete anything in the live workspace from
an agent session.

No transient-internal-doc pointers in the tree: code,
tests, docs, and changelog fragments/monthly pages never reference `.plans/`
proposal folders, design docs, or other internal transient documentation — the
durable text stands alone. Internal cross-references live inside the
internal docs themselves. `scripts/gates/check-docs-links.mjs` enforces this for
Markdown links from `README.md` and `docs/`.

### Diagnosing `store schema vX cannot open database at user_version Y`

`migrate()` (`packages/store/src/schema.ts`) refuses to open a derived SQLite
projection whose `PRAGMA user_version` (`Y`) exceeds its own
`SCHEMA_VERSION` (`X`). The derived store is a disposable projection of the
sealed op log, not an authority; the guard stops an old applier from running
against tables a newer store version created. **Never lower `PRAGMA
user_version` by hand** — fix the binary that is too old, or wipe/rebuild the
derived projection.

1. **Identify the binary carrying vX.** Candidates that commonly lag `src`:
   - `<checkout>/packages/store/dist/index.js` and `<checkout>/clients/cli/dist/cli.js`
     (`tsup` bundles the store code into `cli.js`). Check their mtime against
     recent store bumps (`git log -S "SCHEMA_VERSION = " -- packages/store/src/schema.ts`).
     Rebuild with `pnpm -r --workspace-concurrency=1 build` in that tree.
   - The installed release CLI `~/.local/bin/notees.mjs` (`~/.local/bin/notees`
     symlink) — managed by GitHub releases, not the repo build. Run
     `notees update` (resolves the newest `cli-v*` release, verifies sha256,
     smoke-tests the staged bundle, keeps a `.bak` rollback).
2. **Identify which database is at `user_version` Y** (read-only open never
   checkpoints or mutates a WAL):
   `python3 -c "import sqlite3,sys; print(sqlite3.connect('file:'+sys.argv[1]+'?mode=ro', uri=True).execute('PRAGMA user_version').fetchone()[0])" <file.db>`
   - CLI derived stores live at `<state-home>/stores/<workspace-id>.db`,
     where `<state-home>` is `$XDG_DATA_HOME/notees` (default
     `~/.local/share/notees`), or the directory containing `NOTEES_STATE_FILE`
     when set.
   - MCP sessions open per-process private stores at
     `<state-home>/mcp-stores/<workspace-id>/proc-<pid>/<workspace-id>.db`
     (removed on clean close; leftover `proc-*` dirs belong to exited or
     killed runs). Browser stores live in OPFS/IndexedDB, not those paths.

## 3. The fixture gate — blocking, at full width

The single most important process rule:
**an op type is not done until its fixture validates.** Canonical fixtures live in
`packages/protocol/fixtures/` as JSON files of envelopes (or `{"envelopes": [...]}`
groups). The exact file set is the contract — the gate test below asserts it
verbatim (55 files after the 2026-11-26 display-pill batch added
`property-schema-display-pill.json`; 51 files after the 2026-11-08 node-row-previews batch added
`class-property-node-rows.json`; 44 after the 2026-10-27 tag-API batch added
`tag-membership.json`; 43 after the 2026-10-27 pinned-binding batch added
`class-property-pinned.json`; the 2026-10-23 external_ref batch added
`external-ref.json`; the 2026-10-20 property-scope batch added
`property-schema-scope.json` + `property-schema-update-fields.json`, the
validationRules value enforcement added `property-validation-rules.json`, and the
2026-10-22 system-extends lock added `class-extends-system-lock.json`); the core
scenarios:

| Fixture | Scenario it pins |
|---|---|
| `envelope-minimal.json` | smallest valid envelope |
| `object-create.json` | node creation with content/classes |
| `object-move.json` | reparent + sibling reorder (`afterId`), fractional positions |
| `is-embedded-parent-page.json` | the parent-page condition: the standalone claim (isEmbedded = 0) under a block parent must throw on apply |
| `is-embedded-date-chain.json` | the date-chain embedding lock: `object.update` carrying isEmbedded (demote or promote direction) on a date-chain node must throw on apply |
| `object-is-embedded.json` | the Revision-12 embedding flag: defaults (parentless 0 / parented 1), explicit claims, the promotion/demotion toggle |
| `property-set-lww.json` | two ops racing one property slot; higher HLC wins |
| `typed-link-mark.json` | verb mark with `locator` + `candidateSpans` (record-don't-resolve) |
| `typed-link-mark-deleted.json` | deleting the word deletes the mark (honest lifecycle) |
| `class-extends-m2m.json` | multiple inheritance closure (diamond) |
| `class-extends-cycle.json` | extends cycles must throw on apply |
| `class-extends-system-lock.json` | the system-extends lock: a user class may extend a system base and the seeded re-issue applies; detaching/extra-parent/parenting-a-system-base must throw on apply |
| `object-wire-fields.json` | the cover/banner/alias wire fields set + clear through `object.update` |
| `class-convert.json` | `class.create` on an existing node declares it a class (the retired class-class ruling) |
| `property-asset-type.json` | the `asset` property type through `propertySchema.create` + a coexisting update |
| `property-schema-scope.json` | the property-schema scope model: `scopeClassIds` create + R5 binding accept + R3 extends-aware eligibility + survival under a non-retroactive narrowing |
| `property-schema-update-fields.json` | the update payload's new fields: icon/scopeClassIds/targetClassFilter/multi/validationRules set + cleared (the keep/clear contract) |
| `property-validation-rules.json` | validationRules value enforcement: number min/max (boundaries + normalized numeric strings), text pattern accepts (the url-shaped pattern rides a TEXT schema — the `url` property type is retired 2026-10-28), min-only/max-only, a multi element batch with one bad element, rule-free + schema-less writes unchecked — and a reject tail (out-of-range, pattern misses, un compilable pattern) that must throw on apply |
| `trash-empty.json` | the `trash.empty` bulk op: apply-time permanent delete of every trashed root, a restore-before-empty survives |
| `tag-membership.json` | tag membership (SCHEMA.md "Tags"): the `object.create` `tagIds` OR-Set seed, the re-issued create on an existing id as the assign carrier (tree untouched), the `tag.unassign` tombstone, and the add-wins resurrection by a newer add (the `>` actor-tiebreak asymmetry vs classIds) |
| `property-schema-display-pill.json` | the `display` render contract's fourth value: a datetime schema creates WITH `"pill"`, a select schema updates to it, a boolean schema creates with it, and a present-null update clears back to the panel default (the keep/clear contract) |
| `external-ref.json` | the `external_ref.*` plugin-mapping family (owner requirement 2026-10-23): set/move/delete LWW per ref, the racing-set winner, a stale set dropped by the delete's tombstone after reorder, and the hard-delete purge of the node's rows |

The gate is enforced by `packages/protocol/test/protocol.test.ts`:

- the suite **asserts the fixture directory contains exactly these files** — a
  replaced scenario must be replaced, never silently dropped;
- every envelope must match `envelopeSchema`, carry a `KNOWN_OP_TYPES` opType, and have a
  payload validating against its `payloadSchemaFor` zod schema;
- scenario-specific assertions pin semantics (typed-link mark extraction, LWW race
  direction, no `relation.*` ops anywhere).

The store suite (`packages/store/test/store.test.ts`) replays **all** fixture envelopes
through `Store.apply` on **both** adapters, so a fixture that validates but does not
apply breaks the build. Keep the gate blocking: CI runs `pnpm test`, the protocol suite
is part of it, and the exact-file-list assertion means shrinking coverage fails loud.
When the model changes, re-encode fixtures against the new model at equal acceptance
width — that is precisely the discipline applied on 2026-09-25 when the relation
fixtures were replaced by typed-link-mark fixtures exercising the same scenarios.

**Cross-implementation parity (client lockstep).** The same canonical fixtures are
copied byte-identical (sha256-verified) into the Flutter tree and replayed
through its appliers with the same expected outcomes: `clients/flutter`
(`test/fixtures/wire/` + `test/fixture_replay_test.dart`, flutter_test). A
semantic change is not done until the TS reference and the Flutter
implementation converge on the same fixture expectations — this is the
practical enforcement of "one semantics, many clients".
Update both copies together, in the same commit (they are the same
bytes) — the root `fixture-drift` workflow sha256-compares
`packages/protocol/fixtures/` against the Flutter copy and fails a commit

**Cross-client sync & projection conformance corpus.** Separate from the wire-op
`fixtures/` corpus, `packages/protocol/conformance/sync/*.json` (`vectorVersion: 1`,
sha256-pinned by `manifest.json`, spec in its `README.md`) pins deterministic
remote apply, dependency parking/drain, full-envelope dispositions,
`ProjectionHealth`, and checkpoint-upload purity across TypeScript and Flutter.
`manifest.json` is gated by `node scripts/gates/check-sync-conformance-manifest.mjs`
and re-checked in-process by both runners; `packages/sync/test/conformance.test.ts`
and `clients/flutter/test/sync_conformance_test.dart` read the same files in
place, assert sibling groups share byte-identical `expected` blocks, and never
regenerate expectations. Edit expectations only when the normative contract
changes: update the hand-authored expectation in
`scripts/generate-sync-conformance-vectors.mts` (which cross-checks hand values
against an independent pure spec scheduler and materializes expected
`semanticDigest` from the oracle's clean-apply sequence via primitive
`store.apply`) and run it once — never tune a vector to match an engine bug.
CI runs it in `.github/workflows/sync-conformance.yml`. Deterministic remote
apply bumps `@notees/store` to schema **v45** (`pending_dependency` +
full-envelope `quarantined_envelope` columns, additive guarded migration with
`legacy_partial = 1` marker on pre-existing partial rows) and Flutter
`AppDatabase` to **v53** (plus `relay_operations.server_seq`/`seq_source`);
store schema changes require regenerating
`packages/protocol/conformance/snapshot/manifest-v1.json` (and embedded Dart
base64) via `node scripts/generate-canonical-snapshot-manifest.mts` after
`pnpm --filter @notees/store build` and keeping `canonicalStoreSchemaVersion` in
Flutter `canonical_snapshot.dart` equal to `SCHEMA_VERSION`.
that changes one without the other. An applier-only semantic guard with no
wire change (the 2026-10-13 date-chain
parenting/class locks shipped this way: the TS reference landed first
LOCKSTEP-PENDING, the Flutter port converged — SCHEMA.md
"Datetime") is recorded next to the normative rule; both implementations
converge before the marker clears.

**Seed-manifest changes align clients in the same slice.** Any change to the system seed manifest in
`packages/domain/src/seeds.ts` — class/property UUIDs, `SYSTEM_PROPERTY_SPECS`
bindings or scope flags, `SYSTEM_EXTRA_CLASS_BINDINGS`, extends edges, icons,
display names — checks the client trees' seed manifests for the same constants
in the same slice: `clients/flutter` (`lib/core/constants/system.dart` +
`lib/domain/services/local_workspace_seed.dart`), and `clients/cli` (consumes
`@notees/domain` as a root workspace project — no manifest of its own; it
converges in the same tree). A client that carries the touched slice
is aligned in the same pass, with its own changelog entry and gate. A change the
clients receive purely through the log (e.g. a binding-row move — ordinary
`class.property.set` envelopes, no client manifest entry) needs no client code —
but the slice's changelog records that the check ran and no client carries the
touched slice, never a silent "follow-up". Live-workspace convergence for a seed
change is a Path A migration script (one appended envelope per drifted
workspace, dry-run first — `scripts/migrations/migrate-*.mts`, `migrations.md`) or an
idempotent client ensure; the sync server does not back-fill existing
workspaces (seeds shape new workspaces only — SCHEMA.md "System seed manifest").

**Adding a default property to a system class — the recipe** (proven by the
`url` → `source` change, 2026-10-22):

1. **Scope ruling first** — global (`global: true`) when the property is
   generically reusable; local to the class + its extensions when it is
   family-identity (the 2026-10-20 seed-scope audit's split).
2. **`packages/domain/src/seeds.ts`** — mint the next-free UUID in
   `SYSTEM_PROPERTY_UUIDS` (never reuse a withdrawn id), add the
   `SYSTEM_PROPERTY_DISPLAY_NAMES` entry (the domain completeness tests force
   both), add the `SYSTEM_PROPERTY_SPECS` entry with `bindTo`. A former
   exclusive holder keeps its class-local row via
   `SYSTEM_EXTRA_CLASS_BINDINGS` (own-first resolution is preserved).
3. **Zero wire cost** — binding rows are ordinary `class.property.set` config
   ops: no new op type, no fixture gate. (A NEW property *type* or enum value
   is a different change entirely — fixtures + client lockstep (TS reference + Flutter).)
4. **Client alignment (the law above)** — same-slice check of the
   Flutter / CLI manifests; align any client that carries the touched slice,
   or record that the check ran.
5. **Client-side seed and reconcile — the only seed path.** Seeding is pure domain
   (`packages/domain/src/seeds.ts`, `buildSystemSeedEnvelopes`) executed by an
   opening keyed client; the server never writes envelopes. Live workspaces converge
   seeded manifest changes through `planSeedSweep` (`packages/domain/src/seed-sweep.ts`),
   run on workspace open by the keyed client (see `docs/developers/migrations.md` "The
   seeding reconcile loop"). Extend or verify its planner arm in the same slice if the
   manifest change needs a reconcile rule beyond existing arms — never leave a latent
   divergence to a follow-up.
6. **Non-seed data rewrites — keyed Path A only when surgical repair is needed.** For
   log-data repairs not covered by the seed reconcile loop, copy
   `scripts/migrations/migrate-rich-text-marks-keyed.mts` as the template: plan against
   the keyed client's converged projection, author ordinary envelopes through a keyed
   session (never a server content write), dry-run by default, verify by re-reading
   through the keyed session, idempotent. Run from the repo root with
   `pnpm --filter @notees/server exec tsx ../../scripts/migrations/<name>.mts …`.
7. **Gate + records** — `pnpm typecheck && pnpm test` (scoped suites while iterating,
   full gate pre-landing), a changelog fragment + `pnpm changelog:build`, the SCHEMA.md
   statement, and the migrations.md row when a migration script exists. Any live run
   uses a keyed client against the test workspace first and only with owner green-light.

## 4. Adding a new op type — the order matters

1. **Spec** — write the payload shape and semantics into `packages/protocol/SCHEMA.md`
   (owed-work register) or the relevant normative section. If the model itself changes,
   `packages/protocol/SCHEMA.md` is normative.
2. **Payload zod schema** — add `yourOpPayload = z.object({...}).strict()` to
   `packages/protocol/src/op-types.ts` and register it in `OP_PAYLOAD_SCHEMAS`. The
   registry is the single source of truth: the relay's `validateRelayEnvelope`
   (`apps/server/src/validate.ts`) rejects unknown opTypes and invalid payloads with
   422, and the sync engine's `validateEnvelope` fails loud before applying.
3. **Applier** — implement the apply logic in `packages/store/src/appliers.ts`, including
   derived-row maintenance (edge rebuild, stats, closures) so **wipe → replay →
   identical** keeps holding. Respect the bullet-proof schema: illegal states must be
   unrepresentable or fail loud (`StoreError` subclasses), never silently guarded.
4. **Fixture** — add a fixture file to `packages/protocol/fixtures/` exercising the
   acceptance scenario; update the exact-list assertion in the protocol test.
5. **Tests** — protocol gate (auto-picks the fixture up), store suite coverage for the
   applier semantics (both adapters), and sync/server tests where the op crosses the
   wire.

Additiveness is safe by protocol policy (WIRE.md): optional fields and new op types do
not bump `PROTOCOL_VERSION`; breaking changes bump the version and the fixtures together.

## 5. Conflict semantics — cheat sheet

Implemented in `packages/store/src/appliers.ts` + `packages/sync/src/conflicts.ts`;
normative statements in `SCHEMA.md`.

| Mechanism | Where | Rule |
|---|---|---|
| Scalar fields (node name, icon, color, node_type, content, parent edge) | `node` row carries winning-op `hlc_physical`/`hlc_logical`/`actor_id` | **LWW by HLC** — `(physical, logical)` compare; the higher HLC op's value wins. `compareHlc` ties at equal HLCs |
| Property values | `property_value` per `(node_id, property_schema_id, idx)`, same winning-op columns; `property_value_tombstone` per slot | **LWW by HLC** per slot; delete wins by tombstone |
| Class membership | `class_member_set` OR-Set rows (`present` flag, per-pair HLC + actor) | **OR-Set add-wins**: concurrent adds union; remove vs add resolves LWW per `(node, class)` pair by `(hlc, actor)`; the applier recomputes `node.class_ids` from present rows |
| Collection membership | `collection_member` — same shape | Same OR-Set add-wins semantics |
| Tag membership | mirrors the class OR-Set | Add-wins, but the add tiebreak is **strictly greater** (`>` where class membership uses `>=`): exact ties break first-in-log-wins — a deliberate asymmetry, convergent via the single global log |
| Node deletion | `is_active = 0` + `trash` row; `permanent: true` hard-deletes | Soft-delete + retention; deletes win by tombstone; subtree trashes with the node |
| Replay | `applied_envelope` (derived) + `envelope.id UNIQUE` + `INSERT OR IGNORE` (relay) | **Idempotent**: same envelope applied twice is a no-op the second time; catch-up overlap with snapshots/WS frames is harmless |
| Detection-only | `detectConflicts` in `packages/sync/src/conflicts.ts` | Kinds: `move_move`, `node_deleted`, `class_conflict`, `property_conflict`. Reported via callbacks; **never blocks apply** — the merge above is authoritative |

Two deliberate non-conflicts: concurrent inline text merges (`object.text.merge` —
the per-node RGA CRDT over `contentAst` atoms, `SCHEMA.md` "Concurrent text editing")
and set-vs-set LWW. CRDT is confined to collaborative inline text — no CRDT-everywhere.
If user intent is ambiguous but the data converges, it is a conflict report, not an apply failure.

## 6. Testing strategy

| Suite | Location | What it proves |
|---|---|---|
| Protocol + fixture gate | `packages/protocol/test/protocol.test.ts` | envelope/payload schemas, exact fixture set, typed-link/LWW semantics |
| Store (adapter-parametrized) | `packages/store/test/store.test.ts` | every test runs against `better-sqlite3Backend`, `sqljsBackend`, AND `sqliteWasmBackend` (memory mode): bullet-proof CHECKs (a parentless block is rejected; a parented class is rejected), `MoveGuardError` on class parenting, fixture replay, LWW/OR-Set convergence, idempotent replay, **wipe → replay determinism**, priority-tiered search (literal main-title → literal block → ordered terms → parent title → partial; quoted-literal and caret-starts-with modes; alias-terminal expansion; property-value fan-out — a bare term substring-matches authored property values, appended below the ranked hits, tombstone- and trash-suppressed) |
| Read-surface differential harness | `apps/web/test/read-differential.test.ts` | the writer/reader semantic-equivalence invariant: the full protocol-fixture corpus replayed into sqlite-wasm (the web writer's backend), sql.js (the read replica's), and better-sqlite3 (server/CLI) must answer the ENTIRE read-method corpus identically — no-arg listings, per-node reads, class reads, the search family over fixture-derived queries, the query/aggregate bridges, and the multiRead batch protocol (values + the READ_UNCHANGED delta sentinel). A mismatch is never normalized: it is a real drift or a missing deterministic ORDER BY, both findings |
| Domain | `packages/domain/test/domain.test.ts` | seeds (fixed UUIDs never drift), name derivation |
| Sync | `packages/sync/test/sync.test.ts` | two-device convergence over one in-process `MemoryRelay` (dumps compared via ordered full-database dumps), retry/backoff/quarantine, restoreEpoch wipe+park recovery, catch-up idempotency, conflict reporting |
| Server | `apps/server/test/` (`relay-batch`, `relay-catchup`, `relay-snapshot`, `relay-ws`, `objects`, `assets`, `config`, `e2e`, `helpers.ts`) | `buildServer` against a temp data dir via fastify inject — real HTTP layer, no sockets needed; helpers in `helpers.ts` |
| CLI e2e | `clients/cli/` (in-tree since the 2026-11-17 reunification), `test/cli.test.ts` | boots the real server on an ephemeral port, drives `run()` with captured IO/stdin, asserts `--json` output and exit codes |
| Web client | `apps/web/test/` (`workspace-client.test.ts` over `MemoryTransport` + jsdom rendering tests) | the browser data path without a browser; slice-1 rendering |
| Query differential corpus | `packages/query/test/differential/` | the compiled SQL (both adapters) vs an INDEPENDENT in-memory evaluator vs hand-reviewed expectations over one declarative fixture world — every compiler arm plus the adversarial register (NULL vs empty title, assigned-empty vs missing, authored vs derived defaults, OR-Set ties, tombstones, empty groups, injection strings, DST boundaries, injected-clock `{today}`). The evaluator never calls the compiler, the store's read helpers, or shared predicate helpers; `knownDivergence` cases pin a confirmed compiler↔normative gap loudly instead of certifying it |

Convergence is asserted by comparing serialized database dumps, not row samples — the
same standard everywhere. When adding sync behavior, extend the two-device MemoryRelay test,
not a mocked-transport unit test.

Assertion hygiene on live clients: never assert OBJECT IDENTITY (`toBe(client)`) on a
live `WorkspaceClient`/`WorkerClient` — or any object embedding one — in a rendering
test. When such an assertion fails, Vitest's diff formatter deep-serializes the client
graph (sql.js store, caches, circular refs) and can OOM the whole test worker at the
4 GB heap limit (2026-11-26: the export-modal spec, where the fix was to assert the
passed object's BEHAVIOR — `getNode(pageId)?.id`, the method shape — never its
identity). The in-process client's reads are always fresh, so a render-cache-dependent
bug also can't reproduce in these suites unless the test stubs the sync reads cold
(the Proxy that answers `getNode`/`getChildren`/`getEffectiveProperties` with the
empty default while the `*Fresh` reads delegate to the real client — the export
slices' cold-cache regression pattern).

Test independence: a test never reads another test's leftovers. The jsdom
suite's setup (`apps/web/test/setup.ts`) enforces the shared-state half after
every test — rendered-tree cleanup, `localStorage` (device settings, view
prefs, fold/stretch sets), `sessionStorage`, and the URL (routing specs
pushState/replaceState; the next test must not inherit the path or query).
A test that mutates anything OUTSIDE those buckets — module singletons, clock
mocks, timers — restores it itself, and nothing anywhere may depend on
execution order: a test that needs state seeds it in its own body. (jsdom
gives each test FILE its own environment; within a file the order-shuffle
check is this reset plus self-restoring tests.)

### Visual verification (browser probes)

For "does the surface actually render like this" checks, drive the app through
**playwright-mcp** (registered as the `playwright` MCP server in
`~/.kimi-code/mcp.json` — the `mcp__playwright__*` tools). One long-lived
headless browser, accessibility-tree snapshots for structure checks, and
`browser_take_screenshot` for true visual verification — no per-probe browser
launches to leak. Probe rules:

- The test workspace only (§2 law): seed `notees.workspaceId` with the test
  uuid via an init-script (`notees.serverUrl` / `notees.sessionToken` /
  `notees.theme` alongside — the `testws-boot-probe.mjs` pattern); never click
  through the picker into the personal default. Create probe data through the
  API, delete it when the run is done.
- Prefer snapshots over screenshots for structure ("is X rendered"), and
  reserve screenshots for visual claims (alignment, rhythm, theme) — read the
  PNG back before asserting.

Legacy self-launching probes (`scripts/screenshots/*-probe.mjs`) still exist
in-tree at `scripts/screenshots/` (they moved to the `notees-web` repo in the
2026-11-05 split and came back with the 2026-11-12 re-merge);
any NEW one must launch through `scripts/screenshots/probe-lib.mjs`
(`launchProbeBrowser` — guaranteed teardown), and the
`reap-orphan-chrome.mjs` cron (every 15 min, kills Playwright-cache chromium
processes older than 30 min) is the backstop for sessions that die without
cleanup. `.playwright-mcp/` output dirs are gitignored.

Run the whole gate exactly as CI would: `pnpm install && pnpm typecheck && pnpm test`
from the repo root.

## Gate economics — scoped by default, full at the blocking points

The full gate is expensive (every package's suite, multi-GB RAM spike) and is
the **blocking** gate at exactly three moments: **pre-landing** (before a
branch merges to main), **after a rebase onto a moved main**, and when the
change touches `packages/protocol` / `packages/store` / `packages/query` or a
cross-package public API (the fixture-gate surfaces — anything a sibling
client or another package compiles against). One full gate per slice is the
norm.

Every other run in the loop is **scoped**: typecheck the changed packages,
build only the dists typecheck reads (the dev-condition rule), and run the
test files that cover the change (`pnpm --filter <pkg> test -- <files>`).
Red-green discipline rides those files — write the failing test, watch it
fail, implement, watch it pass — and the full gate then certifies integration
at the blocking point. It is not a per-edit loop.

**Host memory discipline** (the 15Gi dev host — learned 2026-10-30, two
concurrent full gates OOM'd the box mid-landing): one suite at a time, never
parallel full gates; orchestration that dispatches subagents whose gates
could overlap runs them **sequentially**, and batches same-shape work into
one dispatch instead. Under memory pressure cap workers (vitest
`--maxWorkers=2`, pytest `-n 2`) — a slower green beats an OOM'd red. And a
failure that vanishes on an unloaded re-run is a load symptom, not a verdict:
root-cause before retrying (the block-dnd lesson — memory pressure surfaces
as timing flakes).

**Creating gates is the same economy, upstream** (owner direction
2026-11-26): a gate earns its place only by catching a failure class nothing
already in the pipeline catches — name that class when adding one, and don't
add it if an existing gate already owns it. Gates accrete; every redundant
one taxes every run forever (wall time, host memory, flake surface), so the
default answer to "should we also check X here" is no unless X's failure
would otherwise reach main. When two gates overlap, merge them or delete the
weaker — never layer a third over the disagreement.

## 7. Code conventions

Verified against `tsconfig.base.json`, the package manifests, and git history:

- **Strict TypeScript everywhere** — `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes` on; target ES2022, `moduleResolution: bundler`.
- **ESM only** — `"type": "module"` in every package; imports use explicit `.js`
  suffixes on relative paths.
- **camelCase on the wire** — all request/response bodies and envelope payloads are
  camelCase JSON (clean-break property of protocol v2); the database is snake_case.
- **zod for all payloads** — envelopes, op payloads, HTTP bodies, query strings. Strict
  objects (`.strict()`) so unknown fields are rejected, not ignored.
- **Positional `?` SQL parameters only** — the adapter interface supports nothing else;
  keep the store driver-agnostic (both adapters must keep passing).
- **Deterministic derived state** — no `AUTOINCREMENT` in the derived schema; derived ids
  are content hashes; every applier change must preserve wipe → replay → identical.
- **Comments explain invariants, not mechanics** — file headers cite the spec they
  implement (e.g. "WIRE.md", "SCHEMA.md Node structure"); match that style.
- **Conventional Commits** — history shows `feat(web): …`, `refactor(store): …`,
  `chore: …`; scope by area, imperative subject.
- **Fail loud** — unknown opTypes, newer protocol/framing versions, invalid shapes, and
  model violations (move a class, cycle `extends`) throw; they never coerce or silently
  drop. The one designed exception: unknown WS frame types are ignored (WIRE.md).

### View surfaces own their URL and their tab title

Every new full-view surface (a settings section, a hub, the search page, anything that
takes the PageCard slot) ships BOTH, in the same slice — not as a later fix:

1. **A URL route** — deep-linkable at boot (the initial state reads
   `window.location.pathname`), in-app navigation funnels through the pushState seam
   (`pushNav` / `pushSettingsSection` / …), and the `popStateNavHandler` maps the path
   back on back/forward. A view that only flips React state is unreachable by reload,
   back, and bookmarks.
2. **A tab title** — `document.title` names the surface ("NAME - Notees" for a node,
   "SECTION - Notees" for a settings section). The App has ONE title effect
   (`App.tsx`, keyed on the open surface) — extend it; never add a parallel writer.

Two traps already shipped and cost fixes (2026-10-14):

- **The render-precedence race** — the PageCard slot checks `selectedPageId` BEFORE the
  view flags, so a view opener that doesn't clear the open page/search route loses the
  slot silently (the "click does nothing" class of bug). Openers clear what they replace.
- **The stale title** — a view that clears the selection drops the title effect's only
  input to "Notees"; the effect must branch on the view itself, not just the node.

## 8. Where things are designed but not built (don't fake them)

Registered so contributors don't re-invent or mis-document them: typed-link target
resolution (candidate spans are recorded now), in-editor `cites` citations
(the source library itself SHIPPED 2026-10-24 — the resolver, the Sources
settings, the add-source flow, .bib/CSL-JSON export: `docs/features/sources.md`;
only the `cites` verb marking text with a source + locator stays designed),
annotations on assets and selective asset sync, property-schema CRUD UX and
create-and-bind, `notees shell` REPL (owed, cheap, not shipped), computed
properties (deferred owner decision), plugin runtime and event projections, multi-user
auth/JWT sessions. Concurrent inline text editing SHIPPED 2026-12-15 as
`object.text.merge` (a spec-first RGA sequence CRDT in the op vocabulary, never a
Yjs dependency — `packages/domain/src/text-crdt.ts`, store v41 `node_text_crdt`,
TS + Flutter lockstep over `object-text-merge.json`) plus ephemeral memory-only WS
`presence` caret frames; sibling block order stays fractional string positions in
`node_child_order`, and structural gestures (split/join/move) stay LWW + fail-loud guards.
Hub side panels beyond the calendar: the shared `MainContentFrame`
(`apps/web/src/ui/MainContentFrame.tsx`) ships with two hosts (PageView,
CalendarView — the calendar's mini-month / week strip / week agenda ride
its right panel), but what other hubs' panels would host is undecided.

## 9. The v1 archive (v1 ports read from here)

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

Law 0 (the `notees-development` skill) governs any v1 port: enumerate the ENTIRE
v1 register from the tag before adapting — a reduced subset is a proposal to the
owner, never a silent default.
