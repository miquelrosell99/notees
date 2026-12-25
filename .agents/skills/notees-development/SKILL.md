---
name: notees-development
description: Develop the Notees monorepo — an op-log-authoritative object graph (envelope v4 sealed metadata, derived SQLite projections, TS reference with Flutter/CLI client lockstep). Use when writing or changing code, the model, the wire, appliers, fixtures, sync, the web UI, or any client (Flutter, CLI, Word, connector) in this repo. Covers architecture, coding conventions, and the development workflow (fixture gate, add-an-op recipe, conflict law, plan-as-record, per-client lockstep).
---

# Notees development

Notees is one object graph whose only authority is an immutable operation log
(envelope **v4**, sealed metadata + `$e` payload on the wire); every client SQLite database
(browser worker, CLI, Flutter) is a derived, wipe-rebuildable projection
of that log. The sync server is zero-knowledge (no derived workspace DB, no
content routes). This skill is the working contract for changing anything in
this monorepo.

Canonical runbooks (person-facing, kept current in the same pass):
`docs/developers/architecture.md` + `docs/developers/development.md` — follow
the section references in `references/` when a topic needs more than the
summary here.

## Non-negotiable laws

0. **A v1 port is 1:1 before it is adapted**. When the
   owner asks to port a v1 surface, enumerate the ENTIRE v1 register first —
   every block type, every operator, every mode (static/dynamic, all the
   per-type options) — and implement the full set against the v2 grammar
   before shipping. A reduced subset is a proposal to the owner, never a
   silent default; wire gaps found mid-port (a v1 construct with no v2
   condition) get the full wiring — protocol condition, compiler arm,
   evaluation — in the same slice, not an exclusion. The v1 source lives at
   the **`v1-archive` git tag** on this repo — fetch it
   (`git fetch origin tag v1-archive`, read with `git show v1-archive:<path>`);
   the register map: `references/development-workflow.md` (canonical:
   `docs/developers/development.md` §9).
1. **The fixture gate is blocking.** A new op type or strict payload change is
   NOT done until fixtures exist in `packages/protocol/fixtures/` and every
   client applier converges — the TS reference here **plus** the Flutter port
   (byte-identical fixture files, sha256-checked). Recipe:
   `references/development-workflow.md`; law: `docs/developers/development.md`.
2. **Dev-condition exports.** vitest reads `src`, `tsc` and spawned bundles
   read `dist` — after changing a package's public API or store schema,
   rebuild its dist before typechecking/testing dependents, and rebuild
   `clients/cli` too (`dist/cli.js` inlines `@notees/store` and is spawned by
   `mcp.test.ts` / `notees mcp serve`). Reused worktrees keep stale gitignored
   `dist/` across checkouts: `pnpm install && pnpm typecheck && pnpm test`
   never rebuilds `dist/` — run `pnpm -r --workspace-concurrency=1 build`
   after pulling a store-schema bump. `store schema vX cannot open database
   at user_version Y` = an old vX binary hit a vY store: rebuild/update that
   binary (`notees update` for `~/.local/bin/notees`), never lower
   `PRAGMA user_version` (detail:
   `docs/developers/development.md` §2 "Diagnosing `store schema vX
   cannot open database at user_version Y`").
2a. **The burden of proof rides every new test** (fleet law,
   `rosellramos-coding-standards` → `references/testing-discipline.md`):
   a test names the regression it catches or it doesn't ship — no
   tautologies, no render-smoke, no auto-accepted snapshots, no coverage
   theater, no duplicate suites. The contract suites are load-bearing by
   design (the fixture corpus and its replay/lockstep pins, the
   css-token-values/drift gates, the theme parity matrix); everything else
   earns its place per the law. Deleted behavior takes its tests in the
   same commit; flaky is fixed or deleted in the slice.
2b. **Tests are independent.** A test never reads another test's leftovers:
   the jsdom setup (`apps/web/test/setup.ts`) wipes the rendered tree,
   `localStorage` (device settings, view prefs, fold/stretch sets),
   `sessionStorage`, and the URL after every test — and a test that mutates
   anything outside those buckets (module singletons, clock mocks, timers)
   restores it itself. Nothing may depend on execution order; a test that
   needs state seeds it in its own body. Canonical:
   `docs/developers/development.md` §6.
3. **The changelog is the record — one root `CHANGELOG.md` (Keep a Changelog); shipped plans are deleted.** Before
   implementing, skim the recent entries under `## [Unreleased]` (and latest version
   sections) in root `CHANGELOG.md` and check `.plans/` for an in-flight proposal folder.
   In the same commit as the change, add an entry under `## [Unreleased]` in root
   `CHANGELOG.md` inside `### Added` / `Changed` / `Deprecated` / `Removed` / `Fixed` /
   `Security` (omit empty groups). Entry body: one concise top-level bullet
   describing user-visible impact in plain language, authored and validated with
   the `changelog` skill. Never write per-change `Verification:`/`Files:` sections,
   fragment files, or `docs/changelog/` pages; routine proof stays in PRs/CI.
   A change without its `CHANGELOG.md` entry + doc updates is not done. Core `v*` releases
   promote `[Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`; separately tagged clients update
   their `clients/<name>/CHANGELOG.md`. `scripts/gates/check-changelog.mjs` and CI job
   `docs-and-changelog` enforce Keep a Changelog format. `.plans/`
   holds **in-flight proposals only**: when a proposal's implementable work has landed
   (shipped slices in root `CHANGELOG.md` + `docs/`, deferred leftovers dropped or moved
   to `.agents/parked-decisions.md`), **delete the proposal folder (`git rm -r
   .plans/<folder>`) in the same pass** — never leave completed plans in the tree or
   stamp them `Status: SHIPPED` (confirm with the owner before deleting a proposal
   folder you did not create). Record boundaries: the changelog is **app changes only** —
   never operations on a personal workspace or its specifics (names, ids, sizes,
   per-workspace counts, personal node samples); data work is reported to the owner, not
   recorded. State rules and facts **directly** — no internal plan/task numbers, no
   `(ruling …)`-style attributions, no narrative calendar dates in prose (the date rides
   release date lives on the version heading; version identifiers are data).
