# Flutter ↔ web UI, UX, and feature-parity audit

Date: 2026-12-19. Stack: current Flutter client at `e96cf3cc8` plus the parity
branch, compared with current web source and its shipped feature documentation.

## Scope and method

- Enumerated Flutter routes, feature folders, native Android integrations, web
  routes, and the shipped web contracts for pages, outliner, properties, views,
  queries, tasks, sources, contacts, sharing, import/export, and settings.
- Drove one real populated local workspace on the Linux compositor at 390, 768,
  and 1440 logical pixels. Exercised the editor, selection, formatting, joins,
  paste, class overflow, query preview, light theme, and 200% text. Captured
  Home, Tasks, task creation, Journal/calendar, Library/classes, Cards, Graph,
  Trash/Archive, quick capture, Settings, sync states, and wide routes.
- Read native share/widget code and added focused channel, crypto, API, and
  widget regressions. Android debug builds validate Kotlin/native compilation.
- Web authority: `apps/web/src/ui/app/routing.ts`, `docs/feature-status.md`, and
  the feature documents under `docs/features/`. Designed-only web features are
  excluded from the shipped-parity target.

The parity target is behavioral coverage with native phone/tablet presentation,
not identical desktop geometry. A native sheet can satisfy a desktop modal; a
missing capability cannot.

## Headline

The Flutter app is a substantial local-first client, not a thin capture shell.
All five Warning findings now have implemented fixes with regressions. Broad
behavioral parity covers editing, metadata, collaboration, collection and hub
surfaces, security, and import/export. The remaining gaps are hourly calendar
creation/drag interactions, broader workspace/Logseq imports, and advanced
property editors. Android 15 emulator evidence covers native overlay capture,
all four home-screen widgets, two-way sharing, and TalkBack; physical-hardware
and iOS checks remain separate.

## Findings

- **W1 — Public sharing used retired plaintext endpoints.** The old repository
  called `/nodes/:id/shares` and returned server-created links, incompatible
  with current client-sealed, digest-only sharing
  (`clients/flutter/lib/data/repositories/share_repository.dart`; web reference
  `apps/web/src/features/sharing/shareApi.ts:207`).
  **Fix shape:** render locally, seal with the versioned AES-GCM envelope, mint
  through `/api/shares`, show the full fragment URL only at mint time, and manage
  rows through `/api/sharing/shares`. **Status: fixed in this branch.**
- **W2 — Incoming shares could open blank, disappear before login, or lose
  images.** Native returned `{}` for no pending share, the listener dropped
  unauthenticated payloads, and only one image survived
  (`clients/flutter/android/app/src/main/kotlin/com/notees/notees/MainActivity.kt`,
  `clients/flutter/lib/app.dart`, `clients/flutter/lib/native/intent_receiver.dart`).
  **Fix shape:** ignore empty payloads, retain custody until authenticated,
  serialize sheet presentation, and carry every image through SEND_MULTIPLE and
  the save paths. **Status: fixed and shipped in `bbe7ce03f`.**
- **W3 — Auxiliary Library lists still collapse to a phone-width strip on wide
  windows.** `captures/before/30-home-wide.png` shows Classes using roughly the
  left quarter of a 1440px window. `_NodeListScreen` is pushed with a raw
  `MaterialPageRoute`, bypassing the GoRouter `WideConstrained` wrapper
  (`clients/flutter/lib/features/library/screens/library_screen.dart:197`,
  `:524`). **Fix shape:** constrain/center these routes through the shared wide
  wrapper, with a master/detail treatment when a selection is open.
  **Status: fixed in this branch with a raw-route regression.**
- **W4 — “Floating bubble” is in-app only.** `BubbleService` is a stub and the
  UI copy promises a future overlay (`clients/flutter/lib/native/bubble_service.dart:5`;
  `clients/flutter/lib/features/settings/screens/settings_screen.dart:640`).
  Users asking for capture over other apps do not receive it.
  **Fix shape:** Android overlay permission + draggable foreground bubble,
  explicit opt-in and honest non-Android fallback. **Status: fixed and verified
  on an Android 15 emulator, including exact text saved into Inbox.**
- **W5 — The shell Capture FAB obscures tab-specific create actions.** Tasks
  and Library each own a primary-create FAB while the shell presents Capture at
  the same destination. The real after-walk's task tap hit the wrong action and
  opened Quick note (`clients/flutter/lib/features/home/screens/main_shell_screen.dart`).
  **Fix shape:** show global Capture only on Home and Journal; Tasks owns Create
  task and Library owns New page. **Status: fixed in this branch with a shell
  regression and a fresh compositor walk.**

- **N1 — Home favorites clip without a strong continuation cue.** The third
  favorite is cut at the phone edge in `captures/before/01-home.png`. The strip
  scrolls, but the clipped text is the only hint.
  **Fix shape:** bounded chips and a trailing overflow/fade affordance.
- **N2 — Quick-capture type strip clips its final label.** “Photo” is truncated
  in `captures/before/04-task-create-sheet.png`; scrolling works but the end is
  not signposted. **Fix shape:** compact labels or the same overflow cue.
- **N3 — Full-bleed Settings becomes excessively wide at desktop sizes.**
  `captures/before/31-settings-wide.png` stretches controls across 1440px.
  **Fix shape:** centered readable measure with a section rail on wide screens.
- **N4 — Native verification now has real Android evidence.** Android 15
  emulator run 51691462802 verifies overlay permission and capture, all four
  launcher-bound widgets, text and multi-image intake, the drawn outbound Android
  chooser, active TalkBack, 1.3× text, dark mode, and system Back. Physical
  biometric hardware, VoiceOver, OEM variations, gestures, haptics, and
  release-mode performance remain uncovered.

## Retracted / invalid baseline evidence

- Cards, Graph, Trash, and several sync captures showed the Classes route. A
  missed task-FAB tap left the walk in a stale route. Those images do not prove
  broken Cards/Graph/Trash surfaces and are excluded as app findings. The
  harness now asserts **New task**, dismisses sheets explicitly, and cleans up
  pushed routes before continuing.
- The tablet frame with a large blank shelve area and the first resized frames
  are capture races unless an in-tree probe confirms the layout. They are not
  filed as defects from pixels alone.
- Older gap-analysis claims (no cards/graph/native tables/shares/templates) are
  stale. Current code proves those surfaces exist; the matrix below assesses
  depth rather than repeating the old MVP register.

## Web ↔ Flutter feature matrix

| Area | Web shipped contract | Flutter verified state | Gap |
|---|---|---|---|
| Shell | Routed hubs + history + sidebar | Native bottom bar/rail + deep links | Different idiom, core present |
| Favorites/recents | Cross-device prefs | Native lists + local recents | Cross-device depth needs review |
| Open-node stack | Right rail cards | Persistent bottom shelve | Shipped |
| Editor saves | Local-first op log | Diffed structural/content saves | Shipped |
| Text structure | Split/join/indent/paste | Native equivalents | Shipped |
| Undo/redo | Global undo journal | Session operation-inverse journal covering every web-backed operation-inverse family, including RGA text merges | Shipped in this branch |
| Selection/DnD | Multi-block selection + previews | Ordered multi-block drag sessions with previews and guarded before/after/child drops | Shipped in this branch |
| Prose/condensed | Page triad + condensed layer | Shipped — flattened live editing, one-line excerpts with dedicated stretch mark, per-page persistence | Resolved in this branch |
| Inline content | Marks/links/mentions/class/tags | Native tokens + shared pills | Broad parity |
| Embeds | Live read-only transclusion | Shipped — lone-block recursive projection, small/wide cards, cycle/unavailable guards, offline reads | Resolved in this branch |
| Tables-as-blocks | Full cell editing/scaffold | Native 1–20 column scaffold, ordinary embedded row/cell nodes, responsive inline grid, standard autosave/keyboard behavior, confirmed structure controls | Resolved in this branch |
| Templates | Bind/instantiate/apply/variables | Class bind/open/unbind/apply with variables, ordered clone, and generatedFrom provenance | Library create-with-template and slash instantiation shipped |
| Assets | Upload/download/render/record | Sealed queue + render + recorder | Strong mobile support |
| Page context | Local graph/TOC/activity/history/comments | Native local graph/TOC/activity/comments + lazy offline history/snapshot restore shipped | Resolved in this branch |
| Backlinks/system sections | Lazy page sections | Direct/containment/alias reads, lazy Unlinked mentions, Promote, and device-local Ignore | Shipped in this branch |
| Properties | Full typed editors + assignment/history | All nine creation types + canonical cells + assign/realize/settings/scopes/defaults/conversion/empty/remove + offline value history; remaining advanced editors open | Broad lifecycle shipped |
| Classes | Extends/defaults/bindings/templates | Pills + member browsing + full parent-set inheritance + direct/inherited binding management with active/pin/preview flags and schema settings + direct-edge Extended by tree + class template bind/apply with variables and provenance | Library create-with-template and slash instantiation shipped |
| displayTemplate/citekeys | Resolved reference chrome | Shipped — list/card/table/search/picker/breadcrumb, effective properties, dual-key placeholders, deterministic collisions, offline fallbacks | Resolved in this branch |
| Query nodes | Hosted tabs + builder + views/export | Native tabs + live preview/export | Shipped |
| Collections | Outline/cards/table/board/calendar | Native list/card/table/kanban/calendar | Present |
| Pivot/Gantt/local graph | Secondary collection modes | Native two-axis Pivot and start/end Gantt plus workspace graph | Pivot/Gantt shipped in this branch |
| Sort/group/rank | Multi-sort/group-by/ranked board | Multi-level sorting, generic date-zoomed group-by, ranked board ordering/moves, synced column reorder, and non-blocking WIP limits shipped | Resolved in this branch |
| Tasks | Buckets/projects/recurrence | Buckets/create/edit/reminders plus canonical RR5 Repeat editing, scoped occurrence moves/deletes, and occurrence-based reminders | Recurrence and day-context move/deletion shipped; advanced calendar remains |
| Journal/calendar | Feed + day/week/month/year/agenda | Continuous journal + month picker + native 14-day Agenda + deep-linked day/week/month/year occurrence calendar | Occurrence browsing shipped; hourly time-grid creation/drag interactions open |
| Cards | Hub + review/session scheduling | Native hub + review | Shipped |
| Sources | Full Zotero-style hub/resolver/settings | Native library + BibTeX/CSL-JSON import/export + shared identifier/PDF-link/PDF-file creation + duplicate merge + Literature Matrix + detail editing + settings + reading tracker | Hub, universal creation, merging, matrix, details, and settings shipped |
| Contacts | Agent hub + inline channels + vCard | Native agent hub + create/channel editor + vCard import/export | Resolved in this branch |
| Assets hub | Dedicated gallery/management | Native gallery/list, search/filter/sort, upload/share/trash, offline queue links | Resolved in this branch |
| Public static shares | Sealed HTML + policy + revoke | Native sealed snapshot slice | Shipped in this branch |
| Live public links | Subtree-key live stream | Native subtree capability + encrypted live bundle + one-time fragment URL | Shipped in this branch |
| Confidential shares | Password-sealed recipient snapshots | Native scrypt/AES publishing, recipient inbox/open, and revocation | Shipped in this branch |
| Shared spaces | Isolated mirror | Reader/Editor creation in independently keyed targets, complete authored bootstrap and re-encrypted assets, durable leader/resume, rejected-input status, Open target, and Revoke with target retention | Shipped in this branch |
| Ephemeral presence | Memory-only peer carets | Inline block chips, app-bar count, selection/caret publishing, stale expiry, and blur/dispose cleanup | Shipped in this branch |
| Shares hub/inbox | All kinds + audit + incoming | Unified outgoing list, aggregated inbox, lifecycle actions, and on-demand audit | Shipped in this branch |
| Import | JSON/Markdown/Logseq/vCard/table | Current-workspace Markdown file, typed CSV/XLSX table, BibTeX/CSL-JSON, and vCard | Broader workspace/Logseq imports open |
| Export | Rich multi-format/batch/workspace | Rich Markdown/HTML, Markdown ZIP, PDF, DOCX, LaTeX, JSON archive, and CSV/XLSX with native sharing and live preview where applicable | Shipped in this branch |
| Workspace admin | Members/roles/key rotation/security | Active-workspace invites, live rotation adoption/marker, confirmed removal/deletion, per-device padding, checkpoint-gated retirement | Security surfaces shipped in this branch |
| Workflow vocabulary | Settings enable/disable with keep-data semantics | Shipped native Research workflow administration | Shipped in this branch |
| Plugin registry | Inert manifests, validation, enable, uninstall | Shipped native administrator Settings | Shipped in this branch |
| Automation rules/console | CRUD, validation, enable, evaluation, run audit | Native Settings → Automation plus post-apply on-device evaluation with durable actions and loop/depth guards | Shipped in this branch |
| Offline/sync | Derived store + WS + status/activity | Local-first + WS + native status | Strong parity |
| Capture | Web quick add | QS tiles, bubble, shortcuts, share intake | Mobile leads |
| Home-screen widgets | Not applicable | Quick capture, Inbox, today's tasks, and Favorites bound to the Android launcher | Mobile leads; Android emulator verified |
| Native sharing | Browser/public links | Text/multi-image intake plus native URL/file outbound chooser | Mobile leads; Android emulator verified |
| Appearance | Generated fleet themes | Same generated theme/accents | Shipped |
| Accessibility | Responsive/focus/touch/text scale | 48dp work, 200% editor capture, Android TalkBack, 1.3× system text, dark mode, and system Back | Android emulator verified; VoiceOver open |

