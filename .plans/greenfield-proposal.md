# Greenfield proposals

From-scratch designs grounded in the model laws, each framed as: what the repo
already carries, the core principle the design stands on, the real gaps, and
the slice order to close them. Another agent implements; these plans are the
contract.

---

## 1. Node linking

A from-scratch design for links between nodes. The repo already carries most
of it: the mention token (`targetNodeId` + `customLabel`), typed-link word
marks with `candidateSpans`, the derived edge index
(`packages/store/src/edges.ts`), and the `node_link` assertion table. The
normative grammar lives in `packages/protocol/SCHEMA.md` ("Content grammar",
"Typed-link mark grammar"). Greenfield here means **formalizing linking as a
first-class, fully-derived subsystem and closing its three real gaps** —
typed-link target resolution, orphan/broken reference rendering, and link
analytics — not building links from nothing.

### Core principle: links are content, not entities

- **A link is a token in the node's content stream — the op log is the only
  authority.** There is no authored links table; every read surface (backlinks,
  graph, query conditions) reads a derived projection. Derived state converges
  under replay; authored state conflicts. Links look like data but are a
  reading of the prose.
- **`mention` stores `targetNodeId` + optional `customLabel` only.** Never
  captured link text: the visible text resolves from the target's current
  display name at render time, so renames propagate for free and stored text
  can never drift. Broken targets render the raw id.
- **`typed_link` is a mark on a prose word** ("supports", "contradicts"), not
  an inserted element. Delete the word and the link dies with it — the
  association is the prose. No target at creation time.
- **`class_link` asserts class membership and stays OUT of the edge index** —
  membership is not a reference, in either direction.
- **`embed_ref` transcludes by id**, renderer cycle guard; never a clone.
- **Identity is UUID everywhere; titles are display attributes, never keys.**
- **No new op types for links.** Content ops (`object.create/update`) are the
  only write path; the projection does the rest.

### Record, don't resolve

At capture time, record candidate target spans in the token metadata (the
`targetNodeId`s of the block's mention tokens, ordered nearest-first by prose
distance from the mark, deduped, cap 8) and resolve later. Scoring/filtering
at capture is irreversible data loss — the sentence context at capture time is
unrecoverable. Defer the resolution *rule*, never the *recording*. This is the
single most important greenfield decision.

### One derived edge index, rebuilt per node

A pure function of node state, run by the applier on every
content/property/tag write:

- Extract desired edges from content tokens + node-typed property values +
  tag membership (tags ARE links — one edge per tag, so backlinks, the graph,
  and the `Links` / `Link path` query conditions all read one index).
- **Deterministic edge ids** (hash of source/type/target/verb/occurrence):
  wipe → replay → byte-identical rows, safe under any op delivery order.
- **Broken references survive (PB1):** derive from surviving value rows, never
  from target liveness. A deleted target keeps its backlink rows; restoring
  the target heals the backlink set for free. Never drop a broken ref
  silently.
- **Alias resolution materialized at write time** (`resolved_target_id`) —
  readers never walk alias chains per query.
- **Per-source rebuild:** delete the source's stale rows, insert the desired
  multiset, recompute stats for the source and every affected target.

### Assertion rows only for identity-bearing links

If a link needs a stable identity (click analytics, last-navigated), the
mention token optionally carries a `linkId`, projected into the `node_link`
assertion table (source, target, createdAt, updatedAt, clickCount,
lastNavigatedAt). Everything else — per-visit history, aging — stays derived
(`link_visit`), so it costs zero protocol surface.

### The gaps to close

1. **Typed-link target resolution.** `candidateSpans` are recorded but nothing
   consumes them. Design the resolution rule (scoring over recorded
   candidates, user-confirmed) that turns a targetless mark into a targeted
   edge.
2. **Orphan/broken reference rendering.** Owed per SCHEMA.md: a link whose
   target is trashed/deleted/missing needs an honest visual state (the class
   chip's dashed "referenced, not assigned" divergence rendering is the
   precedent), plus the restore-heals behavior verified end to end.
3. **Link analytics.** `clickCount` / `lastNavigatedAt` on `node_link`, the
   `link_visit` derived log, and the read surfaces that expose them
   (statistics/aging work).

### Slice order

1. **Resolution rule spec** — the candidateSpans scoring/confirmation design,
   recorded in SCHEMA.md before code (spec-first, the kanban order-property
   precedent).
2. **Resolution implementation** — typed-link mark → targeted edge, with the
   fixture exercising every client applier if the wire shape moves (lockstep
   path per `docs/developers/development.md`).
3. **Orphan/broken rendering** — the visual state + restore-heals verification.
4. **Link analytics** — assertion columns, derived visit log, read surfaces.
5. **Docs in the same pass as each slice** — SCHEMA.md notes, the relevant
   `docs/features/` page, and a `CHANGELOG.md` entry per shipped slice.

### Verification per slice

