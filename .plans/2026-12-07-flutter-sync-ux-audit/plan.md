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

## Landed (2026-12-07, commits on main)

The audit's sync findings landed as a series of commits (newest first):
`5942bd492` snapshot-image class_member mapping · `bd66aca27` mention
read-tolerance · `4df36fad4` IN-batching · `820177731` snapshot identity
encoding · `5173de5c8` accent pin + ffi restore · `ae68f1d18` disposed
guard · `3a6ae0107` banner Semantics fix · `d57d7caeb` the big one. The
chronicle of what each fixed and why is the flutter client's CHANGELOG
(`clients/flutter/CHANGELOG.md`, 2026-12-07 entries); the highlights:

- **The blocking catch-up lock is gone** (user directive: match the web
  client). `CatchUpOverlay` deleted; sync runs in the background with a
  delay-gated top progress bar (catch-up fraction + snapshot byte
  progress), a slim dismissible humanized error banner with Retry, and a
  sync detail sheet with the web hero's five states, plus a nav badge +
  Settings → Sync status tile fed by a debounced outbox watch.
- **The "stuck in catching up" root cause chain** (each link found by the
  live walk against the operator's workspace, each a real production bug):
  1. 163 MB restore ran silently indeterminate behind a blocking overlay
     with a 30 s receive timeout (redesign + no-timeout options + byte
     progress).
  2. The server gzips the checkpoint blob; the strict completeness check
     compared decoded bytes against the gzipped wire length → every
     restore failed (`Accept-Encoding: identity` + check stands down under
     content-encoding).
  3. The restore readers built one `IN (…)` per node → SQLite variable cap
     on large workspaces (batching helper across all workspace-scaling
     queries).
  4. The mention parser rejected the log's retired `text`/`displayText`
     keys at read time → mid-pull `FormatException` (read-tolerant, never
     stored).
  5. The snapshot-image build copied `class_member_set` verbatim across
     the `node_uuid`→`node_id` schema split → client checkpoints silently
     never uploaded (explicit mapping).
- **Engine fixes from the code audit**: local-first echo at enqueue (TS
  `enqueue` parity), synchronous pull re-entrancy guard, `ApiErrorReporter`
  modal dialogs removed, humanized errors, progress callbacks guarded
  against a disposed provider.
- **Accent contract pinned**: the progress bar follows
  `colorScheme.primary` for any selected accent (test across green /
  brown / blue).
- **Gate**: `flutter analyze` clean, `flutter test` 1453 green, changelog
  entries in `clients/flutter/CHANGELOG.md`.

## Notes

- Flutter SDK installed to `~/Applications/flutter` (3.50.2 / Dart 3.14.2 —
  the previous local SDK predated the dependency floor, per the
  2026-11-24 changelog posture); cmake 4.2.1 to `~/Applications/cmake` (no
  sudo). The Linux desktop target + niri floating window + the
  ready/done-file handshake in `integration_test/visual_audit_test.dart` is
  the visual-audit harness (capture loop: this folder's `capture-loop.sh`).
- Audit mode runs against the real `Notas` workspace via env vars
  (`NOTEES_AUDIT_SERVER/USER/PASSWORD/WORKSPACE`) — read-only: no capture,
  task, or rebuild row is ever confirmed; only the app's own boot behavior
  writes (e.g. the daily journal).
- **Leak cleanup** (user request): the workspace UUID that was hardcoded in
  48 files of the public `notees` repo (+ two private skill repos) was
  scrubbed to placeholders and the git histories rewritten (BFG /
  filter-branch + force-push). Verified no ref on any remote exposes it.
  Sibling clones must re-fetch/reset; GitHub may cache old commits by SHA.
- `clients/flutter/docs/plan-sync-parity.md` slices A–C all landed 2026-11-10;
  no open sync-parity plan remains — this audit is the follow-up.