## Prioritized action plan

1. **Mobile correctness:** share intake (done) and sealed static links (this
   branch). Acceptance: channel/crypto/API/widget regressions plus rendered UI.
2. **Native capture parity:** true Android overlay and capture widget; retain
   the existing tasks/favorites/Inbox widgets. Acceptance: Kotlin build, channel
   contracts, and physical-device checklist.
3. **Layout warnings:** wide auxiliary routes and readable Settings measure.
   Acceptance: 390/768/1440 before/after captures and text-scale pass.
4. **High-leverage editor parity:** global undo, real embeds, prose/condensed,
   displayTemplate/citekey chrome, page context. Acceptance: behavior tests and
   real editor flows, not placeholder surfaces.
5. **Metadata and content:** complete property editors, tables, and templates;
   comments/history shipped in this branch. Acceptance: every shipped web editor family has a native
   equivalent or a recorded platform-specific interaction.
6. **Workspace depth:** Sources, advanced views and
   day-context occurrence controls, import/export,
   shared-space collaboration.

## Verified good

- Real populated editor rendering, split/join/paste/save/readback, class
  overflow, live query preview/revert, and open-node shelve.
- Light/dark scheme consistency and editor 200%-text scroll access.
- Home agenda, Tasks, Journal/calendar, Library recents/classes, quick capture,
  Settings, and non-blocking sync chrome.
- Incoming share custody/multi-image handling, native Android debug build.
- Sealed artifact byte layout/AAD, out-of-subtree redaction, digest-only API,
  populated share-sheet state, and analyzer.

## Scope not covered

- Physical Android/iOS hardware, OEM-specific share sheets/widgets, VoiceOver,
  biometric hardware, RTL locales, gestures/haptics, and release-mode performance.
  The native matrix ran on an Android 15 emulator rather than physical hardware.
- A credentialed real-relay sharing flow in this audit workspace. API calls are
  scripted to the current contract; no owner's live content was read or shared.
- Full visual capture of every web surface. Web behavior was inventoried from
  current code and normative shipped contracts; Flutter surfaces were captured
  directly. The final after-walk result and limitations are recorded below.

## Page-context continuation

- Native Comments now create the seeded comment class through ordinary local
  operations, render replies and arbitrary nested children recursively, open
  nodes, and confirm thread deletion. Comment-classed children are excluded
  from the editor body at every recursion level. Empty threads open directly
  into a composer; populated threads retain their lazy disclosure behavior.
- Version history reads the current workspace's local `relay_operations`
  archive only after expansion. It filters affected node ids, orders newest
  first, summarizes content/structure/property/class/tag/asset operations,
  previews create/update snapshots, and restores through ordinary content
  updates after saving pending drafts. The previous content remains in the log.
- Eleven focused SQLite/widget regressions cover offline comment/reply shape,
  deletion, body filtering, nested interactions, history filtering/order,
  lazy reads, previews, the draft guard, and restoration. `flutter analyze` is
  clean and the full `flutter test` suite passes 1,620 tests.
- Reviewed compositor evidence: `captures/after-page-context/02i1-comments.png`,
  `02i2-comments-tablet.png`, `02i3-comments-desktop.png`, `02i4-history.png`,
  and `02i5-history-snapshot.png`. The thread, actions, history entries,
  snapshot, and restore control remain readable above the persistent shelve;
  the editor reserves bottom scroll clearance for it. The strict editor walk
  completes with `stepFailed=false`; its real Restore gesture appends exactly
  one new operation before the editor reloads.

## Heading navigation and activity continuation

- The Table of content derives only explicit `heading` tokens in true child
  order, nests one level through heading ancestry, and jumps by revealing
  collapsed ancestors and scrolling the block into view. Plain one-liners stay
  out of the TOC. Activity uses the open node's own Created/Edited columns,
  showing Edited only when it postdates creation.
- The page loader now resolves descendants through ONE recursive SQLite read,
  preserving sibling order and preventing cycles without per-node queries.
  Heading tokens render as visible rich text and round-trip through editor
  Markdown with inline marks intact.
- Nine focused tests cover the Markdown round-trip, heading-only derivation,
  nested SQLite loading, body rendering, jump callbacks, empty hiding,
  Created/Edited conditions, relative stamps, and Activity disclosure.
  `flutter analyze` is clean and the full `flutter test` suite passes 1,629 tests.
- Real TOC-jump and Activity evidence lives in
  `captures/after-page-navigation/02h6-toc.png`, `02h7-toc-tablet.png`,
  `02h7b-toc-desktop.png`, and `02h8-activity.png`. The body and TOC both show the seeded heading hierarchy;
  no blank heading rows remain. The post-rebase strict editor walk completes
  with `stepFailed=false`, covering the real TOC jump, Activity, comments,
  snapshot restore, reading modes, selection, paste/join, and query/shelve flows.

## Local graph continuation

- Local graph resolves alias anchors to their terminal and BFS-truncates the
  existing typed topology at depth 1–3. The disclosure runs no topology read
  while collapsed; depth changes and store notifications refresh only while
  expanded. The deterministic GraphCanvas opens nodes, with explicit empty
  and error states.
- Five focused tests pin BFS node/edge truncation, alias neighborhoods,
  collapsed read avoidance, expanded-only depth/store refresh, viewport refit,
  and isolated guidance. `flutter analyze` is clean and the full `flutter test`
  suite passes 1,634 tests. The canvas refits whenever
  its constraints change, so tablet-mounted graphs also fit after phone resizes.
- The isolated capture `captures/after-local-graph/02h5-local-graph-empty.png`
  shows the depth control, zero counts, and expansion guidance above the
  persistent shelve. Connected evidence in
  `captures/after-local-graph-phone-first/02i2a-local-graph.png`,
  `02i2b-local-graph-tablet.png`, and `02i2c-local-graph-desktop.png` shows
  both nodes, their labels, and the structural edge at all three widths. The
  strict editor walk completes with `stepFailed=false`.

## Session undo continuation

- A session-local, 200-entry operation-inverse journal coalesces contiguous
  text edits for 1.2 seconds. Undo and redo cover content and structural
  writes, class/tag membership, and property values through the normal outbox;
  replay derives a fresh text splice from current state. Fresh-create redo
  restores the soft-trashed node, while permanent deletes stay excluded.
- Availability-aware app-bar controls, text-input-safe Ctrl/Cmd chords, and a
  live newest-first History sheet expose the journal. History rows carry exact
  times, disable unavailable nodes, and open the affected node. Seed/bootstrap
  writes stay out of history. Class/schema/admin/asset inverses remain open.
- Six focused SQLite/journal regressions cover text coalescing and replay,
  create/delete round-trips, moves, class membership, property values,
  permanent-delete exclusion, idx-addressed property replacement, the capacity
  bound, and redo invalidation. Property inverses preserve the original write's
  UUID-element or positional addressing mode. `flutter analyze` is clean and
  the full `flutter test` suite passes 1,640 tests.
- Reviewed captures under `captures/after-undo-journal/` show the original text
  restored in `02h0-undo-after.png`, the changed text reapplied in
  `02h0-redo-after.png`, and the populated sheet in `02h0-undo-history.png`,
  `02h0a-undo-history-tablet.png`, and `02h0b-undo-history-desktop.png`. The
  sheet keeps a readable bounded measure at 390, 768, and 1440 pixels. The
  strict real walk completes with `stepFailed=false`, driving toolbar undo and
  redo, keyboard redo-then-undo, the History node jump, save/reopen, live query
  editing, connected local graph, and final shelve cleanup.

## Property lifecycle continuation

- Page properties now read through the normative effective projection, so
  assigned-empty, bound-empty, derived-default, and authored rows share one
  source of truth. The previous value-only projection could not render an
  assigned-but-valueless declaration.
- Add property searches active schemas eligible for the node's extends-aware
  class closure. Bound virtual candidates identify their supplying class and
  realize through `property.assign`; already realized rows leave the candidate
  list. Each editable row exposes Empty and Remove actions. Empty preserves
  the declaration; Remove clears every authored value before unassigning and
  stays disabled for class-bound/read-only rows.
- Two SQLite lifecycle regressions cover assign → value → empty → multi-value
  removal and scope/bound realization; two widget regressions cover picker
  filtering/selection and the class/action affordance. Positional and UUID
  element removal both remain valid. `flutter analyze` is clean and the full
  `flutter test` suite passes 1,644 tests.
- The real walk assigns Audit note, authors Native lifecycle, empties it while
  keeping the row, then authors and removes a second value and the declaration.
  Reviewed `captures/after-property-lifecycle/02h4-properties-value.png`,
  `02h4a-properties-tablet.png`, and `02h4b-properties-desktop.png` keep the
  row, action affordance, value, and Add property control readable at all three
  fleet widths. The complete strict editor walk finishes with
  `stepFailed=false`, including the older undo, page-context, query, graph, and
  shelve journeys.

## Canonical typed-property continuation

- The native cells now recognize the shipped `object`, `datetime`, `select`,
  and `multi_select` types alongside legacy aliases. Object/date picks emit
  canonical `{nodeId}` references, select emits option UUID strings, and
  multi-select emits the complete UUID array instead of local integer ids.
- Canonical refs resolve through the existing display-name map. Datetime
  ranges render canonical start/end slots and write ensured day-node refs;
  legacy scalar/range encodings remain readable.
- Five focused widget regressions pin select UUID round-trips, multi-select
  arrays, object display resolution, datetime commits, and canonical range
  rendering; a SQLite regression pins wire `{id, label}` option decoding.
  Together with the four lifecycle/picker regressions, ten focused tests pass,
  `flutter analyze` is clean, and the full `flutter test` suite passes 1,650
  tests.
- The real object/select/multi-select journey verifies the normalized values in
  the effective SQLite read before removing every probe property. Reviewed
  `captures/after-typed-properties/02h4c-typed-properties.png`,
  `02h4d-typed-properties-tablet.png`, and
  `02h4e-typed-properties-desktop.png` show Beta, two selected options, and the
  Reading list link with row actions and Add property at all three widths. The
  complete strict editor walk finishes with `stepFailed=false` after cleanup,
  including the older undo, page-context, query, graph, and shelve journeys.

## Property schema creation continuation

- Unknown Add property searches now offer Create property with the typed name.
  The native sheet covers all nine creation types, legal cardinality,
  option add/remove, and datetime precision/qualifiers. New schemas default
  to global scope and assign immediately after one duplicate-checked create.
- Target-class filters, local scopes, defaults, icons, option styling/order,
  schema editing, per-property history, and scope remedies remain open.
- Four focused picker/create-sheet regressions and a SQLite create/assign /
  duplicate-name regression join the existing typed/lifecycle coverage,
  including a phone-size check that keeps creation actions above the expanded
  shelve. Nine focused tests pass, `flutter analyze` is clean, and the full
  `flutter test` suite passes 1,654 tests.
- The real flow creates a select schema with First/Second, assigns it, writes a
  UUID option value, and removes the probe property. Reviewed
  `captures/after-property-create/02h4g-property-create-tablet.png` and
  `02h4h-property-create-desktop.png` cover the full type register and option
  editing; the settled `02h4i-property-create-phone.png` proves the adaptive
  footer stays above the expanded shelve. The complete strict editor walk
  finishes with `stepFailed=false`.

## Property value-history continuation

- Every editable property row now opens a lazy Value history sheet. It filters
  the current workspace archive to set, unset, empty, assign, and unassign for
  the open node/schema, then renders newest-first timestamps, JSON previews,
  nonzero slots, and short actor ids. Local writes remain readable offline;
  empty/error states and retry are explicit.
