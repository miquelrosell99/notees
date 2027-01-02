# AGENTS.md — Notees Mobile

This file contains project-specific context for the first-class Flutter mobile app in this repository (`clients/flutter` in the Notees monorepo).

## Overview

The mobile app is a **first-class native Flutter app** for Notees. It provides native Android and iOS experiences for the workflows users do most often on phones.

**The web app is the source of truth.** Always prefer the web app's API contracts, configuration, and design over anything in this mobile app. This app adapts to the web — never the other way around. When the two disagree, match the web.

- **Package**: `com.notees.notees` (Android)
- **Display name**: `Notees`
- **Functional accent**: Advance Green `#2E5E46` (Margin Green brand identity)
- **Architecture**: feature-first Flutter with Provider + ChangeNotifier, Dio, go_router, sqflite
- **Native features**: biometric app lock, offline quick-capture queue, reliable text/multi-image share receiver, client-sealed static and subtree-keyed live public snapshots plus scrypt/AES-GCM password-confidential snapshots with recipient inbox, inert native opening, share/copy/revoke, unified Shares hub with all three outgoing kinds, aggregated incoming grants/confidential inbox, lifecycle actions, and on-demand audit, voice recording onto the open page (mic button → recording sheet, app-level takes with the capture bubble as the status face, stop-saves through the asset pipeline; a live take holds an Android **foreground service** — microphone type — so recording continues with the app backgrounded), native block editor with ordered multi-block drag sessions, N-block feedback, guarded before/after/child drops, inline styles and node/class/tag links, ephemeral collaborator caret/selection presence with inline peer chips, session undo/redo, current-workspace Markdown file import with frontmatter identity/classes/tags, typed properties, rich body, and one undo batch, rich Markdown/HTML/LaTeX, Markdown ZIP bundles with relative links/assets, binary DOCX/PDF with raster preview, and versioned JSON archive export with live preview where applicable and native file sharing, scope-filtered property creation/assignment/settings/empty/remove plus class/target scopes, typed schema defaults, value-free type conversion, full parent-set class inheritance editing, direct/inherited class binding management with active/pinned/node-row preview controls, direct-edge Extended by tree navigation, class template bind/unbind/apply plus Library create-with-template and caret-linked slash instantiation with variables and generated-from provenance, native node-backed table grids with 1–20 column scaffolding and confirmed row/column structure controls, and offline value history, a deep-linked Sources hub with extends-aware type facets, search/sort links, responsive cards/table, hidden-type enablement, filtered BibTeX/CSL-JSON export, dry-run BibTeX/CSL-JSON import with citekey reconciliation and adoption, shared identifier/PDF-link/PDF-file creation with normalized DOI/ISBN/PMID dedupe, saved-pattern citekeys, and sealed source attachments, duplicate clustering, one-batch full node merges, and Literature Matrix comparisons with Research workflow materialization and live embeds, native Research workflow Settings with enable/disable/re-enable and instance-preserving confirmation, admin-only inert plugin manifest registry with strict validation/capability summaries/enable/uninstall, native automation-rule CRUD with QueryAST v2/action validation, pause/resume, newest-run audit, confirmed deletion, and post-apply on-device evaluation with durable `rules-engine` actions, acknowledged-id run uploads, loop/depth guards, duplicate-delivery suppression, and workspace-safe serialized batches, native detail metadata editing and Sources settings with reading tracking, a deep-linked Contacts hub with native create/channel editing and dry-run identity-preserving vCard import/export, a deep-linked Assets gallery/list with arbitrary multi-file upload, native file sharing, and trash/restore, lazy local graph, direct/containment/alias Backlinks and lazy Unlinked mentions with Promote and device-local Ignore, heading TOC and page activity, threaded comments and offline version-history restore, hosted query tabs with live-preview editing and outline/table results, shared page/block class pills with overflow and inline-link deduplication, list styles, Peek reference cards in a right rail on wide layouts and a bottom sheet on phones, native list/card/table/Pivot/Gantt views with visible-column CSV/XLSX export and dry-run typed CSV/XLSX import, session multi-level sorting, generic date-zoomed group-by with sorted collapsible sections, identity-safe reorders, ranked boards with drag/Alt-arrow moves, midpoint/rebalance, multi-select merges, one-entry undo, persistent collapsed columns, synced select-column reorder, and non-blocking WIP limits, wide left sidebar / compact bottom navigation, advanced search filters, reusable node picker, native settings with server and account management, active-workspace X25519 member administration with live epoch adoption and outbox rotation markers plus confirmed removal, confirmed owner workspace deletion with local custody cleanup, pull-safe workspace switching that awaits the previous pull before replacing key custody, per-device envelope size-bucket padding persisted in `SharedPreferences` and adopted live into keyring encryption, checkpoint-gated old-key retirement with sync-first epoch checks and confirmed zero-retention relay pruning, canonical RR5 recurring tasks/events with a metadata-preserving editor, a deep-linked Day/Week/Month/Year occurrence calendar with period navigation and event opening, a 14-day read-only occurrence Agenda, scoped occurrence moves/deletes (detached/continuation nodes, EXDATE/previous-occurrence UNTIL/whole series), and occurrence-based local reminders, local task due-date reminders with snooze actions and boot reschedule, Android overlay capture (opt-in, draggable, foreground service) and home-screen widgets (Quick capture, today's tasks, favorites, Inbox preview)
- **displayTemplate + derived-citekey reference titles are shipped.** `lib/domain/services/display_template.dart` resolves class templates over effective properties with the dual display-name/wire-key folded-placeholder rule, select labels, multi values, and node/date refs. `lib/shared/widgets/templated_node_title.dart` consumes it in list/card/table/search/picker/breadcrumb chrome while the node's own editor title stays content-only. Derived citekeys use `DerivedCitekeyMemo`, pinned values, deterministic collision order, and the sources `citekeyAuthority` flag; unresolved/substance-free results fall back to ordinary content titles and offline rows stay readable.
- **Concurrent inline text merges via `object.text.merge` (RGA CRDT) are ported and fixture-pinned.** `lib/domain/services/text_crdt.dart` is the 1:1 port of `packages/domain/src/text-crdt.ts` (Unicode code points with marks + atomic rich tokens, O(N log N) descending-id bucket ordering, `baseAst`/`baseAnchors` LWW splices), persisted incrementally in `node_text_crdt_state` + `node_text_crdt` (DB v47, with per-key LWW mark registers and pending marks in DB v51; `NodeCacheRepository.applyTextMergeToStore`/`spliceTextUpdateToStore`) and gated on the byte-identical `object-text-merge.json` and `object-text-mark-merge.json` fixtures. Class rows refuse `object.text.merge` (use `object.update`).
- **Editor route keys and dirty exit safety.** The router's `/editor/:nodeUuid` `pageKey` is the route pattern, not the node UUID — `NodeEditorScreen` is keyed with `ValueKey('editor-$nodeUuid')` and also handles `didUpdateWidget` plus `_flushDirtyOnExit` in `dispose` so declarative `go()` navigation never transplants one node's blocks into another or drops the debounce window's dirty edits. Never bypass these guards with an unkeyed `go()` replacement.
- **Editor edit-mode chrome and exit**: active block editing wears no outline or background wash — web's 2px primary rounded edit-thread polyline threads from the top ancestor bullet along the parent bullet centers into the active bullet, ancestor bullets turn primary, and top-level edits draw no thread. Tapping outside (`onTapOutside` — Flutter's default ignores touch taps on Android), focus leaving the tree, Escape, and Android Back / app-bar Back must exit edit mode (saving dirty text) before a second Back pops the route.
- **Sync status and snapshot DB ownership**: `SyncV2Service.pull()` is the single owner of pull status start/progress/end (callbacks `onPullActivityStart`, `onPullProgress`, `onSnapshotProgress`, `onSyncStage`, `onPullActivityEnd` wired once in `AuthProvider._wireSyncCallbacks` at service build). Widgets and `OfflineSync` never call `status.syncStarted()`/`syncCompleted()` directly or reassign `onPullProgress` per cycle — do that and competing cycles reset counts and strand the bar. `NodeCacheRepository.snapshotDbOpener` uses SQLCipher only on Android/iOS and `sqflite_common_ffi` on desktop, matching `AppDatabase`; snapshot preflight/restore failures fall back to log replay and never abort catch-up.
- **Shell navigation and node-view tabs**: widths `>= 600dp` use the left sidebar (`Key('app-sidebar')`, 240dp or 76dp collapsed icon rail persisted in `SharedPreferences['flutter_sidebar_collapsed']`) listing Search, the 4 primary tabs, and all secondary sections plus a sync-status footer (never route by rail index offsets — dispatch explicit per-item callbacks). Compact widths have BOTH (`Google Keep`/`Gmail` style): the 5-item bottom bar (`Home`, `Tasks`, `Journal`, `Library`, `More`) AND the same left sidebar body in a `Drawer` (opened via the Home header menu button or left-edge swipe; drawer actions close the drawer first). Keep `SharedPreferences` reads nullable-safe (`context.read<SharedPreferences?>()`). `NodeEditorScreen` renders a top `TabBar` (`Blocks` / `Properties` / `Relations`) over a lazy `IndexedStack` (visited tabs stay mounted; leaving Blocks calls `_exitBlockEdit()`). Editor DnD draws `after` drop lines only at subtree bottoms and selection renders joined rounded cards per contiguous run — never an outline/background on the active editing block.
- **Workspace custody follows pull boundaries.** `SyncV2Service.setWorkspaceId` awaits the previous pull before replacing the active workspace; keep keyring adoption behind that boundary so an old catch-up never decrypts with the next workspace's keys. `test/workspace_switch_sync_test.dart` failed before this ordering and passes with it, and the real rotate/create/delete walk finishes without a stale-key banner.
- **Shared-space mirror conversion, bootstrap planning, and the durable runner are ported.** `lib/domain/services/shared_space_mirror.dart` covers forward/reverse conversion with JSON-durable state, stable private-reference placeholders, support definitions, copied assets and CAS metadata, QueryAST/whiteboards, property lifecycles, duplicate/reflection suppression, source-authoritative deletion, and textSplice/object.text.merge anchors. `lib/domain/services/shared_space_bootstrap.dart` validates and converts support definitions, the ordered subtree and collections, then maps historical content ids. `lib/domain/services/shared_space_runner.dart` adds independently keyed submission, bidirectional/read-only queues, cursor persistence, reconnects, rejected-input retry, automatic subscriptions, and restored modes. `test/shared_space_{mirror,bootstrap,runner}_test.dart` pins every family and failure atomicity. `lib/data/repositories/shared_space_projection_repository.dart` reads the complete authored subtree, support graph, and referenced assets from SQLite; DB v50 `node_asset` plus its applier/snapshot paths preserve attachment metadata. `test/shared_space_projection_test.dart` verifies the real graph and fail-loud missing metadata. `lib/domain/services/shared_space_runtime{,_registry}.dart` plus `lib/features/shares/widgets/live_shared_space_section.dart` ship Reader/Editor creation in independently keyed targets, re-encrypted assets, durable leader/resume, Open target, and Revoke with target retention; runners close on workspace/server/account changes. TS and Flutter converters accept reserved date-chain UUIDs.
- **The citekey pattern/generation/derivation contracts are vector-pinned.** `lib/domain/services/citekey.dart` + `citekey_derive.dart` are the 1:1 ports of the TS contracts (SCHEMA.md "Citations — citekey authority"), gated on the sources settings `citekeyAuthority` flag (`legacy` default = stored values rule; `derived` computes on read via `DerivedCitekeyMemo`), pinned to the shared golden vectors (`test/citekey_vectors_test.dart` reads `packages/domain/fixtures/sources/citekey-*.json` in place). The display-template adapter gathers dual-track authors, publication year, content title, and the reserved `pinned: true` metadata, falling back to stored values when the gate answers null.

