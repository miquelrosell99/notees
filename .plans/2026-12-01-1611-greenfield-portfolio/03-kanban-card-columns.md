# 3. Kanban / card columns

[Portfolio](plan.md) · **Status:** SHIPPED · **Priority:** next

**Reconciliation 2026-12-23:** All four slices shipped on web (ranked
`moveBoardCard` undo batches, the Board registry view mode, and column
chrome) and on Flutter (ranked boards, batched card moves, column chrome,
WIP limits).

## Goal and current-state evidence

Promote the existing cards board into a saved-view kanban surface with
cross-device persisted card order, deterministic conflicts, and one-undo drops.

Port corpus: `apps/web/src/features/collection/CardsBoard.tsx`, `grouping.ts`,
section-view CRUD, device-local `viewPrefs`, and the task compound-write undo
precedent. Current columns already derive from select options and drops write
property values; slice 0 revalidates that register.

## Model decisions

- A card's column is a select/multi-select property value. Column order derives
  from schema option order. Board collapse, width, cover layout, and WIP limits
  remain device-local prefs.
- A board stores a query, `groupBy`, and an `orderPropertyId`. Each board gets
  its own ordinary finite-number order schema by default, so the same node can
  hold different ranks in different boards. Deliberately sharing that schema
  means deliberately sharing order.
- Within a column the sort key is `(rank ASC, nodeId ASC)`. Missing ranks sort
  after ranked cards by `(createdAt, nodeId)`; invalid/non-finite values are
  rejected at write time and treated as missing by defensive reads.
- A drag writes column and rank in one undo-journal batch. Same-column drags
  write only rank; dropping on “None” clears column and rank. Multi-select
  membership keeps its merge-into-target semantics.
- One rank applies everywhere that card appears in that board, including a
  multi-select card appearing in several columns. There is no per-occurrence
  rank.
- Per-card LWW convergence is accepted. Concurrent moves of different cards may
  produce equal ranks; `nodeId` keeps them deterministic. A later reorder may
  rebalance but no merge is claimed.

## Rank allocation and rebalancing

Insertion uses the midpoint of immediate neighbors, or a documented initial
step at an end. If neighbors are equal, no finite midpoint exists, or floating
point cannot represent a distinct midpoint, the board computes a full-column
rebalance with evenly spaced ranks and writes it as one undo batch. Writers
re-read the current column before rebalance; a stale-column conflict retries
against the new snapshot rather than overwriting blindly. Rebalance preserves
previous relative order using the deterministic sort key.

The order schema is global-scope for eligibility, unpinned, unpreviewed, and
hidden by board chrome rather than presented as user bibliographic data. If the
schema is missing or the user lacks write access, drag is an honest no-op with
an explanation; viewing and fallback sorting still work.

## Non-goals

- No new order op, ordered-id list, CRDT, multi-writer merge, or fixture change.
- No per-device persisted order presented as synchronized order.
- No automatic WIP enforcement; limits warn, never block property writes.

## Slices and acceptance gates

### 0. Drop and ordering characterization

Cover option order, None, multi-select membership, missing schemas, undo, empty
columns, and the current session-only behavior. Record the saved-view migration
shape and rollback before adding `orderPropertyId`.

### 1. Persisted order and batch writes

- A drop produces the intended property batch and exactly one undo entry.
- Equal ranks, missing ranks, NaN/infinity rejection, negative ranks, and very
  large ranks remain deterministic.
- A precision-exhaustion fixture forces one balanced rewrite, preserves order,
  and leaves finite distinct ranks.
- Two devices with equal ranks converge to the same node order; concurrent moves
  of one card resolve by ordinary LWW without a duplicate semantic value.
- Two boards using different order schemas reorder the same card independently.

### 2. Registry board view

Reuse `groupsForSpec`, `NodeCard`, empty-column buckets, windowing, selection,
and export. The board owns its URL and tab title. Saved views without an order
schema retain stable fallback order and can opt into ranking explicitly.

### 3. Chrome

Column reorder writes schema option order; collapse, widths, covers, and WIP
limits remain local. Keyboard move-before/move-after, touch dragging, screen-
reader announcements, empty boards, read-only boards, and failed writes have
explicit acceptance probes. A WIP excess is visible but non-blocking.

## Verification and rollback

Run board, grouping, view-mode, property, undo, and migration tests plus real
browser drag/keyboard probes and the full repo gate. Removing a board's order
schema association restores fallback sorting without deleting card ranks;
schema/value deletion is a separate confirmed data operation. Update views
docs, the kanban write contract, and the changelog per slice.
