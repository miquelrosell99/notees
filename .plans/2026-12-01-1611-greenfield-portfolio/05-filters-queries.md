# 5. Filters and queries

[Portfolio](plan.md) · **Status:** SHIPPED (slices 0–1); residue
tracked by the saved-query-nodes plan · **Priority:**
foundation; independent test oracle first

**Reconciliation 2026-12-23:** The independent differential oracle ships in
`packages/query/test/differential/` (with two lockstep divergence fixes),
and chip lowering ships behind lossless round-trip gates
(`apps/web/test/chip-query.test.ts`). The builder surface exists
(`apps/web/src/features/collection/FilterBlockBuilder.tsx`); saved-query
migration is tracked by the in-flight
`.plans/2026-12-02-1159-saved-query-nodes/` plan.

## Goal and current-state evidence

Make QueryAST the sole query semantics across chips, DSL, saved views, API/CLI,
and embedded query tokens, with a lossless visual editor for its supported
subset and an independent correctness net.

Port corpus: `packages/protocol/src/query-ast.ts`,
`packages/query/src/{compiler,dsl,placeholders}.ts`, and
`apps/web/src/features/search-filters/filterModel.ts`. The original proposal
records QueryAST v2, SQL compilation, and a parallel chip model; slice 0
validates expressiveness and tenant boundaries.

## Model decisions

- QueryAST is the only executable representation. UI chips are a presentation
  model lowered into AST; no surface builds private SQL.
- Chip → AST → chip round trips are total for the declared chip subset. The
  visual builder likewise supports an explicitly versioned AST subset.
  **Valid AST outside that subset is never discarded:** the builder opens a
  read-only structured view or canonical DSL editor and explains why form
  editing is unavailable.
- DSL serialization is canonical. String → AST → string preserves the AST,
  modulo formatting and commutative/canonical ordering rules; it does not
  promise to preserve the user's original spacing or condition order.
- Semantic validation uses injected workspace resolvers and fails closed on
  unknown classes, properties, operators, and ineligible scopes.
- Execution-time placeholders receive an explicit clock, timezone, and actor
  context. Saved queries are nodes; any migration from existing saved-view
  state must be additive and reversible.
- The compiler is total and parameterized. NULL, multi-value, empty-group,
  tombstone, effective-default, and class-descendant semantics are normative,
  not accidental SQL behavior.
- Slice 0 must confirm the single-workspace assumption against actual storage
  and API isolation. If any executor can span workspaces, workspace scoping is
  a mandatory parameter before further work, not an optional future feature.

## Independent differential oracle

The differential harness compares compiled SQL with a **small independent
in-memory evaluator** over the same fixture graph. It must not call the query
compiler, production read API, effective-value SQL, or shared predicate helpers
under test. Fixture expectations are also hand-reviewed so a common
misinterpretation cannot certify itself. The production read API is a third
comparison where useful, never the sole oracle.

## Non-goals

- No regex/style-mark half-support, ad-hoc UI SQL, or parallel saved-filter
  table.
- No AST change for chip unification. Any AST/token change stops for normative
  spec, fixture, and client-lockstep review.

## Slices and acceptance gates

### 0. Corpus and independent evaluator

Create one seeded fixture per compiler arm plus adversarial cases: NULL versus
empty string, missing versus bound-empty values, authored versus derived
defaults, multi-value OR-set visibility, descendants, tombstones, empty AND/OR
groups, invalid identifiers, injection strings, DST boundaries, and dynamic
`today` with an injected clock. SQL and independent evaluator return identical
ordered id sets with deterministic tie-breaking.

### 1. Chip lowering

Every supported chip state round trips losslessly. Unsupported AST cannot be
represented as a superficially valid but weaker chip set. Property tests cover
generation of both chip states and ASTs; semantic failures never widen to
“match everything.”

### 2. Visual builder

- Form edits produce the same AST as equivalent DSL; canonical DSL round trips.
- Opening unsupported AST preserves every condition on save or requires explicit
  cancellation without writes.
- Keyboard-only building, validation errors, empty groups, long labels, mobile
  layout, and screen-reader condition announcements have acceptance probes.
- The view owns its URL/tab title and uses kit components and token-only CSS.

### 3. Saved-query migration

Backfill without deleting old records, compare reads, then switch consumers.
Rollback restores old reads while retaining newly authored nodes. Placeholder
results are evaluated at open time in the declared workspace timezone.

## Verification and rollback

Run query compiler/DSL/executor, property-based round trips, independent
differential corpus, web filter tests, and the full gate. Fuzz malformed ASTs
and injection-like values; all user values remain SQL parameters. Any protocol
change takes the fixture/lockstep path. Update feature docs, `SCHEMA.md` when
shared semantics move, and the changelog per slice.
