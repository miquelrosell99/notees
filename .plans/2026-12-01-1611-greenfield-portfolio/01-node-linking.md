# 1. Node linking

[Portfolio](plan.md) · **Status:** SHIPPED (slices 1–2); typed-link
premise retired · **Priority:** broken references first

**Reconciliation 2026-12-23:** Broken mentions render their raw id (trashed
targets clickable, deleted muted) and restore heals backlinks; analytics are
device-local (`apps/web/src/core/link-visits.ts`, store v38). The
`typed_link` token was retired repo-wide for `link`/`verb` marks with a
first-class RGA mark CRDT, and Flutter ships unlinked-mention promotion. No
resolver work is scheduled; any future targeting UX builds on the link-mark
surface.

## Goal and current-state evidence

Make mentions, typed links, properties, and tags readable through one derived
edge projection, with honest broken-reference behavior and explicitly scoped
navigation analytics.

The port corpus is `packages/store/src/edges.ts`, the `node_link` assertion
projection, and `packages/protocol/SCHEMA.md` sections “Content grammar,”
“Typed-link mark grammar,” and “Broken references.” The original proposal
confirms mention `targetNodeId`/`customLabel`, typed-link `candidateSpans`, and
per-source edge rebuilding; slice 0 revalidates these against code.

## Model decisions

- Links are content or surviving property/tag state, never a second authored
  links table. Content and property writes are the only semantic write path;
  no link-specific op type is introduced.
- A mention stores `targetNodeId` plus optional `customLabel`. The target's
  current display name is the default label; **`customLabel` is the deliberate
  exception to rename propagation**. A missing target renders its raw id with a
  broken affordance rather than disappearing.
- `typed_link` remains a mark on prose. Capture records ordered candidates
  without scoring or filtering. Resolution consumes those candidates only after
  the owner lifts the existing deferral in `SCHEMA.md`.
- `class_link` asserts membership and stays out of the reference edge index.
  `embed_ref` transcludes the live subtree with a renderer cycle guard.
- Edge rows are a deterministic multiset rebuilt per source. Broken targets
  survive, and restoring a target heals its backlinks without a source edit.
- `resolved_target_id` is a derived cache. Alias create/update/delete must
  invalidate and rebuild **all sources whose terminal target may change**, not
  merely the alias node or the next edited source. Readers never walk chains.
- Analytics are **device-local navigation state**, not derived semantic state:
  the optional mention `linkId` keys a local overlay containing click count,
  last navigation, and an append-only `link_visit` event history. Replaying the
  op log is not expected to reconstruct visits. Synced or server-side analytics
  are out of scope and would require a separate owner decision and threat model.

## Non-goals

- No authored graph-edge table, link-text snapshot, or class-membership edges.
- No automatic typed-link targeting before owner approval.
- No cross-device visit history, per-user tracking, or server analytics.

## Slices and acceptance gates

### 0. Characterization and contract

Reconfirm edge extraction, alias collapse, PB1 deletion behavior, and current
`linkId` support with fixtures. Amend `SCHEMA.md` so analytics authority is no
longer described as derived. Reconcile the candidate-span terminology before
any resolution spec.

### 1. Broken references and restore healing

- Given a mention whose target is trashed or permanently deleted, when the
  source renders, then the raw id and broken state remain visible.
- Given surviving incoming edges, when the target is restored or recreated by
  the supported restore path, then backlinks and labels heal without editing
  the source.
- Given an alias retarget, when projection finishes, then every affected edge
  has the new terminal target and no stale backlink remains.
- Replay and op-delivery-order tests produce byte-identical edge rows.

### 2. Device-local analytics

- Clicking a `linkId`-bearing mention updates only the local overlay; anonymous
  mentions remain anonymous.
- Wiping and replaying semantic state does not invent visits; clearing local
  data does not alter links or backlinks.
- Retention, deletion, storage location, and empty states are documented. No
  visit payload contains titles, prose, IPs, or workspace content.
- If the token shape changes, the fixture and client-lockstep gate is blocking.

### 3. Owner-gated typed-link resolution

Specify scoring, ambiguity, no-candidate, deleted-candidate, and confirmation
behavior before implementation. Confirmation lowers to an ordinary content or
property write. The recorded candidate list remains unchanged until the user
confirms; no silent auto-targeting is allowed.

## Verification and rollback

Run edge/applier/domain suites and the convergence corpus where shared grammar
changes. Test source deletion, target deletion/restore, duplicate occurrences,
alias chains, retargets, and identical replay. Local analytics migrations must
be additive and removable without touching semantic state. Update
`docs/features/links.md`, `SCHEMA.md`, and the changelog with shipped slices.
