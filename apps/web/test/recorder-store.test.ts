/**
 * recorderStore — the recorder's burden-of-proof pins: the state machine
 * (start/pause/resume/stop/cancel), the stash-based save hand-off, and the
 * permission failure path. jsdom has no MediaRecorder/getUserMedia, so the
 * store runs over a fake engine (the same seam the device engine implements).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRecorderStoreForTest,
  type RecorderSnapshot,
} from "../src/features/record/recorder-store.js";
import { PermissionError, type RecorderEngine } from "../src/features/record/recorder-engine.js";

class FakeEngine implements RecorderEngine {
  permission = true;
  starts = 0;
  stops = 0;
  pauses = 0;
  resumes = 0;
  levelValue = 0.5;
  blob: Blob | null = new Blob(["bytes"], { type: "audio/webm" });

  async requestStream(): Promise<void> {
    if (!this.permission) throw new PermissionError();
  }
  start(): void {
    this.starts++;
  }
  pause(): void {
    this.pauses++;
  }
  resume(): void {
    this.resumes++;
  }
  async stop(): Promise<Blob | null> {
    this.stops++;
    return this.blob;
  }
  level(): number {
    return this.levelValue;
  }
  dispose(): void {}
}

describe("recorderStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(permission = true) {
    const engine = new FakeEngine();
    engine.permission = permission;
    const created = createRecorderStoreForTest(engine);
    let snapshot: RecorderSnapshot = created.getSnapshot();
    created.subscribe(() => {
      snapshot = created.getSnapshot();
    });
    return { engine, store: created.store, snapshot: () => snapshot };
  }

  it("state machine: start → recording, pause freezes the clock, resume continues", async () => {
    const { engine, store, snapshot } = setup();
    await store.start("node-1");
    expect(snapshot().phase).toBe("recording");
    expect(snapshot().nodeId).toBe("node-1");
    expect(engine.starts).toBe(1);

    vi.advanceTimersByTime(2000);
    expect(snapshot().elapsedMs).toBeGreaterThanOrEqual(2000);

    store.pause();
    expect(snapshot().phase).toBe("paused");
    const frozen = snapshot().elapsedMs;
    vi.advanceTimersByTime(2000);
    expect(snapshot().elapsedMs).toBe(frozen);
    expect(engine.pauses).toBe(1);

    store.resume();
    expect(snapshot().phase).toBe("recording");
    expect(engine.resumes).toBe(1);
  });

  it("start while live fails loud", async () => {
    const { store } = setup();
    await store.start("node-1");
    await expect(store.start("node-2")).rejects.toThrow(/already live/);
  });

  it("permission denied surfaces without touching the recorder", async () => {
    const { engine, store, snapshot } = setup(false);
    await expect(store.start("n")).rejects.toBeInstanceOf(PermissionError);
    expect(engine.starts).toBe(0);
    expect(snapshot().phase).toBe("idle");
  });

  it("requestSave stops the take and stashes the blob with its node", async () => {
    const { engine, store, snapshot } = setup();
    await store.start("node-9");
    await store.requestSave();
    expect(engine.stops).toBe(1);
    expect(snapshot().phase).toBe("idle");
    expect(snapshot().pendingSave?.nodeId).toBe("node-9");
    expect(snapshot().pendingSave?.blob.size).toBeGreaterThan(0);
    store.clearPendingSave();
    expect(snapshot().pendingSave).toBeNull();
  });

  it("cancel discards without a stash", async () => {
    const { engine, store, snapshot } = setup();
    await store.start("n");
    await store.cancel();
    expect(engine.stops).toBe(1);
    expect(snapshot().phase).toBe("idle");
    expect(snapshot().pendingSave).toBeNull();
  });

  it("an empty take saves nothing", async () => {
    const { engine, store, snapshot } = setup();
    engine.blob = new Blob([], { type: "audio/webm" });
    await store.start("n");
    await store.requestSave();
    expect(snapshot().pendingSave).toBeNull();
  });
});
