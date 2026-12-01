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

---

## 3. The block editor

A from-scratch architecture for the outliner editor, grounded in the model
laws. The repo already carries a working editor
(`apps/web/src/features/block-editor/BlockTextEditor.tsx` — ~2,700 lines) with
its support modules (`apps/web/src/editor/`: `prose.ts` token⇄prose projection,
`edit-apply.ts` structural diff-apply, `marks.ts`, `caret.ts`, `selection.ts`,
`editable-dom.ts`), the anchor-based ordering wire (`beforeId`/`afterId` on
`object.create`/`object.move`), and the undo journal
(`apps/web/src/core/undo-journal.ts`). The designed-not-built register
(`docs/developers/development.md` §8) names the remaining editor program:
bullets, TreeCrdt/fractional reorder, the full capture UX. Greenfield here
means **restructuring the shipped editor into a layered, headless-testable
architecture and completing the designed program** — not adopting a rich-text
framework and not rebuilding the token model. The current component is
architecturally right but organizationally a god component mixing four layers;
this plan keeps its laws and redoes its boundaries.

### Core principle: the editor owns nothing

- **The op log is the only authority; the editor is a view + intent layer over
  the workspace client.** There is no editor-owned document model. Every edit
  lowers to ops (`object.update` content writes, `object.create`/`object.move`
  with anchors, `class.assign`/`tag.assign`); every remote change arrives as a
  store refresh the editing surface must survive.
- **One block = one node = one LWW unit.** Conflict law is per-node LWW on the
  content write, not intra-block text CRDT. This is the deciding argument
  against ProseMirror/Lexical/Tiptap: their core value is intra-document merge,
  which this design deliberately does not do, and they import a foreign
  document model that must be bidirectionally synced with the wire's
  `contentAst` token stream — a mapping that is lossy in both directions (a
  mention stores no link text; the label is re-resolved at render time). v1's
  Lexical app (the `v1-archive` git tag) is a behavior register, not code to
  resurrect.
- **Draft-vs-saved law (carried over unchanged):** typing mutates the DOM and
  a draft ref, never React state — so a store refresh on every applied op
  cannot clobber the caret. Saves are debounced (~400 ms), flush on blur and
  unmount, and are skipped when the draft equals the current prose, so merely
  touching a block whose contentAst carries non-prose tokens never flattens
  them.
- **Plain-text edit mode (carried over):** marks are read-only chrome while
  editing; per-run styled DOM in edit mode breaks caret stability for marginal
  gain (Logseq/Roam make the same choice). Mark commands still work — they
  read the DOM selection, map it to prose offsets, split the covered runs, and
  write the new token array structurally, bypassing the debounced flush.
- **Rich tokens are atomic:** mentions and class chips are never cut and never
  flattened by a text splice — a boundary landing inside one expands to the
  whole token, and covered chips ride through in order.

### Four layers, one direction

1. **Token-stream kernel — pure TS, no DOM, no React.** `prose ⇄ contentAst`,
   the prefix/suffix diff-apply, mark splitting, the atomic-token rules. This
   exists as `prose.ts`/`edit-apply.ts`/`marks.ts` and is good; greenfield
   extracts it into a package-quality module with exhaustive round-trip tests
   rather than rewriting it.
2. **Structural intent engine — pure functions.** The editor's real verbs are
   structural, not keystrokes: split-at-caret, merge-into-previous,
   promote-children-and-delete, indent/outdent, move. Each is a pure function

   `(tree snapshot, caret {blockId, offset}, gesture) → { ops, caret } | Noop(reason)`

   The shipped keyboard contract (Enter mid-text splits with children staying
   on the head — the Roam rule; Enter at start inserts before; Backspace at
   start merges past the guard; Backspace on an empty block with children
   promotes them; Tab indents under the previous sibling; Shift+Enter stores a
   `hard_break`) becomes a data-driven gesture table instead of a switch inside
   a component. The intent layer **pre-checks eligibility against the
   write-time invariants** (MoveGuardError conditions, date-chain locks, the
   `is_embedded`/parent-page rules) so the UI never fires an op that fails
   loud — impossible states stay un-renderable *and* unreachable from
   gestures. Because it is pure, the entire editor behavior is unit-testable
   headless: golden tests of gesture → op batch → resulting tree, replayed
   through the real appliers.