- One SQLite regression covers schema filtering and every lifecycle op in HLC
  order. One widget regression covers lazy loading, value previews, slots, and
  lifecycle labels. Both pass, `flutter analyze` is clean, and the full
  `flutter test` suite passes 1,656 tests.
- The real actions → Value history journey shows the assign and set rows with
  the exact stored option UUID. Reviewed
  `captures/after-property-history/02h4j-property-history.png`,
  `02h4k-property-history-tablet.png`, and
  `02h4l-property-history-desktop.png` keep the title, lifecycle labels,
  previews, timestamps, and close action readable at all three widths. The
  complete strict editor walk finishes with `stepFailed=false`.

## Property settings continuation

- Every custom property row now opens a native settings sheet. Rename writes
  `propertySchema.update` with duplicate-name protection; select/multi-select
  options preserve existing ids, add new UUID options, and remove options.
  Retired ids render as disabled Unavailable option entries instead of
  crashing the dropdown or erasing the stored value.
- One SQLite regression covers rename/options and duplicate protection, one
  widget regression covers the settings draft, and one cell regression covers
  retired-option rendering. All pass, `flutter analyze` is clean, and the full
  `flutter test` suite passes 1,659 tests.
- The real settings flow renames the schema, adds and selects Third, and
  removes the probe. The actions sheet scrolls when its five rows exceed the
  default height. Reviewed `captures/after-property-settings/02h4m-property-settings.png`,
  `02h4n-property-settings-tablet.png`, and
  `02h4o-property-settings-desktop.png` show the rename and all options at the
  three widths. The complete strict walk finishes with `stepFailed=false` and
  no layout exceptions.

## Property scope and target-filter continuation

- Property settings now exposes Local to classes with a required non-empty
  class multi-pick, plus optional target-class filters for object, asset, and
  datetime schemas. Null restores global/unrestricted behavior. Narrowing
  changes future eligibility, never deletes authored values.
- A SQLite regression covers candidate narrowing, typed assignment/target
  rejection, valid targets, and global restoration. The settings widget covers
  rename/options plus a scope class beyond the lazy picker's initial viewport.
  All 12 focused tests pass, `flutter analyze` is clean, and the full
  `flutter test` suite passes 1,660 tests.
- The real flow assigns Quote to Reading list, selects Quote as the property's
  scope, saves, and removes the probe. Reviewed
  `captures/after-property-scope/02h4p-property-scope.png`,
  `02h4q-property-scope-tablet.png`, and
  `02h4r-property-scope-desktop.png` show the scope chip and settings without
  overflow at all three widths. The complete strict editor walk passes with
  `stepFailed=false`, including the original journal's Back and shelve checks.

## Property default continuation

- Creation and settings now expose schema-global defaults for the same four
  types as the web: text, finite number, boolean, and select. Empty values
  clear through explicit null; select defaults use a native option sheet with
  large tap targets and a visible selected state.
- A SQLite regression proves derived defaults never materialize property
  values, authored values shadow them, emptying restores the default, and
  clearing restores the bound-empty row. Widget regressions cover all four
  types, select UUIDs, number validation, and clearing. All 16 focused tests
  pass, `flutter analyze` is clean, and the full `flutter test` suite passes
  1,664 tests.
- The real flow selects Third, saves it with the Quote scope, and temporarily
  binds Quote to prove the row reads `source: default` with no authored value
  for that schema. Reviewed `captures/after-property-default/02h4s-property-default.png`,
  `02h4t-property-default-tablet.png`, and
  `02h4u-property-default-desktop.png` show Third selected at all three
  widths. The complete strict editor walk passes with `stepFailed=false`.

## Property conversion continuation

- Property actions now open Convert for all eight web conversion targets.
  Authored usage anywhere renders a locked state with manual-migration
  guidance. Value-free schemas convert through a fresh id with compatible
  options, scope, defaults, render metadata, and class-binding flags carried
  before the old schema is deleted; incompatible defaults drop.
- SQLite regressions cover fresh ids, option/default preservation, scope and
  binding flags, the usage lock, and incompatible defaults. Widget regressions
  cover blocked and successful states with zero copied values. All 20 focused
  tests pass, `flutter analyze` is clean, and the full `flutter test` suite
  passes 1,668 tests.
- The real flow proves the valued schema is blocked, then converts a value-free
  select schema to text with a fresh id and an active Quote binding. The old
  schema is deleted, the compatible default survives, and no values materialize.
  Reviewed `captures/after-property-convert/02h4v-property-convert.png`,
  `02h4w-property-convert-tablet.png`, and
  `02h4z-property-convert-desktop.png` show the full target register and zero-copy
  explanation at all three widths. The complete strict editor walk passes with
  `stepFailed=false`.

## Class inheritance continuation

- The class editor now replaces the full parent set through `class.setExtends`.
  Parent pills open their class, the shared picker adds parents, and seeded
  system mappings render read-only. The editor scrolls with the new section,
  while cycles and system deviations stay fail-loud at the applier.
- Desktop routes now fill the window instead of leaving black margins, while
  tablet columns keep their 600/760px constraints. A 1440px regression proves
  full-width reading and raw Navigator routes.
- A repository regression proves full parent replacement, and widget
  regressions cover user parent selection and the seeded lock. All 28 focused
  tests pass, `flutter analyze` is clean, and the full `flutter test` suite
  passes 1,672 tests.
- The real child-class app-bar action opens the editor and adds Audit parent.
  The stored `extendsUuid` is exactly that parent id. Reviewed
  `captures/after-class-extends/02h5a-class-extends.png`,
  `02h5b-class-extends-tablet.png`, and
  `02h5c-class-extends-desktop.png` show the selected parent chip and actions;
  the desktop route fills the window with no black margins. The complete strict
  editor walk passes with `stepFailed=false`.

## Class binding management continuation

- Class pages now separate direct and nearest-ancestor inherited bindings. The
  searchable Bind property picker filters schemas through the class's
  extends-aware scope and supports create-and-bind. Direct rows write active,
  pinned-tier, and node-row preview flags through `class.property.set`, open
  shared schema settings, and remove user schemas through a confirmed
  `class.property.unset`; system schemas have no removal action.
- Both lists derive pinned-first, alphabetical order. Inherited rows identify
  the supplying ancestor and expose definition settings without ancestor
  binding toggles. Phones consolidate all binding flags and actions into a
  bottom sheet; wider rows also expose pin, preview, and removal inline.
- Four SQLite regressions cover direct/nearest attribution, duplicate shadowing,
  both pin-tier groups, scope-eligible candidates, and all binding flags. Four
  widget regressions cover compact actions, inherited read-only bindings,
  system removal, confirmation, and picking. All 21 focused tests pass,
  `flutter analyze` is clean, and the corrected phone sheet has a coordinate
  regression keeping Property settings above the expanded open-node shelve.
  The full `flutter test` suite passes 1,680 tests.
- The strict real flow creates a value-free schema, binds it through the
  picker, toggles all three flags, verifies nearest inheritance, and confirms
  removal. Reviewed `captures/after-class-bindings/02h5d-class-binding-options.png`,
  `02h5e-class-bindings.png`, `02h5f-class-bindings-tablet.png`, and
  `02h5g-class-bindings-desktop.png` show the complete phone sheet, inherited
  attribution, wide inline controls, and a full-window desktop route. The first
  capture exposed shelve overlap; the clearance fix and recapture resolve it.
  The final strict editor walk finishes with `stepFailed=false`.

## Extended by continuation

- Class pages now render an expanded Extended by tree from direct
  `class_extends` edges. Only direct extenders appear at the top level;
  descendants nest beneath their own direct parents, siblings sort by name,
  and branch chevrons collapse/expand children. Read-only rows open the class.
  Empty sections hide, archived identities remain, diamond descendants repeat
  under each direct parent, and path-local guards terminate malformed cycles.
- Three SQLite regressions cover direct-only nesting, sibling order, diamonds,
  archived inclusion, and cycle termination. Two widget regressions cover the
  empty gate, nested expansion, and row opening. All 13 focused hierarchy and
  binding tests pass, and `flutter analyze` is clean. The full `flutter test`
  suite passes 1,685 tests.
- The strict real walk proves parent → child → grandchild in the derived store,
  waits for the mounted section, and opens the grandchild editor. The first
  fixed-delay attempt reached no section; repository assertions plus a
  readiness wait removed that navigation race. Reviewed
  `captures/after-extended-by/02h5h-extended-by.png`,
  `02h5i-extended-by-tablet.png`, and `02h5j-extended-by-desktop.png` show the
  same direct-child/nested-grandchild hierarchy at all three widths. The final
  walk finishes with `stepFailed=false`.

## Class template continuation

- Class pages now list, open, bind, and unbind template nodes through authored
  `hasTemplate` values. An idempotent family ensure creates the reserved class
  and binding/provenance schemas for fresh offline workspaces. Template cards
  apply to a picked existing node with static and local dynamic variables.
- The shared clone service preserves existing target content, strips the
  template marker, copies classes/tags and authored assignments/values, chains
  fresh sibling anchors, re-keys whiteboard cards, and writes `generatedFrom`.
  Reapplication is skipped. Create-with-template and `/template` remain
  follow-up consumers of this engine.
- Four applier-backed tests prove binding, stale-target filtering, ordered
  cloning, root-content preservation, marker stripping, properties, whiteboard
  re-keying, provenance, idempotence, and variables. Three widget tests cover
  cards/pickers and static/dynamic/empty variable values. All seven focused
  tests pass, and `flutter analyze` is clean. The full `flutter test` suite
  passes 1,692 tests.
- The strict real flow self-heals the family, binds through search, applies to
  Reading list with static and dynamic values, verifies cloned text and
  provenance, and unbinds while preserving the copy. Result-only `Text`
  finders, focus release, and visibility scrolling disambiguate the target
  picker from its `EditableText` query. Reviewed
  `captures/after-templates/02h5k-templates.png`,
  `02h5l-templates-tablet.png`, `02h5m-templates-desktop.png`, and
  `02h5n-template-variables.png` show readable cards and a shelve-safe variable
  sheet. The final walk finishes with `stepFailed=false`.

## Template creation and slash continuation

- The clone service now creates a fresh root page before applying the template
  graft. A shared picker and variable helper serve class apply, Library's New
  page → From template, and the editor's Template command. Library creation
  opens the instance; the editor command inserts its resolved mention at the
  caret. Both preserve `generatedFrom`.
- A new applier-backed regression proves root identity, content, classes,
  tags, properties, provenance, and cloned children. All eight focused template
  tests pass, and `flutter analyze` is clean. The full `flutter test` suite
  passes 1,693 tests.
- The real Library flow creates Create Library with Library body and verified
  provenance. The slash flow creates Create Slash and verifies its UUID and
  title in the source block before restoring that block and deleting the probe
  nodes. Exact editor-route identity prevents offstage taps, while the
  `Scrollable` finder mounts the lazy Template command. Reviewed
  `captures/after-template-create/02t1-template-create-variables.png`,
  `02t2-template-created.png`, `02t2-template-created-tablet.png`,
  `02t2-template-created-desktop.png`, and `02t3-template-slash.png` show the
  variable sheet, instantiated root at all three widths, and caret-linked
  instance. The final strict walk finishes with `stepFailed=false`.

## Native table grid continuation

- The editor's Table command now opens a native column-count sheet and creates
  an embedded container → row → cell subtree through ordinary `object.create`
  operations. The reserved table class is ensured idempotently. The previous
  Markdown-table insertion is gone.
- `TableGridEditor` renders the first row's column template, preserves extra
  columns and blank ragged-row slots, scrolls horizontally on narrow screens,
  and exposes always-visible add/delete controls with inline confirmation.
  Cells reuse the original block controllers, autosave, rich read-only content,
  focus registry, and split/join/indent key path. Full-width blank-cell targets
  make empty cells focusable; valid empty AST content no longer displays the
  malformed-content placeholder.
- Seven applier-backed service tests cover count parsing/clamping, idempotent
  family ensure, ordered identities and embedding, additions, subtree trash,
  and ragged deletion. Five widget tests cover single rendering, stable cell
  keys, blank-slot focus, editing/keyboard routing, confirmations, and the
  count sheet. All 28 focused table/block tests pass, `flutter analyze` is
  clean, and the full `flutter test` suite passes 1,705 tests.
