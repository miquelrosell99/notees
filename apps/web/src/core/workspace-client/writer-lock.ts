/**
 * S5 web writer single-owner lock: one WRITER per workspace across tabs.
 *
 * Every tab spawns its own writer worker over the same OPFS-backed derived
 * store; two live writers on one workspace would race the projection. The
 * Web Locks API is origin-wide and coordinates across tabs AND workers, so
 * the writer holds an exclusive `notees:writer:<workspaceId>` lock for its
 * whole lifetime: a second tab's writer WAITS on the same lock before its
 * engine prepares (queued, not refused — the plan's single-owner contract),
 * and a crashed/killed worker releases automatically (Web Locks are
 * agent-scoped). Readers take no lock — reader replicas are unchanged.
 *
 * Test environments without `navigator.locks` get a no-op (single-tab
 * ownership only), which keeps the whole web suite green under jsdom.
 */

/** Acquire (or queue for) the workspace writer lock; release any previous. */
export async function acquireWriterLock(
  ctx: { writerLockRelease: (() => void) | null; writerLockName?: string | null },
  workspaceId: string,
): Promise<void> {
  const name = `notees:writer:${workspaceId}`;
  // Re-entrant per workspace: a second prepare for the workspace this worker
  // already holds must NOT queue behind its own lock (that deadlocks the
  // engine open).
  if (ctx.writerLockName === name) return;
  ctx.writerLockRelease?.();
  ctx.writerLockRelease = null;
  ctx.writerLockName = null;
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (locks === undefined) return;
  let releaseHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  let signalAcquired!: () => void;
  const acquired = new Promise<void>((resolve) => {
    signalAcquired = resolve;
  });
  // The request promise settles only when `held` does (worker close); the
  // acquisition signal fires inside the callback — once the lock is ours.
  void locks
    .request(`notees:writer:${workspaceId}`, { mode: "exclusive" }, () => {
      signalAcquired();
      return held;
    })
    .catch(() => undefined);
  await acquired;
  ctx.writerLockRelease = () => {
    ctx.writerLockName = null;
    releaseHeld();
  };
  ctx.writerLockName = name;
}
