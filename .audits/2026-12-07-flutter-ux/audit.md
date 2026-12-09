# Flutter client UX/UI audit — 2026-12-09 (supersedes the 2026-12-07 pass)

- **Scope:** full UX/UI sweep of the Notees Flutter client at current `main`
  (`b17ad6c93`), with a dedicated sync-UX verification. This is the follow-up
  to the 2026-12-07 audit (whose fix slice `d57d7caeb` retired the blocking
  catch-up overlay): it verifies the redesign live and sweeps every surface
  the earlier pass did not.
- **Method:** live-probe. The repo's own `integration_test/visual_audit_test.dart`
  drives ONE boot of the real app on the host compositor (niri, floating
  window), with an external capture loop (`.audits/2026-12-07-flutter-ux/
  capture-loop.sh`) floating/resizing the real window and screenshotting it
  (`grim`) at each of 22+ pause points. Local mode: ffi SQLite + a seeded
  workspace (journal, pages, tasks, inbox, classes) through the app's own
  op-log path. Code-level verification of the sync engine/chrome, widget-test
  suite (22 sync pins green), `flutter analyze` clean. Captures: this folder.
- **Headline:** the 2026-12-07 sync redesign **verifies good** — sync is
  genuinely backgrounded, launch is not gated on it, and the status chrome
  mirrors the web client's language. **3 Warnings** survive (wide-layout dead
  space, local-mode spurious sync errors, one humanizer fallback leak), plus
  polish Notes. Three headline-grade suspicions from the captures
  (blank editor, missing rail response, invisible banner/sheets) were
  **retracted** — all capture-pipeline artifacts, proven by in-tree probes.

## Findings

### Warnings

- **W1 — Wide layouts render phone-width content with dead space.** At
  1120×840 the pushed Classes route paints its list in the left ~430 px and
  leaves the rest of the window black (`30-home-wide.png`). No max-width
  centering, no two-pane adaptation on any pushed list route. On tablets /
  foldables / desktop windows the app looks broken, not narrow.
  *Fix shape:* a shared wide-layout wrapper for pushed routes (centered
  `ConstrainedBox(maxWidth: ~560)` minimum; master-detail where a detail pane
  exists), applied from the shell, not per-screen.

- **W2 — OfflineSync fires in serverless (local) mode.** `OfflineSync`
  (`lib/native/offline_sync.dart:72`) has no `isLocalMode`/`serverless` gate:
  in a local session it runs `syncService.flush()` + `pull()` against the
  placeholder Dio at initState, on every connectivity change, and on every
  app resume — each failure lands as a "Could not sync just now: …" snackbar
  (`31-settings-wide.png` shows it live in a local session). A local-only
  user (no server) gets a scare snackbar on every network blip.
  *Fix shape:* skip the whole flush when the session is serverless (same
  gate as `_attachOutboxWatch`).

- **W3 — The sync-error humanizer leaks its raw fallback.** A long string
  error (>160 chars, e.g. from the offline queue) renders as
  "Unexpected error (String)" (`31-settings-wide.png`). The fallback names
  the runtime type of a string — noise, not guidance.
  *Fix shape:* truncate-and-ellipsis long strings instead of the runtimeType
  fallback, and have the queue store short codes.

### Notes

- **N1 — Accent picker: unlabeled swatches, clashing combinations.** Four
  unlabeled circles; white/cream/paper are near-identical in dark; any accent
  can pair with any surface (green-on-brown is the offender the owner flagged).
  **Superseded by decision:** surfaces become accent-derived (web-parity) —
  the owner's 2026-12-09 fleet ruling; the theming program (skill-law
  amendment + `fleet-theme` package + Notees migration) is the fix, in
  flight. Labels stay a Note after it lands.
- **N2 — Tasks bucket strip: scrollable but not discoverable.** The
  horizontal-scroll fix works (`55374ecf0`), but at 430 px the strip shows
  4.5 segments with no fade/affordance hinting the rest (`03-tasks.png`).
- **N3 — Library is a menu, not a hub.** Five rows, no recents/previews
  (`07-library.png`) — thin next to the web client's pages hub.
- **N4 — Home favorites don't refresh after seeding.** The Favorites section
  rendered empty in the walk because Home loads once at shell build; there is
  no store-change listener to pick up later favorite changes (seed order is a
  harness artifact, but nothing invalidates the section either). Verify on
  device; likely needs a change-notify refresh.
