# Parked decisions

The owner-parked calls, newest context first. Each entry records what is
parked, the date, and what would un-park it. Referenced from AGENTS.md;
the record of shipped work lives in `CHANGELOG.md`.

## Greenfield portfolio — retired with six follow-ups parked (owner, 2026-12-23)

The ten-proposal portfolio (`.plans/2026-12-01-1611-greenfield-portfolio/`)
was reconciled against the shipped tree: six proposals fully shipped, node
linking shipped with its `typed_link` premise retired (`link`/`verb` marks),
and the filters/queries residue lives in the saved-query-nodes plan. The
owner-gated leftovers stay parked here:

- **Graph renderer replacement** (proposal 02): Pixi remains the renderer;
  no measured limitation exists. Un-park: a measured Pixi limitation that
  cannot be fixed behind the `GraphRenderer` adapter, judged against the
  proposal's 5%/10% performance gates.
- **Block-editor kernel extraction** (proposal 04): the per-block editor
  remains the implementation. Un-park: the editor blocks a shipped feature
  or characterization shows a concrete defect; any framework question
  requires a per-block proof of concept and an owner decision first.
- **Calendar two-way sync and RR5 expansion** (proposal 09): one-way
  interop shipped; server-published ICS feeds were retired with the
  zero-knowledge transition. Un-park: real usage justifies a dedicated
  two-way proposal, or an owner-gated protocol batch with fixtures and
  Flutter/CLI lockstep for RR5 expansion.
- **Task iOS lane** (proposal 10): un-park: explicit owner approval with a
  dedicated proposal covering reminders, quick-add, widget, and lock-screen
  criteria.
- **Sources merge-planner extraction** (proposal 08, slice 5): merge and
  duplicate review ship on web and Flutter; the shared pure planner consumed
  by web and CLI ("apply equals preview or report the stale-state conflict")
  was not extracted. Un-park: bibliography merge becomes a CLI or
  automation-facing need.
- **Task capture confirmation preview** (proposal 10, slice 3): capture
  ships explicit selection through the generic pickers only; the dedicated
  confirmation preview was not built (inferred targeting stays disabled
  until the node-linking resolver is approved). Un-park: quick-add volume
  makes mis-filed captures a real problem.

## Seed-convergence strategy — per-case call for mutations of existing seeded state (owner, 2026-12-11)

The owner settled the "why do I run CLI scripts to seed new stuff" question
with a per-case ruling:

- **Missing seeds NEVER need a script.** The seed reconcile loop
  (`planSeedSweep`, run on workspace open by every client) re-creates absent
  manifest state — classes, pages, schemas, binding rows — on the next open
  after any deploy. Manifest additions must ride that loop (the lockstep
  law); reaching for a script to "apply a new seed" is a mistake.
- **Mutations of EXISTING seeded state are a per-case call, made at design
  time.** The reconcile loop is conflict-preserving by law — it never
  re-titles or re-values existing rows — so converging a changed seed on old
  data means choosing, per case, between:
  - **A one-time migration script** (the default for judgment renames and
    anything needing an auditable gate): Path A appends, dry-run default,
    exact-match predicates, refused server-side on keyed workspaces with a
    keyed CLI arm (the `migrate-inbox-title` / `migrate-inbox-title-keyed`
    pair is the reference shape). Path B log rewrites can NEVER be a client
    boot heal — they need an offline replica and byte-level verification.
  - **A client self-heal ensure** (only when the shape matches the
    `styleTaskStatusOptions` precedent: fixed seed id, exact label match,
    ids preserved, conflict-preserving — no judgment about user intent).
- **User-authored state is never rewritten** by either arm: a title or value
  the user changed is reported as drift, never touched.

**Un-park condition**: a future case that wants boot-time healing despite
the judgment involved must make that argument in its own proposal; this
ruling only fixes the default, not the exception path.

## Payload-shape follow-ups — UN-PARKED AND SHIPPED (2026-10-30)

The owner un-parked both items the same day; both shipped:

- **`listPageSummaries`** (92334c3a1): the lean title-only listing read
  (~5.6MB → ~1MB per listing transfer); title-pool consumers migrated,
  content-reading consumers (collection hub, picker cold-row fallback,
  agenda rows) stay on full `listPages()`.
