# Phase 0 execution evidence

## Repository isolation

- Implementation branch: `android-ts-consolidation`.
- Worktree: `.worktrees/android-ts-consolidation`, created from `main` at `3bfe8713b`.
- The main checkout was at `origin/main`. Its untracked files were pre-existing audit captures and were left untouched.
- The local development relay and web containers were healthy on their documented development ports.
- Flutter remains installed and `clients/flutter` is unchanged. Flutter SDK: 3.50.2; Dart: 3.14.2; adb: 1.0.41 (37.0.3).

## Disposable workspace and credentials

The non-destructive command below was run from the main checkout so the existing runtime helper could resolve the gitignored development-stack credential path and built package artifacts:

```bash
NOTEES_API=http://127.0.0.1:8379 \
NOTEES_STACK_DIR=<checkout>/config/notees-dev \
NOTEES_RELAY_DB=<checkout>/config/notees-dev/sync/relay.db \
node scripts/reset-test-workspace.mjs
```

Result: authentication and workspace lookup succeeded; the fixed disposable test workspace `c491595f-9f94-5ade-a620-e30ed063d8d2` already existed, so the helper made no changes. No credential, session token, key, personal workspace name, or production workspace content was read into the execution record. No reset or force option was used.

## Physical-phone Flutter baseline

Device discovery at execution time:

```text
adb devices -l
List of devices attached

flutter devices
Linux (desktop) only
```

The earlier consolidation review also records that no physical Android device or emulator was attached and that absolute mobile performance, TalkBack, predictive Back, IME behavior, and native touch feel were unverified. Its Linux compositor captures and Linux/AOT measurements cannot satisfy the physical-phone requirement.

| Required baseline | Device / OS / build | Disposable dataset | Result |
|---|---|---|---|
| Cold and warm startup | Not measurable: no physical phone attached | Not created | Blocked |
| Gboard editing latency and correctness | Not measurable: no physical phone attached | Not created | Blocked |
| Push/pull/reconnect sync | Not measurable: no physical phone attached | Not created | Blocked |
| Long-list and worst-case scrolling | Not measurable: no physical phone attached | Not created | Blocked |
| Sealed checkpoint publication and restore | Not measurable: no physical phone attached | Not created | Blocked |

The available synthetic harness for the later sync/checkpoint portion is `clients/flutter/integration_test/sync_perf_probe_test.dart` with `clients/flutter/test_driver/sync_perf_probe_driver.dart`. It covers cold replay, checkpoint publication/restore, dependency drain, workflow suppression, outbox load, decrypt lag, and steady-state edits. Startup, editing, and scrolling still need physical-device scenarios and actual measurements; no timing is inferred from desktop or debug runs.

## Gate decision

Phase 0 acceptance is **blocked**: the inventory can be mapped and disposable credentials are confirmed, but the required physical-device baseline has not been recorded. Phases 1–7 have not started. Flutter remains the fallback and no retirement, CI removal, packaging removal, or plan deletion has occurred.

An independent K3.1 Pro hard-gate review returned **Not ready — do not proceed to Capacitor Phase 1**. It confirmed that the missing physical baseline is a critical acceptance gap, the Flutter tree and SDK remain intact, and the recorded credential procedure used the non-destructive development-only ensure path.

Resume by attaching and authorizing the physical Android phone, verifying it appears in `adb devices -l`, installing the approved Flutter build, and recording every row above with device model, Android OS/WebView versions, application build/commit, synthetic dataset shape and size, and raw measurements.
