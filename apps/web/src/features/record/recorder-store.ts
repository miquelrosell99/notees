/**
 * recorderStore — the voice-recording state machine, app-level (the
 * notificationStore idiom: a framework-free external store consumed through
 * useSyncExternalStore). Closing the recording modal — or navigating away —
 * never stops the take; only requestSave() or cancel() ends it, and the
 * status chrome (the node top bar's mic chip) reopens the modal from the
 * open page. The save itself rides a host-mounted effect (RecordingSaveHost)
 * that watches pendingSave: uploads through the workspace client, lands the
 * asset as an embedded asset_ref block on the take's node, and reports
 * through the notification store.
 */

import { useSyncExternalStore } from "react";

import { MediaRecorderEngine, type RecorderEngine } from "./recorder-engine.js";

export type RecordingPhase = "idle" | "recording" | "paused";

export interface RecordingBookmark {
  seconds: number;
  label?: string | undefined;
}

export interface PendingRecordingSave {
  blob: Blob;
  mimeType: string;
  nodeId: string;
  /** The take's flag markers — bookmark blocks under the asset node. */
  bookmarks: RecordingBookmark[];
}

export interface RecorderSnapshot {
  phase: RecordingPhase;
  elapsedMs: number;
  /** Latest input level 0..1 (the modal's meter). */
  level: number;
  /** The node the live take will save onto; null when idle. */
  nodeId: string | null;
  /** The take's flag markers, in drop order. */
  bookmarks: RecordingBookmark[];
  /** A stopped take awaiting upload (the host consumes it). */
  pendingSave: PendingRecordingSave | null;
}

interface RecorderActions {
  start(nodeId: string): Promise<void>;
  pause(): void;
  resume(): void;
  /** Drop a flag marker at the current elapsed time. */
  flag(label?: string): void;
  /** Stop & stash: the host uploads and reports. */
  requestSave(): Promise<void>;
  cancel(): Promise<void>;
  clearPendingSave(): void;
}

const ELAPSED_TICK_MS = 250;
const LEVEL_TICK_MS = 100;

function createRecorderStore(engine: RecorderEngine) {
  let phase: RecordingPhase = "idle";
  let elapsedMs = 0;
  let level = 0;
  let nodeId: string | null = null;
  let nodeIdAtStop: string | null = null;
  let pendingSave: PendingRecordingSave | null = null;
  let bookmarks: RecordingBookmark[] = [];
  let mimeType = "audio/webm";
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;

  const listeners = new Set<() => void>();
  // useSyncExternalStore requires a CACHED snapshot reference (a fresh
  // object per call loops React) — mutate one object, like notificationStore.
  const snapshot: RecorderSnapshot = {
    phase,
    elapsedMs,
    level,
    nodeId,
    bookmarks,
    pendingSave,
  };
  const emit = () => {
    snapshot.phase = phase;
    snapshot.elapsedMs = elapsedMs;
    snapshot.level = level;
    snapshot.nodeId = nodeId;
    snapshot.bookmarks = bookmarks;
    snapshot.pendingSave = pendingSave;
    for (const listener of listeners) listener();
  };

  function armClocks() {
    elapsedTimer = setInterval(() => {
      elapsedMs += ELAPSED_TICK_MS;
      emit();
    }, ELAPSED_TICK_MS);
    levelTimer = setInterval(() => {
      level = engine.level();
      emit();
    }, LEVEL_TICK_MS);
  }

  function disarmClocks() {
    if (elapsedTimer !== null) clearInterval(elapsedTimer);
    if (levelTimer !== null) clearInterval(levelTimer);
    elapsedTimer = null;
    levelTimer = null;
  }

  async function teardown(): Promise<Blob | null> {
    const blob = await engine.stop();
    disarmClocks();
    phase = "idle";
    nodeIdAtStop = nodeId;
    nodeId = null;
    emit();
    return blob;
  }

  const store: RecorderActions = {
    async start(target) {
      if (phase !== "idle") throw new Error("A recording is already live");
      await engine.requestStream();
      mimeType = "audio/webm";
      engine.start();
      phase = "recording";
      elapsedMs = 0;
      level = 0;
      bookmarks = [];
      nodeId = target;
      armClocks();
      emit();
    },

    pause() {
      if (phase !== "recording") return;
      engine.pause();
      phase = "paused";
      disarmClocks();
      emit();
    },

    resume() {
      if (phase !== "paused") return;
      engine.resume();
      phase = "recording";
      armClocks();
      emit();
    },

    flag(label) {
      if (phase === "idle") return;
      bookmarks = [...bookmarks, { seconds: Math.floor(elapsedMs / 1000), label }];
      emit();
    },

    async requestSave() {
      if (phase === "idle") return;
      const blob = await teardown();
      if (blob === null || blob.size === 0) return;
      pendingSave = {
        blob,
        mimeType,
        nodeId: nodeIdAtStop ?? "",
        bookmarks: [...bookmarks],
      };
      emit();
    },

    async cancel() {
      if (phase === "idle") return;
      await teardown();
    },

    clearPendingSave() {
      pendingSave = null;
      emit();
    },
  };

  return {
    store,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    /** Test hook: swap the engine (jsdom has no MediaRecorder). */
    get engine() {
      return engine;
    },
  };
}

const recorder = createRecorderStore(new MediaRecorderEngine());

export const recorderStore: RecorderActions = recorder.store;

export function useRecorder(): RecorderSnapshot {
  return useSyncExternalStore(recorder.subscribe, recorder.getSnapshot);
}

/** Test-only: a fresh store over a fake engine (never the app singleton). */
export function createRecorderStoreForTest(engine: RecorderEngine): {
  store: RecorderActions;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => RecorderSnapshot;
} {
  return createRecorderStore(engine);
}
