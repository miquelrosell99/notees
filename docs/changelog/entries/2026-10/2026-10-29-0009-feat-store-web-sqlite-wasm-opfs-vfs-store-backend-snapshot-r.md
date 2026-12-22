- **feat(store,web): sqlite-wasm OPFS-VFS store backend — snapshot restore
  stops holding the whole image in the WASM heap.** Third `StoreBackend`
  behind the `db.ts` seam (`packages/store/src/adapters/sqlitewasm.ts`, export
  `@notees/store/sqlitewasm`), implementing the streamed-snapshot-restore
  proposal's option 3: the official `@sqlite.org/sqlite-wasm` build opens the
  workspace OPFS file through the `opfs` VFS, so DB pages live in OPFS and
  only the working set touches WASM memory. Restore is STAGED ASYNC — the new
  `StoreBackend.restoreAsync` + `Store.restoreAsync` (sync restore preserved
  for better-sqlite3/sql.js and every sync caller) writes the (gzipped)
  snapshot bytes into the OPFS file and opens by name: the memory cliff that
  OOM-crashed the headless renderer twice during the 2026-10-29 redeploy is
  gone. The official build ships FTS5, so this backend declares `ftsModule
  "fts5"` and the restore-time FTS repair re-serialize path never fires for
  it; persistence rides the VFS (the worker skips its whole-file export
  persist via the new `persistent` WorkerCore option). The store worker
  prefers the new backend whenever the `opfs` VFS initializes and falls back
  to sql.js + whole-file OPFS persistence on ANY unavailability (init failure,
  no VFS, no `sqliteWasmUrl`), byte-identical from the core's perspective; an
  existing sql.js-written OPFS file opens directly (same SQLite format). The
  store suite now runs every adapter test against all THREE backends (the
  corpus convergence tests included), plus a focused adapter spec
  (`test/sqlitewasm.test.ts`: FTS5 declaration, serialize/restore round-trip,
  staged-restore contract, reset). GTK/Flutter check: native SQLite clients,
  unaffected (the change is the web worker's backend selection). Docs:
  architecture.md §6 (three adapters, staged restore), the module map,
  AGENTS.md's store line. Verified: store suite across all backends + the
  focused spec, full gate green.
