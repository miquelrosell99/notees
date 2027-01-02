# Notees Flutter UI and code review

Date: 2027-01-02. Revision: `f2b7cd7f8` on `main`.

## Scope and method

Reviewed `clients/flutter` with the Notees, Flutter, interface-design,
accessibility, offline-sync, performance, and live UI-audit guidance. Compared
52 current Google Play listing images across 13 apps: AppFlowy, Wonderous,
Immich, Ente Photos, LocalSend, Google Keep, Notion, Obsidian, Joplin,
Todoist, Evernote, OneNote, and Standard Notes. The reusable results and
source links live in `flutter-app-development/references/android-ui-research.md`.

Evidence:

- Read the shell, Home, Tasks, editor, Library, Sources, Contacts, search,
  sync providers/widgets, repositories, and query engine.
- Ran the real app with a disposable seeded workspace on Xvfb at 390, 768,
  and 1440 logical pixels. Captures are in `captures/`; a focused Home/editor
  walk supplemented the full walk.
- `flutter analyze`: clean.
- Focused sync, task, Home, and theme suites: 62 tests passed, including 18
  accent/mode parity combinations.
- The full compositor walk failed. Its log contains 20 shared trailing-width
  assertions plus stale-harness failures; those are separated below rather
  than counted as 91 product defects.
- The separate `screenshots_test.dart` flow reached Home, Tasks, Journal,
  Library, and editor in the widget tree, but external timed captures remained
  on the initial server screen. Tasks are therefore assessed from code, not
  from a verified current task capture.

No physical Android device or emulator was attached. Absolute mobile
performance, TalkBack, predictive Back, IME behavior, and native touch feel
remain unverified. All timings below are code-level risks until profile/AOT
measurement.

## Headline

Notees already has a strong local-first engine, thoughtful status models,
broad native feature coverage, and a distinctive warm Digital Paper identity.
The next gain comes from consistency: one sync pill, one refresh contract,
safe shared rows, honest errors, lazy/query-bounded collections, and layouts
that adapt to width rather than merely expanding. The largest performance
risks are full-workspace reads and per-result property hydration; the largest
visual risks are eager desktop expansion and inconsistent overflow behavior.

## Warnings

### W1 — Shared node rows and contact-channel rows throw layout assertions

Evidence: `clients/flutter/lib/shared/views/node_list_view.dart:155-179`,
`clients/flutter/lib/features/contacts/screens/contacts_screen.dart:278-316`,
and 20 occurrences of `Trailing widget consumes the entire tile width` in the
full-walk log. The shared row places an `IconButton` plus chevron in a
`ListTile.trailing`; contact channels place two `IconButton`s there. The
current `material_ui` trailing constraint is 70 dp at these call sites.

Fix shape: create one shared row composition with explicit leading, expanded
title/metadata, and bounded trailing actions. Use it in both places. Add
narrow, 2× text, and long-title widget tests that assert no exception.

### W2 — Pull-to-refresh does not have one meaning

Evidence: Home runs `sync.syncCycle()` before reloading at
`clients/flutter/lib/features/home/screens/home_screen.dart:236-248`. Tasks
(`tasks_screen.dart:1062-1063`), Library (`library_screen.dart:250-252`),
Sources (`sources_screen.dart:627-629`), Contacts
(`contacts_screen.dart:454-455`), and the editor
(`node_editor_screen.dart:2866-2869`) reload local data without that cycle.
Only Home subscribes to `StoreChangeBus`; Tasks and Library do not.

Fix shape: one workspace-refresh coordinator deduplicates push + pull, then
reloads the active query. Keep existing content during background refresh,
use generation guards for workspace switches, and subscribe active surfaces
to the derived-store change signal with feature-appropriate debouncing.

### W3 — Search and task queries scale with the whole workspace

Evidence: `clients/flutter/lib/features/search/screens/search_screen.dart:334-389`
runs the full AST query before slicing a page; `:257-315` then performs
available/effective property reads per result. `QueryRunner.run` has no page
boundary (`lib/domain/query/query_runner.dart:37-52`). More broadly,
`NodeCacheRepository.searchWithFilters` reads every active node payload and
filters/sorts in Dart before applying the page limit
(`lib/data/repositories/node_cache_repository.dart:4480-4506`). Home uses
that path for Today tasks.