- The strict real flow creates at phone size, edits three distinct cells at
  desktop width to keep test hit targets outside horizontal-scroll clipping,
  adds a row and column, verifies the persisted 2×4 tree, and confirms both
  deletion paths down to 1×3. Reviewed
  `captures/after-tables/02u1-table-create.png`,
  `02u1b-table-created.png`, `02u2-table-grid.png`,
  `02u2-table-grid-tablet.png`, `02u2-table-grid-desktop.png`, and
  `02u3-table-structure.png` show the native sheet, blank initial cells,
  horizontally scrollable phone grid, aligned tablet/desktop grids, and the
  post-deletion result without desktop black bars. The final table-only walk
  finishes with `stepFailed=false` and removes its probe table.

## Collection sorting continuation

- Search's shared `NodeCollection` now offers multi-level sorting on list,
  cards, table, and calendar. The native sheet adds structural and carried
  non-text property fields through a searchable list and supports direction,
  priority reordering, removal, and reset. Kanban retains its own order.
- The comparator follows select option order, finite numbers, booleans, local
  date buckets, referenced titles, case-insensitive numeric name collation,
  empty-last behavior in both directions, and stable container-order ties.
  Search reads property schemas and Page/Parent/reference titles from the
  derived store. UUID keys keep stateful titles and editors attached to the
  correct node during reorders.
- Four model tests cover natural names, level priority, empty values, option
  order, typed values, and available fields. Two widget tests cover complete
  sheet editing, rendered order, and the kanban exclusion. All eight focused
  collection/Search tests pass, and the full `flutter test` suite passes
  1,711 tests with clean `flutter analyze`.
- The strict real `/search` flow adds Name and Created, reverses their
  priority, toggles direction, removes Created, and verifies the rendered
  name order. The command palette is correctly excluded because its recent
  rows are not a `NodeCollection`. Reviewed
  `captures/after-collection-sort/09s1-sort-sheet.png`,
  `09s1-sort-sheet-tablet.png`, `09s1-sort-sheet-desktop.png`,
  `09s2-sorted-list.png`, `09s2-sorted-list-tablet.png`, and
  `09s2-sorted-list-desktop.png` show complete controls and correct ordering
  at all three widths. The final sort-only walk finishes with
  `stepFailed=false`.

## Collection grouping continuation

- Search's list/card/table collections now share a generic Group by picker
  with Page, Parent, Tag, Class, Created, Edited, and carried non-text
  properties. Date axes expose year/month/week/day zoom. Groups render as
  collapsible sections with counts and preserve multi-sort within each group.
- Selects follow option order and multi-membership, booleans use True/False,
  numbers sort numerically, email and referenced nodes sort by text, and date
  groups follow ISO chronology with correct year-boundary week labels. Empty
  options drop; no-value groups trail. Structural groups resolve titles from
  the derived store, and tag/class membership places nodes in every matching
  group.
- Five model tests cover select options, multi-membership, booleans, numbers,
  date zoom, structural titles, and available fields. Two widget tests cover
  date-zoom selection, collapse, and shrink-wrapped grouped card/table
  layouts. All 13 focused grouping/sorting tests pass; full `flutter test`
  passes 1,718 tests and `flutter analyze` is clean.
- The strict real `/search` walk groups Deep results by Class and verifies
  Books, Query, and the trailing No class group. Reviewed
  `captures/after-collection-group/09g1-group-picker.png`,
  `09g2-grouped-list.png`, `09g2-grouped-list-tablet.png`,
  `09g2-grouped-list-desktop.png`, `09g3-grouped-cards.png`, and
  `09g4-grouped-table.png` show readable groups and intact shrink-wrapped
  bodies at all three widths. The final group-only walk finishes with
  `stepFailed=false`.

## Ranked board continuation

- Kanban now supports device-local Ranked order through an ordinary
  finite-number `Board rank` schema. Automatic removes only the local binding.
  Ranked columns sort by rank then UUID, with unranked cards trailing by
  creation then UUID. Effective property rows and schema defaults determine
  select membership, and collapsed columns persist per surface.
- Touch drags and Alt+arrow keys share one move engine: cross-column moves
  write group and rank together, None clears both, same-column moves write
  rank only, and multi-select columns merge the target. Midpoint allocation
  falls back to evenly spaced full-column rebalancing when needed. The
  `emitLocalBatch` seam records one undo entry for the whole gesture.
- Eight rank tests cover midpoints, deterministic order, cross/None moves,
  multi-select, defaults, rebalancing, and one-entry undo/redo. Three widget
  tests cover ranked Alt-arrow movement, real drag writes, and persistent
  collapse state. All 24 focused rank/collection tests pass; full
  `flutter test` passes 1,729 tests and `flutter analyze` is clean.
- The strict real walk enables Ranked, drags Submit the expense report to
  Doing, verifies the option UUID, rank, and one history entry, then restores
  Pending and removes the probe schema. Reviewed
  `captures/after-ranked-board/09b1-ranked-board.png`,
  `09b1-ranked-board-tablet.png`, `09b1-ranked-board-desktop.png`,
  `09b2-ranked-move.png`, `09b2-ranked-move-tablet.png`, and
  `09b2-ranked-move-desktop.png` show the canonical select columns and the
  card landing in Doing at every width. The final board-only walk finishes
  with `stepFailed=false`.

## Board column chrome continuation

- Column actions now move select options left/right through the synced
  `updatePropertySchema` path. Per-surface WIP limits persist independently
  of rank order. Count/limit badges use the error container only on excess
  and never block card movement. The limit editor clears through a
  frame-safe controller lifecycle.
- Two widget regressions cover actual schema reorder and WIP persistence,
  warning badges, and moves beyond the limit. All 13 ranked-board tests
  pass; full `flutter test` passes 1,731 tests and `flutter analyze` is clean.
- The strict real walk sets a 2/1 Doing limit, moves a card to Reviewing,
  moves Pending right in the schema, and restores every value. Reviewed
  `captures/after-board-chrome/09b3-wip-warning.png`,
  `09b3-wip-warning-tablet.png`, `09b3-wip-warning-desktop.png`, and
  `09b4-column-reorder.png` show the warning and the reordered columns at
  all three widths. The final board-only walk finishes with
  `stepFailed=false`.

## RR5 recurrence continuation

- The seeded Repeat schema now has its canonical fixed UUID and event/task
  scope and binding rows in offline workspaces. A native property editor
  covers every-N daily/weekly/monthly/yearly rules, weekday and month-day
  selection, Never/count/date endings, live summaries, and a no-date guard.
- The RR5 port parses and formats canonical RRULE strings fail-loud, expands
  daily/weekly/monthly/yearly occurrences with COUNT/UNTIL/exdate semantics,
  and preserves completed occurrence metadata. Rule edits re-commit the
  existing slot with its metadata; clearing unsets the value. Task reminders
  expand upcoming occurrences from the same series.
- Nine RR5 domain regressions, two repeat-cell regressions, repository
  metadata and carrier-text lifecycle coverage, and seed parity/emission
  coverage pass. Full `flutter test` passes 1,744 tests and `flutter analyze`
  is clean. The strict real walk writes a weekly four-occurrence rule,
  verifies its exdate and completedOccurrences metadata, clears it through
  the control, and restores the task. Reviewed
  `captures/after-recurrence/02r1-repeat-editor.png`,
  `02r2-repeat-editor-tablet.png`, and `02r3-repeat-editor-desktop.png` show
  the full editor at all three widths with no clipping or wide-mode bars.
  The walk finishes with `stepFailed=false`.

## Contacts hub continuation

- The canonical agent/person/organization classes and contact schemas now
  seed locally, including pinned email/phone previews. A deep-linked Contacts
  surface lists every agent-family member with kind badges and channels.
- Native creation, search/kind filters, and channel editors write ordinary
  properties with stable element ids and preserved custom metadata. Filtered
  vCard 4.0 export carries organization relations, qualifiers, external or
  native UUIDs, CRLF, and UTF-8-safe folding. Dry-run identity-preserving
  import remains the next contact slice.
- Four contact regressions cover service writes, metadata, organization and
  UID mapping, RFC output, search/filter/export, and create/edit drafts. Full
  `flutter test` passes 1,755 tests and `flutter analyze` is clean. The real
  walk creates Ada and Notees Lab, links employment, adds a mobile email,
  exports only the filtered organization, and cleans up. Reviewed
  `captures/after-contacts/04a1-contacts.png`,
  `04a2-contacts-tablet.png`, `04a3-contacts-desktop.png`, and
  `04a4-contact-channels.png` show complete layouts at all widths with no
  clipping or wide-mode bars. The walk finishes with `stepFailed=false`.

## vCard import continuation

- vCard 3.x/4.0 parsing unfolds lines, handles quoted and bare parameters,
  Apple groups, escapes, and quoted-printable values, maps channels and
  organization relations, and reports unsupported fields and malformed cards.
- The dry-run planner reconciles external UIDs, native `urn:uuid` ids, and
  stable fingerprints. Notees-wins fills empty fields; source-wins recomputes
  the same replacement plan shown before one undo batch. Possible duplicates
  and vanished cards report without merging or deleting. A second identical
  import plans zero writes.
- Five planner regressions and two preview regressions cover parsing,
  create/apply idempotence, native UUID reconciliation, kept/replaced
  conflicts, duplicates, and the no-change action. Full `flutter test` passes
  1,762 tests and `flutter analyze` is clean. The strict real walk imports
  both contacts, proves a no-op second import, applies source-wins, and keeps
  a vanished contact. Reviewed
  `captures/after-vcard-import/04b1-vcard-preview.png`,
  `captures/after-vcard-import/04b2-vcard-preview-tablet.png`,
  `04b3-vcard-preview-desktop.png`, and `04b4-vcard-source-wins.png` show
  the complete dry run at all widths with no clipping or wide-mode bars.
  The walk finishes with `stepFailed=false`.

## Sources hub continuation

- The deep-linked `/sources` hub lists the extends-aware family through one
  deduplicated closure-membership read. Every roster type carries a live facet
  count; hidden types expand and re-enable through `object.update {active:
  true}`. Type, query, and sort state round-trip through the route.
- Source rows project the primary enabled type, dual-track text/linked-agent
  authors, publication-chain years, canonical per-type venues, derived or
  stored citekeys, and attachment counts. Phone/tablet cards and the desktop
  sortable table share title/author/citekey search and empty-last sorting.
- Offline DOI creation now declares a missing source base/type and its
  inheritance before writing scoped metadata, and re-enables an archived
  resolved type. This fixes the locally seeded journal-article create failure
  found by the new op-log regression.
- Duplicates mode unions exact identifiers and fuzzy title/year/author edges
  deterministically over the same filtered rows. The merge sheet previews a
  target-selected plan and refuses stale fingerprints before any write. The
  generic planner moves children, classes/tags, properties, content links,
  aliases, property references, collections, and wire fields, then trashes
  the discarded source last. Each discarded source is one undo batch.
- Literature Matrix carries picked ids in the route, pools live bound and
  authored fields, and renders values through the shared display engine.
  CSV export includes the UTF-8 BOM and RFC-4180 quoting. New comparison
  materializes the complete Research vocabulary (classes, 15 schemas, seven
  bindings, both templates) with convergence on re-run, then opens a classed
  comparison with one live embed per picked source.
- Detail sheets edit titles and typed properties, resolve DOI/PMID through
  the shared transport, and fill only empty fields before confirmed trash.
  Sources settings merge pattern/resolver/reading settings without key
  clobbering, expose all 39 type switches, and install the four reading
  schemas once. Completion, resume, and abandon reasons preserve canonical
  first/last/abandon date semantics.
- Add source now accepts the shared DOI/ISBN/PMID/ADS/arXiv grammar and PDF
  links. Twenty-four golden vectors pin the Dart classifier to the web's
  `source-input.json`; transport regressions cover all six route kinds.
  Normalized DOI/ISBN/PMID matching prevents presentation-only duplicates,
  saved citekey patterns apply to creates, direct PDF links win over landing
  URLs, and all 39 resolver type mappings preserve canonical class ids.