## Key Files

```
clients/flutter/
├── lib/
│   ├── main.dart
│   ├── app.dart
│   ├── core/
│   │   ├── api/              # Dio client + auth interceptor
│   │   ├── routing/          # go_router deep-link config
│   │   ├── secure/           # flutter_secure_storage wrapper
│   │   └── theme/            # RosellRamos theme + accent picker
│   ├── data/
│   │   ├── models/           # ServerProfile, User, Node
│   │   ├── repositories/     # Auth, Server, Workspace, Node
│   │   └── local/            # sqflite database (mobile: sqlcipher-capable; desktop: sqflite_common_ffi)
│   ├── domain/
│   │   ├── models/           # Relay op-log models (HLC, envelopes, payloads)
│   │   └── services/         # Sync engine, offline queue, quick capture
│   ├── shared/
│   │   ├── widgets/          # Cross-feature widgets (FleetCard, EmptyState, SectionTitle, NodePicker, ViewModeSheet, etc.)
│   │   └── views/            # Cross-feature node collection views (list/card/table/kanban/calendar, inbox)
│   ├── features/
│   │   ├── auth/             # screens/ (Splash, ServerSetup, Login, Onboarding, ServerManagement, WorkspaceManagement, Lock, ApiKeys, UserProfile), providers/ (Auth, Biometric)
│   │   ├── home/             # screens/ (Home, MainShell, Notifications), providers/ (Connectivity)
│   │   ├── peek/             # Peek reference cards: PeekStackState, PeekStackController, rail/sheet/card widgets
│   │   ├── editor/           # screens/ (NodeEditor, JournalContinuous), widgets/ (BlockTreeEditor, AstRichText, SlashCommandPalette, etc.)
│   │   ├── tasks/            # screens/ (Tasks), widgets/ (TaskRow, TaskCreationSheet)
│   │   ├── search/           # screens/ (Search), widgets/ (CommandPalette, FilterBottomSheet, FilterChipBar)
│   │   ├── library/          # screens/ (Library, Archived, Trash), widgets/ (BrowsePanel)
│   │   ├── settings/         # screens/ (Settings, About, KeyboardShortcuts), providers/ (Settings)
│   │   ├── capture/          # widgets/ (QuickCaptureSheet, FloatingCaptureSheet/Bubble, AudioRecorderSheet)
│   │   └── shares/           # widgets/ (SharesBottomSheet)
│   └── native/               # Platform-specific native helpers (reminder_service, intent_receiver, background_sync, app_locker, widget_service)
   └── android/.../TaskWidgetProvider.kt  # Today's tasks home-screen widget
   └── android/.../FavoritesWidgetProvider.kt  # Favorite pages home-screen widget
   └── android/.../PageWidgetProvider.kt   # Inbox preview home-screen widget
├── android/                  # Android platform project
├── ios/                      # iOS platform project
├── packaging/                # Release packaging (arch/ = the Linux pacman PKGBUILD)
├── scripts/                  # Build helpers (KGP + MDI icon patches) + screenshots harness (scripts/screenshots)
└── AGENTS.md                 # This file
```