Fix shape: add run-site count + deterministic LIMIT/OFFSET, execute filters
in SQL, hydrate visible-page properties in batches, and remove the old
unbounded implementation in the same cutover. Preserve query ordering and
filter semantics with fixtures. Measure 10k-node profile fixtures before and
after; do not claim a mobile speedup from code shape alone.

### W4 — Large task lists eagerly build every row

Evidence: task segments can return 500 nodes
(`clients/flutter/lib/features/tasks/screens/tasks_screen.dart:149-183`), and
`_buildTaskCard` places all of them in a `Column`
(`tasks_screen.dart:1210-1233`) inside `ListView(children: ...)`.

Fix shape: use slivers/builders for rows and date groups, query only visible
pages, and retain local completion animation only on affected rows. Add a
500-task scroll/profile scenario with worst-case metadata.

### W5 — Completion controls miss the Android touch and semantics contract

Evidence: `TaskRow` uses a 44 × 44 dp target and no checked/button semantics
(`clients/flutter/lib/features/tasks/widgets/task_row.dart:149-176`). Home's
Today completion row also uses a plain `InkWell` and icon without exposing
checked state (`home_screen.dart:545-579`). These controls complete work, so
their state and action must be unambiguous to TalkBack.

Fix shape: minimum 48 × 48 dp hit area, `Semantics(button: true,
checked: ...)`, action-oriented labels, and non-color completion cues. Keep
selection-mode semantics separate from completion-mode semantics.

### W6 — Failures can look like empty data or expose internal exceptions

Evidence: Home's `_guard` converts failed sections into empty lists
(`clients/flutter/lib/features/home/screens/home_screen.dart:118-166`), which
can present an unreachable store as a quiet empty agenda. Tasks stores and
renders `e.toString()` (`tasks_screen.dart:117-146`, `:1153-1176`). Across
`lib/features`, the raw-error patterns occur 175 times in 55 files. The sync
and editor paths already have `humanizeSyncError`, but most surfaces do not
use it.

Fix shape: one presentation policy maps exceptions to short actionable text
while retaining raw details in logs. Distinguish first-use empty, no results,
offline cached content, partial failure, and total failure. Preserve existing
content on refresh failure and provide Retry.

### W7 — Sync has two visible shapes and an incomplete detail surface

Evidence: `SyncProgressBar` shows a thin linear bar before promoting to a
pill after five seconds (`clients/flutter/lib/shared/widgets/sync_status.dart:48-137`;
`sync_status_provider.dart:23-40`, `:232-260`). The owner selected a single
pill at every visible stage. Tapping already opens `SyncStatusSheet`, but the
sheet carries only hero/progress/pending/health/actions. The web modal adds
queue activity, quarantine, conflicts, server sequence, restore-point status,
and resync (`apps/web/src/features/modals/SyncDetailsModal.tsx:572-918`).

Fix shape: one delay-gated pill with icon + short label/percentage, no shape
handoff. Open a bottom sheet on compact screens and dialog on large screens.
Bring the hero and activity up to web parity in slices, using Flutter's
existing outbox data and a disposed-while-closed refresh timer. Keep healthy
idle quiet and preserve offline/error treatment.

### W8 — The visual-audit harness is stale and contaminates later captures

Evidence: the walk waits for `NavigationBar`/`NavigationRail`, while the wide
shell now uses `Key('app-sidebar')` (`main_shell_screen.dart:297-308`). Thirteen
steps timed out on this finder. Earlier share-sheet failures left a modal in
the tree, so files named `22-sync-progress-bar`, `23-sync-sheet`,
`30-home-wide`, and `31-settings-wide` depict the share sheet instead of
their named surfaces. The focused editor walk also failed on a stale `Add
property` selector after producing editor/undo captures.

Fix shape: find stable keys/semantics, isolate every step with a verified
route/overlay reset, and assert the expected surface in the tree before each
capture. Treat a failed step's later images as invalid evidence.

## Notes and polish

### N1 — Desktop expansion hurts reading and collection hierarchy

`WideConstrained` removes its maximum at 1200 dp
(`clients/flutter/lib/shared/widgets/wide_constrained.dart:27-36`). Contacts
therefore stretches two phone cards across the desktop
(`captures/04a3-contacts-desktop.png`). The focused editor's active text row
spans almost the full 1440 dp window (`captures/02-presence-wide.png`).
Choose per-surface geometry: 760–960 dp reading columns, multi-column card
grids, full-width data tables only when comparison needs them, and optional
supporting rails.

### N2 — Sources needs adaptive table and filter treatment

