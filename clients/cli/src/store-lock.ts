/**
 * The persistent-projection lock — one live writer per workspace store file.
 *
 * Every PERSISTENT opener of `<storeDir>/<workspaceId>.db` (`notees serve`,
 * interactive `notees shell`, `notees sync` / `sync status` / `auth unlock`,
 * and `--offline` one-shots that read the durable projection) acquires this
 * lock first; ephemeral one-shot projections never touch the persistent file
 * and never lock. A second live process loses with exit 4 (conflict) — two
 * engines rewriting one derived SQLite file is exactly the race the lock
 * exists to prevent. The lock file carries the holder pid; a stale lock
 * (holder dead) is stolen, so crash residue cleans itself on the next
 * acquire. Acquisition is reference-counted per path so one process may open
 * the persistent store repeatedly (sequential one-shots in one CLI run, or
 * shell + serve in one process); the file is unlinked only at the final
 * release, and only ever our own lock file — never a live store inode.
 */

import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { CliError, EXIT } from "./exit-codes.js";

interface HeldLock {
  fd: number;
  refs: number;
}

const HELD = new Map<string, HeldLock>();
const EXIT_CLEANUPS: Array<() => void> = [];
let exitHookRegistered = false;

/** Register a synchronous cleanup for process exit (temp dirs, fds). */
export function registerExitCleanup(cleanup: () => void): void {
  EXIT_CLEANUPS.push(cleanup);
  registerExitHook();
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  // One-shot commands never call close(): release every held lock and every
  // registered temp projection at process exit so the next process never
  // sees a stale self-lock and /tmp does not accumulate workspace copies.
  // Synchronous — the exit hook cannot await.
  process.once("exit", () => {
    for (const held of HELD.values()) {
      try {
        closeSync(held.fd);
      } catch {
        // the fd is already gone — nothing to release
      }
    }
    HELD.clear();
    for (const cleanup of EXIT_CLEANUPS.splice(0)) {
      try {
        cleanup();
      } catch {
        // best-effort cleanup only
      }
    }
  });
}

export function acquireStoreLock(
  storeDir: string,
  workspaceId: string,
  options: { exclusive?: boolean } = {},
): string {
  mkdirSync(storeDir, { recursive: true });
  const lockPath = join(storeDir, `${workspaceId}.store.lock`);
  const held = HELD.get(lockPath);
  if (held !== undefined) {
    // Same-process re-entry is the norm for sequential one-shot opens; a
    // long-lived OWNER (serve) still refuses a second exclusive acquisition
    // in the same process (two bridges on one store race the projection).
    if (options.exclusive === true) {
      throw new CliError(
        EXIT.conflict,
        "this process already holds this workspace's persistent store — close the running session first",
        { lockPath, holderPid: process.pid },
      );
    }
    held.refs += 1;
    return lockPath;
  }
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || (error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    let holder = Number.NaN;
    try {
      holder = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    } catch {
      // unreadable lock file: treat as stale and steal below
    }
    if (Number.isInteger(holder) && holder > 1 && holder !== process.pid && isProcessAlive(holder)) {
      throw new CliError(
        EXIT.conflict,
        `another notees process holds this workspace's persistent store (pid ${holder}) — ` +
          "close it (or remove the stale lock after confirming the process is gone)",
        { lockPath, holderPid: holder },
      );
    }
    rmSync(lockPath, { force: true });
    return acquireStoreLock(storeDir, workspaceId);
  }
  writeFileSync(fd, String(process.pid));
  HELD.set(lockPath, { fd, refs: 1 });
  registerExitHook();
  return lockPath;
}

/** Release one acquisition; the lock file is unlinked at the final release. */
export function releaseStoreLock(lockPath: string): void {
  const held = HELD.get(lockPath);
  if (held === undefined) return;
  held.refs -= 1;
  if (held.refs > 0) return;
  HELD.delete(lockPath);
  try {
    closeSync(held.fd);
  } catch {
    // already closed — the fd map is the source of truth
  }
  rmSync(lockPath, { force: true });
}

/** Test/diagnostic seam: is the persistent store currently locked (any process)? */
export function isStoreLocked(storeDir: string, workspaceId: string): boolean {
  try {
    readFileSync(join(storeDir, `${workspaceId}.store.lock`), "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * TEST-ONLY: drop every in-process lock acquisition without unlinking (the
 * caller wipes the store dir). Each `run()` invocation in the CLI suite
 * simulates a fresh process — a real process exits, the exit hook releases
 * its locks, and the next process starts with an empty HELD map. Tests that
 * never call close() would otherwise leak acquisitions across cases and
 * mask the foreign-holder path.
 */
export function resetHeldStoreLocksForTests(): void {
  for (const held of HELD.values()) {
    try {
      closeSync(held.fd);
    } catch {
      // already closed
    }
  }
  HELD.clear();
}
