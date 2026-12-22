- **feat(web,server): custom views as stored tabs — every collection-backed
  section hosts custom views.** A page's backlinks, its unlinked mentions,
  and a class's classed nodes each gain a tab bar — **Default** first
  (permanent, never closable, never replaced — it renders exactly the
  factory behavior) plus custom tabs in sequence order, with a **+** that
  opens the FilterBuilderModal and persists the composed filter **verbatim**
  as the view's stored query. **Storage (the prefs channel, the
  favorites/recents ruling):** a new `section_view` table in `relay.db` —
  id, user_id, node_id, section_key (`linked-references` |
  `unlinked-mentions` | `classed-nodes`), name, sequence (dense tab order),
  query_ast (JSON, validated against the QueryAST v1 zod schema at the
  route), view_mode (nullable display pin), timestamps; `UNIQUE (user_id,
  node_id, section_key, name)`; **no `is_default`, no default rows** — the
  default view is derived-not-stored, so emptying the table restores
  factory behavior and "Reset to default" is just "delete every row of the
  section". Five REST endpoints under
  `/api/me/nodes/:nodeId/sections/:sectionKey/views` (list/create/rename/
  reorder/delete), `requireUser` auth like `/api/me/prefs` (per-user API
  keys ride as their owner; the operator key is not a user → 401), unique
  violations → 409, foreign rows → 404 (per-user scoping never leaks),
  OpenAPI-documented (the coverage gate). **Web:** the `useSectionViews`
  hook + module store (the nodePrefs precedent — one shared copy per
  section, device-local cache for offline reads; writes are optimistic with
  revert-on-failure, so offline the tabs are read-only — per-row writes
  cannot replay honestly the way full-list prefs can); `NodeCollection`
  gains the hosted-views chrome via an opt-in `hostedViews` prop
  (`SectionViewTabs`: the kit Tabs bar, the active custom tab's
  rename/reorder/delete manage row, the always-available Reset to default,
  the FilterBuilderModal "+" flow — in this host the modal's Run also
  persists, with an auto label); client plumbing on both `WorkspaceClient`
  and the `WorkerClient` RPC. **Resolution (the composition rule):** the
  section's base query produces the row set, then the stored AST refines it
  — base-column predicates (`class` hierarchy-aware, `isClass`,
  `presentAsMain`, the created window with `{today}` resolution, `content`
  contains over the flattened title text, the cover/banner/aliasedNode
  wire-field predicates) evaluate directly on the materialized rows; joined
  metadata (`property`, `content` fts, `linkedTo`) falls back to one
  `runQueryAst` membership probe per leaf intersected with the base set (the
  FilterBuilderModal's representable subset never produces these — the
  common tab evaluates wholly on the rows); the stored scope and aggregation
  are ignored (the base set IS the scope; a tab refines rows and the AST
  round-trips verbatim); sort applies with the compiler's semantics (name
  NULLs-last, id tiebreak); groups refine alongside items so grouped
  backlinks stay consistent. A custom tab's `view_mode`, when set and
  registered, overrides the container's mode. The three sections wire the
  prop: `SystemSections` (both reference tabs) and `ClassedNodesSection`.
  **Verification:** the full root gate green — server 218/218 (the new
  section-views suite pins the table, the five endpoints, the unique key,
  per-user scoping, the validation taxonomy), web 1351/1351 including the 25
  new section-views tests (resolution both paths, the store, the chrome:
  default permanent + custom additive + reset, the "+" flow persisting the
  AST verbatim, refinement on top of the base set, empty-table = factory
  behavior); `pnpm -r build` + `pnpm typecheck` clean.