The compact Sources filter strip clips into the next chip without a
continuation cue (`captures/04c1-sources.png`). The desktop table begins far
down the viewport and leaves a large empty upper region
(`captures/04c3-sources-desktop.png`); the implementation eagerly builds all
rows (`sources_screen.dart:803-921`). Align content to the top, use lazy
rows/pagination, and share a single horizontal-overflow treatment.

### N3 — Home has avoidable duplication and occlusion

The Today card shows the full date and a second formatted date above its
preview (`home_screen.dart:454-494`; `captures/01-home.png`). Remove the
duplicate label. Home's list has only 20 dp bottom padding
(`home_screen.dart:312-321`), and the capture FAB covers the last row's
trailing area in `captures/01-home.png`; reserve the FAB inset. Apply the
existing Tasks edge-fade approach (`tasks_screen.dart:1090-1150`) to the
favorites strip.

### N4 — Shared primitives can absorb repeated UI decisions

Tasks reimplements `_buildSheetHandle` despite `BottomSheetDragHandle`
(`tasks_screen.dart:960-1025`), and sheet/row/error compositions vary across
features. Extract small app-owned primitives for sheets, bounded-action
rows, async status/empty/error content, and horizontal overflow. Keep domain
logic in feature services.

### N5 — Large screens need bounded extraction, not an architecture rewrite

`NodeEditorScreen` has 4,577 lines, `TasksScreen` 1,380,
`NodeCacheRepository` 7,025, and `SyncV2Service` 3,463. Split editor tabs,
task operations, and query hydration behind the current Provider/service
boundaries after pinning behavior. Retain the operation log, Provider, and
sync architecture.

### N6 — Sync copy should be precise

`SyncStatusProvider.supportingLine` says "Everything is backed up on the
server" (`sync_status_provider.dart:222`), and the Settings tile shortens it
further (`features/home/widgets/sync_badges.dart:82-87`). The web's "Everything
on this device is on the server · live updates on/off" is both more precise
and more informative. Use the web wording model and keep sync distinct from
backup guarantees.

## Verified good

- Sync pull status has one service-side owner, monotonic per-run progress,
  anti-flash delay, pending/projection health separation, throttled visual
  and live-region updates, and a tappable detail sheet. Focused tests pin
  these contracts and tap-to-open behavior.
- Offline and failure chrome is non-blocking; raw background failures favor
  badges over disruptive dialogs.
- Editor save state exposes Unsaved/Saving/Saved with live semantics; undo,
  history, presence, and dirty-exit protection are present.
- The app has useful route-shaped skeletons, reduced-motion primitives,
  adaptive compact/wide navigation, recurring-task behavior, and shared task
  completion logic.
- Theme generation keeps neutral surfaces independent from accent across
  light, dark, and OLED. No raw `Color(0x…)` literals were found in feature
  code.
- `flutter analyze` and all 62 focused tests pass.

## Retracted suspicions

- The initial "first-sync hang" was the stale harness finder, not an app
  freeze; a full-window capture showed the real shell and the walk continued
  after resizing to compact.
- The sync-named screenshots are contaminated by a stranded share sheet and
  are not evidence for the sync sheet or wide Home/Settings.
- Repeated windows in `30-home-wide.png` are a compositor/capture artifact,
  not multiple app windows.

## Provisional native quality rubric

Scores are desktop-harness baselines, capped by the lack of physical Android
and profile measurements; they are not release certification.

| Flow | Accessibility | Performance | Appearance | Platform | Adaptivity | Total /20 |
|---|---:|---:|---:|---:|---:|---:|
| Home | 2 | 2 | 4 | 3 | 3 | 14 |
| Tasks | 2 | 2 | 4 | 3 | 3 | 14 |
| Sync | 3 | 3 | 3 | 4 | 3 | 16 |
| Editor | 3 | 2 | 4 | 4 | 2 | 15 |
| Contacts / Sources | 2 | 2 | 3 | 3 | 2 | 12 |

Target: every primary flow reaches 18+ after the planned changes, with Android
TalkBack/Back/IME checks and profile evidence replacing these provisional
scores.

## Scope not covered

No owner workspace or production relay was read. No APK was built or
installed. No native accessibility service, biometric flow, home-screen
widget, microphone/foreground service, share intent, background Workmanager
job, or physical-device lifecycle was exercised. Uncaptured flows blocked by
the stale harness are not declared visually clean.
