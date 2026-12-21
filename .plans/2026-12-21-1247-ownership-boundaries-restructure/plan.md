# Ownership-boundaries restructure — plan

Date: 2026-12-21
Branch: `feat/ownership-boundaries` (worktree `.worktrees/ownership-boundaries`)
Status: IN FLIGHT — approved direction, three conditions (see §5)

## 1. Context

Monorepo structure audit (2026-12-21) measured the whole tree and mapped the
workspace dependency graph. Verdict: the foundational architecture — op log as
sole authority, layered packages, fixture lockstep — is sound and survived three
repo topologies. The weakness is ownership: several packages accumulated
responsibilities that evolve independently. The objective of this restructure:

> Move ownership boundaries to match reasons for change.

Target property per component: one clear owner, an explicit public contract,
defined dependency permissions, independent tests, a controlled integration
path. The number of packages is not the goal.

## 2. Audit findings (measured, 2026-12-21)

- **F1 — web is the product platform, not an app**: 162k LOC TS (62% of all TS),
  `features/` 100k LOC across 33 surfaces, vs `core/` 18k. Platform and product
  evolution coupled in one deployable + one gate.
- **F2 — QueryAST has two homes**: `packages/protocol/src/query-ast.ts` +
  `map-query-ast-v1-v2.ts` vs `packages/query/src/ast.ts`.
- **F3 — `domain` absorbed feature clusters**: 24 flat modules; `source-*`
  family = 8 modules; `workflows`, `srs`, `recurrence`, `shared-space-mirror`.
  Shared-space logic split-brain (mirror conversion in domain, bootstrap/runner
  in sync).
- **F4 — `store` is three packages wearing one**: 29k LOC; `appliers.ts` 3,851
  lines; mixes applier engine, derived-view queries, three DB adapters.
- **F5 — `export` monolith**: `docx`, `fflate`, `transit-js`, `yaml` ride along
  for every consumer (server, web, cli each need only 2–3 of ~12 formats).
- **F6 — `scripts/` mixes lifecycles**: durable gates, one-off migrations, and
  `*.test.mts` pairs that belong to no workspace project (no typecheck/build
  coverage).
- **F7 — vestigia**: root `release` script publishes archived SDK path;
  `apps/web/src/assets` empty; `utils/` 64 lines; brand assets copied in 4
  places with no recorded snapshot rule.

## 3. Owner review — agreed adjustments to the original proposal

The original proposal was approved as a direction with corrections:

1. **Modularization ≠ decomposition into deployables.** Web stays ONE app, ONE
   build, ONE runtime. Boundaries via imports + public interfaces first. No
   micro-frontends / independently deployed modules without demonstrated
   operational need.
2. **Internal module boundaries before new packages.** Store splits into
   engine/views/adapters as internal modules of one `store` package first;
   same for domain. New workspace packages only when an independent ownership
   boundary (not just a directory) exists.
3. **No premature `packages/features/sources/`.** Establish a public domain API
   first, extract sources against that API. Otherwise the new package still
   depends on domain internals and nothing improves.
4. **Rings express actual allowed edges, not ring-wide equivalence.** `sync` and
   `export` are both "services" with different dependency characteristics.
   Guard against a feature layer becoming a dependency dumping ground.
5. **Web modules need integration contracts.** "No deep cross-module imports" is
   insufficient: define public module APIs, typed domain events where
   appropriate, shared cross-module contracts, app-level orchestration for
   multi-module flows. Direct calls through stable public interfaces over
   events where simpler.
6. **`appliers.ts` split is about semantics, not file size.** Establish
   invariants BEFORE splitting: transaction boundaries, idempotency, ordering,
   conflict handling, projection updates, error recovery. Central dispatcher +
   small appliers only if guarantees stay centralized.
7. **Shared-space ownership consolidation enters design work early** (it shapes
   the domain/sync boundary) even if physical extraction lands later.

## 4. Pre-work investigations (before major decomposition)

Measure, don't assume:

1. **Change coupling** — modules changing together, files co-modified in the
   same commits, cross-boundary change frequency, regression hot spots.
   Validates whether the proposed ~8–10 web modules match real development
   boundaries.
2. **Build and test economics** — typecheck/build/test duration per project, CI
   cache effectiveness, failure frequency per suite. F1's "full platform gate"
   claim must be quantified; a modularization that doesn't improve feedback
   loops has limited value.
3. **Public API discipline** — enforce: no deep imports across boundaries,
   explicit package exports, no accidental re-exports of internals, dependency
   graph checks in CI, API compat checks for published packages. New
   organization decays into the old one without this.

## 5. Approval conditions

1. No premature package proliferation — internal module boundaries first.
2. Measure before decomposing the web application (§4.1, §4.2).
3. Refactoring must not introduce semantic drift or weaken fixture-based
   compatibility — protocol and op-log invariants are frozen during the
   restructure.

## 6. Revised priority order

| # | Work | Risk | Value |
|---|------|------|-------|
| 1 | Remove vestigia (release script, empty dirs) | very low | low |
| 2 | Export subpath boundaries (per-format exports, trim consumer deps) | low | high |
| 3 | QueryAST ownership → `query`; protocol keeps wire schema only (re-export bridge for lockstep) | medium | very high |
| 4 | Store internal decomposition (dispatch / op-family appliers / merge / views / adapters) behind established invariants | medium | very high |
| 5 | Web module boundaries (bounded contexts, public APIs, import-lint gate) | medium | extremely high |
| 6 | Scripts lifecycle separation (durable gates as covered projects vs date-stamped one-offs) | low | medium |
| 7 | Sources extraction from `domain` (against public domain API) | medium–high | medium |
| 8 | Shared-space ownership consolidation (design early, extract late) | medium–high | high |

## 7. Verification

- `pnpm test` (fixture gate) green after every slice; `pnpm -r typecheck`.
- Slice 2: consumer install footprints measurably shrink (`docx` etc. absent
  from server/web/cli lockfile subtrees where unused).
- Slice 3: `grep -r query-ast packages/protocol/src` returns only the bridge.
- Slice 4: applier invariants (§3.6) documented as the dispatcher contract test.
- Slice 5: dependency-cruiser (or equivalent) gate blocks cross-module deep
  imports in CI.
- Each shipped slice: CHANGELOG entry + `docs/developers/` touch where the
  runbook describes the moved boundary.

## 8. Execution notes

- All work in `.worktrees/ownership-boundaries`, one slice at a time, landed to
  main per the worktree workflow (rebase → ff merge → push).
- Slices 1–2 are pure moves/exports: no behavior change, no fixture changes.
- Slice 3 touches protocol: fixture-gated, lockstep clients (GTK/Flutter/CLI)
  reviewed for any wire-visible change (expected: none — TS-internal move with
  re-export).
- Investigations in §4 are slices 0: findings recorded in this folder, then the
  slice-5 module map is adjusted to measured coupling before cutting code.

## 9. Baseline (verified 2026-12-21, worktree `ownership-boundaries`)

Package dists built (`pnpm -r --filter "./packages/*" build` — required: the
`map-query-ast-v1-v2` suite reads `protocol/dist`). Package-tier gate green:
protocol 1067, domain 361, export 334, store 1245 (+2 skipped), sync 117,
query 540 — 0 failures. Note for fresh worktrees: install alone is not enough;
build the package dists before the first test run.