- **N5 — GTK window title is "notees".** Lowercase app-id default in the
  Linux runner; set the title to "Notees".
- **N6 — Desktop (Linux) build is auth-only by design.** `AppDatabase.
  isSupported` gates Android/iOS (`lib/data/local/app_database.dart:52`), so
  the Linux build authenticates and then cannot read any content (every
  repository read requires the cache). Fine as a test vehicle; if the desktop
  runner is ever user-facing it needs the ffi backend wired in.
- **N7 — Harness:** the quick-capture step taps the shell FAB while a pushed
  route covers it (fixed: dashboard reset before the tap); the two
  awaited-modal deadlocks and the rail-blind first-sync gate are fixed in
  this pass.

## Verified good

- **Sync UX (the redesign) — code and tests.** The pull is fire-and-forget
  after first frame (`auth_provider.dart:378`); the shell renders
  immediately; the 400 ms delay-gated 3dp progress bar never flashes on fast
  pulls; catch-up fraction and snapshot byte progress drive it
  determinate; failures surface in a slim dismissible banner with
  humanized one-sentence errors + Retry; the detail sheet renders the five
  web states; a nav badge + Settings tile keep sync one glance away via a
  debounced outbox watch. 22 unit pins green (`sync_status_provider`,
  `sync_status_widgets`, `sync_error_message`, `sync_awareness`).
- **Launch is not gated on sync** — `main()` awaits only secure-storage/prefs
  init; encryption/auth initialize after the first frame; the snapshot
  download rides `receiveTimeout: Duration.zero` and asks for identity
  encoding; no modal API-error dialogs.
- **First-run/auth flow code** — server setup (with the localhost gotcha
  message), login, 2FA, workspace management, E2EE unlock re-prompt all
  present and layered correctly. (Not visually swept here — server mode needs
  live credentials; covered by the 2026-12-07 pass.)
- **Journal** (recent entries, day rows with content peeks, "Nothing written
  yet" empties), **tasks** (skeleton→content, honest empty states,
  create sheet with note/task/voice/photo modes), **quick-capture sheet**,
  **command palette with live query**, **classes list**, **settings**
  sections, **pending-uploads sheet** design.
- **Editor** — see the retraction below; renders title (rich-text field),
  formatted blocks, class pills, aliases row, Add-block ghost.

## Retracted (proved wrong during verification — do not re-file)

- **"The editor renders blank."** Three walk captures showed an empty editor;
  a targeted integration probe (temporary `editor_probe_test.dart`, removed
  after) proves the loaded body renders fully: the title, the seeded bold
  block, the Day class pill, "Aliases · 0", the Add-block ghost. The walk
  captured the frame before the async load presented. (0 `EditableText` is
  by design — the editor is `AstRichText`-based.)
- **"The shell ignores window width (rail at 430 px)."** Runs 1–2 caught the
  frame before the resize settled; run D's `01-home.png` shows the correct
  bottom `NavigationBar` at 430×932 (breakpoint `width >= 600`).
- **"The sync banner/sheets don't render."** The walk's grim captures
  consistently predate provider-driven overlay frames (app presents on its
  own schedule between fake-clock pumps). In-tree probes show the Retry
  banner built; `sync_status_widgets_test` pins the banner and all five
  sheet states. Method limitation of the external capture loop, not an app
  defect.

## Scope not covered

- **Real-server first sync / encrypted-workspace unlock** — needs the
  account password at the UI; the 2026-12-07 pass covered it live (163 MB
  restore) and its findings shipped.
- **On-device surfaces** — biometric lock, home-screen widgets, reminders,
  share receiver, background sync: no Android/iOS device attached here.
- **Light theme** — the host runs dark; the theme-mode switch exists but the
  sweep captured dark only.
- **Accessibility walk** (focus order, TalkBack), **RTL/locale**, **200%
  text** — code semantics spot-checked (banner dismiss is a Semantics
  button); no live screen-reader pass.

## Harness/capture tooling shipped in this pass

`integration_test/visual_audit_test.dart`: rail-aware first-sync gate; two
`unawaited` modal fixes (the awaited `showModalBottomSheet` futures deadlocked
the walk — they complete only at dismissal); 800 ms sheet-settle pumps;
tasks skeleton wait; dashboard reset before the Capture-FAB tap.
`.audits/2026-12-07-flutter-ux/capture-loop.sh`: the external ready/done
capture loop (niri float/resize + grim, burst of 3 per pause).