- **Lazy property values** (8a00174be): `getPropertyRowShells` — same rows
  as `getEffectiveProperties` but the value ships only for light types
  (select/multi_select/boolean/number/date/datetime); heavy types send
  `value: null + valueCount + deferred`. Every outline BlockRow, the
  calendar row facts, task/card buckets, hub grouping, and the collapsed
  PropertiesSection count probe migrated; page-header PropertiesTable and
  editors keep the full read (expanded sections mount on expansion —
  values on demand). This removes the ~11k first-serve bulk at boot.

**Re-park condition**: if workspace growth re-makes first-serves dominate
(listings past ~100k rows, or a future surface enumerating heavy values
bulk-style), the next lever is visibility-observer value loading on the
remaining full-read surfaces — none needed today.

## Tauri desktop client — UN-PARKED (owner, 2026-11-05) — ships as a notees-web build target

The owner un-parked this on 2026-11-05: Tauri v2 ships as a **build target
in the `notees-web` repo** (`src-tauri/` — a minimal single-window shell
hosting the web client; CI builds unsigned Windows .msi + macOS .dmg
installers on `v*` tags). The parked preconditions resolved differently
than feared: the web split happened first (2026-11-05), so the web app is
already consumable as a standalone repo; the shell reuses the vendor-pinned
core packages like any other client.

- **The niche question is settled**: Tauri is the desktop shell on every
  platform (Windows/macOS/Linux); the GTK client was retired.
- **Sibling-client implications: none for Flutter.** The desktop shell
  uses the TS reference directly through the web client's own store
  (sql.js/OPFS in the webview, per `detectStoreMode`) — there is NO Rust
  SQLite port and no new store backend to keep fixture-identical, so no
  Flutter lockstep debt is created. The only fixture-relevant surface
  would be a future Rust store backend, which is explicitly out of scope.
- The shell has zero custom native commands for v1 — the web boot flow
  keeps owning server URL + login.

## SDK publish — ARCHIVED (owner, 2026-10-03)

The npmjs token is not being pursued for now. Publish infra stays in the
tree (`pnpm release`, `docs/developers/sdk-publishing.md` — archived
reference) and the packages stay versioned, but npm distribution (and the
repo split that sat behind it) is off the table until the owner re-opens
it.

## Releases & the client lockstep

Full runbook: `docs/developers/deployment.md`; the clients themselves (each
owns its releases, tags, and CI publishing) are listed in
`docs/developers/README.md`. The load-bearing laws in
short:

- Git tags are the release mechanism — no GitHub Releases on this repo;
  ghcr images publish via CI on `v*` tags; X.Y.Z versioning forever.
- **Any new op / strict payload change requires client lockstep**
  (TS reference with fixtures + Flutter, plus the CLI gate) before it counts as done, and
  pre-batch clients fail loud on new envelopes — update clients before
  mixing writers; never run a pre-batch client build against a migrated
  server.
- The current wire state and batch history live in
  the runbook, not in AGENTS.md.
- Live data changes follow `docs/developers/migrations.md` (dry-run
  scripts, backups, snapshot/restore-epoch/restart sequence).

## Main-content restructure — follow-on register (2026-10-07)

The restructure program shipped (record: `CHANGELOG.md` 2026-10-06/07).
Deferred items and follow-on tickets, migrated here before the proposal
folder's retirement:

- **Custom views as stored tabs** (`section_view` table: node/section/name/
  sequence/query_ast composed on the derived base row set; the tab system
  is NodeCollection chrome; the derived-not-stored law — no default rows,
  emptying restores factory behavior). The transient filter layer and the
  one-grammar AST contract shipped (record: `CHANGELOG.md` 2026-10-07); the
  stored-table half is the follow-up.
- **Rail card management** (reorder) and the **hover-preview → NodeView
  preview** swap — registered follow-ups from the cards-only rail slice.
- **The M38 empty-cover/empty-banner upload triggers** — shipped with the
  banner; the empty-banner modal trigger noted for verification.
