# Ownership-boundaries restructure — plan

Date: 2026-12-21 (revision 2 — verified against `5854df7`)
Branch: `feat/ownership-boundaries` (worktree `.worktrees/ownership-boundaries`)
Status: IN FLIGHT — approved direction with corrections; code cutting unblocked
after this revision. Approval conditions in §5.

> **Snapshot caveat.** The audit measurements (§2) are from 2026-12-21 12:47,
> before the GTK client was retired from the tree. Row clients/gtk is
> historical; all lockstep references below mean **Flutter/CLI** (four
> companion clients). Re-measure before quoting any number into durable docs.

## 1. Context

Monorepo structure audit (2026-12-21) measured the whole tree and mapped the
workspace dependency graph. Verdict: the foundational architecture — op log as
sole authority, layered packages, fixture lockstep — is sound. The weakness is
ownership: several packages accumulated responsibilities that evolve
independently. The objective of this restructure:

> Move ownership boundaries to match reasons for change.

Target property per component: one clear owner, an explicit public contract,
defined dependency permissions, independent tests, a controlled integration
path. The number of packages is not the goal.

## 2. Audit findings (corrected after verification against 5854df7)

Reproducible counting (run from repo root, excludes dist/node_modules):

```sh
find <dir> \( -name '*.ts' -o -name '*.tsx' -o -name '*.dart' -o -name '*.py' \) \
  -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/build/*' | xargs wc -l
```

- **F1 — web is the product platform, not an app**: 162k LOC TS (62% of all
  TS), `features/` 100k LOC across 33 surfaces, vs `core/` 18k. Platform and
  product evolution coupled in one deployable + one gate. **Verified.**
- **F2 — QueryAST ownership** (CORRECTED): the real state is ONE canonical
  home plus an intentional bridge, in the only safe direction.
  `packages/protocol/src/query-ast.ts:1-8` documents why: the v2 AST lives in
  protocol because the content grammar's `query` token embeds it
  (`content-mark.ts:19` imports `queryAstSchema`), and protocol must not
  depend on any workspace package. `packages/query/src/ast.ts` is already a
  pure re-export. Moving the AST to query (original slice 3) would create a
  **protocol → query → protocol workspace cycle**, kill `pnpm -r` topological
  build order + tsc project references, and the only escape — pulling the
  `query` token out of the grammar — is a wire-visible change. Original slice
  3 was wrong; replacement in §6/§7.
- **F3 — `domain` absorbed feature clusters**: 25 modules (+`index.ts`), incl.
  the `source-*` family (8 modules), `workflows`, `srs`, `recurrence`,
  `shared-space-mirror`. Shared-space logic split-brain (mirror conversion in
  domain, bootstrap/runner in sync). **Verified.**
- **F4 — `store` is three packages wearing one**: src is 13.5k LOC (test is
  16.5k; the earlier "29k" counted both); `appliers.ts` is 3,851 lines; mixes
  applier engine, derived-view queries, three DB adapters. **Verified.**
- **F5 — `export` consumer map** (CORRECTED): **server uses ZERO export
  formats** — `apps/server/package.json` declares the dep and nothing in src
  or tests imports it (dead dependency → slice 1). CLI uses markdown/bundle
  plus domain-flavored helpers (`SOURCE_CLASS_IDS`, `sourceClassOf`,
  `yearFromDate`) pulled *through* export from `csl.ts` — a boundary smell;
  `csl.ts` hosts the known-stale class-mapping tables. Subpath exports shrink
  the **bundle** graph (web) but NOT the workspace install footprint (one
  package installed once); per-format packages would, and are deferred per
  §3.2 — the tradeoff is stated here so slice 2's value is scored correctly.
- **F6 — `scripts/` mixes lifecycles**: durable gates, one-off migrations, and
  `*.test.mts` pairs belonging to no workspace project. **Verified.**
