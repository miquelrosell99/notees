# Notees Android TypeScript consolidation

## Decision

Move toward **one TypeScript engine** behind a **Capacitor Android** native
shell and the existing **Tauri desktop** shell. Build a phone-specific React
UI over `@notees/{protocol,domain,store,sync,query}` and the web design
system. Keep Flutter untouched as the fallback until the replacement proves
the owner's daily Android flows and checkpoint production on a physical
phone.

No Flutter target, source, CI workflow, packaging file, or release tag is
deleted during the spike. The earlier UI implementation proposal is replaced
by this migration plan; the pill-only override remains removed.

Evidence and corrections: `.audits/2027-01-02-flutter-ui-evolution/consolidation-assessment.md`.

## Architecture contract

- **One domain engine:** `@notees/protocol`, `@notees/domain`,
  `@notees/store`, `@notees/sync`, and `@notees/query` are imported directly
  by web, Tauri, and Android. There is no Dart port and no native-to-domain
  bridge protocol.
- **Android shell:** `clients/android` owns Capacitor config, Gradle,
  manifests, and small native plugins. It is a pnpm workspace project.
  Current stable resolved at planning time: Capacitor **9.2.1**; resolve and
  exact-pin again at implementation time.
- **Mobile UI:** a dedicated Vite entry under `apps/web/src/mobile/` with
  phone-first navigation and feature slices. It reuses the app-owned kit and
  generated tokens where they fit; it does not mount desktop admin screens.
- **Storage:** try the existing Worker + sqlite-wasm/OPFS path first. If the
  physical-device gate fails, implement one `StoreBackend` adapter using a
  reviewed SQLite plugin, with the same SQL semantics, fixture replay, and
  canonical snapshot bytes. The adapter is not a second domain engine.
- **Native extras:** small Capacitor plugins/Kotlin bridges for share intake,
  biometric/Keystore custody, notifications, and any retained widgets or
  recording features. Plugin calls cross the native boundary only for
  platform capabilities, never for appliers or semantic state.
- **Release targets:** browser + Tauri desktop + Capacitor Android. Preserve
  the existing release signing infrastructure and introduce a Capacitor APK
  pipeline before Flutter retirement.
- **Fallback:** if the hard gates fail, keep Flutter with full applier
  lockstep. Narrow non-essential UI if useful, but do not accept incomplete
  derived state or checkpoint production.

## Migration gates

### Gate A — Offline durability on a physical Android phone

Build a minimal shell that imports the TS packages directly and prove:

- OPFS Worker availability in the Capacitor secure context.
- Offline writes survive force-close, process kill, cold restart, and 20
  repeated open/edit/kill cycles with no lost operation or duplicated outbox.
- Airplane-mode cold boot reads local bytes and presents pending work
  honestly.
- `navigator.storage.persist()` result and actual storage behavior are
  recorded. No durability claim relies on API presence alone.
- A large synthetic test workspace replays and restores within the recorded
  memory/frame budget, without using the owner's live workspace.
- If OPFS fails, the alternate `StoreBackend` adapter reproduces canonical
  snapshots and fixture outcomes byte-for-byte before proceeding.

**Stop condition:** if durable local state or the adapter cannot be proven,
stop and keep Flutter.

### Gate B — Real editing with Gboard and hardware keyboards

Exercise the real outliner, not a text-field demo:

- Composition, autocorrect, selection handles, cursor placement, and long
  Unicode text.
- Enter split, Shift+Enter, Backspace/Delete join, indent/outdent, paste,
  multi-block selection and ordered drag, undo/redo.
- Local `object.update` and `object.text.merge` operations converge with the
  TS reference and CLI fixtures, including concurrent edits from another
  client.
- Hardware keyboard Back/system navigation, editor focus retention, and
  visible IME insets work on phone and tablet/foldable sizes.

**Stop condition:** if editing duplicates, loses, or corrupts content, or the
interaction is not daily-usable after focused iterations, stop and keep
Flutter.

### Gate C — Sync, checkpoint, and custody fidelity

Against the disposable test workspace on the dev relay:

- Complete E2EE pull/push and offline outbox drain, including reconnect.
- Publish a sealed canonical checkpoint only when the projection is fresh,
  `verifiedSeq >= cursorSeq`, and the outbox is empty; validate `upToSeq`.
- Restore that checkpoint after a wipe and reproduce the reference projection
  and manifest digests.
- Rotate workspace epochs and retire old keys only after the checkpoint
  covers the required head.
- Keystore-backed custody and biometric lock/unlock survive process kill.
- Android 17 local-network permission works for self-hosted LAN relay access;
  deny/grant behavior has an actionable explanation.
- No secret or plaintext content appears in logs, native storage, or network
  traffic outside the sealed paths.

**Stop condition:** any checkpoint, key-custody, or convergence failure stops
the cutover.

### Gate D — Daily mobile flows and accepted scope

Use the TS Android client as the daily Android client and prove:

