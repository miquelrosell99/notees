# Notees Android TypeScript consolidation — implementation brief

## Assignment

Implement the complete migration of the Notees Android client from Flutter to
**Capacitor + React + TypeScript**, then retire the Flutter client in one
coordinated cutover. The migration is complete only when every feature in the
inventory below works in the Capacitor client, all hard gates pass on a real
Android device, the full repository gates pass, and `main` is pushed at
`origin/main`.

**Nothing is deferred.** Do not use a smaller feature set, a shell around the
unchanged desktop UI, or a Flutter compatibility tail as the delivered result.
Do not delete Flutter before every gate passes.

## Outcome and architecture

- **One operation engine:** `@notees/protocol`, `@notees/domain`,
  `@notees/store`, `@notees/sync`, and `@notees/query` are imported directly
  by browser, Tauri desktop, and Android. Appliers, HLC/LWW/OR-Set behavior,
  RGA text merges, E2EE, snapshots, and canonical fixtures have one owner.
- **Android:** `clients/android` owns Capacitor config, Gradle, manifest,
  Kotlin plugins, signing, and native integration. It becomes a pnpm workspace
  project and releases with `android-v*` tags. Existing `flutter-v*` tags stay
  on the remote as history.
- **Mobile UI:** `apps/web/src/mobile/` is a dedicated Vite/React entry with
  phone-first navigation and adaptive phone/tablet/foldable layouts. Reuse the
  app-owned kit in `apps/web/src/components/ui/kit/` and generated tokens.
  Do not mount desktop-shaped admin navigation unchanged.
- **Storage:** first try the existing Worker + sqlite-wasm/OPFS stack. If the
  real-device gate fails, implement one `StoreBackend` adapter over a reviewed
  SQLite plugin with identical SQL semantics and byte-identical canonical
  snapshots. No second domain engine and no native↔domain protocol.
- **Native capabilities:** small Capacitor plugins/Kotlin bridges handle share
  intents, Keystore/biometrics, notifications, widgets, overlay capture, and
  recording. Semantic state never crosses those bridges except through the
  ordinary TS op-log path.
- **Desktop:** browser and the existing Tauri v2 shell remain. Preserve
  `src-tauri/` and `packaging/arch/PKGBUILD`, which repackages the Tauri
  AppImage. `clients/flutter/packaging/arch/PKGBUILD` is a separate Flutter
  Linux package and is removed with Flutter.

## Facts established during assessment

- `clients/flutter/lib`: **122,610 lines across 360 Dart files**;
  `lib/domain/`: **43,251 lines across 109 files**.
- TS schema is **45** (`packages/store/src/schema.ts:31`); Flutter DB is
  **55** (`clients/flutter/lib/data/local/app_database.dart:272-309`).
- Flutter checkpoint publication is guarded by fresh projection health,
  `verifiedSeq >= cursorSeq`, zero unacknowledged outbox rows, and no remote
  quarantine/deferred rows. Throttles are **6 hours / 50,000 ops**
  (`sync_v2_service.dart:248-253`, `:336-342`).
- `snapshotUploadEnabled: false` disables checkpoint publication only; it does
  not make incomplete appliers safe or useful.
- Current stable at planning time: Capacitor **9.2.1**. Resolve exact versions
  again at implementation time and regenerate lockfiles.
- Capacitor's official Share plugin is outbound only. Incoming share requires
  a community plugin or Kotlin. `@capgo/capacitor-share-target` 9.0.2 is a
  candidate. Biometrics uses `capacitor-native-biometric` 4.2.2.
  `@aparajita/capacitor-secure-storage` 9.0.0 is another candidate.
  `@capacitor-community/sqlite` 9.0.0 is the possible storage fallback;
  `@capacitor/sqlite` does not exist.
- Capacitor Android defaults to HTTPS on localhost. OPFS synchronous access
  handles are worker-only. `navigator.storage.persist()` is only a request.
- Capacitor 9 requires an **ACCESS_LOCAL_NETWORK** runtime permission flow on
  Android 17 for self-hosted LAN relay access.
- A Pixel 8 API 35 emulator is available for development. The final hard gate
  still requires a physical Android phone; an emulator is not sufficient for
  the retirement decision.
- The earlier pill-only design override is removed and must not return.

