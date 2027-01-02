# Notees Flutter UI evolution

## Context and outcome

Make the Flutter client feel coherent, fast, and pleasant for daily capture,
writing, task planning, and offline work while preserving its operation-log,
E2EE, Provider, and generated-identity architecture. The review evidence is
in `.audits/2027-01-02-flutter-ui-evolution/review.md`; the reusable Android
comparison corpus is in `flutter-app-development/references/android-ui-research.md`.

The result should have:

- one calm, consistent sync pill with useful web-parity details on tap;
- immediate local editing and clear pending/save/work states;
- fast search and large collections with bounded queries and rendering;
- efficient task capture, scheduling, completion, recurrence, and recovery;
- content-appropriate phone, tablet, and desktop layouts;
- accessible controls and honest loading, empty, offline, and error states.

## Assumptions

- The web client remains the interaction authority; Flutter adapts it to
  native phone/tablet patterns.
- The owner selected a **single visible sync pill**, replacing the thin-bar →
  promoted-pill sequence. This is registered in `.agents/design-overrides.md`.
- Visual identity stays Digital Paper with generated light/dark/OLED tokens,
  independent accents, Instrument Sans chrome, and Newsreader reading content.
- No protocol, envelope, fixture, or conflict-semantics change is needed for
  the UI/query work. UI pagination belongs at the run site, not in wire AST.
- Keep Provider and the existing sync engine. Extract code incrementally;
  do not rewrite screens or state management wholesale.
- Use disposable seeded workspaces. Never use the owner's live workspace for
  capture, fixtures, or performance data.

## Acceptance contract

1. A sync lasting beyond the anti-flash delay shows one pill at every stage;
   no separate progress bar appears. Tapping it opens a compact bottom sheet
   or large-screen dialog with the web hero's five states and useful detail.
2. Home, Tasks, Journal, Library, editor, Sources, and Contacts use the same
   refresh meaning: deduplicated push + pull, then local reload. Background
   refresh preserves visible content.
3. Task completion targets are at least 48 dp with checked semantics. Large
   lists render lazily, and quick add/detail make schedule, deadline,
   priority, recurrence, and parent context understandable.
4. Search does not read/filter the full workspace or run per-result property
   queries to display one page. No N+1 hydration remains.
5. No shared row throws a trailing-width assertion, no user-facing error
   displays a raw exception, and a failed load is distinguishable from an
   empty workspace.
6. Contacts, Sources, and editor use deliberate compact/tablet/desktop
   geometry. Reading columns stay comfortable and wide cards do not stretch
   into phone-shaped banners.
7. The primary flows pass Android TalkBack, system Back, keyboard/IME,
  1.3×/2× text, reduced-motion, light/dark/OLED, and profile-performance
  checks on a physical device or emulator.
8. `flutter analyze`, the focused suites, full `flutter test`, and the
   repaired visual walk pass before the corresponding slices land.

## Ordered implementation slices

### Slice A — Repair evidence and lock regressions down first

Fix the visual-audit harness before using it for acceptance:

- Find `Key('app-sidebar')` OR compact `NavigationBar` rather than requiring
  `NavigationRail`.
- Reset and assert route/overlay state before every step. Do not accept
  captures after a failed step, and do not let a stranded share sheet become
  a sync/Home capture.
- Replace ambiguous text selectors and stale labels with stable keys.
- Add the shared-row, task-target, and narrow/2×-text widget regressions that
  currently escape static analysis.
- Add a synthetic 10k-node/500-task profile fixture and record baseline
  query, startup, memory, and scroll metrics in profile/AOT mode.

Acceptance: the focused Home/editor and full primary-surface walks complete;
invalid surfaces cannot silently produce named captures. Baseline numbers
are stored in this audit folder, never as personal workspace data.

### Slice B — One sync pill and web-parity basic details

Files: `lib/shared/widgets/sync_status.dart`,
`lib/features/home/providers/sync_status_provider.dart`,
`lib/features/home/widgets/sync_badges.dart`,
`lib/features/home/screens/main_shell_screen.dart`, and their tests.

- Replace `SyncProgressBar` with one `SyncStatusPill`. Keep the 400 ms
  anti-flash delay; remove the promotion timer and two-tier state/tests.
- Use icon + concise phase text, with percentage or counts when useful.
  Long labels ellipsize visually but remain complete in semantics.
- Keep a 48 dp tap target, SafeArea placement, selected-accent tokens,
  reduced-motion behavior, and live-region announcement throttling.
- Tapping opens `SyncStatusSheet` on compact screens and a dialog on larger
  screens. Use the router navigator context above `MaterialApp.router`.
- Match the web hero copy and states: syncing, waiting, attention, degraded,
  up to date. Use "Everything on this device is on the server" plus live
  update state, not an unconditional backup guarantee.
- Show live pull counts/bytes, pending changes, projection health, deferred
  and quarantined counts, and Sync now/Retry. Preserve the slim offline and
  error banners without overlapping the pill.

Acceptance: no `LinearProgressIndicator` exists in the global sync host; all
visible in-flight states use the same pill. Tests cover fast/long sync,
phase transitions, accents, tap target, sheet/dialog, dismissal, and error
recovery. Captures show 320/390/768/1440, 2× text, and offline/pending states.

### Slice C — Tasks people can use at speed

Files: `features/tasks/`, `shared/widgets/skeletons.dart`, Home agenda/widgets,
and task/reminder services.

- Enlarge completion targets and add checked/button semantics for hub and
  Home rows. Preserve distinct multi-select semantics.
- Replace eager task cards with lazy slivers/builders and date-group headers.
  Bound initial and subsequent queries; retain row-local completion updates.
