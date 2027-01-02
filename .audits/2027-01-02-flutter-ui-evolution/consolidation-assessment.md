# TypeScript consolidation assessment

Date: 2027-01-02. Revision assessed: `4fe0b1996`.

## Recommendation

Adopt a **TypeScript/React core with a Capacitor Android shell and a
phone-specific UI**, keep Tauri for desktop, and retire the Flutter client
only after a physical-device, daily-flow migration gate passes. Do not delete
`clients/flutter` during the spike. The operation log, E2EE key custody,
appliers, RGA editor behavior, canonical checkpoints, and fixture corpus stay
authoritative throughout.

This is the strongest long-term simplification for a solo developer using AI:
Notees's checkpoint-producing op-log architecture makes partial second-engine
maintenance unsafe, and verification is already the limiting resource. The
migration must not exchange that structural problem for a permanent
React-plus-Dart-plus-Kotlin maintenance tail.

## Evidence from this repository

- `clients/flutter/lib` contains **122,610 lines across 360 Dart files**;
  `lib/domain/` alone contains **43,251 lines across 109 files**. The second
  engine is substantial, not a thin Android wrapper.
- In the 90 days since 2026-10-04, `apps/web/src` has **1,130 commits** and
  **7,842 file touches**; `clients/flutter/lib` has **173 commits** and **810
  file touches**. The supplied higher touch counts were not reproduced, but
  the web-velocity argument remains valid.
- TS derived schema is **45** (`packages/store/src/schema.ts:31`); Flutter
  opens DB version **55** (`clients/flutter/lib/data/local/app_database.dart:272-309`),
  not 51.
- Flutter checkpoint production defaults on and is guarded by fresh projection
  health, `verifiedSeq >= cursorSeq`, zero unacknowledged outbox rows, and no
  remote quarantine/deferred rows (`sync_v2_service.dart:248-253`). The
  throttle constants are 6 hours / 50,000 ops (`:336-342`). A client that
  cannot apply every op cannot safely publish at that head.
- `snapshotUploadEnabled: false` already disables publication without
  disabling push/pull (`:248-253`, `:2460-2574`). Disabling publication is a
  possible containment measure, not a useful long-term answer to lockstep:
  unknown op families still stop faithful replay and current-state work.
- `packages/store` already has three backends behind `StoreBackend`
  (better-sqlite3, sql.js, sqlite-wasm OPFS). A native Android SQLite adapter
  is a bounded backend option, not a reason to port domain logic.
- Web startup already has a loud in-process fallback and an OPFS write/read
  durability probe (`apps/web/src/ui/app/storeMode.ts`,
  `apps/web/src/worker/storage-probe.ts`). `navigator.storage.persist()` is
  not currently requested. Capability detection alone does not prove
  process-kill durability.
- Only three web files currently match the responsive query register
  (`overlay-hooks.ts`, `NodeCollectionToolbar.tsx`, `useMediaQuery.ts`, seven
  occurrences). The desktop UI should not be squeezed into a WebView.
- Both packaging claims are true in different paths: `packaging/arch/PKGBUILD`
  repackages the Tauri AppImage; `clients/flutter/packaging/arch/PKGBUILD`
  builds a separate Flutter Linux desktop client from source.
- Android currently carries real Kotlin: home-screen widgets, recording
  foreground service, intent/share receivers, and overlay capture. Capacitor
  removes Dart lockstep, not these native bridges.
- No Capacitor code exists in the current tree.

## Corrections to the proposal as written

- **Capacitor 8 is not current stable.** npm resolves
  `@capacitor/core`, `@capacitor/android`, and `@capacitor/cli` to **9.2.1**.
  Resolve and exact-pin versions again when the spike starts.
- `@capacitor/sqlite` does not exist. The community package is
  `@capacitor-community/sqlite` (9.0.0 resolved), to be evaluated only if
  OPFS fails.
- Capacitor's official **Share** API sends content. It is not the incoming
  share receiver. `@capgo/capacitor-share-target` 9.0.2 is one candidate;
  Capawesome's alternative requires its cloud registry/plan. Intent filters
  and multi-image/pre-auth custody still need testing.
- `@capacitor-community/biometric` does not exist. The evaluated third-party
  candidate is `capacitor-native-biometric` 4.2.2.
- `@aparajita/capacitor-secure-storage` 9.0.0 is available for custody. Its
  maintenance, cipher/Keystore behavior, and migration path must be reviewed
  before use.