3. **DOM/caret adapter.** One contenteditable per block — not one giant CE
   surface: per-block editing units match the LWW-per-node granularity, and a
   multi-block CE surface makes every remote op a caret-clobbering hazard.
   This layer owns exactly the hard browser problems: selection ⇄ prose-offset
   mapping, **IME composition** (composition events must suspend the
   draft/flush cycle — the classic killer), paste → token parsing (markdown
   `[label](url)` and friends), and the `@`/`#`/`+`/`/` capture gestures as an
   extensible trigger registry rather than hardcoded branches.
4. **React shell + chrome.** Block rows, focus orchestration across rows,
   virtualization for long pages, all chrome composed from
   `apps/web/src/components/ui/kit/` with token-only CSS per the binding law.

**Undo sits across layers 2–3:** text-level undo within the debounce window
stays local to the editing surface; structural undo is op inversion — each
intent emits its inverse, and the journal replays inverses as new ops. Never
DOM snapshots.

### Ordering: anchors first, fractional later

Sibling order stays on the shipped anchor carriers (`beforeId`/`afterId` with
midpoint insertion) — deterministic, identical replay on every replica from
the single global log. The fractional-reorder/TreeCrdt program stays in the
designed-not-built register; if it is pursued, it is a wire change and takes
the full fixture-gate + GTK/Flutter/CLI lockstep path as its own owner-gated
slice — it is not a prerequisite for any layer above.

### The honest tradeoff

Building means owning the browser's worst surface: IME, selection edge cases,
paste normalization, mobile keyboards — costs a framework absorbs. Accepted
here because (a) the current code has already mapped most of that territory,
(b) the framework alternative does not remove caret work, it adds a
model-sync layer on top of it, and (c) the op-log authority constraint makes
the framework's core value proposition dead weight in this app.

### Slice order

1. **Extract the kernel (layers 1–2) from `BlockTextEditor.tsx`** — pure
   refactor, zero behavior change, behind the existing suite. No wire impact,
   no lockstep surface; the natural first slice.
2. **Gesture table + caret model on the kernel** — the keyboard contract as
   data, golden op-batch tests replayed through the real appliers.
3. **Trigger-registry capture gestures + IME/paste hardening** — the
   `@`/`#`/`+`/`/` gestures behind the registry, composition-suspend and
   paste-normalization fixes, verified with the `scripts/screenshots/` probe
   suite.
4. **Drag-and-drop reorder on anchors** — block handles, drop indicators,
   `object.move` with `beforeId`/`afterId`.
5. **(Owner-gated) fractional ordering** — wire change, protocol fixtures,
   TS applier, GTK/Flutter/CLI lockstep per the add-an-op recipe.
6. **Docs in the same pass as each slice** — `docs/features/outliner.md`, the
   relevant runbooks, and a `CHANGELOG.md` entry per shipped slice.

### Verification per slice

Scoped gate per task: typecheck changed packages, rebuild dists typecheck
reads, run the suites covering the change. Slice 1 is pure refactor — the
existing editor suite must stay green untouched; slices 2+ ride red-green on
the kernel's golden tests plus the probe suite for the visual layer. Full
gate (`pnpm install && pnpm typecheck && pnpm test`) before landing. Slices
1–4 carry no wire or token-shape change; if one emerges mid-slice, it stops
and takes the fixture-gate + lockstep path instead.

---

## 4. Filters and queries

