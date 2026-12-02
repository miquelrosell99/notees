# Saved queries as op-log nodes — spec proposal

**Status:** PROPOSED (owner approved the DIRECTION 2026-12-02; this spec is
the owed first step — no consumer changes until it is accepted)
**Origin:** filters/queries proposal (05) slice 3, stop-lined on two owner
decisions; the direction decision reversed the prefs-store ruling.

## Goal

A saved query's DEFINITION becomes semantic op-log state — an ordinary node
— so it syncs, backlinks, exports, and survives server loss like any other
user data. Placement (which section shows which saved query) stays view
state. The legacy coordination rows retire behind a verification window.

## Current-state evidence (revalidate at slice 0)

- Saved section views are server COORDINATION rows: `node_view (id,
  node_id, section_key, name, sequence, query_ast, created_at, updated_at)`
  in `relay.db` (`apps/server/src/auth.ts:296`), served by the section-view
  routes, cached device-locally by `apps/web/src/features/collection/
  sectionViews.ts`. The op log never sees them: they don't sync to offline
  CLI/GTK/Flutter, don't export, and die with the server database.
- The canonical DSL serializer (`packages/query/src/serialize.ts`, landed
  2026-12-02) gives a total, fail-loud AST ⇄ text mapping for the declared
  subset; out-of-subset ASTs are preserved verbatim by the builder-support
  contract.
- Placeholders (`{today}` …) already evaluate at open time in every
  consumer (pinned by the differential corpus); the workspace-timezone
  question is CLOSED (owner, 2026-12-02: viewer's device zone stands).

## Model decisions

1. **One system class `saved_query`** (seeded, Law-10 lockstep): a saved
   query is an ordinary node classed `saved_query`; its TITLE is the saved
   name (title-is-content unchanged).
2. **The definition rides a property, not content**: a seeded single text
   property `queryDsl` scoped `[saved_query]`, holding the CANONICAL DSL
   (the serializer's fixed point). AST is derived by parse — never stored
   twice. An AST outside the DSL subset is stored as the canonical JSON
   form in the same property behind a documented `json:` prefix arm
   (lossless, honest, never a weakened rewrite). Rationale: a property is
   queryable, versionable, and keeps content free for a human description.
3. **Placement stays coordination state**: which (nodeId, sectionKey,
   sequence) shows which saved query remains view state — the `node_view`
   row keeps those columns but its `query_ast`/`name` are REPLACED by a
   `saved_query_node_id` reference after migration. Device-local view prefs
   are untouched. (The definition/placement split is the whole design: the
   definition is data, the placement is chrome.)
4. **Parentless, Page role by default**: saved-query nodes are standalone
   (no parent) and live in the Pages surfaces like any page; a user may
   organize them under a page like anything else. No special hub is owed in
   v1 (the existing saved-view pickers are the surface).
5. **No new op types**: object.create + property.set + class.assign carry
   everything. The seed addition is the only lockstep surface.
6. **Placeholders stay open-time**: consumers parse the DSL and compile at
   run time with the injected clock/zone — unchanged semantics, now sourced
   from the node instead of the coordination row.

## Non-goals

- No query sharing/publishing, no per-user ACLs on saved queries, no
  version history surface (the log already carries it), no DSL editor tier
  in v1, no migration of DEVICE-LOCAL view prefs into the log.

## Slices and acceptance gates

### 0. Spec + golden vectors (this document, then fixtures)

Normative SCHEMA.md section ("Saved queries"); golden vectors: DSL ⇄
stored-property round trips including the `json:` arm, placeholder-bearing
queries, and names colliding with existing pages. Gate: vectors reviewed
against the serializer's canonical fixed point.

### 1. Seed + domain (lockstep check)

`saved_query` class + `queryDsl` property in the seed manifest; GTK/Flutter
manifest check per Law 10 (align or record); web `ensureSavedQueryFamily`
self-heal. Gate: seed-parity fixture regenerated; clients converge through
the log.

### 2. Migration (Path A, additive, reversible)

`scripts/migrate-saved-query-nodes.mts`, dry-run default: per `node_view`
row, plan one `object.create` (classed, titled) + one `property.set`
(queryDsl) and record the new node id; apply writes the ops AND updates the
coordination row's `saved_query_node_id` in the same pass; re-run is
idempotent (rows already carrying a node id plan nothing); legacy
`query_ast`/`name` columns are RETAINED (rollback = keep reading them).
Keyed workspaces: content-class rules apply — the migration runs through a
keyed client (the migrate-contact-properties precedent). Gate: rehearsal on
disposable fixtures; idempotency; rollback read-compare.

### 3. Web consumer cutover

Saved-view pickers/section chrome read the definition from the node
(freshness rides ordinary notifications) with fallback to legacy columns
while any row lacks a node id; saving a NEW view authors a node +
attachment. Gate: saved-view suites re-pointed; a view authored on device A
appears on device B via sync (MemoryRelay test); offline CLI can read saved
queries (`notees query run <name>` resolves the node — stretch, may defer).

### 4. Retirement gate (separate slice, reversible)

Legacy columns retire only after: migration applied everywhere, all clients
on node reads, a verification window with zero fallback reads. Never in the
same release as the cutover.

## Verification and rollback

Scoped suites per slice + the full gate at each landing; the migration
rehearsal harness; changelog + docs (`queries.md`, feature-status,
migrations runbook) per slice. Rollback at every stage: legacy columns and
routes stay live until slice 4; deleting created saved-query nodes is
ordinary trash, never required for rollback.
