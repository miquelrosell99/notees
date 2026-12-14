# Sync queue list — informative-row redesign

Date: 2026-12-10 · Status: PROPOSAL (awaiting owner review) · Scope: `apps/web` display-only

## Problem

The Sync modal's Queue tab renders one row per outbox/log entry:
**node title** · `verb · age · N attempts` · state chip. When a burst of ops
touches the same node, every row reads identically — the screenshot that
motivated this proposal shows 19 rows, all "Task / set class property · just
now · N attempts / Pushing…". Three distinct failures:

1. **Ambiguity** — the distinguishing information exists in the envelope
   payload but is never surfaced: *which* property, *which* class, *what*
   value, *where* a node moved. The verb ("set class property") names the op
   family, not the change.
2. **No aggregation** — an op storm renders as N visually identical rows; the
   only place the count appears is the tab badge. In the screenshot the rows
   also carry descending attempt counts (19, 18, 17…), i.e. a retry storm,
   and nothing in the UI says so.
3. **Failure blindness** — "19 attempts" is muted meta text beside a green
   "Pushing…" chip. A row that has failed 19 times looks like a row that is
   working. `lastError` only renders per-row and only for failed rows.

## What we already have (feasibility)

- `client.syncQueue()` builds every item from the **full envelope**
  (`apps/web/src/core/workspace-client/client-sync.ts:389`) — the payload is
  in hand at build time; only the derived `SyncQueueItem` shape discards it.
- `undoVerbFor` + `UndoCaptureSource` (`apps/web/src/core/undo-journal.ts:978`)
  already resolve node/class/property names from the read layer — the same
  resolvers can produce a per-op detail string. `SyncQueueItem` is a
  web-only display shape: **no wire change, no fixture gate, no GTK/Flutter/
  CLI lockstep** (client-visible *behavior* is unchanged; this is chrome).
- Kit primitives to compose from: `Badge` (count/state), `Icon` (chevron,
  direction), `Tooltip`, `ListRow`; token-only CSS per `ui-primitives.md`.

## Proposal

### 1. Per-op detail line (the core fix)

New pure helper `queueDetailFor(envelope, capture)` — a sibling of
`undoVerbFor` in a new `apps/web/src/core/queue-detail.ts` (keeps
undo-journal focused), reusing `UndoCaptureSource`. `SyncQueueItem` gains
`detail: string | null`, rendered as the meta line's lead segment. Target
strings:

| opType | detail example |
|---|---|
| `property.set` | `Status → "Done"` (schema name + flattened value) |
| `property.unset` | `cleared Status` |
| `property.empty` | `emptied Attachments` |
| `property.assign` / `unassign` | `assigned Deadline` / `unassigned Deadline` |
| `class.assign` / `unassign` | `+ Person` / `− Person` (class description) |
| `class.property.set` | `pinned "Location" on «Meeting»` — the screenshot's exact case |
| `class.property.unset` | `unbound "URL" from «Source»` |
| `object.move` | `→ «Inbox»` (destination parent title) |
| `object.create` | `under «Page»` |
| `object.delete` | `moved to trash` |
| unknown / resolvers null | no detail — today's render |

Values flatten to text (property value → scalar or target node title; reuse
the domain flatten helpers, never raw JSON in chrome). Detail is **derived
read**, computed at queue-build time like the verb — never stored.

### 2. Aggregation — collapse identical active rows

Active rows (outbox: pending / in_flight / failed / quarantined) with
identical `(nodeId, opType, detail, state)` collapse into one row with a
count `Badge` ("× 14") and an expand chevron (`aria-expanded`); expanding
lists the individual rows with their own age/attempts/state chips. The tab
badge keeps counting **items**, not groups. The done feed stays one row per
entry — history should not be summarized away. In the screenshot this turns
19 indistinguishable rows into one: *Task · set class property — pinned
"Location" on «Reunión» · × 19 · Pushing…*.

### 3. Failure surfacing

- **Attempts warning**: `attempts >= 3` renders the attempts segment in the
  warning variant with a Tooltip ("The server hasn't accepted this op after
  N tries — it retries automatically; Resync rebuilds if it stays stuck").
  No more green chip beside a 19-attempts counter.
- **Shared error panel**: active rows are grouped by `lastError`; if ≥2 rows
  share one, one panel atop the list names the error + row count (instead of
  N identical per-row error lines). One-off errors stay per-row.
- **Quarantined rows**: state chip already warns; add the quarantine reason
  (the engine's `lastError`) in the shared panel when applicable.

### 4. Structure & interaction polish

- **Section headers** inside the Queue tab: "Waiting to send" (active,
  existing count badge semantics) / "Recent activity" (done feed). Today the
  two interleave with only a chip difference.
- **Row click → node**: clicking a row (or an "open node" hover affordance
  when `nodeId !== null`) closes the modal and navigates to the node. Needs
  one navigate callback prop threaded from the App layer; rows without a
  node id don't offer it.
- Expanded group rows (and failed rows) get a "Copy op id" ghost action —
  support-diagnosis affordance, zero new concepts.

### Non-goals

- No server, wire, protocol, or fixture changes; no client lockstep.
- No per-op "retry now" / drop / quarantine controls — the engine owns the
  retry state machine; the proposal only *reports* it better. (A later slice
  can expose manual requeue if the engine grows the seam.)
- No changes to the Conflicts tab.

## Open decisions (owner)

1. **Collapse threshold** — collapse at ≥2 identical rows (max compression)
   or ≥3 (keep pairs visible)? Leaning ≥2: identical pairs are exactly the
   noise case.
2. **Row-click behavior** — navigate on whole-row click vs. a dedicated
   hover affordance. Leaning whole-row click (modal closes, node selected;
   the list is a diagnostic surface, accidental navigation is cheap).
3. **Detail for `object.update`** — the verb mapping already covers
   icon/color/archive/promote; multi-field updates fall back to "update".
   Optionally enumerate touched fields (`changed icon, color`) — leaning no
   (rare, low value).

## Visual law notes

Token-only CSS, hairline-separated rows kept (no boxes), `Badge` for counts,
warning variant from the fixed semantic tokens, hover = state-layer overlay
only, `focus-visible` ring on interactive rows, counts announced via
`aria-label` (visible "× 14" plus full "14 identical ops" label). No new
tokens; no px constants beyond hairlines/tap floors.

## Verification plan

- **Unit**: `queue-detail` suite — one pin per op type over a fake capture
  source (property/class/move/create cases + resolver-miss fallback).
- **Component**: grouping collapse/expand (count badge counts items,
  `aria-expanded` round-trip), attempts-warning threshold, shared-error panel
  (2+ shared errors → one panel; one-off stays per-row), section headers.
- **Gates**: web suite green, `tsc` clean, css-token gate CLEAN.
- **Visual QA** (design-system skill contract): extend `scripts/screenshots/`
  with a sync-queue probe stubbing `client.syncQueue()` into the dense state
  (many identical rows + a failing cluster) and capture at 1440/768/390,
  dark + light; attach to the slice report.

## Effort

One slice, roughly a day: helper + shape (~2h), modal restructure + CSS
(~3h), tests + probe + changelog/docs pass (~2h). Docs: the Sync modal is
user-facing — a short paragraph in the sync runbook/user docs where the
modal is described.