Useful precedents: [Logseq mobile](https://github.com/logseq/logseq/tree/master/src/main/mobile),
[Capacitor configuration](https://capacitorjs.com/docs/config),
[Capacitor Android configuration](https://capacitorjs.com/docs/android/configuration),
[OPFS sync access handles](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemSyncAccessHandle),
[Storage persistence](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist).

## Required feature inventory

Every item is required unless it already has a shared TS implementation that
can be exercised and verified in the Android shell. Shared code counts as
implementation only after the Android flow passes.

### Core capture and workspace

- Server setup, login/registration/2FA, local/offline profile, onboarding,
  server/account/API-key management, profile and password updates.
- Workspace selection/create/rename/delete, switching with pull boundaries,
  seed/reconcile, local derived store rebuild, and workspace custody.
- Inbox page and quick capture, offline outbox, quick settings shortcuts,
  favorites/recents, Home agenda, notifications, and refresh semantics.
- X25519 member administration, epoch adoption/rotation/removal, checkpoint-
  gated old-key retirement, envelope size buckets, and shared-space custody.

### Outliner and document behavior

- Page/block/class roles, embedding, aliases, class pills, tags, class
  inheritance, system-class locks, date-chain nodes, and move guards.
- Native-feeling block editor: rich text, marks and typed links, RGA
  `object.text.merge`, `textSplice`, Enter split, Backspace/Delete join,
  hard breaks, indent/outdent, multi-line paste, undo/redo, history.
- Ordered multi-block drag sessions, multi-select, N-block feedback,
  before/after/child drops, list styles, outline/prose/condensed modes,
  collapsed/stretched state, and persistent view state.
- Slash commands and templates, class template bind/unbind/apply,
  variable collection, generated-from provenance, and Library create-from-
  template.
- Table grids with 1–20 columns, row/column structure controls, cell UUIDs,
  split/join/indent, ragged rows, and rich read-only content.
- Rich Markdown/HTML/LaTeX, Markdown ZIP with relative assets, binary
  DOCX/PDF with preview, versioned JSON archive, CSV/XLSX import/export,
  and vCard import/export.
- Assets and positioned media, image upload, audio upload/playback/bookmarks,
  voice recording and foreground recording, native file sharing.
- Comments, version history, page activity, heading TOC, backlinks/direct/
  containment/alias/unlinked mentions, local graph, aliases, and reference
  promotion/ignore.
- Peek reference cards in compact sheets and wide supporting rails,
  collaborator caret/selection presence, and ephemeral peer indicators.

### Tasks, dates, and calendar

- Today/upcoming/someday/all/undated/completed, sorting/grouping, focus mode,
  quick add/details, batch actions, swipe recovery, and recurrence scopes.
- Scheduled time vs deadline, priorities, reminders/snooze/reschedule,
  recurrence RR5 with exception metadata, and occurrence-based reminders.
- Day/week/month/year occurrence calendar, 14-day agenda, scoped move/delete
  (detached/continuation/whole series), and completion styling.

### Collections and query workflows

- Library/pages/classes/journals/archive/trash, view modes list/cards/table/
  kanban/calendar/Pivot/Gantt, and persisted per-surface preferences.
- Multi-level sorting, generic grouping, ranked boards and rank rebalancing,
  select-column reorder, WIP limits, and multi-select merge.
- Hosted query tabs and QueryAST v2 builder, live preview, reset/rename/
  reorder/delete, result outline/table, and Markdown export.
- Advanced text/DSL search, filters, history, recents/favorites, pagination,
  node picker, and command palette.
- Research/source library with type facets, DOI/ISBN/PMID/ADS/arXiv/PDF
  resolution, metadata fills, duplicates/merge, BibTeX/CSL-JSON import/export,
  Literature Matrix and Research workflow materialization.
- Contacts and agent records, channel editing, vCard dry-run/apply, and
  identity-preserving export.
- Asset gallery/list, arbitrary multi-file upload, local/cloud state, native
  file sharing, and trash/restore.

### Sharing, cards, graph, and administration

- Public snapshots, subtree-keyed live public snapshots, confidential
  password shares and recipient inbox, per-node grants, audit, revoke/copy/
  delete/open, and isolated Reader/Editor shared spaces.
- Flashcard review and scheduling, bucket strips, review sessions.
- Local graph with color groups and lazy expansion.
- Appearance themes/accent/dynamic color/OLED, localization/RTL behavior,
  keyboard shortcuts, sources settings, and accessibility settings.
- Research enable/disable/re-enable with instance-preserving confirmation.
- Workflow rule CRUD/validation/pause/resume/audit/delete and post-apply
  on-device evaluation with loop/depth/dedupe guards.
- Plugin manifest registry validation/capability summary/enable/uninstall,
  explicitly preserving the existing no-runtime-execution contract.

### Native Android integrations

- Biometric app lock, Keystore-backed secret custody, secure account storage.
- Incoming text, link, single/multi-image and file shares before auth and
  across process death; outbound text/file sharing and native opening.
- Local notifications/reminders and exact recurrence scheduling, background
  refresh, foreground/background lifecycle handling.
- Quick Settings capture tiles, home-screen Quick Capture/Tasks/Favorites/
  Inbox widgets, and widget data refresh.
- Overlay capture bubble and overlay capture sheet, foreground service and
  draggable behavior.
- Voice recording with microphone foreground service, app backgrounding,
  playback and bookmarks.
- TalkBack, system/predictive Back, Gboard/IME composition and selection,
  hardware keyboard, touch targets, haptics, light/dark/OLED, text scaling,
  landscape, split-screen, and foldables.

## Execution phases

### Phase 0 — Baseline and inventory proof

1. Create an isolated worktree and inspect `git status`, worktrees, and other
   live sessions. Use a new branch; never stage unrelated changes.
2. Turn the inventory above into a checklist mapped to shared TS code, mobile
   UI work, native bridge work, and verification evidence. Do not drop an
   item silently.
3. Measure Flutter startup/editing/sync/scroll/checkpoint baselines on the
   physical phone with a disposable fixture. Record device, OS, build, and
   dataset details.
4. Confirm disposable dev-relay test workspace credentials through the
   project's secret path. Never use the owner's live workspace.

Acceptance: every inventory item has an owner, test, and implementation
slice; the physical-device baseline is recorded; Flutter remains installed.

### Phase 1 — Capacitor scaffold and shared-core boot

- Add `clients/android` to `pnpm-workspace.yaml` and scaffold Capacitor
  9.2.1 (or the latest stable resolved then).
- Add a dedicated `apps/web/src/mobile/` Vite entry that imports the shared
  packages directly. Keep desktop entry/build output separate.
- Configure package id, app name, HTTPS localhost, Android back behavior,
  edge-to-edge/insets, min WebView level, cleartext policy, and API failure
  surfaces.
- Implement the Android debug build and signing smoke in CI. Keep release
  signing in CI secrets; never add a keystore to Git.

Acceptance: a minimal Android shell boots and directly imports the TS
packages; the shared fixture corpus passes in Node and in the shell where
applicable.

### Phase 2 — Hard gate: durable offline storage

- Boot the existing Worker/OPFS path in the Capacitor secure context.
- Add explicit storage-health diagnostics and request persistent storage.
- Run 20 open/edit/force-close/process-kill cycles and airplane-mode cold
  boots; verify zero lost/duplicated operations and correct outbox state.
- Test large replay/restore and projection rebuild against synthetic data.
- If OPFS fails, implement the single `StoreBackend` SQLite-plugin adapter
  and prove byte-identical fixtures/snapshots before continuing.

**Stop condition:** durable state or adapter parity fails. Keep Flutter.

### Phase 3 — Hard gate: Gboard and RGA editing

- Mount the real outliner and drive Gboard composition, autocorrect,
  selection handles, Unicode, paste, split/join, indent, drag, undo/redo,
  external keyboard, and IME insets.
- Exercise `object.update`, `object.text.merge`, and `textSplice` against the
  TS reference and CLI fixtures, including concurrent edits.
- Prove multi-block selection/drag and the required editor history behaviors.

**Stop condition:** data corruption, duplication, or an unusable daily
editor. Keep Flutter.

### Phase 4 — Hard gate: E2EE sync/checkpoint/custody

- Complete E2EE push/pull/reconnect, sealed snapshot download/decrypt/restore,
  and sealed checkpoint publication with freshness/outbox gates.
- Verify `upToSeq`, canonical manifest/digest, wipe→restore replay, epoch
  rotation/removal, and old-key retirement.
- Prove Keystore custody and biometric lock across process death.
- Verify LAN permission grant/deny recovery on Android 17 and sealed-only
  network/storage behavior.

**Stop condition:** any checkpoint, key-custody, or convergence failure. Keep
Flutter.

### Phase 5 — Complete mobile product implementation

Implement every item in the required inventory using shared TS code and
phone-specific composition:

- Build all daily surfaces and all advanced/admin surfaces with adaptive
  navigation suitable for each surface rather than suppressing them.
- Port no Dart. Reuse shared TS packages and web feature code where possible;
  where composition differs, implement mobile-owned views using the kit.
- Complete native shares, reminders, background sync, widgets, overlay,
  recording, and all other native integrations in the inventory.
- Include TalkBack, text scaling, reduced motion, light/dark/OLED,
  localization/RTL, and tablet/foldable behavior from the start.
- Produce debug CI APKs and a real-device feature-matrix capture set.

Acceptance: every inventory item has evidence, with no browser-only or
future-work exceptions.

### Phase 6 — Physical-device daily-flow and performance gate

On the physical phone, exercise every inventory item in profile mode:

- Offline quick capture, airplane-mode cold boot, reconnect, checkpoint
  restore, workspace switch, epoch rotation, and local rebuild.
- Share text/multi-image/files, biometric lock, reminders, background sync,
  overlay, widgets, recording, and asset upload/retry.
- Gboard/hardware keyboard editing and every editor operation.
- TalkBack, 1.3×/2× text, reduced motion, light/dark/OLED, orientation,
  split-screen, foldable layout, and long/worst-case content.
- Startup, query, editing, scrolling, memory, battery, and network comparison
  against the Flutter baseline. Record actual measurements; do not infer them
  from desktop/debug runs.

**Stop condition:** any required daily flow or accepted performance floor is
missing. Keep Flutter and fix forward before cutover.

### Phase 7 — One coordinated retirement

Only after Phases 0–6 pass:

1. Delete `clients/flutter` completely, including Android/iOS/desktop/web
   targets, pubspec/lockfiles, packaging, tests, and changelogs. History stays
   in Git and `flutter-v*` tags stay on the remote.
2. Remove Flutter legs from `fixture-drift`, sync-conformance, Android CI,
   release, and other workflows. Add the verified Capacitor Android
   build/sign/release path and `android-v*` mapping.
3. Update root `AGENTS.md`, `README.md`, `docs/`, `docs/developers/`,
   `packages/protocol/SCHEMA.md` and `WIRE.md`, Notees skills, client
   inventories, and `docs/feature-status.md`.
4. Remove Flutter-specific operations guidance and update canonical snapshot
   generator/output references and brand adapter outputs. Do not hand-edit
   generated identity files; regenerate and verify them.
5. Record a new workspace-level ADR reversing ADR-002's Flutter scope.
   Preserve the Tauri AppImage packaging and all historical changelog entries.
6. Update root `CHANGELOG.md` and delete this plan folder only after every
   shipped slice and document is recorded.

## Verification commands

Use focused gates per slice and the full gate before landing:

```bash
pnpm install
pnpm -r --workspace-concurrency=1 build
pnpm -r typecheck
pnpm test
pnpm gates
pnpm docs:check
```

For Android, resolve and exact-pin dependencies, then use the actual commands
created during implementation for unit, integration, native, and release
verification. The required evidence includes a debug build on emulator, a
physical-device profile run, a signed release APK smoke, and captured results
for the full feature matrix.

Run one suite at a time on this host. After changing public TS APIs or store
schema, rebuild dists before typechecking/testing dependents and rebuild the
CLI too. Do not run release APK builds locally for distribution.

## Execution rules

- Work in `.worktrees/`; keep the main checkout landing target current with
  `origin/main`. Stage explicit paths only, review staged names, and never
  stage media/binaries into text/code repos.
- Do not use production workspace state, personal node names/ids, secrets,
  or production data in fixtures, plans, screenshots, or commits.
- Add tests only for named regressions/contracts. Keep tests independent and
  restore all mocks and shared state.
- Update docs and changelog with each shipped slice. Do not mark work done
  while a required test is red or a required feature is absent.
- Do not create a second operation engine, a native↔domain IPC protocol, or a
  compatibility tail. UI/native bridges are for platform capabilities only.
- On a hard-gate failure, stop and retain Flutter. Do not delete it merely to
  meet a schedule.

## Model/staffing recommendation

Use **K3.1 Pro** for the primary migration agent and independent review of
storage, RGA editing, E2EE/checkpoint custody, and the final cutover. Use
K3.2 Flash for bounded, test-covered implementation slices when useful, with
review of every hard gate. The model does not replace physical-device proof.