- **F7 — vestigia** (CORRECTED — the original list was mostly wrong; slice 1
  must re-measure, not execute the old table):
  - `apps/web/src/assets`: 14 live files (10 fonts + OFL licenses), imported
    by `ui/export-pdf/fonts.ts`, `fonts.css`, and the real-render test. The
    "empty" claim was a TS-only-glob artifact. **Do not delete.**
  - Root `release` script publishes exactly the 6 live packages; no archived
    SDK path exists. Stale claim — drop, no action.
  - `apps/web/src/utils/cn.ts` is live (imported by kit code, e.g.
    `LintHintRow.tsx`). **Do not delete.**
  - NEW finding: `apps/server/package.json` `@notees/export` is a confirmed
    dead dependency (see F5).
  - Brand: `brand/` is a populated submodule (95 files). Consumer copies
    drift from it (`apps/web/public/`, `src-tauri/icons/`,
    `clients/flutter/web/`). Slice 1 item: record the snapshot/provenance
    rule and add a drift check — not a deletion. (An uninitialized submodule
    clone presents as an empty shell; verify initialization in dev setup.)

## 3. Owner review — agreed adjustments (round 1, retained)

1. **Modularization ≠ decomposition into deployables.** Web stays ONE app, ONE
   build, ONE runtime. Boundaries via imports + public interfaces first.
2. **Internal module boundaries before new packages.** Store splits into
   engine/views/adapters as internal modules of one `store` package first;
   same for domain.
3. **No premature `packages/features/sources/`.** Establish a public domain API
   first, extract sources against that API.
4. **Rings express actual allowed edges, not ring-wide equivalence.**
5. **Web modules need integration contracts** — public APIs, typed events
   where appropriate, app-level orchestration; direct calls over events where
   simpler.
6. **`appliers.ts` split is about semantics, not file size** — invariants
   first (transactions, idempotency, ordering, conflict handling, projection
   updates, error recovery).
7. **Shared-space ownership consolidation enters design work early.**

## 4. Pre-work investigations (before major decomposition)

Measure, don't assume. **Exit criteria (added round 2):** each investigation
records its command + dataset in this folder, and its sole output is a
go/no-go: "module map adjusted" or "module map unchanged," per proposed
bounded context. No open-ended analysis.

1. **Change coupling** — modules changing together, files co-modified in the
   same commits, cross-boundary change frequency, regression hot spots.
   Validates whether the ~8–10 web modules match real development boundaries.
2. **Build and test economics** — typecheck/build/test duration per project,
   CI cache effectiveness, failure frequency per suite. F1's "full platform
   gate" claim must be quantified.
3. **Public API discipline** — enforce: no deep imports across boundaries,
   explicit package exports, no accidental re-exports of internals,
   dependency-graph checks in CI, API compat checks for published packages.

## 5. Approval conditions

1. No premature package proliferation — internal module boundaries first.
2. Measure before decomposing the web application (§4.1, §4.2).
3. Refactoring must not introduce semantic drift or weaken fixture-based
   compatibility — protocol and op-log invariants are frozen during the
   restructure. (Round 2: the original slice 3 violated this — replaced.)

## 6. Revised priority order (round 2)

| # | Work | Risk | Value |
|---|------|------|-------|
| 1 | **Re-measure and correct F7**: delete `apps/server` `@notees/export` dep; brand snapshot/provenance rule + drift check; delete only confirmed-dead entries one by one | very low | low–medium |
| 2a | `csl.ts` cleanup (prerequisite): domain becomes the single source for class→vocabulary bindings; `csl.ts` imports them — BEFORE subpath splitting freezes the mapping rot into a new public surface (both directions) | medium | high |
| 2b | Export subpath boundaries (per-format exports, trim consumer bundle graphs) | low | medium–high |
| 3 | **QueryAST slice, corrected**: move only `map-query-ast-v1-v2.ts` to `packages/query` (natural owner of the v1→v2 read path); drop it from protocol's public surface; update the single consumer (`apps/web/src/features/collection/graph/colorGroups.ts:32`). AST stays canonical in protocol — zero cycle, zero wire risk | low | high |
| 3x | (Deferred, separately scoped) AST ownership in `query` = **protocol vNext**: requires extracting the `query` token from the content grammar — wire-visible, fixture-gated, its own slice with lockstep review. NOT part of slice 3 | high | medium |
| 4 | Store internal decomposition (dispatch / op-family appliers / merge / views / adapters) behind established invariants | medium | very high |
| 5 | Web module boundaries (bounded contexts, public APIs, import-lint gate) | medium | extremely high |
| 6 | Scripts lifecycle separation (durable gates as covered projects vs date-stamped one-offs) | low | medium |
| 7 | Sources extraction from `domain` (against public domain API) | medium–high | medium |
| 8 | Shared-space ownership consolidation (design early, extract late) | medium–high | high |