A from-scratch design for the query subsystem, grounded in the model laws. The
repo already carries most of it: the versioned zod QueryAST v2 model
(`packages/protocol/src/query-ast.ts` — wire-adjacent because the content
grammar's `query` token embeds it), the SQLite compiler over the derived
projection (`packages/query/src/compiler.ts`), the text query DSL that parses
to the same AST (`packages/query/src/dsl.ts`), execution-time value
placeholders (`placeholders.ts`), and the UI chip model behind `/` filter mode
(`apps/web/src/features/search-filters/filterModel.ts`). Greenfield here means
**formalizing the filter/query stack as one AST with many frontends and
closing its three real gaps** — the parallel chip mini-model, the missing
visual builder, and the missing differential test net — not building a query
language from nothing.

### Core principle: one AST, many frontends and backends

- **The QueryAST is the only representation of a query.** Every surface —
  palette chips, the text DSL, the API/CLI, saved views, the content grammar's
  `query` token — is a translator to or from it. Nothing else builds SQL; the
  alternative (ad-hoc SQL builders scattered through the UI) is what v1 had,
  and it is unportable, untestable, and unserializable.
- **The UI never builds queries in the backend's terms.** The chip/facet model
  is a *presentation* model that lowers into AST conditions. The lowering must
  be explicit and total: every chip state round-trips to an AST and back, so a
  saved filter, a palette chip, and `class:Meeting prop:status=Pending` are
  three spellings of the same object.
- **Compile against the derived projection, through the same read model the UI
  uses.** Property conditions read effective values (authored ∪
  binding-derived defaults via `effective.ts`); class conditions are
  hierarchy-closure-aware (`class_hierarchy`); text hits the same FTS index
  search uses. A filter that disagrees with the property panel is a bug farm.
- **Two-phase validation, fail loud.** Phase one is syntactic (zod parse).
  Phase two is semantic and needs workspace state — `class:Name`,
  `prop:status`, `linked:Name` resolve by name — so resolvers are *injected*
  into the parser, keeping it pure and testable. Unknown fields, retired
  operators, ineligible property scopes: reject, never silently widen to
  "match everything."
- **Dynamic values are placeholders resolved at execution time, not at save
  time.** `taskDeadline:<today` in a saved view means *today when you open
  it*. A clock/context is injected — this is what makes saved queries durable.
- **Saved queries are nodes, not a side table.** Because the AST is
  wire-serializable and the `query` token embeds it in content, a saved view
  is just a node: it syncs, versions, undoes, and shares through machinery
  that already exists. A `saved_filters` table would be a second source of
  truth for something the graph already models — resist it.
- **The compiler is total over the AST and parameterized everywhere.** One arm
  per condition family, positional `?` placeholders, user values never
  concatenated. Aggregations compile to a `filtered` CTE so measures aggregate
  over exactly the filtered set. Constructs the AST cannot express (regex,
  style marks) are excluded from the model, not half-supported by the
  compiler.

### The honest tradeoffs

- **AST in the protocol package couples the wire to the query model.** It is
  deliberate — the content token needs it — but query-language evolution is a
  fixture-gated, GTK/Flutter/CLI lockstep change, never a web-local refactor.
  Accepted again greenfield: the alternative is saved queries that don't sync.
- **Set-based compilation over the projection** means complex filters are one
  big SQL statement — fine at personal-graph scale (10⁴–10⁶ nodes). If that
  is ever outgrown, the seam is the executor, not the AST.
- The compiler's **single-workspace assumption** (no workspace predicate) is a
  scoping choice, not a law. In a multi-tenant context the workspace filter
  becomes a compiler parameter, not a convention.

### The gaps to close

1. **Unify the chip model with the AST.** `filterModel.ts` is a parallel
   mini-model (daily/pages/blocks/classes/memberOf) that does not lower into
   AST conditions. Make the lowering explicit and total, with round-trip
   identity tests (chip state → AST → chip state), so every filter surface
   shares one semantics.
2. **A visual query builder that edits the AST directly.** The AST is already
   serializable and validated; a builder is a form over it, not a new model.
   It must round-trip with the DSL (string → AST → string identity modulo
   formatting) so power users and form users edit the same object.
3. **The differential test net.** Golden fixtures (AST → expected SQL +
   expected rows over a seeded store, one per compiler arm, plus adversarial
   cases: tombstoned nodes, default-vs-authored values, class descendants,
   empty groups) and a differential check that, for a sample of ASTs, the
   compiled SQL result set equals the store read API's answer for the
   equivalent call — the machine-enforced version of "the filter sees what the
   panel shows."

### Slice order

1. **Chip-model lowering spec + implementation** — the explicit, total
   chip⇄AST mapping with round-trip property tests. Pure web-side; no wire
   impact.
2. **Golden fixture corpus + differential check** — the compiler-arm fixtures
   and the compiled-SQL vs read-API differential harness. Test-only; hardens
   everything that follows.
3. **Visual query builder** — the form over the AST, DSL round-trip,
   integrated as a view surface (which then owns its URL and tab title per the
   new-view law) composing kit components with token-only CSS.
4. **(Owner-gated) workspace-scoping parameter** — only if multi-tenancy
   becomes real; a compiler-parameter change, not an AST change.
5. **Docs in the same pass as each slice** — `docs/features/` for the builder
   surface, `SCHEMA.md` if the AST model moves, and a `CHANGELOG.md` entry per
   shipped slice.

### Verification per slice

Scoped gate per task: typecheck changed packages, rebuild dists typecheck
reads, run the suites covering the change (the query package's
compiler/dsl/executor specs, the web filter-model specs). Full gate
(`pnpm install && pnpm typecheck && pnpm test`) before landing. Slices 1–3
carry no wire or token-shape change; any AST model change is a protocol change
and stops for the fixture-gate + GTK/Flutter/CLI lockstep path — query
semantics are shared law across every client, never a per-client deviation.

---

## 5. Share management

A from-scratch design for sharing, grounded in the model laws. The repo
already carries three working slices: public link tokens
(`apps/server/src/shares.ts` + `routes-shares.ts` — a token capability per
page, optional expiry, immediate revoke, and since Plan 08 a sealed artifact
with the key in the link's `#fragment`), per-node grants
(`routes-grants.ts` — trusted-circle read/edit over a root's descendant
closure, with a write-guard in the relay's ingest paths and an inbox), and
confidential shares (`routes-confidential.ts` — scrypt password-sealed
artifacts addressed by email, with an inbox). The web client mirrors all three
under `apps/web/src/features/sharing/`. Greenfield here means **collapsing
the three silos into one coordination primitive with per-kind enforcement**,
not inventing sharing from nothing — the crypto and trust models shipped and
ship correctly.

### Core principle: one primitive, three skins

- **Shares are coordination, never op-log state.** They expire and revoke;
  none of that belongs in the semantic graph every client converges on. They
  live in relay.db beside the account tables, exactly as today (`shares.ts`
  documents this law — carry the rationale verbatim into the unified module).
- **One coordination envelope:**

  ```
  share {
    id, workspaceId, rootId,          // coverage = root's descendant closure
    kind: "link" | "grant" | "sealed",
    subject: null | userId | email,   // null = anyone holding the capability
    capability: "read" | "edit",
    policy: { ... },                  // one JSON column, per-kind schema
    artifact: null | ciphertext,      // ciphertext only — never plaintext
    lifecycle: createdBy/At, revokedAt
  }
  ```

  One table, one lifecycle (mint / expire / revoke), one audit stream, one
  inbox endpoint (`GET /api/shares/inbox` aggregating grants + confidential
  rows instead of today's two), one hub list with kind badges. For `link`
  shares the token IS the row id — no separate id column.
- **Coverage is derived at read time, never stored.** A grant covers its
  root's whole descendant closure, computed as an ancestor walk over the
  derived store's parentage, so children created later are covered
  automatically. This is the best idea in `routes-grants.ts` — it becomes the
  uniform rule for every kind.
- **Sealed-only artifacts.** E2EE keying is unconditional (shipped 2026-11),
  so the server never sees plaintext: the client exports the subtree
  projection, seals it, and the server stores and serves ciphertext + the
  self-contained viewer (`share-viewer.ts`). The legacy plaintext branch in
  `GET /s/:token` (server-side `renderSharedNode` from the derived store)
  does not survive greenfield. One artifact format, one viewer, one CSP.
- **Per-kind policy schemas and per-kind enforcement stay separate.** The
  envelope and lifecycle unify; the trust models do not. Public links are an
  unguessable-token capability (24 random bytes, every failure the same 404,
  possession of the URL is the capability); grants are authorization between
  workspace members who already hold the workspace key — pure access control,
  no per-share crypto; confidential shares are a password-KDF seal for
  non-members. Forcing grant roles and scrypt params into one policy shape is
  the over-unification failure — the JSON column carries each kind's own
  schema, validated per kind.
- **Threat model stays as documented** in `docs/features/sharing.md` and the
  OpenAPI entries: no directory listing, revocation immediate, expiry
  server-side, the share view GET-only with privacy-sane cache + content
  headers, and the share routes owner/admin-gated
  (`requireShareAdmin`, default-workspace scoped).

### Enforcement decisions, stated as law

- **VIEW stays a client-side boundary.** A restricted member holds the
  workspace key, so filtering her sync stream at the relay would be a UX
  fence, not confidentiality — and it would complicate the one-log replay
  every replica shares. Greenfield keeps VIEW as client-side filtering over
  the full projection and says so plainly in the threat model rather than
  paying for filtered replication.
- **WRITE fails closed on malformed envelopes.** The edit-grant write-guard
  checks `affectedNodeIds ⊆ the writer's edit-grant closures` at both ingest
  paths, but today it leans on clients declaring the ids faithfully
  (documented: a sealed create's brand-new id is client-trusted). Greenfield
  makes `affectedNodeIds` mandatory and shape-validated at the envelope level
  so a malformed or absent declaration is rejected outright, never trusted.
- **Every mint, revoke, and artifact access lands in an audit table** from
  day one — the run-audit pattern the workflows slice already established.

### The honest tradeoff

Unifying three working, tested surfaces costs a migration; the strongest
argument for paying it is the audit trail and the single-inbox UX (today's
`SharesHub` aggregates three client-side sources against three route
families — greenfield makes that aggregation one server query). The strongest
argument against is that the three trust models genuinely resist a uniform
policy schema. The line this plan draws — unified envelope and lifecycle,
per-kind policy and enforcement — is where the payoff exceeds the churn; if
an implementing slice finds itself reshaping a kind's trust model to fit the
envelope, it stops and returns to the owner rather than forcing it.

### The gaps to close

1. **The unified coordination table** with backfill from `share_tokens`, the
   grants table, and the confidential-shares table (additive-column /
   copy-forward migrations, dry-run first, per the migration law).
2. **The unified API** — one `/api/shares` family with kind filters and the
   aggregated inbox; the existing three route families become thin aliases
   during transition.
3. **Client consolidation** — `shareApi.ts`, `SharesHub`, and the
   `SharePageModal` sections lower onto the unified API; the hub renders one
   list with kind badges instead of three parallel fetches.
4. **Retire the plaintext render path** — sealed artifacts become the only
   share mode; legacy plaintext rows are migrated to sealed (re-seal from the
   source node where live) or revoked with the owner told which died.
5. **The audit table** and its read surface.

### Slice order

1. **Unified table + backfill** — the envelope, the three-way backfill, the
   per-kind policy schemas.
2. **Unified API** — one route family + aggregated inbox; old routes as
   aliases; the client switched over; the old aliases still answer.
3. **Client consolidation** — one hub list, one modal over the three kinds,
   the per-kind sections unchanged in behavior.
4. **Sealed-only** — plaintext render retired, legacy rows re-sealed or
   revoked, viewer unified.
5. **Audit** — the table, the write hooks, the hub's audit read.
6. **Docs in the same pass as each slice** — `docs/features/sharing.md`, the
   OpenAPI entries, and a `CHANGELOG.md` entry per shipped slice.

### Verification per slice

Scoped gate per task: typecheck the server + web packages, run their suites
(share/grant/confidential route specs, the `features/sharing` web specs).
Full gate (`pnpm install && pnpm typecheck && pnpm test`) before landing.
**Share management is server + web only** — no op types, no wire shapes, no
fixtures: the fixture gate and the GTK/Flutter/CLI lockstep do not apply to
any slice here (the one caveat: the docs/features and OpenAPI threat-model
text is shared law and stays in sync). Live-share migration slices run
dry-run first and are reported to the owner, never recorded in the changelog
(the app-changes-only boundary).

---

## 6. Contacts management

A from-scratch design for contacts, grounded in the model laws. The repo
already carries the model foundation: the `agent` class with `person` and
`organization` subclasses seeded and enabled
(`packages/domain/src/seeds.ts:45-47,405-406`), `givenName`/`familyName`
bound to person (`seeds.ts:945-946`), the `birthday` family linking events to
persons via `birthdayPerson` (`seeds.ts:1003`), and the `external_ref`
coordination table — the shared external-identifier ↔ node mapping registered
as the piece "contacts importers will reuse" (the iCal slice). The changelog
records contacts management as planned with "no settled model"; this plan is
the settled model. Greenfield here means **enriching the person/organization
families with a contact property roster, adding a dedicated contacts surface,
and building vCard interop** — not a parallel contacts store. The seeded
`email` class is a *source* type (a cited email message), not a contact
channel: contact email is a text property; the docs must keep the two
meanings apart.

### Core principle: contacts are classed nodes, not a contacts database

- **A contact is an ordinary node of the `agent` family in the one object
  graph.** The op log stays the only authority; every read surface (the hub,
  pickers, search, backlinks) reads the derived projection. No contacts
  table, no contacts API, no second identity space — a contact syncs,
  converges, queries, exports, and undoes through machinery that already
  exists.
- **No new op types.** Every write rides `object.create` / `property.set` /
  `class.assign`. The model enrichment is a seed change (additive property
  specs + binding rows), which is a Law-10 lockstep slice, not a fixture-gate
  slice: the wire is untouched.
- **Person pages need almost nothing new.** Page chrome, the properties row,
  and linked references (meetings, birthdays, emails-as-sources) already
  render; the feature adds the channels and the hub, not a parallel person
  page.
- **Backlinks are the relationship surface for free.** "Meetings with this
  person", "sources by this author" are linked-references queries over the
  edge index — the contacts feature consumes them, it does not rebuild them.

### The property roster (the settled model)

New system properties in `SYSTEM_PROPERTY_SPECS`, following the existing
seed patterns (global-scope schemas, binding rows, `targetClassFilter` on
object-typed relations):

- `email` (text, multi), `phone` (text, multi), `address` (text, multi),
  `website` (text) — bound to **`agent`**, so organizations carry channels
  too (the binding-to-the-base-family precedent: `url` binds to `source`,
  not to each source type).
- `jobTitle` (text) — bound to `person`.
- `worksAt` (object, multi, `targetClassFilter: ["organization"]`) — bound
  to `person`; the `linkedAuthors` precedent for extends-aware target
  validation. The reverse direction (an organization's people) is a
  linked-references read, never a stored back-relation.
- **Channel qualifiers (work/personal) ride the property system's qualified
  values** — a select qualifier on `email`/`phone`, not `workEmail`/
  `homeEmail` property sprawl. This is the recommendation; if the qualifier
  machinery proves heavier than the value it adds at implementation time, the
  fallback is unqualified multi-value channels, never per-context property
  duplication.
- **Pinned + node-row preview rosters:** `email` and `phone` join the pinned
  tier and carry `showInNodeRows` (a contact's channels read in the row —
  the source family's authors/publicationDate precedent); everything else
  seeds unpinned and unpreviewed.

Live workspaces converge by a Path A migration script (append-only
`property.create` / `class.property.set` envelopes, dry-run first — no log
rewrite); the GTK/Flutter seed manifests and the CLI's pinned submodule are
checked and aligned in the same slice per Law 10, and the slice's changelog
records that the check ran.

### The contacts surface

A Contacts hub under `apps/web/src/features/contacts/`: an alphabetical list
of `agent`-family nodes with the previewed channels, search, and inline
quick-add (name → creates a `person` node with the givenName/familyName
split). It composes entirely from `apps/web/src/components/ui/kit/` with
token-only CSS, reuses the existing table/list view machinery rather than
bespoke rendering, and owns its URL (`/contacts`, deep-linkable,
pushState/popstate) and tab title from day one (the new-view law). At most
one addition to the person page itself: a contact-card header composed from
the existing cards/metadata machinery — and only if the properties row
proves insufficient in use.

The honest tradeoff, flagged for the owner: a dedicated hub vs. a well-seeded
"Contacts" collection view. The hub is recommended because quick-add and
channel-at-a-glance editing are the two things a generic collection view does
poorly — but it is the slice most worth the owner's call before code, and
the property-roster slice stands alone without it.

### Interop: vCard, then (designed) CardDAV

vCard 4.0 import rides the existing `features/import` surface with
`external_ref` for idempotent re-import — the calendar-ingest precedent:
deterministic node id over (workspace, source, vCard UID), re-import
LWW-updates instead of duplicating, vanished entries never delete. Export
goes through `packages/export`. CardDAV stays in the designed-not-built
register until a connection runtime exists — documented as designed, never
built against (Law 6).

### The gaps to close

1. **The contact channel property roster** — the seed specs, binding rows,
   pinned/preview flags, the Path A migration script, and the Law-10 client
   seed-manifest alignment.
2. **The Contacts hub surface** — route, list, search, quick-add, channel
   editing, composed from the kit.
3. **vCard import/export** — the importer on `external_ref`, the export
   projection, both idempotent and honest about what a vCard field maps to.

### Slice order

1. **Property roster + migration script** — the model slice, spec-first in
   `SCHEMA.md`'s seed documentation. Deliberately the smallest useful thing:
   contacts become manageable through the existing class/property UI before
   any dedicated surface exists.
2. **Contacts hub** (owner-gated on the hub-vs-collection-view call) —
   the feature surface with URL + title, quick-add, channel editing.
3. **vCard import** — the `external_ref`-backed importer.
4. **vCard export** — the `packages/export` projection.
5. **Docs in the same pass as each slice** — `docs/features/contacts.md`
   (keeping the contact-channel vs `email`-source-class meanings apart), a
   `docs/feature-status.md` label, the seed roster's `SCHEMA.md` note, and a
   `CHANGELOG.md` entry per shipped slice.

### Verification per slice

Scoped gate per task: typecheck changed packages, rebuild dists typecheck
reads, run the suites covering the change (the domain seed specs, the
migration script's dry-run/apply specs, the web feature specs). Full gate
(`pnpm install && pnpm typecheck && pnpm test`) before landing. No slice
carries a wire or token-shape change — the fixture gate does not apply — but
slice 1 is a **seed change and takes the Law-10 path**: the GTK/Flutter seed
manifests and the CLI's pinned submodule are checked in the same slice, the
alignment (or the recorded no-op) lands in the changelog entry, and the live
workspace converges by the migration script, never by hand. The migration
script runs dry-run first against the test workspace (Law 8), and any data
operation on a live workspace is reported to the owner, never recorded in
the changelog (the app-changes-only boundary).