4. **Docs are part of the change — and follow the docs schema.** Same-pass updates to
   `docs/`, `packages/protocol/SCHEMA.md`/`WIRE.md`, `AGENTS.md` / `.agents/`, and the
   `docs/developers/` runbooks for anything behavior/model/wire/UX changes. Schema
   (full version: root `AGENTS.md` Working rules + `CONTRIBUTING.md`): `README.md` is a
   scannable front door (pitch, current screenshot pair, small Mermaid system diagram,
   tested Docker quickstart first, linked feature highlights, clients table, docs map,
   status, Contributing/Security/License — no deep runbook prose or repo-split history);
   `CONTRIBUTING.md` and `SECURITY.md` exist and stay current; `docs/README.md` groups
   every feature page; `getting-started.md` is runnable Docker + source paths; one page
   per feature in `docs/features/<feature>.md` with 1–3 sentence intro + neighbors +
   what is not built yet; `feature-status.md` uses **Today** vs **Designed** in short
   cells with detail on feature pages (never thousand-word cells of slice logs);
   one home per ruling with relative cross-links; Mermaid fenced blocks (native on
   GitHub, no build step) for system/sync/key/sharing flows where they clarify;
   internal notes/plans never in `docs/` (`docs/superpowers/` forbidden). Always pass
   `pnpm docs:check` before committing docs or changelog edits.
4. **Docs are part of the change.** Same-pass updates to `docs/`,
   `packages/protocol/SCHEMA.md`, AGENTS.md / `.agents/`, and the
   `docs/developers/` runbooks for anything behavior/model/wire/UX changes.
5. **Fail loud; no backward compatibility.** Retired wire keys are rejected
   outright; changes are additive, or a versioned breaking bump with fixtures
   and the client lockstep.
6. **Don't fake the designed-not-built register**
   (`docs/developers/development.md`) — typed-link target resolution, in-editor
   `cites` citations, plugin runtime, editing-through-embeds, etc. are not shipped.
   Concurrent inline text editing IS shipped: `object.text.merge` (RGA over code
   points + atomic rich tokens, `node_text_crdt` / `node_text_crdt_state` store tables, TS + Flutter
   lockstep over `object-text-merge.json`) + ephemeral memory-only WS `presence`
   caret frames (E2EE is unconditional — no plaintext path).
   Never document, test, or build against designed-only items as if they
   existed.
   **E2EE-only tooling**: E2EE is the only mode — every tool works through a
   keyed client or refuses loud. The server holds no derived DB and runs no
   content tooling (the `auditDanglingRefs` walk, the keyless seed shim, the
   plaintext `migrate-*` scripts, and `/api/admin/append` are all retired);
   content-level judgments ride a keyed client (the quarantine table the
   synced projection carries, the opening client's `planSeedSweep` reconcile,
   and `scripts/migrations/sweep-reference-ghosts-keyed.mts`).
   Detail: `docs/developers/migrations.md`.
7. **Code wins over design docs** where they disagree — fix the doc in the
   same pass (freshness cues: `packages/protocol/WIRE.md` for the wire,
   `packages/store/src/schema.ts` for the derived schema).