- Sources regressions cover the real projection, hidden types, responsive
  library behavior, detection, every merge leg, stale refusal, one-batch undo,
  matrix fields/rows/CSV/deep links, complete Research installation, ordered
  comparison embeds, live prose rendering, autosave preservation, detail
  editing, metadata refresh, settings, reading dates, and universal creation.
  Full `flutter test` passes 1,833 tests and `flutter analyze` is
  clean. The strict real walk exercises deep links, filtering, search,
  title/fetch/open, hidden types, duplicate preview/merge/trash/undo,
  matrix/CSV/Research/comparison, and settings/reading, finishing with
  `stepFailed=false`. Reviewed
  `captures/after-sources/04c1-sources.png`,
  `captures/after-sources/04c2-sources-tablet.png`,
  `captures/after-sources/04c3-sources-desktop.png`, and
  `captures/after-sources/04c5-sources-enabled-type.png` show readable
  library layouts. Reviewed
  `captures/after-source-duplicates/04d1-source-duplicates.png`,
  `captures/after-source-duplicates/04d2-source-duplicates-tablet.png`,
  `captures/after-source-duplicates/04d3-source-duplicates-desktop.png`, and
  `captures/after-source-duplicates/04d4-source-merge-preview.png` show the
  duplicate cluster and binding preview. Reviewed
  `captures/after-source-matrix/04e1-source-matrix.png`,
  `captures/after-source-matrix/04e2-source-matrix-tablet.png`,
  `captures/after-source-matrix/04e3-source-matrix-desktop.png`, and
  `captures/after-source-matrix/04e4-source-comparison.png` show the matrix
  and comparison editor without clipping or wide-mode bars. Reviewed
  `captures/after-source-detail/04f1-source-detail.png`,
  `captures/after-source-detail/04f2-sources-settings.png`,
  `captures/after-source-detail/04f3-sources-settings-tablet.png`,
  `captures/after-source-detail/04f4-sources-settings-desktop.png`, and
  `captures/after-source-detail/04f5-source-reading.png` show the detail,
  settings, and reading workflows without clipping. The real ISBN and arXiv
  sheet creates, saved citekey, and normalized duplicate-open pass in the same
  strict walk. Reviewed `captures/after-source-create/04c0a-source-add-isbn.png`
  and `04c0b-source-add-arxiv.png` show the identifier input, metadata preview,
  and Create action without clipping.
- Native PDF selection auto-resolves through multipart `/resolve/pdf` and shows
  a removable selected-file row. Create uploads sealed bytes before writing the
  source and emits `asset.attach` onto it; Update-existing stays metadata-only,
  and a failed upload writes no source. Multipart, attachment, sheet gesture,
  and upload-failure regressions cover those contracts. The strict real walk
  verifies the selected file, encrypted upload metadata, and exact attachment
  payload. Reviewed `captures/after-source-create/04c0c-source-add-pdf.png`
  shows the resolved file and Create action without clipping.
- Bibliography export shares the filtered library as BibTeX or CSL-JSON. The
  native projection covers all 39 canonical type mappings, dual-track authors,
  editors, year/identifier/publisher fields, and class-bound container,
  volume, issue, and page values. The phone action lives in the view menu to
  avoid 200%-text app-bar overflow; wide screens keep a direct action. The
  strict walk validates complete BibTeX output and a filtered one-source CSL
  document. Reviewed `captures/after-source-export/04g1-source-export.png`
  shows the format choices and source count without clipping.
- BibTeX and CSL-JSON import parses tolerant LaTeX text and CSL item envelopes,
  then previews create/update/adopt actions and fills without writing. Stored
  citekeys match first; exact `@citekey` titles adopt with source-class repair.
  Entry-authoritative scalars and author lists replace stale values and tails,
  same-file keys converge, and repeated imports write nothing. The real walk
  proves zero dry-run writes, BibTeX creation, and CSL reconciliation.
  Reviewed `captures/after-source-import/04g2-source-import.png` shows the
  action, citekey, title, and Apply control without clipping.

## Occurrence controls continuation

- Day-context recurring deletion now asks Only this event / This and following
  events / All events. One-day exclusions write `exdates`, following truncates
  at the previous occurrence's `until`, and all uses ordinary soft trash; at
  the anchor, following degenerates to all. Other task contexts retain whole
  series deletion. Undo restores the metadata or trashed node and reminder
  scheduling reads the updated series without materializing occurrences.
- Journal's 14-day Agenda expands RRULE occurrences and timed ranges on read,
  honors exdates/until and per-day completion styling, and opens source events
  without materializing occurrence nodes. Two regressions pin RRULE/exclusion
  and range expansion plus the zero-write read. The strict real Journal walk
  verifies grouping, exclusions, completion styling, and event opening.
- Recurring date gestures offer the same three move scopes: one-day detach
  copies content/classes/authored properties without Repeat and excludes the
  original day; following creates a continuation with the rule and future
  exdates while truncating the old series, and anchor/all moves the series
  date directly. Journal undo restores metadata and permanently purges the
  created copy. Three move regressions complement the deletion coverage.
  The strict real gesture walk verifies every move scope and undo.
- Canonical `{nodeId}` Scheduled values now derive for Today filters and
  reminders, including range starts, with a dedicated regression. Four service
  regressions cover exclusion, truncation, anchor/all deletion, and
  non-recurring behavior. The strict real Today swipe walk verifies every
  scope and undo. Reviewed `captures/after-occurrence-delete/02s1-occurrence-delete.png`
  shows all three choices without clipping. Reviewed
  `captures/after-occurrence-move/02s2-occurrence-move.png` shows the move
  choices without clipping. Reviewed `captures/after-agenda/02t1-agenda.png`
  shows grouped occurrences and completion styling without clipping.

## Shared-space mirror conversion continuation

- Flutter now ports the complete forward/reverse mirror converter with
  JSON-durable state. It remaps private node/class/schema/collection/asset
  references through stable placeholders, handles copied CAS metadata,
  recursive QueryAST and whiteboards, property values and support definitions,
  and chained textSplice/object.text.merge anchors. Duplicate retries and
  reflection are suppressed, reverse creates cannot capture private nodes,
  support definitions and deletion stay source-authoritative, and rejected
  input allocates no id and leaves durable state untouched.
- Ten regression groups cover identity/attribution, durable retries and both
  reflection directions, root/scope escapes, reference redaction/restoration,
  property/schema lifecycles, QueryAST, copied assets, deletion authority,
  allocator failures, and CRDT anchors. This is the conversion foundation only;
  shared-space bootstrap, the durable runner, and opening UI remain open.

- The serializable bootstrap planner validates duplicate/outside/missing and
  parent-order constraints, converts schemas, class inheritance/bindings,
  collections, the ordered subtree and node operations, then adds memberships
  last. It detaches the root, copies destination CAS metadata, replays its
  projection from JSON, and maps historical input ids to converted content
  snapshots. Three regressions pin valid ordering, invalid projections, and
  historical mappings. The durable runner and opening UI remain open.

- The durable single-leader runner persists mirror state, scope, cursors,
  incoming/outgoing queues, rejected inputs, and mode after every mutation.
  Bootstrap persists converted operations before independently keyed target
  submission, submits only after acceptance, and is idempotent. Live flows
  convert both directions without reflection, keep offline work for reconnect,
  restore reader mode, record/retry rejected input, and flush automatically on
  subscriptions. Six integration regressions cover independent encryption,
  idempotence, bidirectional edits, reconnects, restored mode, rejection retry,
  and automatic start/stop. Opening and revocation UI remain open.

## Live public sharing continuation

- The Share sheet now offers Snapshot and Live with the same expiry/view
  policy. Live publication reuses an existing subtree key when possible or
  seals a fresh key to every member with X25519, installs the key and write
  capability in the active keyring, authors and flushes the existing
  `workspace.capability.set` op, then seals a deterministic
  `{v: 1, rootNodeId, html, nodes}` bundle. The minted `mode: live` URL carries
  the raw subtree key only in its fragment and rides native share/copy.
- No wire or fixture change was needed. A real local-store regression decrypts
  the two-node bundle, checks rich-text structure and policy, verifies native
  keyring installation and the capability rows, and proves the second mint
  reuses the key without another registration. The strict real Share-sheet
  walk selects Live, verifies the native share URL, decrypts the exact minted
  artifact, revokes it, and finishes with `stepFailed=false`. Reviewed
  `captures/after-live-share-final/25-live-share-form.png` and
  `captures/after-live-share-final/25-live-created{,-tablet,-wide}.png` show
  the live controls and fragment-bearing history row without clipping.

## Confidential sharing continuation

- The editor Share sheet now seals static snapshots for a recipient email with
  the web-compatible scrypt (`N=131072, r=8, p=1`) and AES-256-GCM contract.
  Generated 130-bit passphrases can be regenerated or copied, expiry/view
  policies match public links, and requests carry no password. KDF parameters
  are validated before derivation and production derivation runs off the UI
  thread. Wrong passwords, tampering, and malformed artifacts render nothing.
- The deep-linked `/shares` recipient inbox fetches recipient-scoped
  ciphertext and opens inert native HTML only after successful local GCM
  authentication. Open captures the password at tap time, preventing an async
  fetch from changing the attempt's secret. Owner rows expose revocation.
- Crypto, request-privacy, owner-sheet, and recipient regressions cover
  round-trip, wrong-password/tamper rejection, KDF limits, and successful
  opening. The strict real flow verifies a password-free mint, direct artifact
  decryption, both password outcomes, and owner revocation with
  `stepFailed=false`. Reviewed `captures/after-confidential-complete/25-confidential-share.png`
  and `captures/after-confidential-complete/26-confidential-document{,-tablet,-wide}.png`
  show the publishing controls and decrypted document without clipping.

## Presence continuation

- Flutter now publishes debounced block caret/selection frames over the
  existing authenticated WebSocket channel and renders remote peers as inline
  block chips plus a compact app-bar count. The local actor/device is filtered,
  stale peers expire, and blur, backgrounding, route reload, and disposal clear
  the local caret immediately. Presence remains memory-only and never enters
  the operation log, snapshots, derived database, or offline outbox.
- Exact-frame, malformed-frame, full sync-service, controller, accessibility,
  and zero-outbox regressions cover the transport and lifecycle. The dedicated
  strict real editor walk injects one remote peer, verifies the real block uuid
  is published, removes the peer, checks blur clears the caret, and finishes
  with `stepFailed=false`. Reviewed `captures/after-presence-verified/02-presence.png`
  and `captures/after-presence-verified/02-presence-wide.png` show the peer chip
  and count without clipping; intermediate resize captures also document the
  compositor's transient stale black regions before the settled wide frame.

## Assets hub continuation

- A deep-linked native Assets surface now renders asset-classed nodes in a
  responsive gallery or persisted list layout, with filename/MIME search,
  type filters, edited/name/size sorting, and local/remote previews. Arbitrary
  multi-file uploads create standalone asset nodes before sealed attachment
  on server sessions; local and queued paths use the same node lifecycle.
- Native share passes the decrypted file, MIME type, and original filename.
  Trash and Undo exposed and fixed two repository defects: `deleteNode` now
  authors soft `object.delete` instead of permanent deletion and
  `restoreNode` authors `object.restore` instead of the retired intent. This
  also repairs the existing task-delete Undo path.
- Five hub regressions plus standalone-offline and soft-trash lifecycle
  coverage pass; all 18 navigation regressions also pass with the added
  destination and its bounded, scrollable short-screen rail. Full
  `flutter test` passes 1,751 tests and `flutter analyze` is clean. The
  strict real walk uploads image/audio/document files,
  checks search/filter/layout, inspects the production share payload through
  the supported SharePlus test seam (Linux has no system file-share surface),
  and deletes/restores the audio node. Reviewed
  `captures/after-assets/03a1-assets-gallery.png`,
  `03a2-assets-gallery-tablet.png`, `03a3-assets-gallery-desktop.png`, and
  `03a4-assets-list.png` show complete gallery/list layouts at all widths
  with no clipping or wide-mode bars. The walk finishes with
  `stepFailed=false`.

## Final verification

- `flutter analyze`: clean; the post-rebase full `flutter test` suite passes
  2,061 tests.
- Full monorepo build and typecheck pass; the complete workspace suite passes,
  including all 350 web test files. Repository gate self-tests,
  documentation/changelog checks, and fixture drift checks also pass.
- Strict compositor walks complete with `stepFailed=false` across the editor,
  metadata, collections, hubs, sharing, workspace administration, and responsive
  phone/tablet/desktop captures recorded in the continuations below.
- Android 15 emulator run 51691462802 proves exact overlay capture into Inbox,
  launcher bindings for all four widgets, text and two-image intake, distinct
  local asset records, clean image rendering, the drawn outbound Android chooser,
  active TalkBack, prompt-free 1.3× text and dark-mode captures, and system Back
  returning Home. The native Android section below records the reviewed evidence.
- Physical biometric hardware, VoiceOver, OEM variation, gestures/haptics, and
  release-mode performance are not claimed.

## Authored shared-space projection continuation