- Current Capacitor config defaults Android to **HTTPS**, not HTTP. Localhost
  is the secure-context host; the scheme can be configured. `androidScheme`
  is not a durability guarantee.
- OPFS synchronous access handles are worker-only. Browser compatibility data
  points to Chrome/Android 109, but actual Android WebView support, quota,
  eviction, and process-kill persistence must be proven on the target phone.
- `navigator.storage.persist()` is only a request; the browser may refuse.
  It is not a backup guarantee.
- Capacitor 9 adds an **ACCESS_LOCAL_NETWORK** requirement on Android 17 for
  LAN access. Self-hosted relay discovery/onboarding must include this flow.

## Why the second-engine argument is decisive here

A read-only companion can sometimes lag a protocol. Notees's Flutter client
is not read-only: it applies local operations, decrypts and replays remote
ones, and publishes canonical checkpoints at `upToSeq`. Once an op family is
unknown, preflight correctly refuses to proceed; continuing to publish would
be false authority. Every meaningful new op therefore requires a Dart port,
fixture replay, and physical verification. Freezing checkpoint publication
can contain one edge case but cannot make an incomplete client a useful
long-term target.

AI accelerates both ports and feature delivery, which amplifies the tax. The
cost is not writing Dart; it is proving two key custody paths, two CRDTs,
two SQLite migrations, and two lifecycle models on every change. One TS core
lets protocol/domain/store/sync/query work land once for browser, Tauri, and
Android. It also gives AI features a single SDK/tool-loop home.

## Architecture choice

| Option | Assessment |
|---|---|
| **Capacitor Android + shared TS core + mobile-specific React UI** | **Recommended.** One domain/sync/CRDT/E2EE implementation, good fit with existing Vite/OPFS worker stack, practical native-plugin path. |
| Capacitor shell around unchanged desktop web UI | Reject beyond the first shell spike. Desktop navigation/admin composition is unsuitable for phones. |
| Notion-style native Home/Search + WebView editor + native SQLite/IPC | Reject. Creates native↔TS protocol and lifecycle lockstep, the same class of cost being removed. |
| AppFlowy-style Rust core + Flutter UI | Reject. Replaces the Dart port with a larger protocol/domain/store rewrite. |
| Tauri mobile for Android | Viable runner-up, but Capacitor's plugin/share/intent ecosystem is the better fit for this migration. Keep Tauri desktop. |
| Keep Flutter with a smaller UI | Acceptable only as the failure fallback, and it still requires full applier lockstep and checkpoint purity. It does not solve second-engine maintenance. |

[Logseq's Capacitor configuration and mobile module](https://github.com/logseq/logseq/tree/master/src/main/mobile)
are useful architectural precedents for a dedicated mobile entry. They do not
prove Notees's RGA editor or durability will work. Obsidian is evidence that
WebView editing can be viable, not evidence for this migration's performance.

## Hard migration risks

1. **Gboard and the RGA outliner.** Composition, autocorrect, selection
   handles, Enter split/Backspace join, multi-block drag, external keyboards,
   undo, and concurrent `object.text.merge` behavior must be exercised on a
   real phone. A desktop DOM demo is insufficient.
2. **Durable offline state.** OPFS/Worker support, large snapshots, atomic
   outbox persistence, force-close/reopen, process kill, and airplane-mode
   cold boot must work. The fallback is a `StoreBackend` adapter over a
   reviewed SQLite plugin with the same SQL semantics and byte-parity tests.
3. **Checkpoint and key custody.** The spike must prove sealed checkpoint
   publication and restore, not just local reads: `upToSeq`, key epochs,
   outbox purity, projection health, old-key retirement, and replay against
   the reference fixtures.
4. **Native extras.** Share intake, biometric lock, Keystore custody,
   notifications, home-screen widgets, overlay capture, and background mic
   each have different maturity. Plugins reduce work but do not remove
   manifest, lifecycle, permission, or security testing.
5. **Temporary third UI.** During the spike there will be web desktop,
   Flutter Android, and Capacitor Android. Time-box the spike by acceptance
   criteria and stop if the hard gates fail; do not turn the third UI into a
   product line.

## Verdict

Proceed with the spike. The long-term architecture is right, and the exit
ramp is cheap because Flutter remains untouched. Deletion becomes justified
only after the TS Android client proves the actual daily flows and
checkpoint-producing behavior that make the current lockstep necessary.