- **Client follow-ons from the alignment batches** — DONE (2026-10-07):
  the Flutter local-seed display titles + full events family and the
  GTK/Flutter alias UI chrome all shipped. Two notes remain: the GTK
  client's LOCAL seed likely needs the same display-title mirror if it
  emits raw keys, and the Flutter app's navigation could wire resolveAlias
  app-wide (the web's universal redirect) plus the AliasOfBanner port. **Extended 2026-10-07:** the GTK/Flutter derived
  schemas gain the store v17 `edge.resolved_target_id` column (the alias
  resolved-target materialization — same write-time/re-resolution
  semantics; recorded in SCHEMA.md "Node aliases").

## Repo split (notees-sync / notees-web)

*Superseded 2026-11-17 by ADR-002 (the full monorepo reunification, recorded
in the workspace-level decisions folder): the five client repos — CLI, GTK,
Flutter, Word, connector — re-merged in-tree under `clients/` and the vendor
pins retired. The entries below stay as the record of the 2026-10-05/11-05
decisions.*

- **CLI** — split out 2026-10-05: `notees-cli` lives
  in its own repo (sibling to the GTK/Flutter clients), consuming the
  packages via a pinned `vendor/notees` git submodule as pnpm workspace
  projects — no npm distribution.
- **Web** — the split is registered as wanted with execution deferred to a
  quiet tree and four preconditions: gate/CI redesign, deploy-path
  redesign, quiet tree, same-pass docs.
- **`notees-sync` stays in the monorepo.**
- **Plan-07 ruled trades (server slimming)** — two capability trades were
  ruled, not drift: (1) the workspace zip export is CLIENT-side and covers
  the CONNECTED workspace only (unopened workspaces can't export — the
  server no longer bundles from the derived store); (2) `/<node-uuid>` deep
  links open the remembered workspace (the server node-location route was a
  content read, retired) — cross-workspace resolution degrades to the
  honest not-found after sync. Both recorded in the plan-07 changelog.
- **Plan-07 third ruled trade (key-gated content reads)** — SUPERSEDED by
  the E2EE-only removal: the three kept content reads (`GET /api/resolve?name=`,
  `GET /api/classes(/:id)`, `GET /api/properties/:id/values`) refuse
  UNCONDITIONALLY (404 for every workspace — content reads are client-side
  over the local derived store). The key-gate and the keyless-workspace
  compat arms retired with it.

## Greenfield-portfolio owner decisions (2026-12-02)

Recorded from the owner's answers after the portfolio landed:

- **iOS lane — permanently OUT OF SCOPE.** Not parked: rejected. The tasks
  proposal's slice 4 and any future iOS surface (reminders, quick-add,
  widget, lock screen) are closed; do not re-propose.
- **Workspace-level timezone — REJECTED.** Placeholders keep resolving in
  the viewer's device zone; calendar feeds keep their per-feed IANA zone
  chosen at mint. No lockstep batch; do not re-propose without a new
  concrete need.
- **Saved queries as op-log nodes — APPROVED DIRECTION** (un-parks filters
  slice 3). Saved views migrate from the server prefs store into the op
  log as nodes: the node model spec is owed FIRST (how a saved-query node
  carries its AST), then an additive, reversible migration, fixture +
  client lockstep. Until the spec lands, the prefs store remains the
  authority — no consumer changes.
- **Graph renderer replacement — still trigger-gated**; the owner is
  reviewing the details before deciding whether to commission the PoC.

## Post-portfolio register decisions (2026-12-02, second pass)

- **Calendar detached-exception export — ACCEPTED as documented.** The model
  stores a detached occurrence as (series exdate + standalone ordinary
  event) with no exception→series link, so the ICS feed exports exactly
  that (series EXDATE + standalone VEVENT with its own stable UID) and
  never guesses a RECURRENCE-ID — a guessed link could merge unrelated
  events in consumers. Revisit only if a real feed consumer needs
  RECURRENCE-ID semantics; the fix would be a model change (an explicit
  exception link), not an export tweak.
- **Share old-path retirement — window running.** The unified sharing API
  landed 2026-12-02 with legacy tables/aliases dual-written and retained
  for coordination rollback; the plaintext read switch
  (`NOTEES_SHARE_READS=legacy`) and `/api/sharing/legacy-plaintext` retired
  2026-12-14 with the E2EE-only cutover. The table-drop slice (drop aliases,
  then tables — its own reversible migration) un-parks after a clean
  verification window: `compareWithLegacy` empty across reboots, all clients
  on the unified API, and a fresh backup. Earliest revisit: ~2026-12-30.
- **Node merge multi-value appends — unconditional, deliberately.** The
  merge planner appends every source multi-value element under fresh PG5
  element ids (a value both nodes carry lands twice); the golden vectors
  pin this and the header/SCHEMA now say so. Value-distinct filtering
  would be a deliberate behavior change with its own vector update — not
  a bug fix — and is not currently wanted.

## Graph renderer lineage — the circle is closed (2026-12-02)

The renderer question has now been through three generations, each decided
by measurement, and both exits from the current design have already been
tried and lost:

