# 8. Sources management

[Portfolio](plan.md) · **Status:** SHIPPED (one follow-up parked) · **Priority:**
behavior-preserving extraction before new features

**Reconciliation 2026-12-23:** The source library now lives in
`packages/domain/src/sources/`; derived citekeys ship behind the
`citekeyAuthority` flag; and the reconcile/fill planner and the resolver
registry (`apps/server/src/resolver/`) ship across surfaces. Merge and
duplicate review ship on web and Flutter, but the shared pure merge planner
consumed by web and CLI (slice 5, "apply equals preview") was NOT extracted
— parked in `.agents/parked-decisions.md`.

## Goal and current-state evidence

Move source-library shared contracts into their owning packages, unify
reconciliation and provider adapters, and make citekey authority unambiguous.

Port corpus: `packages/domain/src/{seeds,source-class-bindings}.ts`,
`apps/web/src/features/sources/`, `apps/server/src/resolve-source.ts`,
`packages/export/src/csl.ts`, CLI bibliography imports, and
`scripts/import-zotero-rdf.mts`. Slice 0 records current behavior and provider
coverage; no v2 bibliographic model is intended.

## Preserved model laws

- Sources compose ordinary classes, properties, assets, and one feature toggle;
  no source op or private hub SQL.
- Scope controls eligibility; bindings control listing. Authorship remains
  dual-track: text authors are citation/export authority, linked authors are the
  curated relational view, and neither writes the other.
- Reconciliation defaults to Notees-wins/fills-empty. Merge composes ordinary
  convergent ops and keeps its previewable guard contract.
- Resolver providers remain a closed, privacy-documented egress registry with
  honest errors and caching.

## Citekey authority decision

An **unpinned citekey is computed on read** from current metadata, pattern,
and deterministic collision order. It may use a rebuildable derived-store or
memoization cache keyed by the complete derivation inputs, but never an
authored property value. A **pinned citekey is an authored override** using the
ordinary property value's reserved `pinned: true` metadata.

The old watcher must not continue rewriting unpinned semantic values after
cutover. Existing stored values are treated as legacy cache candidates, not
silently deleted: values equal to their derivation may be ignored by the new
read; values that differ are listed for an explicit pin-or-reset decision.
Until that migration completes, compatibility reads preserve the legacy value
and the UI labels its authority. This cutover rule replaces the contradictory
“derive-on-read but preserve drift rewrites” requirement.

## Shared parity contracts

Add language-independent golden vectors for pattern compilation, generation,
collision suffixing, dual-track reads, venue/year display, reconciliation, and
merge planning. Vectors include Unicode, punctuation, missing years/authors,
same-title collisions, stable node-id tie-breaks, case/whitespace normalization,
multi-value object identity, and pinned overrides. TypeScript package extraction
alone does not certify GTK/Flutter parity.

The shared reconcile planner lives in a package consumed by web and CLI. It
validates property type, eligibility, binding roster, single-value empty state,
and multi-value value-distinct normalization before emitting one previewable op
plan. Partial failures identify the failed item; they never produce a silent
partial success reported as complete.

## Non-goals

- No authorship-model reversal, Zotero live sync, PDF reader, in-editor citation
  program, provider expansion, or silent `import-zotero-rdf` default flip.

## Slices and acceptance gates

### 0. Golden behavior corpus

Capture current citekey, display, reconcile, resolver, and merge behavior. Mark
intentional changes separately from parity failures. Record the legacy citekey
migration inventory without changing live data.

### 1. Domain extraction and parity vectors

Web and CLI consume the same domain contracts with zero behavior change. All
golden vectors pass in TypeScript; SCHEMA records the replication algorithm and
tie-breaks for sibling clients.

### 2. Unified reconcile planner

Create and fetch-metadata remain behavior-preserving. Import callers lower onto
the same planner. Multi-value duplicates normalize deterministically; ineligible
or type-invalid fills are excluded with reasons. Any Zotero-RDF conflict-default
change is separately owner-approved and documented.

### 3. Derived citekeys and migration

- Metadata edits change an unpinned citekey on the next read without semantic
  writes.
- Cache invalidation covers every derivation input and collision-set change;
  wiping the cache yields identical output.
- Pinning preserves the override through metadata edits; unpinning recomputes.
- Conflicting legacy values appear in a pin-or-reset report and are never
  silently discarded. Rollback retains legacy rows until verification ends.

### 4. Resolver provider registry

Each provider has one adapter and golden normalized-record fixtures. Egress,
privacy, cache, timeout, and error behavior remain unchanged; adding a provider
is one adapter plus registration/tests.

### 5. Merge planner extraction

The pure planner emits a dry-run preview covering children, bindings,
properties, links, aliases, references, collections, and trash last. Web and
CLI consume the same plan and guard failures; apply equals preview or reports
the stale-state conflict.

## Verification and rollback

Run sources, domain, CLI import, export CSL, server resolver, migration, and
golden parity suites plus the full gate. No live import/reconcile test mutates a
personal workspace. Update source docs, normative shared contracts, migration
runbooks, and the changelog per slice.
