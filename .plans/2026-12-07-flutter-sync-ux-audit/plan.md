# Flutter client — 100% UI/UX audit + a non-interrupting sync experience

Date: 2026-12-07. Scope: `clients/flutter` in this monorepo (the live Flutter
client; the standalone `notees-flutter` repo is an archived mirror, last push
2026-11-17 < monorepo clients/flutter activity 2026-12-04).

Goal: audit every screen and the whole sync experience; make sync work silently
in the background, keep the user informed without ever blocking normal use, and
converge the sync engine with the TS reference where Flutter diverges on
user-visible local-first behavior.

## Method

1. Read the sync engine + every sync-adjacent surface (done — findings below).
2. Toolchain: Flutter SDK to `~/Applications/flutter` (user-space, no sudo);
   Linux desktop target for the integration-screenshot harness; the app runs
   under niri in floating mode at controlled sizes; captures via niri's
   screenshot action; visual critique against the RosellRamos design law +
   the flutter client's own AGENTS.md design section.
3. Extend `integration_test/screenshots_test.dart` to cover every screen
   (home, tasks, journal, library, editor, search, cards, graph,
   notifications, trash/archived, settings + panes, capture sheets, node
   picker, view-mode sheet) plus the sync surfaces (catch-up overlay, offline
   banner, settings Sync section, pending-uploads sheet).
4. Fix findings in slices (one commit + changelog entry each, per the repo's
   record law). Gate: `flutter pub get` + both pub-cache patches +
   `flutter analyze` + `flutter test` (full — sync engine touched).

## Findings so far (from code reading)

### Critical — sync interrupts normal use

1. **`ApiErrorReporter` shows a modal AlertDialog for every API error ≥400**
   (`core/api/error_reporter.dart`, installed unconditionally in
   `createApiClient`). A transient server failure during background/foreground
   sync pops a blocking dialog over whatever the user is doing; dialogs stack
   per failed request. It exists "for manual testing" — it must not fire in
   normal use (log stays; dialog must go or become debug-only).
2. **No local echo until a successful push** (`SyncV2Service.enqueue` only
   writes the outbox; `_applyLocalAndRecord` runs post-push). The TS reference
   (`packages/sync/src/sync-engine.ts` `enqueue`) applies to the store
   **immediately** — "local-first … tracked in the outbox as pending until the
   server acknowledges it". Consequence today: offline quick capture → note
   invisible in Inbox/home until reconnect; offline edits don't survive an app
   restart in the UI (outbox is durable, so nothing is lost, but the UI lies).
   `_recordOperations` is replace-on-conflict and the appliers are idempotent,
   so moving the echo to enqueue time converges with the reference safely.
3. **`pull()` is not re-entrant-safe** (`_pullInFlight` set but never checked):
   cold start runs `_kickWorkspacePull` + `OfflineSync.initState._flush` +
   WS-hello pull concurrently → double catch-up traffic, watermark races.
4. **Catch-up overlay can flash on every workspace entry** even when there is
   nothing to catch up (opens at `beginCatchUp`, closes on the first page —
   a full-screen blocking flash), and its error mode renders raw
   `e.toString()` (DioException dump) to users.
5. **Editor save shows raw `e.toString()`** on failure and the snackbar in
   `OfflineSync` ("Some offline notes could not be synced: …") renders raw
   error text too.

### Awareness gap — sync is invisible when it works, invisible when it doesn't

6. No persistent, non-interrupting sync status anywhere: the shell has no
   indicator; pending outbox changes and quarantined ops are only visible in
   Settings → Sync (assets only, not ops). The web client has outbox counts;
   Flutter has none. Add a subtle settings-gear badge + a Sync status tile
   (counts, humanized last error, sync-now).

### Audit checklist for the visual pass

- Every screen at phone size (412×915) + one wide check (rail breakpoint ≥600).
- Design law: monochrome base, Advance Green accent only for
  selected/badges/primary/status; cards r20 outline 10%; sheets r28; state
  feedback (hover/focus/pressed/loading); no bare dialogs; empty states;
  touch targets; skeletons vs spinners; overflow/ellipsis; dark theme sanity.
- Sync surfaces specifically: overlay (progress + error arms), offline banner,
  settings Sync section, pending-uploads sheet, capture-sheet offline copy.

## Slices

- **A — sync non-interruption**: findings 1–5 (dialog removal/gating,
  enqueue-time local echo convergence, pull re-entrancy guard, overlay
  anti-flash + humanized errors, editor/snackbar error copy). Tests: extend
  flush/pull suites; new local-echo pins; pull-guard pins.
- **B — sync awareness**: settings-gear badge with pending/quarantined count,
  Settings → Sync status tile (counts + last error + sync now), web-parity
  copy. Tests: provider pins + widget tests.
- **C — visual audit fixes**: whatever the captures show, largest violations
  first; capture loop until clean; final captures attached.
- Changelog entry per slice; landing on `main` per the repo's workflow
  (commit + push standing authorization).

## Notes

- Flutter SDK was previously on this host at 3.44.6 (predates the dependency
  floor, per the 2026-11-24 changelog posture) and is gone; installing current
  stable to `~/Applications/flutter` fixes the local gate.
- `clients/flutter/docs/plan-sync-parity.md` slices A–C all landed 2026-11-10;
  no open sync-parity plan remains — this audit is the follow-up.