- The native projection reads the ordered active subtree, node fields,
  assignments, ordered property elements and metadata, inherited classes and
  bindings, complete schema configuration, collections, and referenced assets
  from the real derived database. Unattached dependencies ride the copied root;
  missing roots and asset metadata fail before conversion.
- Flutter DB v50 adds the web-compatible `node_asset` projection. Attach/detach
  appliers, hard-delete and clear cleanup, snapshot building, and snapshot
  restore now preserve this metadata. Three real-database regressions verify
  the complete graph, fail-loud behavior, and attachment round trips. The full
  Flutter analyze/test gate passes with 1,869 tests. Target creation, opening,
  revocation, and live UI remain open.

## Shared-space lifecycle continuation

- The Share sheet now creates Reader or Editor spaces in independently keyed
  targets, re-encrypts referenced assets, bootstraps the complete authored
  graph, renews/releases a single leader, opens the target, and revokes while
  retaining it. Durable creation and runner records resume after interruption;
  target stores stay independent and runners close on session changes.
- The real initialization walk exposed and fixed duplicate schema creation,
  and the rich graph exposed a shared-core UUID bug. TS, GTK, and Flutter
  converters now accept reserved date-chain identifiers with matching
  regressions (22 TS tests and six GTK mirror tests). Transport tests prove
  sealed catch-up/submission and source-to-target asset re-encryption; the
  lifecycle test reopens the retained target after revocation.
- The strict real lifecycle creates an Editor space, verifies sealed bootstrap,
  captures the active card at 390/768/1440, opens the target, returns to the
  source, and revokes with `stepFailed=false`. Reviewed
  `captures/after-shared-space/26-shared-space-{create,active,active-tablet,active-wide,target,revoked}.png`
  show readable controls and retained target content without clipping.

## Rich Markdown and HTML export continuation

- The editor's page-options menu opens a native export sheet with format
  selection, live preview, copy, child-page/embed/property/class options, and
  native file sharing. One IR resolves fresh subtree content, effective
  properties and qualifiers, class labels, references, outlines, and embeds;
  Markdown and HTML serialize that same model with format-specific escaping
  and structural zones. Property carriers no longer duplicate in the body.
- Three real-graph regressions cover typed properties, class resolution,
  nested outlines, external embeds, assets, queries, whiteboards, child-page
  and embed toggles, and hostile text. The sheet regression drives format and
  option changes through preview to the shared document. The strict real
  Inbox walk opens Export through page options, switches to HTML, reviews
  390/768/1440 captures, and proves the shared file is byte-identical to the
  preview with `stepFailed=false`. Reviewed
  `captures/after-rich-export/27-export-{markdown,html,html-tablet,html-wide}.png`.
- This is the Markdown/HTML slice. Batch/zip, PDF, DOCX, LaTeX, JSON archive,
  and broader import/export remain open in the parity register.

## JSON archive export continuation

- JSON archive joins Markdown and HTML in the native Export sheet. The
  versioned `notees-json-archive` v2 envelope preserves raw `contentAst`, class
  memberships, typed property values and metadata, ordered children, wire node
  fields, and mention/embed/class/typed-link/asset/property edges. Its archive
  projection includes embedded blocks and every direct child id. Text-format
  options stay specific to Markdown and HTML.
- The real-graph regression covers the envelope, raw properties, children,
  node fields, and every edge family. The strict real Inbox walk selects JSON,
  reviews 390/768/1440 captures, shares the actual `.json` file, decodes it,
  and checks that its complete node graph equals the preview while allowing
  independent `generatedAt` values. It finishes with `stepFailed=false`.
  Reviewed `captures/after-json-export/27-export-json{,-tablet,-wide}.png`
  show the preview and actions without clipping or settled wide-mode bars.
- Batch/zip, PDF, DOCX, LaTeX, and broader import/export remain open in the
  parity register.

## LaTeX export continuation

- LaTeX joins the native Export sheet with Notes/Essay one-column and Academic
  two-column article layouts. The complete web-compatible preamble and
  serializer preserve escaped rich text and marks, safe hyperlinks, property
  rows and qualifiers, nested outlines, embeds, asset placeholders, and
  verbatim query/whiteboard payloads. A deduplicated bibliography covers root,
  embedded, and outlined sources with citekeys, publication years, and text or
  linked authors.
- Golden regressions cover single-pass escaping, fixed mark nesting, verbatim
  math, Academic class selection, linked-author fallback, and embed/outline
  source deduplication. The real-graph and sheet regressions cover full
  document delivery, options, layout propagation, and native file metadata.
- The strict real Inbox walk selects LaTeX and Academic layout, reviews
  390/768/1440 captures, and proves the shared `.tex` file is byte-identical to
  the preview before repeating JSON export. It finishes with
  `stepFailed=false`. Reviewed
  `captures/after-latex-export/27-export-latex{,-tablet,-wide}.png` show the
  controls and preview without clipping or settled wide-mode bars. No local
  LaTeX compiler was available for an additional compilation check.
- Batch/zip, PDF, DOCX, and broader import/export remain open in the parity
  register.

## DOCX export continuation

- Word (.docx) joins the native Export sheet with Notes, Essay, and Academic
  layouts. The generated OOXML package contains document, styles, numbering,
  relationships, and metadata; native runs preserve bold, italic, strike,
  highlight, and monospace text. Borderless properties, bordered assets,
  plain-text links, nested bullet outlines, and visible cuts mirror the web.
  Notes uses Calibri/1.15 spacing, Essay and Academic use Georgia/1.5 on A4.
- Binary `ExportedDocument` delivery shares real `.docx` bytes with the Word
  MIME type. The sheet explains the unavailable text preview and removes the
  text-only preview/copy controls while retaining native file sharing.
- Structural regressions unzip the package and inspect document, style,
  numbering, relationship, and metadata XML, including real-graph output and
  sheet binary delivery. The strict real Inbox walk selects Word and Academic,
  reviews 390/768/1440 captures, shares the file, and decodes its actual bytes
  before repeating LaTeX and JSON export with `stepFailed=false`. Reviewed
  `captures/after-docx-export-xvfb-final/27-export-docx{,-tablet,-wide}.png`
  show the format-specific guidance and share action at exact 390x844,
  768x1024, and 1440x900 sizes without settled wide-mode bars. The final walk
  ran on the reusable isolated Xvfb display while `hyprlock` remained active,
  so desktop locking cannot invalidate the capture path. No Word processor was
  available for an external rendering check.
- The rebased full monorepo build/typecheck/test gate passes; Flutter analysis
  is clean and all 1,945 Flutter tests pass.
- Batch/zip, PDF, and broader import/export remain open in the parity
  register.

## PDF export continuation

- PDF joins the Export sheet with Notes, Essay, and Academic two-column
  layouts plus A4/Letter pages. Real multi-page output embeds Gentium and MDI
  fonts, rich spans/icons, property rows and vector checkboxes, class pills,
  nested inline content, numbered child-page outlines, and decrypted images
  with placeholders for misses. The shared web font files ride a tracked
  symlink rather than duplicated binaries.
- Three real-render regressions exercise every theme and embedded assets; a
  real-database service regression covers image resolution and file metadata.
  Poppler confirms a Letter document with the expected title and body text.
- `PdfDocumentPreview` rasterizes the actual PDF into visible page images with
  loading/error/stale-update handling. The strict Xvfb walk selects Academic
  and Letter, reviews exact 390x844, 768x1024, and 1440x900 captures, validates
  shared `%PDF-` bytes and direct native rasterization, then repeats DOCX,
  LaTeX, and JSON with `stepFailed=false`. Reviewed
  `captures/after-pdf-final-preview/27-export-pdf{,-tablet,-wide}.png` show the
  actual preview content without settled wide-mode bars. Share assertions wait
  for real file events rather than fixed plugin-initialization delays.
- Batch/zip and broader import/export remain open in the parity register.

## Markdown bundle continuation

- Markdown bundle adds one ZIP with a Markdown file per page, relative page
  links, identity-anchored slug/hash filenames, whiteboard sidecars, and a v2
  `notees-manifest.json`. Optional asset inclusion writes decrypted bytes under
  `assets/<stem>-<hash8>.<ext>` and rewrites references to those paths. The
  manifest remains visible for preview/copy.
- The real-database regression unzips the result and verifies page links,
  manifest identity/timestamps, whiteboard JSON, and exact decrypted asset
  bytes. It also caught and fixed child paths missing from the IR and asset
  filenames carrying duplicate extensions.
- The strict Xvfb walk enables assets, reviews exact 390x844, 768x1024, and
  1440x900 captures, compares the shared manifest's nodes with the preview,
  checks the page structure, and continues through PDF, DOCX, LaTeX, and JSON
  with `stepFailed=false`. Reviewed
  `captures/after-zip-export/27-export-zip{,-tablet,-wide}.png` show the
  options and manifest without settled wide-mode bars.
- Broader import/export remains open in the parity register.

## Table CSV round-trip continuation

- Editable node tables now export the current visible columns as RFC-4180 CSV
  with a UTF-8 BOM and native sharing. The import sheet previews header
  mappings and create/update/skip counts, then applies one `import` undo batch.
  UUID rows update; other rows create nodes with title/class/property mapping,
  typed select/number/date/text values, and per-cell failures. XLSX and other
  import formats remain open.
- The codec regression covers quoting, BOM, embedded commas/quotes/CRLF, and
  round trips. The real serverless-database regression proves dry-run zero
  writes, then create/update with class assignment, select options, numbers,
  date chains, text carriers, and failure reporting.
- The strict isolated Search-table walk exports one row, imports it, reviews
  exact 390x844, 768x1024, and 1440x900 captures, and verifies a second node
  with `stepFailed=false`. A short-frame 19px overflow was fixed by making the
  import sheet's outer column content-sized. Reviewed
  `captures/after-table-csv-layout/28-table-import{,-tablet,-wide}.png` and
  `28-table-import-report.png` show the preview and successful report without
  settled wide-mode bars.


## Table XLSX round-trip continuation

- Editable node tables now export a real SpreadsheetML `.xlsx` beside CSV. The
  workbook starts with `uuid`, keeps the visible labels, and emits typed numeric
  cells for number/integer schemas; native sharing delivers the actual bytes.
- The shared table importer accepts CSV and XLSX through one dry-run planner.
  Its reader follows workbook relationships and handles inline/shared strings,
  sparse references, booleans, numbers, empty cells, and Unicode before the
  existing one-batch typed write and per-cell failure reporting.
- Six codec/package regressions plus the CSV real-database suite pass, with
  clean analysis and the full 1,958-test Flutter suite green. The strict real
  Search-table walk shares and
  re-imports CSV and XLSX, proves UUID updates with zero failures and no new
  duplicate, and finishes with `stepFailed=false`.
- Reviewed `captures/after-xlsx-final/29-table-xlsx-import{,-tablet,-wide}.png`
  and `29-table-xlsx-import-report.png` cover 390x844, 768x1024, and 1440x900.
  The duplicate import-sheet drag handle found in the first capture was removed
  and the final captures show one handle with no wide-mode bars.


## Markdown file import continuation

- The command palette now opens a native current-workspace Markdown import
  sheet. Frontmatter preserves title precedence, UUID conflict behavior,
  classes, existing/new tag resolution, page/block role, icon/color, and typed
  properties; unknown classes and blocked UUIDs fail before any import write.
  Unknown or uncoercible property values become report warnings.
- One undoable batch creates tag stubs, the page, fields, property carriers,
  and a rich body child with headings, marks, and hard breaks. Five parser and
  real-database regressions cover the full contract and both UUID modes; the
  full 1,947-test Flutter suite is green.
- The strict real command-palette walk picks `audit.md`, reviews 390x844,
  768x1024, and 1440x900 captures, applies the import, reports one skipped
  property, and opens the imported page with `stepFailed=false`.
- Opening first exposed a 32px shelve overflow from an unbounded literal icon.
  `NodeIcon` now constrains literal symbols to the glyph box, with a dedicated
  shelve regression. The final walk passes and
  `captures/after-markdown-import-final/30-markdown-import{,-tablet,-wide}.png`
  plus `30-markdown-import-report.png` show clean responsive sheets.


## Unified Shares hub continuation

- `/shares` now lists outgoing links, per-node grants, and confidential shares
  with local titles/icons, capability/lifecycle metadata, snapshot revisions,
  and view counters. Open, confirmed Delete copy, and Revoke ride the unified
  digest-only API; no raw token is re-copyable.
