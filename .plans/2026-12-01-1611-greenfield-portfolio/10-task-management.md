# 10. Task management

[Portfolio](plan.md) · **Status:** SHIPPED (contract); GTK slice
obsolete; capture preview and iOS parked · **Priority:** next;
iOS remains owner-gated

**Reconciliation 2026-12-23:** The normative task contract and golden
vectors shipped. The GTK hub slice is obsolete — the GTK client was retired
from the tree. Task capture ships explicit project/page selection through
the generic pickers (the proposal's sanctioned fallback while the shared
resolver stays owner-deferred); a dedicated capture confirmation preview was
NOT built — parked in `.agents/parked-decisions.md`. The iOS lane is parked
there too.

## Goal and current-state evidence

Record the shipped task contract, complete the GTK hub, and reuse the shared
capture-target resolver without introducing a task-specific subsystem.

Port corpus: task seeds and effective reads, the web Tasks hub and Review view,
checkbox/Closed-stamp undo batch, shared date helpers, recurrence, reminders,
and the Flutter lane. Slice 0 checks GTK parity and current status-edit paths.

## Preserved model laws

- A task is an ordinary node carrying `task`; reads use the derived projection
  and writes use existing object/class/property ops.
- Closed means Done ∪ Cancelled. Pending is a class-derived default, not an
  automatically authored value. Scheduled and Deadline keep their distinct
  display/reminder/postpone semantics.
- Project relations and parent placement remain independent. Hub sections are
  queries using generic grouping/sorting.
- Reminders are device-local. Recurrence is compute-on-read with metadata
  exceptions.
- Every close/reopen path calls one shared command that writes status and the
  Closed stamp in one undo batch. The checkbox is the preferred affordance;
  direct Status selection remains supported and uses the same command. No path
  writes a second closed flag or skips the stamp.

## Shared capture dependency

Task capture uses the node-linking proposal's candidate recording and explicit
confirmation contract. It records the candidate project/page and resolves at
confirmation time; it does not implement a separate scoring rule. If the shared
resolver is still owner-deferred, task capture ships only unambiguous explicit
target selection and leaves inferred targeting disabled.

## Non-goals

- No task op/table, stored closed/default/reviewed flags, Deadline bulk rewrite,
  catch-up notification storm, private capture parser, or inferred targeting
  before shared-resolver approval.
- No iOS lane without an explicit owner decision and its own proposal.

## Slices and acceptance gates

### 1. Normative contract record

Specify close/reopen batching, direct Status edits, derived defaults, closed-set
filtering, the two date rules, recurrence exceptions, project/placement
semantics, and device-local reminders in `SCHEMA.md` and task docs. Add shared
golden vectors before client work; this planning/spec slice makes no runtime
change.

### 2. GTK Tasks hub

- Overdue, Today, Upcoming, Unscheduled, Projects, and Review return the same
  fixture-node sets as the web reference for the injected clock/timezone.
- Scheduled-only, Deadline-only, both-dates, all-day, recurring, closed,
  cancelled, and unscheduled tasks follow the shared display/reminder vectors.
- Checkbox and direct Status edits produce identical status/Closed-stamp batches
  and one undo entry. Postpone changes Scheduled only; recurring tasks follow
  the specified no-postpone/no-Review behavior.
- Empty, loading, offline, failed-write, keyboard, screen-reader, and large-list
  states pass the GTK client's own acceptance tooling.

### 3. Capture target selection and shared resolution

Explicit project/page selection creates ordinary ops against the chosen target
with a confirmation preview. Ambiguous candidates require user choice; zero or
stale candidates fall back honestly to the default destination. No inference
ships until the linking resolver is approved, and then both surfaces consume
its implementation and tests.

### 4. Owner-gated iOS

Revisit only after explicit approval, with platform reminder, quick-add, widget,
and lock-screen acceptance criteria in a dedicated proposal.

## Verification and rollback

Run domain/date/recurrence, web task, shared golden, and GTK suites plus the
GTK toolchain gate and root full gate for workspace-affecting changes. No wire
or seed change is expected; discovering one stops for fixture/Law-10 review.
UI slices roll back without data migration. Update task docs, normative
contracts, client changelogs, and the app changelog per shipped slice.
