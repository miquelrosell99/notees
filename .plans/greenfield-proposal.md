# Greenfield proposal portfolio

## Revision 1 — 2026-12-01

The original monolith is split into ten decision-ready brownfield proposals.
This revision preserves the model laws and rejected alternatives, adds explicit
status, priorities, dependencies, non-goals, and acceptance gates, and resolves
the authority contradictions in link analytics, sharing coverage, citekeys, and
calendar export. New resolutions are **proposed defaults**, not retroactive
owner approvals. Existing owner-gated work remains gated.

## Purpose and status

These are from-scratch designs for bounded subsystems of the existing Notees
application, not greenfield applications and not authorization to implement all
ten programs. Each proposal is `PROPOSED` until its own slices are approved.
Current-state claims are a port corpus carried forward from the original
proposal; every implementation slice starts by revalidating the paths it will
change. Behavior introduced here is proposed until recorded in the normative
specification.

## Recommended order

| Priority | Proposal | Reason |
|---|---|---|
| First | [Broken references](2026-12-01-1611-greenfield-portfolio/01-node-linking.md), [Contacts](2026-12-01-1611-greenfield-portfolio/07-contacts-management.md), [Calendar one-way completion](2026-12-01-1611-greenfield-portfolio/09-calendar-management.md) | Small user-facing completions with limited architectural churn |
| Next | [Kanban](2026-12-01-1611-greenfield-portfolio/03-kanban-card-columns.md), [Tasks](2026-12-01-1611-greenfield-portfolio/10-task-management.md) | Useful feature completion after shared semantics are settled |
| Foundation | [Filters and queries](2026-12-01-1611-greenfield-portfolio/05-filters-queries.md) | Independent reference tests and AST contracts benefit later surfaces |
| Refactor when measured | [Sources](2026-12-01-1611-greenfield-portfolio/08-sources-management.md), [Block editor](2026-12-01-1611-greenfield-portfolio/04-block-editor.md) | Valuable consolidation, but behavior-preserving characterization must lead |
| Owner-gated | [Graph renderer](2026-12-01-1611-greenfield-portfolio/02-graph-view.md), [Share consolidation](2026-12-01-1611-greenfield-portfolio/06-share-management.md) | High migration or replacement cost; approve only against explicit triggers |

## Dependency register

| Dependency | Contract |
|---|---|
| Node linking → task capture | One candidate-recording and confirmation resolver; tasks must not invent a second rule |
| Node linking → contacts and sources | Linked-reference reads share broken-target and alias behavior |
| Kanban → collection views | Board ordering is a view concern composed from ordinary property values |
| Filters → contacts, sources, tasks | Hubs consume the same effective-value and hierarchy semantics |
| Sharing → calendar export | ICS URLs use the same capability-token, revocation, audit, and privacy discipline |
| Contacts ↔ calendar | `external_ref` owns import identity; valid-feed and disappearance semantics are shared |
| Editor → every structured capture surface | Capture gestures use the editor trigger registry rather than private parsers |

## Contract for every implementation slice

1. Revalidate current behavior and add characterization or golden tests before
   restructuring it. Record each claim as confirmed-from-code, user-calibrated,
   inferred, or unknown.
2. State the slice's user outcome, acceptance scenarios, non-goals, migration,
   rollback, and owner decisions before code. Land one independently useful
   slice at a time.
3. Preserve the operation log as the sole semantic authority. Device state and
   coordination state must be named as such; neither may be described as
   log-derived.
4. Run scoped checks while iterating. Before landing run `pnpm install`,
   `pnpm -r typecheck`, and `pnpm test`; rebuild package dists before
   typechecking dependents. Client-visible wire, seed, and replication changes
   take their prescribed fixture or Law-10 path.
5. Measure visual and interactive changes against a recorded baseline on named
   hardware and fixture data. Empty, loading, error, offline, keyboard, and
   reduced-motion states are acceptance surfaces, not polish.
6. Migrations run dry first against disposable fixtures and a test workspace.
   Define a reversible cutover, retain source data until verification, and
   report live data work to the owner rather than recording it in `CHANGELOG.md`.
7. Update user docs, normative specs, runbooks, and the changelog with each
   shipped application slice. Planning-only edits do not create app changelog
   entries or trigger deployment.

## Proposals

1. [Node linking](2026-12-01-1611-greenfield-portfolio/01-node-linking.md)
2. [Graph view](2026-12-01-1611-greenfield-portfolio/02-graph-view.md)
3. [Kanban / card columns](2026-12-01-1611-greenfield-portfolio/03-kanban-card-columns.md)
4. [Block editor](2026-12-01-1611-greenfield-portfolio/04-block-editor.md)
5. [Filters and queries](2026-12-01-1611-greenfield-portfolio/05-filters-queries.md)
6. [Share management](2026-12-01-1611-greenfield-portfolio/06-share-management.md)
7. [Contacts management](2026-12-01-1611-greenfield-portfolio/07-contacts-management.md)
8. [Sources management](2026-12-01-1611-greenfield-portfolio/08-sources-management.md)
9. [Calendar management and integration](2026-12-01-1611-greenfield-portfolio/09-calendar-management.md)
10. [Task management](2026-12-01-1611-greenfield-portfolio/10-task-management.md)