- The aggregated inbox opens per-node grants and password-sealed snapshots.
  Server rows render before local title resolution, so cache latency never
  blanks the hub. Activity loads the privacy-safe audit trail only on demand.
- Repository and screen regressions cover all kinds, lifecycle actions, lazy
  audit, and tap-time confidential passwords; the full 1,960-test Flutter suite
  is green. A short-height revoke flow now scrolls the confirmation action into
  reach instead of clipping it.
- The strict real walk captures 390x844, 768x1024, and 1440x900 hub states,
  opens Activity, revokes the link, and finishes with `stepFailed=false`.
  Reviewed `captures/after-shares-hub-final/31-shares-hub{,-tablet,-wide}.png`
  and `31-shares-activity.png` show all three kinds and the aggregated inbox
  without wide-mode bars.


## Occurrence calendar continuation

- `/calendar` and the Journal Calendar action now open native Day, Week,
  Month, and Year surfaces over the existing RRULE/range projection. Today and
  previous/next controls move the period. Day opens source events, Week groups
  occurrence cards, Month drills into Day, and Year drills into Month.
- Four regressions cover span navigation, month drill-down, error/retry,
  completion, and point-time labels; the full 1,966-test Flutter suite is
  green. The seeded fixture now uses the canonical day-node reference.
  Compact phone titles and single point times avoid the truncation and
  `10:30 – 10:30` duplication found in the first captures.
- The strict real walk reviews 390x844, 768x1024, and 1440x900 month states,
  then Week, Day, and Year with `stepFailed=false`. Reviewed
  `captures/after-calendar-surfaces-polish/32-calendar-{month,week,day,year}.png`
  show the real meeting without clipped chrome or occurrence duplication.
## Advanced collection views continuation

- Native Pivot and Gantt join the shared collection view switcher. Pivot groups
  effective values on two axes with class/role/membership/property dimensions,
  count/sum/average measures, and the 20-distinct Other bucket. Gantt resolves
  start/end dates over effective properties, draws a padded month axis and today
  line, and opens nodes from bars, names, and the Unscheduled lane.
- Search metadata merges available class/task schemas with the schema-table and
  effective reads, so system date properties remain available even when their
  standalone schema rows are absent. A generation guard prevents stale search
  reads from replacing current metadata. Gantt requires a non-null datetime
  value, and timeline positions use calendar-day ordinals across DST changes.
- Seven model and five widget regressions cover grouping, measures, defaults,
  overflow buckets, availability, DST, range dates, node opening, advanced-axis
  dispatch, and the short-screen view sheet. `flutter analyze` is clean; the
  full 1,980-test Flutter suite and complete repository landing gate are green.
- The strict real walk creates disposable timeline tasks, drives the actual
  view/picker controls at 390x844, 768x1024, and 1440x900, opens a Gantt node,
  and finishes with `stepFailed=false`. Reviewed
  `captures/advanced-collections/09p1-pivot{,-tablet,-desktop}.png` and
  `09p2-gantt{,-tablet,-desktop}.png` show full-width Pivot grids, compact
  Gantt controls/bars, and no wide-mode bars. The short mode sheet now scrolls
  rather than overflowing, and the compact timeline keeps current bars in view.

## Page references continuation

- Page editors now read direct, outward containment, and alias-chain backlinks
  from the offline projection. Unlinked mentions search display names, alias
  page titles, and text aliases while excluding existing link sources. Exact
  literal matches can be promoted into semantic links or ignored per device.
- Backlinks are expanded and Unlinked mentions load only when opened. Separate
  count and row request generations fix the stale-zero-count race exposed by
  the real Ignore flow; the regression failed before that fix and now passes
  with the repository and AST transformation suites. The full 1,987-test
  Flutter suite and complete repository landing gate are green.
- The strict real walk creates linked and unlinked sources, captures phone,
  tablet, and desktop sections, promotes one literal mention, persists the
  other ignore, verifies both expected backlink ids and source-node opening,
  and finishes with `stepFailed=false`. Evidence lives under
  `captures/page-references/09r1-reference-sections{,-tablet,-desktop}.png` and
  `09r2-reference-actions.png`. A second settled-layout step retracted the
  apparent tablet shelve bars from the first resize frame; the final phone,
  tablet, and desktop captures all show the full-width shelve.

## Workflow settings continuation

- Settings now exposes the existing Research materializer with the web's
  Available/Installed/Disabled anchor states, its three capability lines, and
  Enable/Disable/Re-enable actions. Disable counts active user instances while
  excluding starter templates, confirms the keep-data contract, and preserves
  user class memberships.
- The new database regression caught and fixed an archived-object re-enable
  failure: the executor now emits a minimal `object.update {active: true}` for
  every existing anchor/class/template instead of an invalid create payload.
  Two deterministic UI regressions cover action/state transitions and required
  confirmation; the real database regression covers counting, disable, and
  re-enable. All six focused workflow tests pass with clean analysis.
- The strict real walk drives the Settings row through enable, responsive
  installed states, a one-instance confirmation, disable, and re-enable, with
  `stepFailed=false`. Reviewed
  `captures/workflows-settings/33-workflows-{available,installed,disable-confirm,disabled}.png`
  plus tablet/desktop installed captures show the complete Research card,
  state badges, and reachable actions without clipped chrome. The harness
  reveals the row in both scroll directions after responsive recycling and
  frames the whole card rather than only its button.

## Plugin registry continuation

- Server administrators now have native Settings → Plugins with the web's
  inert-registry scope: installed manifests and capability summaries, strict
  client-side grammar validation, install/idempotent feedback, enable toggles,
  and confirmed uninstall. The copy explicitly parks execution; no runtime or
  operation-log behavior was added.
- The Dart grammar rejects unknown keys and malformed identity, semver,
  capability, permission, and entrypoint fields with path-specific issues.
  Four focused tests cover the grammar, API routes, and complete Settings
  lifecycle. `flutter analyze` is clean.
- A fresh isolated admin server drives the real app through invalid JSON,
  valid install, registry-backed enable, and confirmed uninstall to an empty
  registry, finishing with `stepFailed=false`. Reviewed
  `captures/plugins-settings/34-plugins-{empty,installed,uninstall-confirm}.png`
  and tablet/desktop installed captures show the manifest summary, inert copy,
  and reachable actions. Settled pre-tap frames keep the harness aligned with
  the compositor after scroll and resize transitions.

## Automation rules continuation

- Settings → Automation now covers rule creation/editing with strict QueryAST
  v2 and action validation, pause/resume, newest-run outcomes, audit refresh,
  and confirmed deletion. Offline rule rows stay visible with an honest sync
  notice. The surface explicitly describes evaluation clients and does not
  claim to evaluate rules itself.
- Four focused tests cover criteria/action validation, CRUD/run reads, and the
  complete UI lifecycle with run audit. The pause/edit regression failed with
  `Expected: false, Actual: true` before the editor began preserving the
  existing enabled state; it passes afterward. The stale workflow feature page
  now describes client evaluation and the native administration surface.
- A fresh isolated admin server proves create, responsive rule rows, rename,
  pause/resume, audit upload/refresh, and delete with `stepFailed=false`.
  Reviewed `captures/automation-settings/35-automation-{editor,rule,audit,delete-confirm}.png`
  and tablet/desktop rule captures show the editor, state badges, actions, and
  run outcome. An earlier black-frame capture set was discarded and replaced
  by this clean single-loop evidence.

## Workspace security continuation

- Active-workspace administration now preserves cached padding, subtree keys,
  and write capabilities across keyring refreshes and rotations. A completed
  rotation refetches the wraps, adopts the fresh epoch into the live sync
  engine, and authors `workspace.key.rotate` through the ordinary outbox.
  Non-active workspaces cannot write a marker into the active workspace log.
- Member removal now requires explicit confirmation. Failed member loads stop
  the busy indicator and leave the actions retryable. Workspace-management
  tests pin active-only administration.
- Five focused regressions cover live adoption and epoch-1 wire encryption,
  non-active marker isolation, confirmation, and failure recovery. The real
  isolated-server walk rotated epoch 0 → 1, adopted the keyring live, synced
  the sealed marker with `keyEpoch: 1`, then signed up a second account with a
  client-sealed X25519 keypair, invited it, confirmed removal, and revoked it
  with live epoch-2 adoption and a drained outbox. All integration checks
  passed with `stepFailed=false`.
- Reviewed `captures/workspace-security/36-workspace-security{,-tablet,-desktop}.png`,
  `36-workspace-rotated.png`, `36-workspace-remove-confirm.png`, and
  `36-workspace-member-removed.png` show readable administration, the removal
  warning, and the confirmed active epochs. Workspace deletion, old-key
  retirement, and envelope-padding controls remain separate parity slices.

## Workspace deletion and switching continuation

- Owners now permanently delete workspaces through an explicit irreversible
  confirmation. Successful deletion calls the owner-only API, drops every
  cached epoch/subtree key, clears the active sync key when needed, and
  refreshes the list; a post-delete refresh error is reported separately.
- The first phone capture wrapped `Disposable` mid-word beneath three trailing
  actions. Rename and Delete now share one actions menu, keeping names
  readable. The next capture also exposed a stale-key pull after rotating one
  workspace and creating another: the old catch-up was still running when the
  new keyring arrived. `setWorkspaceId` now awaits the previous pull before
  replacing custody. Its regression failed with `Expected: false, Actual:
  true` before serialization and passes afterward.
- Three focused regressions cover owner/confirmation/delete behavior, custody
  removal, and pull-safe switching; 31 related tests passed. The final real
  walk covered rotation, two-user removal, workspace creation, deletion, and
  server-list verification with `stepFailed=false`. Reviewed
  `captures/workspace-security/37-workspace-delete-confirm.png` and
  `37-workspace-deleted.png` show full names, no stale-key banner, and the
  deleted workspace absent. Old-key retirement and envelope-padding controls
  remain separate parity slices.

## Envelope padding continuation

- Workspace security now offers exact-size and 256 B / 1 KiB / 4 KiB / 16 KiB
  envelope buckets. `paddingBucket.<workspaceId>` persists per device; changing
  it preserves every epoch, subtree key, and write capability, adopts into the
  live sync keyring, and survives both manual and member-removal rotations.
- The first real selection exposed single-key legacy custody with no keyring
  object yet, so the preference saved without live adoption. The setter now
  upgrades that custody into a padded keyring; a focused regression proves it,
  and the fresh real walk passes with `stepFailed=false`.
- Reviewed `captures/workspace-security/36-workspace-padding.png` shows the
  selected 4 KiB bucket and immediate feedback without layout overflow. The
  full two-epoch lifecycle, invitation/removal, and workspace deletion still
  pass. Old-key retirement remains the final security-parity gap in this area.

## Old-key retirement continuation

- Native security now syncs first, requires an active-epoch sealed checkpoint,
  and only then offers confirmed zero-retention pruning through
  `POST /admin/prune`. Missing checkpoints and stale-epoch checkpoints refuse
  before any destructive request. The security sheet and its confirmation both
  scroll on short screens.
- Four focused regressions cover the successful request, both refusal paths,
  and confirmation/cancellation. The first real success attempt correctly
  refused an uncheckpointed new workspace; the final probe instead uses the
  proven epoch-0 checkpoint and returns `prunedCount: 1`, `keptCount: 0`, and
  `vacuumed: true` with `stepFailed=false`.
- Reviewed `captures/workspace-security/38-workspace-retire-confirm.png` and
  `38-workspace-retired.png` show the destructive warning, restore guidance,
  and successful retirement feedback without clipping. Rotation, member
  removal, workspace deletion, and per-device padding still pass.


## Native automation-rule execution continuation

- Flutter now ports the web evaluator over its derived SQLite projection:
  create/property/class-carrier triggers, QueryAST criteria probes, ordinary
  `rules-engine` action envelopes, acknowledged-id run rows, disabled and
  non-match no-ops, `skipped_loop`, `skipped_depth_cap`, and `actions_failed`.
  Rule actions enter the durable outbox, apply locally, and flush through the
  existing sealed relay path. Evaluation batches serialize and workspace
  switches await them before replacing rule/cache custody.
- Nine evaluator scenarios, strict run-upload repository coverage, and a
  sealed remote-trigger sync regression pass with clean full analysis. The
  sync regression proves the action payload/provenance, relay acknowledgement,
  strict audit upload, and local property effect.
- The first live execution also exposed duplicate actions when an idempotent
  relay replay re-presented the trigger. A second-pull regression failed with
  two pushed action envelopes before the fix. Evaluation now consumes only
  newly applied, state-changing envelopes from deterministic apply, matching
  the web fresh-apply boundary; the same regression passes with one action and
  one audit row, and the focused sync/evaluator/switch suites remain green.