1. **Canvas2D** (v1 `GraphRenderer.tsx`, 1,122 lines) — abandoned
   2026-02-24 for performance after worker-offloading the 2D context
   (`transferControlToOffscreen`) proved insufficient (commit `4a903c88a`
   landed WebGL2, `4a93dff5f` deleted the Canvas2D renderer the same day).
2. **Custom WebGL2** (position-texture architecture, ported to v2 as
   §34.80) — hit the hard 16k-node position-texture wall; lost the 50k
   bake-off to Pixi (~2× pan/zoom, ~5× hover) and was deleted 2026-10-14.
3. **Pixi** (current) — the measured winner twice over.

Consequence: a Canvas2D adapter PoC is RETIRED as a proposal — it is a
return to generation 1 with a workload that has only grown. The graph
proposal's trigger rule stands: a renderer change requires a measured Pixi
limitation that cannot be fixed BEHIND the existing adapter. The one
measured miss (zoom p95 166.7 ms at 10k nodes,
`.audits/graph-baseline-browser-2026-12-02.md`) routes to a Pixi-internal
zoom-tail investigation first, not to a replacement.

**Outcome (2026-12-02): fixed in Pixi.** The zoom-tail investigation
(`.audits/graph-zoomtail-2026-12-02.md`) named the mechanism (every zoom
frame re-stroked all ~26k edges + re-planned the zoom-independent edge
plan) and fixed it behind the GraphRenderer seam — zoom-geometry
hysteresis (exit ratio 1.125 + 150 ms settle, always exact at rest) plus a
cached edge plan. Continuous zoom at 10k: p95 166.7 → 16.8 ms, frames >33
ms 119/346 → 1/597; 7k: 116.6 → 16.7 ms, 119/351 → 0/600; pixel-identical
settled frames at five zoom levels both sizes. The renderer-replacement
trigger returns to its resting state: no measured Pixi limitation stands.

## Duplicate prevention at the applier — REJECTED with evidence (2026-12-19)

The parked "blindaje" against the October mass-duplication incident (a
broken import minting thousands of byte-identical classified person nodes)
was prototyped as a deterministic guard in the keyed clients'
`object.create` appliers: a fresh classified create whose exact twin (same
parent, embedding role, class/tag set, stored content) the same actor
authored within a 5-minute HLC window fails loud. The implementation
converged across TS + GTK + Flutter with a canonical fixture — and the web
suite rejected it: **21 product tests failed**, because exact twins are a
legitimate product operation by design — `cloneSubtree`'s T4 duplicate
path, template instantiation, calendar recurrence detach, quick-create
same-title, and the import surfaces all mint in-window same-actor twins on
purpose. The applier cannot tell a deliberate clone from runaway junk
without an explicit wire signal, and wiring that signal (`intentionalTwin`
on `object.create`) through every duplication surface in three clients is a
multi-session project with runtime-failure risk for every missed surface.

**What shipped instead:** detection — `notees object duplicates` (the
exact-twin audit: same parent + identical class/tag set + identical stored
content, live nodes only, `--min-cluster` floor) + `object merge` to
collapse a cluster. That is the full realistic shield under the platform's
constraints: server-side prevention is impossible (the relay is
zero-knowledge) and client-side prevention is user-hostile.

**Revival trigger:** only if mass-duplication incidents recur DESPITE the
audit (i.e. junk accumulates faster than the owner audits) — and then the
wire-signal design is the shape, not a window/actor heuristic.
· **QueryAST ownership in `@notees/query` (protocol vNext)** — deferred from the ownership-boundaries restructure (2026-12-22): the v1→v2 mapper moved to `packages/query`, but the v2 AST itself stays canonical in `packages/protocol` because the content grammar's `query` token embeds `queryAstSchema`. Moving AST ownership to query requires extracting the `query` token from the grammar — a wire-visible, fixture-gated protocol vNext with the Flutter/CLI lockstep, scoped as its own proposal before cutting.
· **Flutter sync Android `--profile` physical-device benchmark pass** (deferred only by hardware availability, 2026-12-28): the five-slice sync speed remediation and the maintained Linux AOT probe (`integration_test/sync_perf_probe_test.dart` + `test_driver/sync_perf_probe_driver.dart`) are verified on Linux AOT (1k/10k cold replay ≥5×, 64 MiB worker-isolate decrypt UI lag <100 ms, linear drain attempts, bootstrap workflow suppression); absolute mobile cold-start timings and the 50% physical-Android target still need a physical Android `--profile` run (DevTools timeline + scroll/tap probe) on a connected Android device.