## Build

**Release APK builds must run in GitHub Actions only.** Do not build release APKs locally.

Two kinds of APK come out of CI — never confuse them:

- **Release APKs** (`.github/workflows/release-flutter.yml` at the monorepo root, runs on `flutter-v*` tags): production-signed, versioned from the tag (see below), published as a GitHub Release. **This is the only APK to install on a real device.**
- **CI artifacts** (`.github/workflows/flutter-android.yml` at the monorepo root, reusable; runs nightly on a schedule + on PRs touching `clients/flutter/**` or `packages/**`): a testing build named `notees-android-ci-<sha>.apk`, debug-signed, pubspec version `1.0.0+1` — for trying out main or a PR on an emulator or clean install. It can never update over a release (signature and versionCode differ by design).

The Android CI workflow builds, signs, and uploads the APK on a nightly
schedule (building main's head) and on every pull request touching the
Flutter client or the shared packages (a package or fixture-corpus change
re-runs this gate — lockstep).

CI uses directly-installed tooling (`actions/setup-java`, `subosito/flutter-action`, `android-actions/setup-android`) with cached `~/.pub-cache` and Gradle homes, following the same pattern as Logseq's Android workflow. It builds an unsigned release APK and then signs it with `apksigner` using the production keystore.

To request a CI build manually (optional):

```bash
# Trigger a workflow dispatch and print the run URL
./trigger-ci-build.sh
```

Then download the artifact from the printed workflow run.

**Always commit and push snapshots before expecting them in a CI APK.** The workflow checks out `main` (or the configured git ref), so uncommitted local changes are not included in the build.

**Tag releases**: pushing a `flutter-v*` tag (e.g. `flutter-v1.2.3`) runs
`.github/workflows/release-flutter.yml` at the monorepo root, which reuses
`flutter-android.yml` to build a production-signed release APK and publishes
a GitHub Release for the tag with the APK and its SHA-256 checksum attached.
The app version is derived from the tag at build time: the `flutter-` prefix
is stripped, then the documented rules apply (`flutter-v2.0.0-m11` →
versionName `2.0.0-m11`, versionCode `2000011`; plain `flutter-vX.Y.Z` →
versionCode `(X·10000 + Y·100 + Z)·100`), so every release is a distinct
in-place upgrade and any tag orders above its plain base. Non-tag builds keep
the pubspec version — never reuse a tag that already exists.

## Local development

Install the Flutter SDK and Android toolchain, then use the native Flutter
commands. The CI workflow runs `flutter analyze` first so compile errors fail
fast instead of after a full Gradle build.

```bash
# Install dependencies and apply pub-cache patches
flutter pub get
python3 scripts/patch_kgp_plugins.py
python3 scripts/patch_mdi_icons.py

# Run static analysis (fast; catches compile errors before a full build)
flutter analyze

# Run tests
flutter test

# Capture per-screen screenshots for visual review (PNG output needs an
# Android/iOS device or emulator; on the headless tester the flow still runs)
./scripts/screenshots/run.sh

# Run the native overlay/widget/share/accessibility audit on a GitHub-hosted
# Android emulator (uses the workflow's current branch checkout). Add
# -f verify-flutter=false only to repeat the native phase after its full gate
# has already passed on the same app code.
gh workflow run flutter-android.yml --ref <branch> -f git-ref=<branch> -f build-mode=debug

# Build a debug APK for local install
flutter build apk --debug
```

## Avoiding CI failures

Run the local analyze and test commands before every push:

```bash
flutter analyze
flutter test
```

The Android workflow runs two pub-cache patches after `flutter pub get`:

- `scripts/patch_kgp_plugins.py` removes legacy Kotlin Gradle Plugin application
  from plugins that have not yet migrated to AGP 9+ built-in Kotlin
  (`cryptography_flutter`, `dynamic_color`, `workmanager_android`, `home_widget`).
- `scripts/patch_mdi_icons.py` removes `class _MdiIconData extends IconData`
  from `material_design_icons_flutter` (because `IconData` is `final` in recent
  Flutter versions) and inlines each map entry as a **const** `IconData(...)`
  instance so release-build icon tree-shaking keeps working — non-const
  `IconData` invocations fail the release build with "Avoid non-constant
  invocations of IconData". The patch is idempotent and only touches the pub
  cache.

`share_plus`, `package_info_plus`, and `record` were upgraded to KGP-free major
versions instead. Remove the KGP workaround once the remaining plugins ship
built-in Kotlin releases.

Common issues that break the Android build:

- **`sqflite_common` version pin**: pinned to `2.5.7` in `pubspec.yaml` (`dependency_overrides`) with `sqflite_common_ffi: 2.4.0+3`. `sqflite_common` 2.5.8+ unsafely casts open options to `SqfliteOpenDatabaseOptions` during open-transaction recovery and downgrade-delete, throwing a type-cast error against `sqflite_sqlcipher`'s options (`Offline queue error` on reconnect/resume). Never bump `sqflite_common` past `2.5.7` unless `sqflite_sqlcipher` options subclass `SqfliteOpenDatabaseOptions`.
- **Map literal types**: deduplicating lists into a map must use `<int, Node>{...}`, not `<Node>{...}`. The latter creates a `Set<Node>` and `.values` is undefined.
- **Parameter shadowing**: don't name a parameter the same as a static helper. For example, `String text` shadows `AstBuilder.text()`, causing `The method 'call' isn't defined for the type 'String'`.
- **Async `BuildContext` use**: capture `context.read<...>()` before the first `await`, or guard post-async context use with `if (mounted)`.
- **Unused private members**: the analyzer treats unused private methods/fields as warnings, and the workflow fails on them.
- **Map null entries**: CI's current Flutter (stable 3.47+) supports and *requires* null-aware collection elements: `flutter analyze` fails on `use_null_aware_elements` infos, so write `[?value]` / `'key': ?value` instead of `if (value != null)` guards in collection literals.

For major refactors, trigger a CI build via `./trigger-ci-build.sh` rather than running the full APK build locally. Use `docker compose run --rm build-apk` only when debugging a CI-specific build failure.

## Design System

- Monochrome base layer dominates 90%+ of the UI.
- **Theming rides the generated fleet theme** (`lib/core/theme/generated/fleet_theme.g.dart`, generated from `brand/` + root `identity/palette.json` and `identity/accents.json` by the versioned adapter `node identity/build-identity.mjs` (`interface-design-library` skill generator) — regenerate via that adapter (or `pnpm identity:build`), never hand-edit; `test/theme_parity_test.dart` + `test/fixtures/parity_matrix.json` pin the runtime to the CSS tokens). App-side theme code is a thin wrapper (`theme_builder.dart`); the srgb color-mix math and the component registers live in the generated runtime.
- **Style, accent, and theme mode are independent**: neutral surfaces come from root `identity/palette.json` per mode (warm paper light `#f7f4ec` / white `#ffffff`, warm matte dark `#161412` / `#1e1b17`, pure-black OLED) and never change with accent. The accent drives `primary`/`on-primary` and derived accent roles only; Monochrome is the no-hue accent.
- The accent picker: Moss (default, brand), Monochrome, Coffee, Sea, Azure (5 curated swatches) plus Dynamic color — fleet ids match the web client's `data-accent` values and root `identity/accents.json` (`AppAccent` enum names equal those ids so `AppAccent.values.byName(id)` always resolves). Retired stored values (white/functional/cream/margin/brown/teal) migrate on read in `theme_provider.dart`.
- Cards use `borderRadius: 20`, zero elevation, subtle outline at 10% opacity. Bottom sheets and dialogs use 28. Buttons are corner-full (the M3 ruling), inputs 12, chips 12, list tiles 16.
- Dynamic color is supported via `dynamic_color` and can be enabled in Settings.

## Security Notes

- Server credentials and tokens are stored in `flutter_secure_storage`.
- Biometric lock is enabled in Settings and gates app resume.
- The **desktop** derived store (Linux/macOS/Windows, `sqflite_common_ffi`)
  is **plaintext at rest** — the accepted dev-vehicle posture for the desktop
  build; a keyed desktop build is future work. Mobile keeps the
  sqlcipher-capable path.

## Server Reference

The backend/server source for Notees lives **in this monorepo** — the core
packages at `packages/*` (the wire authority: protocol, domain, store, sync,
query, export) plus the sync server at `apps/server` — for reference while
building the mobile app:

Keep aligned with the API contracts, data models, auth flows, and deployment
conventions there; the monorepo root's `docs/developers/` runbooks are the
canonical reference. The fixture corpus at `test/fixtures/wire/` is a copy of
`packages/protocol/fixtures/` — the root `fixture-drift` workflow enforces
sha256 identity (one commit updates every copy).

## Records

- **The changelog is the record**: what shipped and why lives in
  `CHANGELOG.md` in this tree — one entry per shipped slice, newest
  first. This file and `docs/` stay static guidance/history; never append
  work-log entries to them. A change without its changelog entry is not done.
- In-flight proposals and parked decisions live in this monorepo: the root
  `.plans/YYYY-MM-DD-HHMM-<slug>/` proposal folders and
  `.agents/parked-decisions.md`.

| Record | Home |
|--------|------|
| Shipped work | `CHANGELOG.md` (newest first, one entry per slice) |
| Historical plans & audits | `docs/` (`flutter-audit.md`, `gap-analysis-web-vs-mobile.md`) |

## Project skills

```
AGENTS.md
    │
    ├── notees-development   (root project skill — ../../.agents/skills/notees-development/)
    │      └── Flutter client workflow → references/flutter-client.md
    └── notees-flutter-operations    (root project skill — ../../.agents/skills/notees-flutter-operations/)
           └── releases & packaging → references/releases.md
```

Kimi Code auto-discovers root and project skills; invoke `notees-development`
first for any code, wire, applier, or fixture change (pair it with
`flutter-app-development` for Flutter UI/UX design and app lifecycle) and
`notees-flutter-operations` for release/CI questions.

## Skill References

- `flutter-app-development` — fleet design system, UI patterns (cards, lists, empty states, bottom sheets), sync chrome, full-stack Flutter + FastAPI pipeline, audit checklists, signing, AAB, Play Console
- `security-hardening` — token storage, HTTPS, input validation
- `accessibility-primer` — touch targets, focus, labels

<!-- fleet-workflow:start -->
## Fleet application workflow

- Start by invoking `using-superpowers`; use relevant installed process skills, including Superpowers when available. For any coding, app, CI, release, refactor, or repo-work request also invoke `app-development`, which owns app-specific orchestration.
- Build from a lightweight outcome/assumptions/acceptance/slice contract and proceed through routine choices without approval gates. Use `prd-writer` only when a PRD itself is requested.
- For an existing-project audit or realignment, follow `app-development/references/realignment.md`: assess actual code, live UI, this file, architecture, component reuse, tests, docs, and operations before making incremental changes.
- For any UI work invoke `design-system`. Before creating a component, search `design-system/components/catalog.md` plus this project's primitive and feature inventories; reuse, compose, or extend a canonical component and register every genuinely new primitive. Keep UI style, accent, and light/dark/OLED mode independent.
- Preserve concurrent working-tree changes, use the project's real verification gates, and exercise the original scenario before claiming completion.
- After verified non-trivial debugging or discovery, invoke `self-learning`. Store project-only knowledge in this file or project skills and reusable knowledge in the owning user skill; include the passing check, failure pattern, and ruled-out dead end. Never store secrets or transient task logs.
- Learning updates to `AGENTS.md` and skill files may be committed and pushed automatically with a Conventional Commit after validation, using explicit paths only. Do not include any pre-existing or unrelated change; if the target is dirty, has no upstream, or validation fails, leave it local and report why.
- Keep this root file current with project architecture, structure, commands, required skills, component inventories, docs/changelog, Git safety, and operations. Run `app-development/scripts/audit_project_agents.py --write` after relevant structural changes and initialize new projects with `--init-missing`.
<!-- fleet-workflow:end -->

## Project structure

Top-level implementation directories currently present: `android/`, `assets/`, `brand/`, `docs/`, `identity/`, `integration_test/`, `ios/`, `lib/`, `linux/`, `macos/`, `packaging/`, `scripts/`, `test/`, `web/`, `windows/`. Update this ownership map when boundaries change.