7a. **React Aria + one owned kit + current stable stack.** Web behavior uses
   React Aria Components through shadcn `--base aria`, normalized into
   `apps/web/src/components/ui/kit/`; Radix and Base UI are not permitted. Features import only the kit. Tailwind CSS v4 + generated tokens
   owns routine styling; scoped CSS handles complex geometry. React Aria owns
   collections/DnD/dates, TipTap rich text, TanStack Virtual large collections,
   and Pixi canvas rendering. Brand kit → versioned adapter → generated
   web/Flutter outputs is the only identity path. Sustained loading uses delayed
   route-shaped skeletons with reduced-motion behavior. Resolve every dependency
   from the live latest-stable channel, exact-pin and lock it, and run
   `app-development/scripts/stack.mjs audit` during realignment. The React Aria
   overlay/collection and TipTap editor migrations must prove browser + Tauri
   behavior against the existing worker/op-log/RGA contracts.
   Documented narrow boundaries (MDI content icons, RGA outliner, `dnd-kit`
   outliner/rank DnD, compound date editors) live in `.agents/design-overrides.md`.
8. **The test workspace is the only workspace for agent work**. Anything that touches a live workspace — API calls, browser
   probes (seed `notees.workspaceId`, don't click through the picker), CLI
   writes, verification data — happens in the test workspace
   (fixed seed uuid, disposable), never the owner's live workspace. Probe data is created there and deleted when done.
9. **New view surfaces own their URL AND their tab title** a route without both ships neither: deep-linkable
   pushState/popstate URL plus the App's single title effect naming the
   surface. Two shipped traps behind this: the PageCard render-precedence
   race (openers clear what they replace) and the stale "Notees" title when
   a view clears the selection. Detail: `references/coding-conventions.md`
   (canonical: `docs/developers/development.md` §7).
10. **Seed changes align clients in the same slice**. A change to the system seed manifest (`packages/domain/src/
    seeds.ts` — UUIDs, `SYSTEM_PROPERTY_SPECS`, `SYSTEM_EXTRA_CLASS_BINDINGS`,
    extends edges, icons, display names) checks the sibling seed manifests in
    the same slice — Flutter `lib/core/constants/system.dart` +
    `lib/domain/services/local_workspace_seed.dart`, the CLI (consumes
    `@notees/domain` directly in-tree) — and aligns any
    client that carries the touched slice. A change received purely through
    the log (e.g. a binding-row move) needs no client code, but the slice's
    changelog records that the check ran — never a silent "follow-up".
    Live workspaces converge through the **seed reconcile loop** (canonical:
    `docs/developers/migrations.md` "The seeding reconcile loop") — one pure
    planner (`planSeedSweep`), executed on workspace open by the OPENING
    KEYED CLIENT (the server has no seed path and never writes envelopes).
    New seeds ride that loop so every existing workspace heals on its next
    open; a manifest addition with no reconcile arm is a latent divergence for
    every pre-existing workspace. Keyed migration scripts remain the surgical
    headless/mass-repair arm (dry-run first). Detail:
    `references/development-workflow.md` (canonical:
    `docs/developers/development.md` §3).
11. **E2EE is the only mode; content- and log-touching operations run
    through a keyed client.** (a) Keying is unconditional — there is no
    supported non-E2EE workspace, no keyless engine/session, and no plaintext
    wire, snapshot, or CAS upload. Server-side surfaces are zero-knowledge
    (sealed relay + coordination metadata) or refuse 404/422.
    (b) ANY operation that reads or rewrites content (Path A appends, Path B
    log rewrites, sweeps, repairs, seed reconciles, quarantine work) runs
    through a keyed client — in operator scripts, the CLI keyed session
    (custody via `resolveKeyedCrypto`: cached master key → machine-key →
    password unlock), riding the local-first session whose derived store
    carries plaintext. Reference patterns:
    `scripts/migrations/repair-quarantined-node-refs.mts` (Path A),
    `scripts/migrations/sweep-reference-ghosts-keyed.mts` (Path B). (c) Keyed clients
    fail loud on unapplicable writes — a live client write with a dangling ref
    rejects/quarantines to the author (quarantine + drain is the poison
    contract, not a silent fix). Detail: `docs/developers/migrations.md`.

## Gate before declaring done

- **Docs / changelog slices:** edit root `CHANGELOG.md` under `[Unreleased]`, then run
  `pnpm docs:check` (link/anchor gate + Keep a Changelog format gate) and `pnpm gates`
  (gate self-tests). All must pass before commit; CI job `docs-and-changelog` and
  `gates-selftests` enforce them.

Two tiers (`docs/developers/development.md` "Gate economics"):

- **Scoped (the per-task loop):** typecheck the changed packages, build the
  dists typecheck reads, run the test files covering the change. Red-green
  rides these files.
- **Full (`pnpm install && pnpm typecheck && pnpm test` from the repo root):
  blocking at pre-landing, after a rebase onto a moved main, and when the
  change touches protocol/store/query or a cross-package public API.**

Host memory discipline: one suite at a time — never parallel full gates on
the 15Gi host (two concurrent gates OOM it); sequential dispatches whose
gates overlap; cap workers (`--maxWorkers=2`) under pressure; a red that
vanishes unloaded is a load symptom — root-cause before retrying.

Green gate + changelog entry in → commit the slice (per-file staging,
Conventional Commits) and `git push` to the current branch. Pushing is
standing authorization in this repo — the `agent-repo-workflow` skill's
per-push confirmation does not apply here.

**Redeploy what you ship**: the running stack carries the
LOCAL build, not the repo — a code change is not live until the image is
rebuilt and the stack recreated. Before ending the session:
`docker compose build <changed services> && docker compose up -d`, then the
`verify-min.mjs` smoke — **invoke the `notees-operations` skill first**
(deployment discipline + rollback law). Docs-only or repo-only slices (no
runtime behavior) need no redeploy.

**Publish what you ship (ghcr hosts)**: hosts that pull published images
instead of building a checkout see every landed slice as soon as CI
publishes it. Publishing is per-push and paths-filtered: `publish-docker.yml`
runs on every main push that touched shippable source, gates on a thin tier
(typecheck + the fast package suites — deliberately not the heavy web/server
suites), and moves the `:nightly` tag for the CHANGED image(s) only (rapid
merges coalesce into one build at the newest head; docs-only pushes publish
nothing). A host tracking `:nightly` gets every merged slice the moment its
publish run is green; `nightly-YYYYMMDD` remains the nightly cron's
fully-gated dated snapshot — the immutable, roll-back-able pin (the
per-commit `sha-*` tags retired 2026-11-20; the OCI labels carry the source
revision), `:latest` still moves only on a stable `v*` tag, and the weekly
`ghcr-retention` sweep keeps the Packages storage budget flat (moving +
release tags forever, 10 newest dated nightlies, and — until the backlog
drains — the legacy `sha-*` for 30 days).
**Follow the push run to completion** (`gh run watch <id> --exit-status` /
the run list for the merge commit) **and report the outcome to the owner
before ending the session** — green moves the tags, red is a failed publish:
diagnose from the logs (`gh run view --log`), never re-run blindly over
red. The local redeploy above covers this host; fleet hosts update with
`scripts/deploy-prod.sh` (pull + recreate + verify-min as ONE command — the
smoke is non-skippable) or a hand-rolled `docker compose pull && docker
compose up -d`; a `NOTEES_*_IMAGE` pin to a dated `nightly-YYYYMMDD`
snapshot is the immutable, roll-back-able ref.

## The visual-audit harness

`clients/flutter/integration_test/visual_audit_test.dart` + the external
capture loop (`.audits/2026-12-07-flutter-ux/capture-loop.sh`, the
ready/done protocol) drive ONE real app boot on the compositor and
screenshot every surface. Read the ux-audit skill's
`references/live-compositor-capture.md` before touching the harness —
the awaited-modal deadlock, the fake-async I/O stall, the
pumpAndSettle/perpetual-ticker trap, and the capture-vs-tree truth rule
are all paid-for knowledge. Harness changes: keep the ready/done contract,
keep steps resumable (a failed step must never strand the walk), and prefer
driving real affordances over synthetic sheet opens (the captures paint
reliably only for real routes). Keep diffs scoped: do not run `dart format`
over the whole historical harness; format new blocks locally. Whole-file
formatting buried one 133-line walk under thousands of unrelated changes, and
an ignore-whitespace patch still retained comma-only churn. The narrowed
version passed focused suites, analyzer, and the real two-user walk.

## Read by topic

- **Architecture** → `references/architecture.md`
  (canonical: `docs/developers/architecture.md`)
- **Coding conventions** → `references/coding-conventions.md`
  (canonical: `docs/developers/development.md` + `docs/developers/ui-primitives.md`)
- **Development workflow** → `references/development-workflow.md`
  (canonical: `docs/developers/development.md`)
- **Flutter client (`clients/flutter`)** → `references/flutter-client.md`
  (Dart lockstep, fixture sync, analyze gate; general Flutter design +
  lifecycle → `flutter-app-development`)
- **CLI client (`clients/cli`)** → `references/cli-client.md`
  (pnpm workspace lockstep, tsup/vitest gate, `--json` surface)
