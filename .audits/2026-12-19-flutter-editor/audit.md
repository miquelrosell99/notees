# Flutter node editor audit

Date: 2026-12-19. Scope: the Flutter node editor, its save/structure path, and
its shared recording/asset entry points in `clients/flutter`.

## Method

- Read the editor, block renderer, selection helpers, save service, sync write
  path, and existing regression suites.
- Drove the real Linux app with populated content through
  `integration_test/visual_audit_test.dart` in a disposable local workspace.
- Captured the compositor at 390, 768, and 1440 logical pixels, with selection,
  focus, light theme, and 200% text states in `captures/after/`.
- Read the derived SQLite projection directly after immediate Back navigation;
  this distinguished a missing write from a stale render.
- Ran `flutter analyze` and focused editor/recording suites. The full Flutter
  gate is recorded below after completion.

## Findings and resolutions

- **W1 — Same-parent drag order was not persisted.** The editor sent moves only
  when the parent changed and passed an unused numeric index for creates.
  `lib/domain/services/editor_save_service.dart:15` now diffs structure and
  authors existing `beforeId` / `afterId` anchors; the sync intent carries both.
- **W2 — Every autosave rewrote every block.** The two-second whole-document
  write could generate large outbox batches and overwrite concurrent edits.
  `lib/domain/services/editor_save_service.dart:135` now emits only content and
  structural changes; unchanged order takes a linear fast path.
- **W3 — Pending edits could be lost on immediate Back.** The pop guard depended
  on a rebuild that might not occur between typing and Back. A derived-store
  readback reproduced the missing edit.
  `lib/features/editor/screens/node_editor_screen.dart:1799` now intercepts Back,
  completes the local save, and permits one pop after a confirming frame.
- **W4 — Nested duplication relocated blocks to the page root.** The copied
  parent was left null. `lib/features/editor/selection_utils.dart` now preserves
  parent and descendant links and resets only identity.
- **W5 — Toolbar commands were misleading.** Audio returned without acting;
  image, template, and property aliases opened an ordinary node picker.
  `lib/features/editor/screens/node_editor_screen.dart:1498` inserts positioned
  assets through the offline-capable queue, audio uses the shared recorder, and
  the two misleading aliases are no longer presented as commands.
- **W6 — Formatting caret/selection behavior was broken.** Collapsed formatting
  placed the caret after the markers, invalid selections could throw, and bullet
  repeated its prefix. `lib/features/editor/editor_text_actions.dart:8` and
  `:65` implement safe toggles with regression tests.
- **N1 — Phone chrome competed with content.** The zero-count alias chip and
  large journal title crowded the header, while most toolbar actions lived
  off-screen. The header now wraps without the empty chip and the toolbar keeps
  eight primary actions with the full sheet behind More.
- **N2 — Block targets and names were inaccessible.** Ghost, collapse, task, and
  property controls now have 48dp targets and meaningful semantics
  (`block_tree_editor.dart:1433`, `:1481`, `:1559`).
- **N3 — Secondary property reads delayed the first editor paint.** Bullet
  metadata now loads behind the text and independent page reads start together.
- **W7 — Default FAB Hero tags broke route transitions.** Shell, task, and audio
  FABs could share a tag with another route instance. They now opt out through
  `HeroMode`, and the strict editor walk checks clean exits.
- **W8 — Unfocused block text became unreadable after theme changes.**
  `AstRichText` inherited a stale ambient color. Its default now follows the
  active `colorScheme.onSurface`, with a light-to-dark regression pin and
  settled light/200% captures.

## Retracted

- **Blank editor captures.** The app bar alone did not prove an empty tree.
  In-tree rich-text probes and settled captures show the populated body.
- **Persistent clipped journal title.** The first phone capture raced the window
  resize. The resize-then-settle captures show the intended wrapping.

## Verified good

- Analyzer: clean.
- Focused suites: 53 tests covering operation diffs and anchors, content grammar,
  formatting, block rendering, nested duplication, phone toolbar geometry,
  accessibility targets, query sections, and recording.
- Live selection and focused-toolbar captures at 390px; tablet capture at 768px.
- Immediate-Back and drag-reopen assertions run in strict editor-only mode; the
  final result is recorded in the completion note below.

## Scope not covered

- Physical Android/iOS devices, TalkBack/VoiceOver, camera/gallery and microphone
  plugins on device, RTL locales, and release-mode performance profiling.
- A real relay/account walk; behavioral writes stayed in the disposable local
  workspace.
- The broader app outside the editor and the shared transition controls fixed
  here.

## Completion

The strict editor-only live walk passed every step, including derived-store
proof of immediate-Back text and drag order after reopen, with no Hero scheduler
exception. The final `flutter analyze` was clean and full `flutter test` passed
1,555 tests. Settled phone, tablet, desktop, light, selection, reorder, and 200%
captures are in `captures/after/`; the earlier baseline is in `captures/before/`.