- A subsequent real run exposed the same re-fire during historical rebuild
  replay. The pull's existing `replaying` flag now reaches deterministic apply
  and suppresses evaluation for wipe/rebuild pages while leaving the live tail
  eligible. The sync regression now also forces `rebuildPending` and proves
  both replay classes leave exactly one action and one audit row.
- Snapshot restoration can re-present a tail as fresh applies, so the
  evaluator additionally dedupes each rule/trigger-envelope/node identity for
  its session. A direct repeated-batch regression proves one action and one
  run; workspace reset clears that identity set with the causal chains.

- The real teardown also exposed an offline-banner collapse overflow: the
  icon and long text remained in a row as animated width approached zero.
  A render-tree dump isolated that row after empty Automation and Home captures
  were clean. The banner now uses width-aware wrapping and hides below 40 px;
  its regression passes at 310 px and zero width, alongside the narrow
  Automation regression.

- The final isolated real walk creates, edits, pauses/resumes, executes, audits,
  and deletes a native rule with `stepFailed=false`. It verifies one real
  property effect and one `actions_written` row, then finishes on the empty
  Automation state with no rendering exception. Reviewed
  `captures/automation-execution/35-automation-{editor,rule,audit,empty}.png`
  plus tablet/desktop rule captures show reachable controls, responsive rows,
  and the real last-run outcome without clipping. The full-flow render probe
  identified the accent swatch row as the original 14 px overflow; it now wraps
  at narrow widths, and both offline/sync banners use the shared responsive
  content layout.


## Multi-block selection drag continuation

- The outliner now carries a `BlockDragSession` with the lead block and the
  effective top-level selection in document order. Nested selections dedupe
  before moving, descendants keep their structure, before/after/child targets
  preserve that order, and self/descendant drops fail without mutating the tree.
- Selection rows expose a 48 dp, named drag handle with singular/plural N-block
  feedback centered on the pointer. Starting a selection drag shows the same
  insertion targets as a single-block drag. A stable `ObjectKey` on row content
  prevents the conditional drop targets from unmounting the active draggable
  and suppressing its completion callback.
- Six pure move scenarios cover nested dedupe, mixed-parent order, child drops,
  single-block compatibility, and invalid drops. Two widget regressions prove
  the real long-press payload, the 4 → 12 → 4 drop-target lifecycle, row-tap
  selection, and singular feedback. Full analysis is clean and all 2,039
  Flutter tests pass. Monorepo build, typecheck, gate self-tests, docs checks,
  and workspace tests also pass.
- The focused real app walk finishes with `stepFailed=false`: Ideas and Call
  Sam move together before Morning walk, the preview reads "2 blocks", and the
  reopened store preserves Ideas → Call Sam → Morning walk. Reviewed
  `captures/multiselect-dnd/02c-editor-selection{,-desktop}.png`,
  `02h-editor-multiselect-drag.png`, and
  `02h-editor-reordered{,-desktop}.png` show the selection, centered preview,
  and persisted order without phone/desktop clipping. Tablet-only resize
  buffers showed inconsistent stale regions, so those frames are excluded;
  the full-width shelve code and clean phone/desktop captures do not establish
  a product layout defect.


## Property declaration undo continuation

- `property.assign` and `property.unassign` now invert only real declaration
  changes. Redundant writes stay unjournaled, and unassign/redo never touches
  authored values. `property.empty` restores every captured pre-clear element
  with its original id, index, value, and metadata.
- Two real-store regressions cover declaration round-trips and multi-element
  restoration, including redundant assign/unassign/empty exclusions. Full
  analysis is clean, all 2,041 Flutter tests pass, and monorepo build,
  typecheck, gate self-tests, docs checks, and workspace tests pass.
- The isolated real editor walk finishes with `stepFailed=false`: Empty restores
  Native lifecycle and clears again; Remove restores only the empty declaration;
  Add removes it again. The live journal contains assign, unassign, and empty
  verbs. Reviewed `captures/undo-property/02h4z-property-undo-history-top.png`
  shows the visible Assign and Unassign rows; the older Empty verb is asserted
  directly in the live journal rather than depending on a transient lazy row.


## Class ordering and inheritance undo continuation

- `class.reorder` restores the captured effective class list in both directions.
  `class.setExtends` restores the full direct parent set. Class-addressed
  envelopes now pass through the journal's subject resolver alongside
  object-addressed operations.
- Two real-store regressions prove effective-order and parent-set round-trips.
  Full analysis is clean, all 2,043 Flutter tests pass, and the complete
  workspace suite plus docs checks pass.
- The isolated class walk finishes with `stepFailed=false`: the class editor's
  parent is removed and restored, and a seeded multi-class block reverses and
  restores its effective order through the sync service and toolbar controls.
  Reviewed `captures/undo-class/02h5a-class-extends.png` shows the real parent
  editor without clipping.


## Asset attachment undo continuation

- `asset.attach` now inverts a first attachment to detach and restores the prior
  row when an attachment is replaced. `asset.detach` restores the exact hash,
  MIME type, size, and original filename; a redundant detach stays unjournaled.
- The real-store regression compares every metadata field after attach, replace,
  detach, undo, and redo. Full analysis is clean, all 2,044 Flutter tests pass,
  and the complete workspace suite, gate self-tests, and docs checks pass.
- The isolated real sync-service walk uses the day page as carrier and finishes
  with `stepFailed=false`: toolbar Undo/Redo removes and restores the first
  attachment, then restores and removes it again around an explicit detach.
  Reviewed `captures/undo-asset/02h6a-asset-undo-history.png` and
  `02h6c-asset-undo-history-desktop.png` show both asset verbs in the live
  history sheet without phone or desktop clipping.


## Class property binding undo continuation

- `class.property.set` now inverts a first bind to unset and restores only the
  touched `active`, `pinned`, and `showInNodeRows` fields on an existing row.
  Fieldless patches stay unjournaled. `class.property.unset` restores the full
  captured binding, while a redundant unset stays unjournaled.
- The real-store regression covers first-bind, partial flag edits, full unset,
  undo/redo, and both redundant-write exclusions. Full analysis is clean, all
  2,045 Flutter tests pass, and gate self-tests plus docs checks pass.
- The isolated real class-editor walk finishes with `stepFailed=false`. The
  native Bind property action is removed and restored, all three option
  toggles reverse and replay through toolbar controls, and confirmed removal
  restores the exact inactive/pinned/preview row before redo removes it.
  Reviewed `captures/undo-class-binding/02h5o-class-binding-undo-history.png`
  and `02h5p-class-binding-undo-history-desktop.png` show the live set/remove
  verbs without phone or desktop clipping.


## Property schema lifecycle undo continuation

- `propertySchema.create` inverts only fresh rows to deletion; re-declared
  schemas stay unjournaled. Updates restore every touched registry field,
  including explicit null clears. Deletion restores the complete row through
  ordinary create plus validation-rule update operations.
- Two real-store regressions compare the complete schema row through create,
  update, delete, undo, and redo, covering options, scopes, target filters,
  defaults, validation rules, number formats, and null clears. A widget
  regression keeps active schema history rows available without inventing a
  node destination. Full analysis is clean, all 2,048 Flutter tests pass, and
  gate self-tests plus docs checks pass.
- The real native create/settings walk finishes with `stepFailed=false`:
  create and assignment reverse/replay, rename and option edits restore,
  scope/default edits clear and return, and deletion restores the default
  before redo deletes it. The first run proved every mutation and failed only
  an off-screen history assumption; the corrected walk asserts all verbs from
  the live journal. Reviewed `captures/undo-schema/02h5q-schema-undo-history.png`
  shows the lifecycle history and accurately disabled deleted-schema rows
  without phone clipping.


## Class and workspace-feature undo continuation

- Fresh user classes restore through soft delete/restore, other system classes
  through archive/unarchive, and feature-managed classes through the complete
  prior feature row. Re-declared and locked classes stay unjournaled. Class
  updates restore title, icon, color, description, parentless role, and display
  template fields, including nullable clears.
- `workspace.feature.set` restores the captured enabled bit and settings record,
  omitting settings for old-shape rows and excluding redundant writes with
  order-insensitive JSON comparison. Schema and workspace-level history entries
  stay available without inventing node destinations.
- Three real-store regressions plus the expanded history widget regression
  cover every route and round-trip. Full analysis is clean, all 2,051 Flutter
  tests pass, and gate self-tests plus docs checks pass.
- The real sync-service walk finishes with `stepFailed=false`: fresh class
  creation trashes/restores, class title/role/template updates round-trip, and
  a sources toggle restores its exact prior enabled/settings row through
  toolbar controls. Cleanup uses fresh restoring writes so verified entries
  remain in history. Reviewed `captures/undo-class-feature/02h5s-class-feature-undo-history.png`
  and `02h5t-class-feature-undo-history-desktop.png` show active class and
  feature verbs without phone or desktop clipping.


## Collection and external-reference undo continuation

- `collection.member.add` and `remove` now complement only real membership
  changes. `external_ref.set` deletes a first mapping or restores the previous
  carrier on a remap, and `external_ref.delete` restores the captured mapping.
  Redundant membership and mapping writes stay unjournaled.
- Two real-store regressions cover add/remove, create/remap/delete, undo/redo,
  and every redundant-write exclusion. Full analysis is clean, all 2,053
  Flutter tests pass, and gate self-tests plus docs checks pass.
- The real sync-service walk finishes with `stepFailed=false`: collection
  add/remove and external-reference create/remap/delete all reverse and replay
  through toolbar controls, leaving the collection unjoined and mapping deleted.
  Reviewed `captures/undo-metadata/02h5s-class-feature-undo-history.png` and
  `02h5t-class-feature-undo-history-desktop.png` show active collection and
  external-reference verbs without phone or desktop clipping.


## RGA text-merge undo continuation

- `object.text.merge` now inverts to an `object.update` carrying the captured
  pre-merge AST. Replay computes a fresh author-observed RGA splice rather than
  rolling back persisted CRDT history, and shares the ordinary text coalescing
  key. This completes the web-backed operation-inverse family register.
- The real-store regression proves pre-merge text restoration, merge replay,
  and one-entry coalescing with a subsequent text update. Full analysis is
  clean, all 2,054 Flutter tests pass, and gate self-tests plus docs checks
  pass.
- The real RGA walk finishes with `stepFailed=false`: the inserted code point
  appears in the content AST, Undo restores the exact pre-merge text, and Redo
  reapplies the merge through the toolbar. Assertions read the AST directly
  because date-node display names are intentionally fixed. Reviewed
  `captures/undo-rga/02h5s-class-feature-undo-history.png` and
  `02h5t-class-feature-undo-history-desktop.png` show the live text-edit entry
  without phone or desktop clipping.


## Native Android verification continuation

- Android 15 emulator run 51691462802 drives the production debug app through
  the real operating-system surfaces. The draggable overlay accepts the exact
  string `Native overlay capture` and saves it into Inbox. Quick capture, Inbox,
  today's tasks, and Favorites all have launcher-bound providers; provider
  bindings are authoritative when launcher pages lag their UI dumps.
- Plain-text sharing saves `Native text share`. The real `SEND_MULTIPLE`
  receiver accepts two granted image content URIs, saves `Photo note`, and
  renders both images without the offline asset error. Exported local metadata
  contains two distinct node ids and asset records.
- The first multi-image run exposed an ordering race: image rendering read
  local metadata before the attachment sequence had published it. Metadata now
  lands before node/attachment emission, with prior metadata restored and orphan
  bytes removed on failure. The cold-start walk also exposed share-sheet
  dismissal during authentication/onboarding redirects; presentation now waits
  for both to finish.
- Editor export opens Android's real intent chooser after **Share file**. The
  harness requires both resumed activity and `reportedDrawn=true`;
  `08-android-share-sheet.png` shows the resulting `Sharing 1 file` sheet before
  Back returns to the main shell.
- TalkBack is active in the captured accessibility service dump. Its notification
  permission prompt is dismissed through Android's stable deny-button resource
  id, avoiding localized/curly-apostrophe text matching. The subsequent
  `10-home-font-130.png` and `11-home-dark.png` are unobscured and readable, and
  `12-back-home.png` plus the explicit Home assertion prove system Back returns
  to the main shell. The complete artifact screenshot set was reviewed.
- These are emulator results, not claims about physical biometric hardware,
  VoiceOver, OEM-specific behavior, gestures, haptics, or release-mode performance.
