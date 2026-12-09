/**
 * Recording bookmarks — the convention's pins: the flag captures the
 * elapsed time, the save stash carries the markers, and the parser round-
 * trips the "⚑ m:ss [label]" block text the player reads back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRecorderStoreForTest,
  type RecorderSnapshot,
} from "../src/features/record/recorder-store.js";
import {
  formatBookmarkTime,
  parseBookmarkText,
} from "../src/features/record/RecordingSaveHost.js";
import type { RecorderEngine } from "../src/features/record/recorder-engine.js";

class FakeEngine implements RecorderEngine {
  async requestStream(): Promise<void> {}
  start(): void {}
  pause(): void {}
  resume(): void {}
  async stop(): Promise<Blob | null> {
    return new Blob(["x"], { type: "audio/webm" });
  }
  level(): number {
    return 0;
  }
  dispose(): void {}
}

describe("recording bookmarks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flag() marks the current elapsed time and the save stash carries the markers", async () => {
    const created = createRecorderStoreForTest(new FakeEngine());
    let latest: RecorderSnapshot = created.getSnapshot();
    created.subscribe(() => {
      latest = created.getSnapshot();
    });
    const snapshot = () => latest;

    await created.store.start("node-1");
    vi.advanceTimersByTime(34_000);
    created.store.flag();
    vi.advanceTimersByTime(5_000);
    created.store.flag("Key point");

    expect(snapshot().bookmarks).toEqual([
      { seconds: 34 },
      { seconds: 39, label: "Key point" },
    ]);

    await created.store.requestSave();
    expect(snapshot().pendingSave?.bookmarks).toEqual([
      { seconds: 34 },
      { seconds: 39, label: "Key point" },
    ]);
  });

  it("the parser round-trips the convention", () => {
    expect(formatBookmarkTime(0)).toBe("0:00");
    expect(formatBookmarkTime(754)).toBe("12:34");

    expect(parseBookmarkText("⚑ 0:00")).toEqual({ seconds: 0 });
    expect(parseBookmarkText("⚑ 12:34 Key point")).toEqual({
      seconds: 754,
      label: "Key point",
    });
    expect(parseBookmarkText("⚑ 1:05 ")).toEqual({ seconds: 65 });
    expect(parseBookmarkText("not a bookmark")).toBeNull();
    expect(parseBookmarkText("⚑ 12:345")).toBeNull();
    expect(parseBookmarkText("⚑12:34")).toBeNull();
  });
});