- Keep scheduled time and deadline distinct in quick add and details. Expose
  humanized dates, recurrence, priority, tags, and parent without turning the
  row into a dense form.
- Let the detail sheet reschedule/update priority directly through the same
  repository/services as the full editor; avoid requiring editor navigation
  for routine changes.
- Keep recurring occurrence scope, local reminders, swipe actions, Undo,
  batch actions, and failure recovery aligned. Surface failed toggles as
  pending/attention instead of silently reverting work.
- Reserve the FAB inset, share the horizontal edge-fade primitive, and honor
  reduced motion for completion animation.

Acceptance: 500-task create/filter/complete/scroll flows remain lazy; routine
scheduling works in two taps from quick add; all recurring and undo suites
stay green; TalkBack announces task title, due state, and completion action.

### Slice D — Query, refresh, and error coherence

Files: `domain/query/`, `data/repositories/node_cache_repository.dart`,
`data/repositories/node_repository.dart`, `features/search/`, Home, Library,
Sources, Contacts, and editor reload paths.

- Add count + deterministic LIMIT/OFFSET at the query run site. Keep sorting
  stable and validate filter/AST behavior against existing fixtures.
- Replace Dart-side whole-workspace filtering with the SQL/AST path. Remove
  the superseded unbounded method in the same cutover.
- Batch available/effective property hydration for the visible result page.
  Do not issue two repository calls per search result.
- Introduce one workspace-refresh coordinator that deduplicates `syncCycle`
  and reloads the active query. Subscribe visible surfaces to
  `StoreChangeBus` with debounce and generation guards; cancel on dispose.
- Preserve content during background refresh. Use route-shaped skeletons
  only for initial/replaced content, never as a full-screen sync lock.
- Centralize error presentation. Keep raw exceptions in logs, map them to
  actionable text, and distinguish empty/no-results/offline/partial/failure.

Acceptance: one result page performs bounded SQL and constant-batch metadata
work; no per-result property loop remains. Pull-to-refresh has the same
semantics on every hub. Tests cover offline, concurrent refresh, stale
workspace generation, and failed-versus-empty states. Profile comparisons
use the same fixture and device before/after.

### Slice E — Responsive visuals and shared components

Files: `shared/widgets/`, `shared/views/`, Contacts, Sources, Library, Home,
editor, Tasks, and routing/layout helpers.

- Introduce bounded-action row and sheet primitives; migrate `NodeListView`
  and contact channels first, eliminating the 20 trailing-width assertions.
- Give each surface an explicit geometry: 760–960 dp reading column for the
  editor, adaptive multi-column cards for Contacts, top-aligned lazy data
  table for Sources, full-bleed graph only where appropriate.
- Replace `WideConstrained`'s one-rule desktop expansion with a named
  surface-layout policy; retain compact behavior and deep links.
- Remove the Today card's duplicate date, reserve FAB-safe content insets,
  and reuse one continuation cue for Favorites, Sources, Tasks, and similar
  horizontal strips.
- Consolidate drag handles, async status/empty/error content, sheet chrome,
  and bounded trailing actions in the app-owned shared component layer.
- Split `NodeEditorScreen`, `TasksScreen`, and query hydration by their
  existing tabs/operations after behavior tests pin them. Do not alter the
  CRDT/editor model during visual extraction.

Acceptance: no layout assertion or horizontal text clipping in the capture
matrix; desktop reading stays within the chosen column; shared components
have semantics and long-content tests. Feature code uses the shared rows and
sheets rather than new one-off variants.

### Slice F — Rich sync activity from existing local data

Build on Slice B after the basic pill is stable.

- Add Queue and Quarantine tabs using `RelayOutboxRepository`, including
  active depth, pending/in-flight/failed state, retry timing, error class,
  operation/node context, and Retry where supported.
- Add Conflicts only when backed by a shipped Flutter conflict-history
  contract. Do not fabricate web parity from remote-quarantine counts.
- Include restore-point status, server sequence, remote set-aside/deferred
  counts, and the existing local rebuild/resync action.
- Refresh activity while the surface is open with a light timer plus store
  notifications; cancel the timer on close and keep routine background sync
  independent of the modal.
- Integrate pending asset uploads with the activity model instead of hiding
  them behind a separate conceptual queue.

Acceptance: users can answer "what is pending, what failed, and what happens
next?" without reading logs. Empty/loading/error/quarantine states and retry
behavior have repository-backed tests; closing the detail surface leaves no
polling work behind.

### Slice G — Native and performance acceptance

- Run `flutter pub get`, both required pub-cache patches,
  `flutter analyze`, and full `flutter test` sequentially for landing.
- Exercise profile Android on a physical device or emulator: cold/warm
  startup, search on 10k nodes, 500-task scrolling, editor typing, sync
  restore, offline/reconnect, and modal open/close.
- Verify TalkBack, predictive Back, IME, orientation/split-screen, 1.3×/2×
  text, reduced motion, light/dark/OLED, accents, and long content.
- Compare against Slice A baselines and ratify concrete budgets from the
  reference device. Investigate UI-isolate stalls over one frame budget;
  do not infer Android performance from debug Linux timings.
- Capture final before/after screens and update Flutter docs, component
  inventory, and `clients/flutter/CHANGELOG.md` for each shipped slice.

## Delivery order and rollback

Ship A → B → C → D → E independently; F can follow B in parallel with D/E
when its data contracts are ready; G is the final acceptance gate for every
slice. Each slice gets its own focused tests, docs, changelog, and commit.
Rollback is per-slice through normal Git history; the operation log and
canonical snapshots are never rewritten for UI changes.
