import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acquireWriterLock } from "../src/core/workspace-client/writer-lock.js";

/// S5 web writer single-owner lock: one writer per workspace across tabs.
/// A fake origin-wide LockManager serializes `request` calls so the test can
/// observe queuing, per-workspace independence, and release semantics
/// without a browser.

class FakeLockManager {
  private readonly held = new Map<string, Promise<void>>();

  async request(
    name: string,
    _options: { mode: "exclusive" | "shared" },
    callback: () => Promise<void>,
  ): Promise<void> {
    // Exclusive serialization, FIFO-ish: wait for the current holder.
    while (this.held.has(name)) {
      await this.held.get(name);
    }
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held.set(name, held);
    try {
      await callback();
    } finally {
      this.held.delete(name);
      release();
    }
  }

  heldCount(): number {
    return this.held.size;
  }
}

function ctxOf(): { writerLockRelease: (() => void) | null } {
  return { writerLockRelease: null };
}

describe("acquireWriterLock (S5 web single-writer)", () => {
  let fake: FakeLockManager;

  beforeEach(() => {
    fake = new FakeLockManager();
    vi.stubGlobal("navigator", { locks: fake });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("acquires the per-workspace exclusive lock and holds it until released", async () => {
    const ctx = ctxOf();
    await acquireWriterLock(ctx, "ws-1");
    expect(ctx.writerLockRelease).not.toBeNull();
    expect(fake.heldCount()).toBe(1);
    ctx.writerLockRelease!();
    await Promise.resolve();
    expect(fake.heldCount()).toBe(0);
  });

  it("a second writer on the SAME workspace queues until the first releases", async () => {
    const first = ctxOf();
    await acquireWriterLock(first, "ws-1");
    const second = ctxOf();
    let secondAcquired = false;
    const queued = acquireWriterLock(second, "ws-1").then(() => {
      secondAcquired = true;
    });
    await Promise.resolve();
    expect(secondAcquired).toBe(false); // still queued behind the first writer
    first.writerLockRelease!();
    await queued;
    expect(secondAcquired).toBe(true);
    expect(fake.heldCount()).toBe(1); // the second writer now holds it
    second.writerLockRelease!();
  });

  it("writers on DIFFERENT workspaces do not block each other", async () => {
    const a = ctxOf();
    const b = ctxOf();
    await acquireWriterLock(a, "ws-1");
    let bAcquired = false;
    const other = acquireWriterLock(b, "ws-2").then(() => {
      bAcquired = true;
    });
    await other;
    expect(bAcquired).toBe(true);
    a.writerLockRelease!();
    b.writerLockRelease!();
  });

  it("re-acquiring for another workspace releases the previous lock", async () => {
    const ctx = ctxOf();
    await acquireWriterLock(ctx, "ws-1");
    await acquireWriterLock(ctx, "ws-2");
    expect(fake.heldCount()).toBe(1); // ws-1 released, ws-2 held
    ctx.writerLockRelease!();
  });

  it("re-acquiring the SAME workspace's lock does not queue behind itself", async () => {
    const ctx: { writerLockRelease: (() => void) | null; writerLockName?: string | null } = {
      writerLockRelease: null,
      writerLockName: null,
    };
    await acquireWriterLock(ctx, "ws-1");
    const firstRelease = ctx.writerLockRelease;
    await acquireWriterLock(ctx, "ws-1"); // must not deadlock
    expect(ctx.writerLockRelease).toBe(firstRelease); // still the one hold
    expect(fake.heldCount()).toBe(1);
    firstRelease!();
    await Promise.resolve();
    expect(fake.heldCount()).toBe(0);
  });

  it("no navigator.locks (test env / old browser) is a no-op", async () => {
    vi.stubGlobal("navigator", {});
    const ctx = ctxOf();
    await acquireWriterLock(ctx, "ws-1");
    expect(ctx.writerLockRelease).toBeNull();
  });
});
