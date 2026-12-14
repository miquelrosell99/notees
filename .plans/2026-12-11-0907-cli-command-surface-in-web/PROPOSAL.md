# CLI command surface in the web/Tauri client

Date: 2026-12-11 · Status: ALL PHASES SHIPPED 2026-12-14 (Phase 1: palette
batch verbs · Phase 2: palette `?` query mode · Phase 3: the `/console`
scripting console) · Scope: `apps/web` (no wire/model change)

## The decision this proposal implements

**No** to embedding the CLI binary in the web/Tauri client (sidecar, subprocess
bridge, or bundled Node runtime). **Yes** to bringing the CLI's missing
capabilities into the app as palette verbs over the same `packages/*` the app
already consumes.

Why no sidecar (settled in the owner conversation):

- The CLI (`clients/cli`) and the web client share their entire object-graph
  implementation through `packages/*` — there is no unique CLI capability,
  only a terminal-shaped UX surface.
- A Tauri sidecar would run a **second derived projection** (the CLI's own
  better-sqlite3 store) next to the app's OPFS/sql.js store, over the same op
  log — coordination complexity for zero new semantics.
- Packaging a standalone Node CLI (native modules, no node_modules) adds a
  release cycle and version-skew surface to save a function call the app's
  bundle can already make.
- The lockstep law (fixtures + GTK/Flutter/CLI) is the coherence mechanism
  between surfaces; a CLI-in-app shortcut erodes it.

## Gap analysis (CLI inventory vs. the shipped palette)

CLI command surface (`clients/cli/src/cli.ts` + `shell.ts`): object
get/create/restore/move/merge, property set/delete, cover set/get/clear,
property-schema CRUD + bind/unbind, search (QueryAST), date ensure/journal,
class assign/unassign/set-extends/render-as/remap/empty/delete-members, tag
assign/unassign, workflow/feature toggles, auth, asset add/attach/list, sync
status/doctor/serve, `shell [script]`, export (markdown/json/bibtex), import
(bibtex/csl-json/zotero-rdf/koreader/logseq-db), source gestures.

The shipped palette (`apps/web/src/features/command-palette/CommandPalette.tsx`)
already covers: navigation (pages/classes/properties/content FTS/date
suggestions), page/class/source creation, import, merge flows, undo/redo,
focus/condensed/theme, sign-out, filter chips.

**The real gap is verbs over a result set.** The CLI's most-used write verbs —
class assign/unassign, tag assign/unassign, property set/unset, move — have no
in-app equivalent, and the palette already computes exactly the candidate set
those verbs want (chips + query + FTS). Everything else the CLI does is either
already a first-class app surface (sources, import, export, settings, sync
status) or admin/headless tooling that belongs outside the app (auth config,
doctor, logseq/koreader imports, `shell [script]`).

## Proposal — Phase 1 (SHIPPED): batch verbs on the palette's filtered set

Shipped as `features/palette-batch/` in `apps/web`. Adjustments from the
proposal text below (the shipped shape is the record): **four** structural
verbs shipped — assign class, remove class, add tag, move — and the
**set-property verb was deferred** (its per-type value editor is a whole
sub-surface; rides a later slice). The gating settled stricter than
proposed: **a typed query is required** — chips alone never arm a bulk write
(the With-class chip's member listing is a browsing state, and the pinned
palette suites own that contract). The remove-class argument list is
restricted to the classes at least one result actually carries. Execution
rides the client's existing `applyOps` batch primitive (one undo entry per
gesture), not a new write path.

Original proposal text:

New `features/palette-batch/` in `apps/web`:

1. **Pending-batch state in the palette.** When the active filters/query
   produce a node set, the Commands section gains rows:
   "Assign class… to N results" · "Remove class… from N results" ·
   "Add tag… to N results" · "Set property… on N results" ·
   "Move N results to…". Each opens the existing pickers (class/property/node
   selector) for the verb's argument.
2. **Confirmation step.** Firing shows an in-palette review list — the
   affected node titles (capped, e.g. first 10 + "and N more") — with
   Confirm/Cancel. Batch writes never fire blind. This mirrors the CLI's
   dry-run-first discipline.
3. **Execution through the app's own op path.** The verbs build the standard
   ops (`class.assign`, `tag.assign`, `property.set`, `object.move`) and issue
   them through the same local-first session every editor gesture uses — one
   derived store, no second projection, E2EE keyed by design (this is the app
   itself, not server-side tooling; law 11(b) is about headless/server actors).
   Undo rides the existing undo journal per op.
4. **Scope guards.** Batch verbs operate only on node-kind results
   (Pages/Content/Date Pages/memberOf-chipped sets); class rows and the
   Commands group are excluded. Date-chain nodes are excluded from move
   (embedding-locked by law). Empty set → no rows.

### Laws check

- **No wire/model change** → no fixture gate, no GTK/Flutter/CLI lockstep.
  Web-only chrome, same precedent as the sync-queue-list proposal.
- **UI kit**: rows, pickers, and the review list compose from
  `components/ui/kit/`; token-only CSS.
- **Law 9 (URL + tab title)**: no new view surface — the palette is a modal,
  unchanged.
- **Testing discipline (2a)**: one behavior test per verb (assign/unassign/
   property/move) against the web test harness's seeded client — each test
   names the regression it catches (a batch op issued against the wrong set,
   an embedding-locked node leaking into a move). No render smoke.
- On ship: `CHANGELOG.md` entry + palette section of the relevant docs page.

## Parked (deliberate non-goals for this slice)

- **Query-language mode** (`notees search <query>` / QueryAST inside the
  palette): worth doing, but the routed query builder + saved-query work
  already cover much of it — needs its own proposal.
- **In-app scripting console** (the CLI `shell [script]` equivalent): the
  largest surface of the three; Tauri is its natural home. Separate proposal
  if the batch verbs prove the demand.
- **CLI binary bundling in Tauri**: rejected above; not revisiting per slice.

## Post-ship record

Phases 2 and 3 shipped in the same follow-up slice — shipped shape, the
durable record:

- **Phase 2** settled as the palette's `?` prefix mode (not a `?` chord):
  the DSL text parses through a shared resolver module
  (`features/query-dsl/dslResolvers.ts`) and runs through `runQueryAst`;
  the Query section's rows are batch candidates.
- **Phase 3** settled as a constrained command console at the routed
  `/console` surface — NOT an eval/JS REPL like the CLI's Node `shell`
  (arbitrary script eval is out of bounds for the app): one verb + argument
  + `where <query>` grammar, dry-run-first with an explicit `--yes`, the
  `set` verb covering the property write the palette modal deliberately
  left out (value coercion by schema type is honest in text form).
  Tauri needs nothing extra — the console ships in the web bundle the
  shell already carries.

## Verification (Phase 1)

- Scoped gate: `pnpm --filter @notees/web typecheck` + the web vitest suites
  covering the palette/batch verbs; full gate at pre-landing per the standard
  loop.
- Manual smoke on the dev stack: filter a set → batch-assign a class →
  confirm the ops land and undo journal labels read correctly.