Scoped gate per task: typecheck changed packages, rebuild dists typecheck
reads, run the suites covering the change (edge-index / applier specs, the
convergence fixture corpus). Full gate (`pnpm install && pnpm typecheck &&
pnpm test`) before landing. Any slice that touches the wire or a token shape
takes the fixture-gate + GTK/Flutter/CLI lockstep path — no per-client
deviations.

---

## 2. Kanban / card columns

A from-scratch design for first-class kanban (card columns) in Notees, grounded
in the model laws. The repo already carries most of a board
(`apps/web/src/features/collection/CardsBoard.tsx` — columns as select-property
options, drag as property writes, dnd-kit, per-column windowing, a session-only
within-column reorder) riding the shared group-by engine (`grouping.ts`,
shipped 2026-11-25). Greenfield here means **formalizing the board into a
first-class kanban and closing its two real gaps**, not building a board from
nothing.

### Core principle: columns are data, board chrome is not

- **A card's column is a property value** — an option of a select /
  multi-select property. It syncs, converges (LWW), queries, exports, and
  undoes for free: zero wire changes, no fixture gate, no GTK/Flutter/CLI
  lockstep.
- **A board is a saved view** — a query (which cards) + a groupBy spec (which
  property defines the columns) + prefs. The saved-view machinery already
  exists (section-view CRUD + device-local `viewPrefs`).
- **Board chrome (collapsed columns, cover layout, WIP limits, column widths)
  is device-local prefs — never ops.** Device state is never an op.

Column order derives from the property schema's option order (reorder columns
= reorder options, which property schemas already support). No new ops, no
`SCHEMA.md` model change beyond recording the kanban write contract.

### The one real data gap: persisted card order

Today within-column reorder is session-only (`columnOrder` state; the board's
own note: "persisting card order needs an order property, parked as a
designed-not-built follow-up"). Greenfield must decide this upfront. Options:

1. **An `order` number/fraction property value per card (recommended).** A
   plain number-typed property (or a fractional/rank value — lexorank-style,
   insert between two neighbors by averaging) that the board sorts by within
   each column. Query-sortable, LWW-convergent, per-card (no contention
   storms). The drag write is one undo-journal batch together with the column
   write — the `taskClosedDate` auto-stamp precedent (one batch = one undo
   entry). Unordered cards fall back to a stable created/edited sort.
2. **An op-log display-order op à la `class.reorder`.** Per-column ordered-id
   lists, LWW-by-arrival — a new op type: fixtures, TS applier, GTK/Flutter/
   CLI lockstep, migration story. Only worth it if cross-client order fidelity
   without any property schema matters more than cost; it does not — option 1
   delivers order through the property read every client already has.

**Tradeoff, stated honestly:** option 1's order is per-card LWW — two devices
dragging the same card concurrently converge on one winner, not a merged
order. Fine for a single-owner personal graph. Deterministic multi-writer
ordering is the day a `class.reorder`-style op earns its fixture gate.

### Layer-by-layer design

- **Model/wire: nothing new.** Columns derive from schema option order. The
  only normative addition is the kanban write contract recorded in
  `SCHEMA.md` (the order property + batch semantics), same pass as the code —
  the Closed-stamp precedent.
- **Write seam.** A board-drop module (extracted like the existing
  `applyCardGroupDrop`) authoring `setProperty(column)` + `setProperty(order)`
  as one batch; drop on "None" clears both. Multi-select semantics stay
  merge-into-target; same-column drag writes only order. Guards are honest
  no-ops when the order schema is absent.
- **View layer.** Promote the board to a full registry view mode rather than
  the cards-mode dispatch: reuse `groupsForSpec` for bucketing (empty columns
  kept — they are the drop targets), `NodeCard`, per-column windowing, and
  selection export. New code is mostly the board component plus the
  order-aware sort, not new machinery.
- **Chrome laws that apply from day one.** A board as its own surface owns its
  URL and tab title (the new-view law); all chrome composes from
  `apps/web/src/components/ui/kit/` with token-only CSS; visual decisions
  defer to the design-system skill with this repo's overrides register.
- **Clients.** No wire change → GTK/Flutter receive the kanban as a view-layer
  port whenever they adopt it; drag writes are property writes their appliers
  already converge on. No lockstep slice.

### Slice order

1. **Order property + batch drop write** — the data layer, spec first.
2. **Board promoted to registry view mode** with persisted-order sorting.
3. **Chrome** — WIP limits and column collapse as view prefs, a column-reorder
   affordance.
4. **Docs in the same pass as each slice** — `docs/features/views.md`, the
   `SCHEMA.md` contract note, and a `CHANGELOG.md` entry per shipped slice.

### Verification per slice

Scoped gate per task: typecheck changed packages, rebuild dists typecheck
reads, run the suites covering the change (new board/order specs plus the
re-pointed group-by / view-modes / cards-board specs). Full gate
(`pnpm install && pnpm typecheck && pnpm test`) before landing. No wire or
seed change is expected anywhere in this plan — if a slice introduces one, it
stops and takes the fixture-gate + lockstep path instead.
