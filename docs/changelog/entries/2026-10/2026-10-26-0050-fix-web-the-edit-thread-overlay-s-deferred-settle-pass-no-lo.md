- **fix(web): the edit-thread overlay's deferred settle pass no longer
  crashes the frame when it races teardown — the blocking gate's recurring
  unhandled error is gone.** `EditThread`'s 220 ms settling re-measure (and
  a rAF frame queued just before unmount) can run after the editing node was
  deleted — the Shift+Tab outdent and the ArrowDown/ArrowUp edit-handoff
  remount the row — or after the client closed (test teardown), and the
  store is fail-loud, so the chain read threw instead of yielding undefined;
  vitest attributed the unhandled error to whatever test happened to be
  running, which twice in a row failed an otherwise-green full web suite.
  The overlay is best-effort decoration: the chain read is now guarded (a
  torn-down chain renders no path) and the deferred schedules check a
  disposed flag. Verified by the full web suite (197 files green twice in a
  row after the fix; pre-fix it failed 2/2 with the same error, attributed
  to two different tests).