## 7. Verification

- `pnpm test` (fixture gate) green after every slice; `pnpm -r typecheck`.
- **Slice 1**: `grep -rn "@notees/export" apps/server/src apps/server/test`
  empty; server build+test green; brand rule recorded in
  `docs/developers/` + a drift check exists (CI or script).
- **Slice 2a**: `grep -n "SOURCE_CLASS_IDS\|sourceClassOf\|yearFromDate"
  packages/export/src/csl.ts` shows imports, not definitions; CLI behavior
  unchanged (export + cli suites green).
- **Slice 2b**: web bundle graph no longer pulls unused formats (verified via
  the build/import graph, not the lockfile — workspace install footprint is
  unchanged by design, see §2 F5).
- **Slice 3** (corrected checks — the old criterion grepped a filename and
  sanctioned the bridge): no consumer imports mapper symbols from
  `@notees/protocol`; `content-mark.ts`'s `query` token untouched; protocol
  suite green (mapper suite now runs against `query`'s dist too — build order
  intact, no cycle).
- **Slice 4**: applier invariants (§3.6) documented as the dispatcher contract
  test.
- **Slice 5**: dependency-cruiser (or equivalent) gate blocks cross-module
  deep imports in CI.
- Each shipped slice: CHANGELOG entry + `docs/developers/` touch where the
  runbook describes the moved boundary.

## 8. Execution notes

- All work in `.worktrees/ownership-boundaries`, one slice at a time, landed
  to main per the worktree workflow (rebase → ff merge → push).
- Slices 1, 2b, 3 are dependency/surface changes with no behavior change; 2a
  and 4–8 are behavior-adjacent and follow the normal gate.
- Slice 3 is TS-internal (the mapper is not consumed by Flutter/CLI); no
  wire-visible change. The 3x vNext is the opposite: fixture-gated, lockstep,
  its own proposal text before cutting.
- Investigations in §4 are slices 0: findings recorded in this folder, then
  the slice-5 module map is adjusted to measured coupling before cutting
  code.

## 9. Baseline (verified 2026-12-21, worktree `ownership-boundaries`)

Package dists built (`pnpm -r --filter "./packages/*" build` — required: the
`map-query-ast-v1-v2` suite reads `protocol/dist`). Package-tier gate green:
protocol 1067, domain 361, export 334, store 1245 (+2 skipped), sync 117,
query 540 — 0 failures. Note promoted to `docs/developers/development.md`
(worktree section): fresh worktrees must build package dists before the first
gate run.

## 10. Review log

- **Round 1** (2026-12-21): owner review of the original proposal — accepted
  direction, corrected seven points (internal-modules-first, no premature
  packages, integration contracts, applier semantics, ring precision,
  shared-space timing, deployables vs boundaries). Recorded as §3.
- **Round 2** (2026-12-21, verified against `5854df7`): owner re-verified
  load-bearing claims. Two blocking fixes: slice 3 inverted a documented
  invariant (protocol→query→protocol cycle) — replaced with the mapper-move +
  deferred vNext (§6 #3/#3x); F7 was mostly wrong on the current base — slice 1
  rewritten as re-measure-and-correct (§6 #1). Smaller: F5 server claim and
  slice-2 criterion corrected, `csl.ts` cleanup made a 2a prerequisite, count
  drift fixed with the counting command, §4 got exit criteria, §9's dist note
  promoted to the development runbook.