- Capture/Inbox, Journal, Tasks and recurrence, outliner editor, search,
  backlinks/properties read+edit, sync status and recovery, settings and key
  custody.
- Incoming text and multi-image shares work before authentication and across
  process death, with safe content-URI handling.
- Offline quick capture, reminders, background refresh, and local asset
  upload/retry work.
- TalkBack, 1.3×/2× text, reduced motion, light/dark/OLED, touch targets,
  tablet/foldable layout, and profile performance pass on the physical phone.
- Startup, search, editor input, scrolling, snapshot restore, memory, and
  battery/network use meet the baseline recorded during the spike.
- Deferred items are explicit owner decisions: Pivot/Gantt and admin
  registries may remain browser-only; home-screen widgets, overlay capture,
  and background microphone recording require either a working native bridge
  or explicit acceptance that they are absent.

**Stop condition:** a required daily flow is absent or a deferred feature is
not explicitly accepted before deletion.

## Implementation phases

### Phase 0 — Decision preparation, no deletions

- Inventory current Flutter native features and classify each as required,
  deferrable, or browser-only. Keep the classification in this plan current.
- Measure Flutter startup/editing/sync baselines on the same physical phone
  and fixture used for the TS candidate.
- Scaffold `clients/android` and `apps/web/src/mobile/` behind an internal
  build flag. Resolve and exact-pin Capacitor and reviewed plugins, generate
  lockfiles, and record plugin licenses/maintenance.
- Use only disposable test workspaces. Do not touch production workspace
  state or the owner's live data.

Acceptance: a minimal Android shell imports the TS packages directly and the
measurement harness is ready. Flutter remains the installed daily client.

### Phase 1 — Hard-gate spike

Implement Gates A–C in thin vertical slices:

1. Worker/OPFS durable store and process-kill harness.
2. Real outliner editing with TS operations and fixture verification.
3. Sync/checkpoint/epoch/custody behavior and basic native share/biometric
   paths.

Keep the code review focused on these risks. Do not build Pivot, Gantt,
plugin administration, or desktop navigation during the spike.

Acceptance: all hard gates pass on the physical phone, or the migration
stops here and Flutter remains the supported Android client.

### Phase 2 — Mobile product slice

- Build phone-first Home/Inbox, Journal, Tasks, editor, Search, sync detail,
  and Settings using the app-owned kit and generated tokens.
- Reuse web domain/read/write adapters and tests. Keep mobile-only
  composition separate from desktop routes instead of branching every
  component with viewport conditionals.
- Add local notifications/reminders, share intake, background refresh, and
  asset upload recovery.
- Implement only the native extras explicitly retained in Phase 0.
- Produce CI debug APKs and the native capture/performance/accessibility
  matrix.

Acceptance: Gate D passes, including a real daily-use period with offline
reopen and checkpoint restore. Document accepted scope before cutover.

### Phase 3 — One coordinated cutover

After Phase 2 is green:

- Delete `clients/flutter` in one change. Full history remains in Git;
  `flutter-v*` tags remain on the remote.
- Remove Flutter legs from fixture/CI/release workflows, Flutter packaging,
  release documentation, and Flutter-specific skill guidance.
- Replace them with the Capacitor Android CI/signing/release path and the
  already validated build commands.
- Update root `AGENTS.md`, `README.md`, `docs/`, `docs/developers/`,
  `packages/protocol/SCHEMA.md` and `WIRE.md`, the Notees development and
  operations skills, feature-status records, and client inventories.
- Record the ADR-002 Flutter-scope reversal in a new workspace-level ADR.
- Preserve Tauri desktop and its existing AppImage packaging.
- Retire this plan folder once the cutover, docs, and changelog record land.

The final tree has one TS operation engine and no Flutter compatibility
layer, release path, or maintenance tail. Flutter remains available in Git
history if the old release needs inspection.

## Verification matrix

| Area | Required evidence |
|---|---|
| Protocol/domain | Existing TS fixtures and convergence vectors pass; derived projections and canonical snapshot digests match. |
| Storage | Force-close/process-kill/offline cycles, OPFS read-back health, alternate-backend parity if used. |
| Editor | Gboard + hardware keyboard scenarios, RGA/structural operation fixtures, concurrent edit convergence. |
| Sync/checkpoints | Freshness/purity gates, `upToSeq`, restore, epoch rotation, old-key retirement. |
| Native | Share text/multi-image, biometric/Keystore, notifications, LAN permission, retained Kotlin bridges. |
| UX | TalkBack, 1.3×/2× text, reduced motion, light/dark/OLED, phone/tablet/foldable captures. |
| Performance | Profile startup, query, editing, scroll, memory, battery/network comparison against the Flutter baseline. |
| Repository | Full root and Android gates, docs links/changelog checks, CI debug and signed release APK smoke. |

## Current state

Implementation is paused at the planning stage. The worktree contains only
planning edits and two uncommitted accessibility test files from the stopped
UI approach; no production Flutter source has been changed or landed.
