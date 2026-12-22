// @vitest-environment node
/**
 * WorkerCore tests (browser persistence): OPFS round-trip (boot empty →
 * write → persist → boot again over the same bytes → identical state),
 * debounced/coalesced + serialized persistence, and two cores over two OPFS
 * instances converging against one MemoryRelay. Pure Node: the OPFS store is
 * an in-memory Map-backed fake behind the OpfsStore interface.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import {
  deriveDisplayName,
} from "@notees/domain";
import { createSharedSpaceMirrorState } from "@notees/sync";
import { newEnvelope } from "@notees/protocol";
import { MemoryRelay, MemoryTransport, type SharedSpaceMirrorPersistedState } from "@notees/sync";

import type { OpfsStore } from "../src/worker/opfs.js";
import { WorkerCore, type WorkerCoreOptions } from "../src/worker/worker-core.js";
import { SEED_INBOX_ID, withoutSeedPages } from "./seeded";
import { sealTestEnvelopes, TEST_WORKSPACE_KEY_BYTES } from "./seal";

const WS = "0192a000-0000-7000-8000-000000000001";
const FILE = `${WS}.db`;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const cores: WorkerCore[] = [];

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.close();
  }
});

/** In-memory OpfsStore fake with a copy-on-write file map (like OPFS). */
function createMemoryOpfs(): { opfs: OpfsStore; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const opfs: OpfsStore = {
    loadFile: async (name) => {
      const bytes = files.get(name);
      return bytes === undefined ? null : new Uint8Array(bytes);
    },
    saveFile: async (name, bytes) => {
      files.set(name, new Uint8Array(bytes));
    },
  };
  return { opfs, files };
}

async function createCore(
  options: Pick<WorkerCoreOptions, "opfs" | "fileName" | "workspaceId" | "transport"> &
    Partial<WorkerCoreOptions>,
): Promise<WorkerCore> {
  const core = await WorkerCore.create({ SQL: sqlModule, ...options });
  cores.push(core);
  return core;
}

describe("WorkerCore OPFS persistence", () => {
  it("persists mutations to OPFS and restores identical state on the next boot", async () => {
    const { opfs, files } = createMemoryOpfs();
    const relay = new MemoryRelay();

    const core = await createCore({ opfs, fileName: FILE, workspaceId: WS, transport: new MemoryTransport(relay) });
    // The bootstrap seeds the workspace (the inbox rides along).
    expect(withoutSeedPages(core.listPages())).toEqual([]);

    const pageId = await core.createObject({ isEmbedded: false, name: "Persisted" });
    const blockId = await core.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "World", marks: ["bold"] }],
    });
    const mentionBlockId = await core.createObject({
      parentId: pageId,
      contentAst: [{ type: "mention", targetNodeId: pageId }],
    });

    await core.flush();
    const persistedAppliedCount = core.stats().appliedEnvelopes;
    expect(files.has(FILE)).toBe(true);
    const persistedBytes = new Uint8Array(files.get(FILE)!);
    expect(persistedBytes.byteLength).toBeGreaterThan(0);
    await core.close();

    // Boot a fresh core over the SAME opfs bytes — no sync, state must come
    // entirely from the persisted image (a fresh relay, so it does not
    // restore the checkpoint `core` uploaded).
    const core2 = await createCore({ opfs, fileName: FILE, workspaceId: WS, transport: new MemoryTransport(new MemoryRelay()) });
    expect(core2.listPages().map((p) => p.id)).toContain(pageId);
    expect(deriveDisplayName(core2.getPage(pageId)!)).toBe("Persisted");

    const tree = core2.getBlockTree(pageId);
    expect(tree.map((t) => t.node.id)).toEqual([blockId, mentionBlockId]);
    expect(tree[0]?.node.contentAst).toEqual([{ type: "text", text: "World", marks: ["bold"] }]);

    const backlinks = core2.getBacklinks(pageId);
    expect(backlinks.some((e) => e.type === "mention" && e.sourceId === mentionBlockId)).toBe(true);
    expect(backlinks.some((e) => e.type === "mention" && e.targetId === pageId)).toBe(true);

    // The restored image also carries the sync watermark (app_meta lives in
    // the sqlite file), so stats agree without any network traffic.
    // The restored image carries the client-seeded manifest too — the pin is
    // the applied-envelope watermark (raw SQLite file length shifts by a page
    // when boot rewrites app_meta), not the absolute counts.
    const stats = core2.stats();
    expect(stats.lastPersistError).toBeNull();
    expect(stats.nodes).toBeGreaterThanOrEqual(3);
    expect(stats.activeNodes).toBeGreaterThanOrEqual(3);
    expect(stats.appliedEnvelopes).toBe(persistedAppliedCount);
    await core2.close();
  });

  it("persists shared-space runner state and forwards local envelopes", async () => {
    const { opfs } = createMemoryOpfs();
    const sharedSpaceId = "0192a000-0000-7000-8000-0000000000aa";
    const forwarded: string[] = [];
    const core = await createCore({
      opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
      onSharedSpaceEnvelope: (envelope) => forwarded.push(envelope.id),
    });
    await core.invoke("setSharedSpaceEnvelopeListener", [true]);
    const state: SharedSpaceMirrorPersistedState = {
      version: 1,
      mirror: createSharedSpaceMirrorState(),
      scope: {
        sharedNodeIds: ["0192a000-0000-7000-8000-0000000000bb"],
        supportIds: { classIds: [], propertySchemaIds: [], collectionIds: [] },
      },
      cursors: { source: 12, shared: 34 },
      incoming: [],
      outgoing: [],
      rejected: {},
      nextSequence: 0,
      bootstrapped: true,
    };
    await core.invoke("saveSharedSpaceMirrorState", [sharedSpaceId, state]);
    await core.createObject({ isEmbedded: false, name: "Mirror me" });
    await core.flush();
    await core.close();

    const restored = await createCore({
      opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
    });
    expect(await restored.invoke("loadSharedSpaceMirrorState", [sharedSpaceId])).toEqual(state);
    expect(forwarded.length).toBeGreaterThan(0);
  });

  it("resolves shared-space state saves only after OPFS bytes land", async () => {
    const { opfs, files } = createMemoryOpfs();
    let releaseSave!: () => void;
    let markSaveStarted!: () => void;
    const saveStarted = new Promise<void>((resolve) => { markSaveStarted = resolve; });
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    const gated: OpfsStore = {
      loadFile: opfs.loadFile,
      saveFile: async (name, bytes) => {
        markSaveStarted();
        await saveGate;
        await opfs.saveFile(name, bytes);
      },
    };
    const core = await createCore({
      opfs: gated,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
    });
    const state: SharedSpaceMirrorPersistedState = {
      version: 1,
      mirror: createSharedSpaceMirrorState(),
      scope: { sharedNodeIds: [], supportIds: { classIds: [], propertySchemaIds: [], collectionIds: [] } },
      cursors: { source: null, shared: null },
      incoming: [],
      outgoing: [],
      rejected: {},
      nextSequence: 0,
      bootstrapped: true,
      mode: "read",
    };
    let settled = false;
    const saving = core.invoke("saveSharedSpaceMirrorState", ["shared-space", state])
      .then(() => { settled = true; });
    await saveStarted;
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(files.has(FILE)).toBe(false);
    releaseSave();
    await saving;
    expect(files.has(FILE)).toBe(true);
    expect(await core.invoke("loadSharedSpaceMirrorState", ["shared-space"])).toEqual(state);
  });

  it("roots() returns top-level pages only (parented children excluded)", async () => {
    const { opfs } = createMemoryOpfs();
    const core = await createCore({
      opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
    });
    const pageId = await core.createObject({ isEmbedded: false, name: "Top" });
    await core.createObject({ parentId: pageId, isEmbedded: false, name: "Sub" });
    await core.createObject({ parentId: pageId, contentAst: [{ type: "text", text: "inline" }] });
    // The seeded inbox is a root too — the pin is the parented exclusion.
    expect(core.roots().map((n) => n.id).filter((id) => id !== SEED_INBOX_ID)).toEqual([pageId]);
    expect(core.listPages()).toHaveLength(2 + 1); // + the seeded inbox
    await core.close();
  });

  it("debounces OPFS writes (coalesced) and serializes them behind one chain", async () => {
    vi.useFakeTimers();
    try {
      const { opfs, files } = createMemoryOpfs();
      let saves = 0;
      const counting: OpfsStore = {
        loadFile: opfs.loadFile,
        saveFile: async (name, bytes) => {
          saves += 1;
          await opfs.saveFile(name, bytes);
        },
      };

      const core = await createCore({
        opfs: counting,
        fileName: FILE,
        workspaceId: WS,
        transport: new MemoryTransport(new MemoryRelay()),
        debounceMs: 500,
      });
      // Boot pulls nothing and must not write.
      expect(saves).toBe(0);

      await core.createObject({ isEmbedded: false, name: "A" });
      await core.createObject({ isEmbedded: false, name: "B" });
      await core.createObject({ isEmbedded: false, name: "C" });
      expect(saves).toBe(0); // debounced: nothing written yet
      // Settle the fire-and-forget push acknowledgements (microtasks only;
      // the 500 ms debounce timer must not fire).
      await vi.advanceTimersByTimeAsync(0);
      expect(saves).toBe(0);

      await vi.advanceTimersByTimeAsync(600);
      expect(saves).toBe(1); // three mutations coalesced into one write
      expect(files.has(FILE)).toBe(true);

      await core.flush();
      expect(saves).toBe(1); // clean: no pending dirty state

      await core.createObject({ isEmbedded: false, name: "D" });
      await vi.advanceTimersByTimeAsync(0);
      await core.flush();
      expect(saves).toBe(2); // a later mutation persists on demand
      await core.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers the debounced export while read RPCs are active; flush never defers", async () => {
    vi.useFakeTimers();
    try {
      const { opfs, files } = createMemoryOpfs();
      let saves = 0;
      const counting: OpfsStore = {
        loadFile: opfs.loadFile,
        saveFile: async (name, bytes) => {
          saves += 1;
          await opfs.saveFile(name, bytes);
        },
      };

      const core = await createCore({
        opfs: counting,
        fileName: FILE,
        workspaceId: WS,
        transport: new MemoryTransport(new MemoryRelay()),
        debounceMs: 500,
      });
      await core.createObject({ isEmbedded: false, name: "A" });
      await vi.advanceTimersByTimeAsync(0); // settle push acks (microtasks only)

      // A read lands inside the persist quiet window: the 500 ms debounce
      // fires at t=500 with the read at t=400 still within the 250 ms
      // read-idle window → the export re-arms instead of jumping the queue.
      await vi.advanceTimersByTimeAsync(400);
      await core.invoke("search", ["A", null]);
      await vi.advanceTimersByTimeAsync(200);
      expect(saves).toBe(0);

      // The read stream stops: the re-armed timer fires past the quiet
      // window and the export rides.
      await vi.advanceTimersByTimeAsync(300);
      expect(saves).toBe(1);
      expect(files.has(FILE)).toBe(true);

      // flush() is the explicit save-and-close path — it never defers, even
      // with a read served inside the quiet window.
      await core.createObject({ isEmbedded: false, name: "B" });
      await vi.advanceTimersByTimeAsync(0);
      await core.invoke("search", ["B", null]);
      await core.flush();
      expect(saves).toBe(2);
      await core.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers whole-file export during catch-up but forces local writes and saves on settlement", async () => {
    vi.useFakeTimers();
    try {
      const { opfs, files } = createMemoryOpfs();
      let saves = 0;
      const counting: OpfsStore = {
        loadFile: opfs.loadFile,
        saveFile: async (name, bytes) => {
          if (name === FILE) saves += 1;
          await opfs.saveFile(name, bytes);
        },
      };
      let core: WorkerCore | undefined;
      core = await createCore({
        opfs: counting,
        fileName: FILE,
        workspaceId: WS,
        transport: new MemoryTransport(new MemoryRelay()),
        debounceMs: 500,
      });

      await core.invoke("createObject", [{ isEmbedded: false, name: "Before replay" }]);
      await vi.advanceTimersByTimeAsync(0);
      (core as unknown as { replayActive: boolean }).replayActive = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(saves).toBe(0);

      await core.invoke("createObject", [{ isEmbedded: false, name: "Local during replay" }]);
      expect(saves).toBe(1);

      await core.applyBatch(await sealTestEnvelopes([
        newEnvelope({
          workspaceId: WS,
          actorId: "0192a000-0000-7000-8000-0000000000b0",
          deviceId: "other-device",
          hlc: { physical: 1_800_000_000_000, logical: 0 },
          opType: "object.create",
          payload: { objectId: "0192a000-0000-7000-8000-0000000000b1", contentAst: [{ type: "text", text: "Remote during replay" }] },
        }),
      ]));
      await core.whenRealtimeIdle();
      (core as unknown as { replayActive: boolean }).replayActive = false;
      await vi.advanceTimersByTimeAsync(600);
      expect(saves).toBe(2);
      expect(files.has(FILE)).toBe(true);
      await core.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blockStats reports the host persist exports and the engine samples", async () => {
    const { opfs } = createMemoryOpfs();
    const core = await createCore({
      opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
    });
    await core.createObject({ isEmbedded: false, name: "A" });
    await core.flush();
    const stats = core.blockStats();
    expect(stats.persist).toHaveLength(1);
    expect(stats.persist[0]).toMatchObject({ kind: "persist-export" });
    expect(stats.persist[0]!.ms).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(stats.engine)).toBe(true);
    await core.close();
  });

  it("converges two cores over two OPFS instances against one MemoryRelay", async () => {
    const relay = new MemoryRelay();
    const a = createMemoryOpfs();
    const b = createMemoryOpfs();

    const coreA = await createCore({ opfs: a.opfs, fileName: FILE, workspaceId: WS, transport: new MemoryTransport(relay) });
    const coreB = await createCore({ opfs: b.opfs, fileName: FILE, workspaceId: WS, transport: new MemoryTransport(relay) });

    const pageId = await coreA.createObject({ isEmbedded: false, name: "From A" });
    await coreA.syncOnce();
    await coreB.syncOnce();
    expect(deriveDisplayName(coreB.getPage(pageId)!)).toBe("From A");

    const blockId = await coreB.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "from B" }],
    });
    await coreB.syncOnce();
    await coreA.syncOnce();
    expect(coreA.getBlockTree(pageId).map((t) => t.node.id)).toContain(blockId);
    expect(coreA.getBlockTree(pageId)[0]?.node.contentAst).toEqual([{ type: "text", text: "from B" }]);

    // Synced state lands in both OPFS images; a fresh boot of A's device
    // sees B's block without any network traffic.
    await coreA.flush();
    await coreB.flush();
    await coreA.close();
    await coreB.close();

    const coreA2 = await createCore({ opfs: a.opfs, fileName: FILE, workspaceId: WS, transport: new MemoryTransport(relay) });
    expect(deriveDisplayName(coreA2.getPage(pageId)!)).toBe("From A");
    expect(coreA2.getBlockTree(pageId).map((t) => t.node.id)).toContain(blockId);
    await coreA2.close();
  });
});

describe("notification coalescing", () => {
  // The coalescer is trailing-only: the first notify of a burst arms one
  // window, notifies inside it merge, and a single emission at window end
  // carries the merged payload. One emission per burst (never a leading
  // duplicate), and a quiet period disarms after the window elapses with
  // nothing pending.

  it("emits one merged notification per burst window", async () => {
    vi.useFakeTimers();
    try {
      const emitted: import("../src/core/workspace-client/index.js").ChangeNotification[] = [];
      const core = await createCore({
        opfs: createMemoryOpfs().opfs,
        fileName: FILE,
        workspaceId: WS,
        transport: new MemoryTransport(new MemoryRelay()),
        notifyDebounceMs: 50,
        onNotify: (change) => emitted.push(change),
      });
      // Settle the whole bootstrap chain (emissions + windows).
      await vi.advanceTimersByTimeAsync(200);
      emitted.length = 0;

      await core.createObject({ isEmbedded: false, name: "A" });
      expect(emitted).toHaveLength(0); // trailing edge: nothing until the window elapses
      await vi.advanceTimersByTimeAsync(50);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.structural).toBe(true);
      await core.createObject({ isEmbedded: false, name: "B" });
      await core.createObject({ isEmbedded: false, name: "C" });
      expect(emitted).toHaveLength(1); // burst merges into the pending payload
      await vi.advanceTimersByTimeAsync(50);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]!.structural).toBe(true);
      expect(emitted[1]!.revision).toBeGreaterThan(emitted[0]!.revision);
      // One empty window disarms: no further emissions.
      await vi.advanceTimersByTimeAsync(500);
      expect(emitted).toHaveLength(2);
      await core.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never loses a structural flag when merging a burst (content + move)", async () => {
    vi.useFakeTimers();
    try {
      const emitted: import("../src/core/workspace-client/index.js").ChangeNotification[] = [];
      const core = await createCore({
        opfs: createMemoryOpfs().opfs,
        fileName: FILE,
        workspaceId: WS,
        transport: new MemoryTransport(new MemoryRelay()),
        workspaceKey: TEST_WORKSPACE_KEY_BYTES,
        notifyDebounceMs: 50,
        onNotify: (change) => emitted.push(change),
      });
      const pageId = await core.createObject({ isEmbedded: false, name: "P" });
      const blockId = await core.createObject({
        parentId: pageId,
        contentAst: [{ type: "text", text: "b" }],
      });
      // Settle bootstrap + the create burst fully.
      await vi.advanceTimersByTimeAsync(200);
      emitted.length = 0;

      // Remote-apply batches (applyBatch) do not kick a push, keeping the
      // window deterministic: content first, then a structural move inside
      // the same window.
      const remote = (opType: string, payload: Record<string, unknown>, physical: number) =>
        sealTestEnvelopes([
          newEnvelope({
            workspaceId: WS,
            actorId: "0192a000-0000-7000-8000-0000000000b0",
            deviceId: "other-device",
            hlc: { physical, logical: 0 },
            affectedNodeIds: Object.values(payload).filter(
              (value): value is string => typeof value === "string",
            ),
            opType,
            payload,
          }),
        ]);
      core.applyBatch(
        await remote("object.update", { objectId: blockId, contentAst: [{ type: "text", text: "edited" }] }, 1_800_000_000_000),
      );
      expect(emitted).toHaveLength(0); // merged into the window, not emitted yet
      core.applyBatch(
        await remote("object.move", { objectId: blockId, parentId: null }, 1_800_000_000_010),
      );
      // WebCrypto decryption runs off the fake-timer queue — drain both
      // frames into the window before advancing the coalescing clock.
      await core.whenRealtimeIdle();
      await vi.advanceTimersByTimeAsync(50);
      expect(emitted).toHaveLength(1); // ONE emission carries the whole burst
      expect(emitted[0]!.structural).toBe(true);
      expect(emitted[0]!.affectedNodeIds ?? []).toContain(blockId);
      await core.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects flush when both OPFS save attempts fail", async () => {
    const { opfs } = createMemoryOpfs();
    const saveFile = vi.fn<OpfsStore["saveFile"]>(async () => {
      throw new Error("OPFS unavailable");
    });
    const core = await createCore({
      opfs: { loadFile: opfs.loadFile, saveFile },
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
    });
    await expect(core.flush()).rejects.toThrow("OPFS unavailable");
    expect(saveFile).toHaveBeenCalledTimes(2);
    saveFile.mockImplementation(opfs.saveFile);
  });

  it("flush() emits a pending trailing notification", async () => {
    vi.useFakeTimers();
    try {
      const emitted: import("../src/core/workspace-client/index.js").ChangeNotification[] = [];
      const core = await createCore({
        opfs: createMemoryOpfs().opfs,
        fileName: FILE,
        workspaceId: WS,
        transport: new MemoryTransport(new MemoryRelay()),
        notifyDebounceMs: 50,
        onNotify: (change) => emitted.push(change),
      });
      await vi.advanceTimersByTimeAsync(200); // settle the bootstrap chain
      emitted.length = 0;

      await core.createObject({ isEmbedded: false, name: "A" });
      await core.createObject({ isEmbedded: false, name: "B" });
      await core.flush(); // before the window elapses
      expect(emitted).toHaveLength(1); // flush-flushed merged payload
      await vi.advanceTimersByTimeAsync(500);
      expect(emitted).toHaveLength(1); // no duplicate trailing emission
      await core.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("multiRead", () => {
  it("resolves cached-read keys in one batch and refuses write methods", async () => {
    const core = await createCore({
      opfs: createMemoryOpfs().opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
    });
    const pageId = await core.createObject({ isEmbedded: false, name: "P" });
    const results = (await core.invoke("multiRead", [
      [JSON.stringify(["getPage", [pageId]]), JSON.stringify(["roots", []])],
    ])) as unknown[];
    expect((results[0] as { id: string }).id).toBe(pageId);
    expect(Array.isArray(results[1])).toBe(true);
    await expect(
      core.invoke("multiRead", [[JSON.stringify(["createObject", [{ name: "x" }]])]]),
    ).rejects.toThrow(/not a read method/);
  });
});


describe("stale-while-revalidate boot", () => {
  it("a device WITH a local copy renders before the sync cycle completes; a cold device waits", async () => {
    // Prime a persisted image with one page.
    const { opfs } = createMemoryOpfs();
    const relay = new MemoryRelay();
    const core1 = await createCore({
      opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(relay),
    });
    const pageId = await core1.createObject({ isEmbedded: false, name: "Local Copy" });
    await core1.flush();
    await core1.close();

    // A transport that holds every catch-up until released.
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated = new Proxy(new MemoryTransport(relay), {
      get(target, prop, receiver) {
        if (prop === "catchUp") {
          return async (afterSeq: number, limit?: number) => {
            await blocked;
            return target.catchUp(afterSeq, limit);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as MemoryTransport;

    // Warm boot: the create RESOLVES with the local state while catch-up
    // hangs — the UI renders the local copy and syncs behind it.
    const warmPromise = createCore({ opfs, fileName: FILE, workspaceId: WS, transport: gated });
    const warmRaced = await Promise.race([
      warmPromise.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 300)),
    ]);
    expect(warmRaced).toBe("resolved");
    const warm = await warmPromise;
    expect(warm.listPages().map((p) => p.id)).toContain(pageId);

    // Cold boot over an EMPTY opfs against the same gated transport: the
    // create must NOT resolve until the cycle unblocks — nothing to render.
    const coldPromise = createCore({
      opfs: createMemoryOpfs().opfs,
      fileName: FILE,
      workspaceId: WS,
      transport: gated,
    });
    const coldRaced = await Promise.race([
      coldPromise.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 300)),
    ]);
    expect(coldRaced).toBe("pending");

    // Unblock: the warm cycle converges silently; the cold boot completes
    // and lands its seeds.
    release();
    const cold = await coldPromise;
    expect(cold.listPages().length).toBeGreaterThan(0);

    // Let the warm core's detached cycle settle before the teardown closes
    // the store under it (an idle engine, not a racing one).
    await vi.waitFor(
      async () => {
        const status = (await warm.invoke("status", [])) as { status: string };
        expect(status.status).toBe("idle");
      },
      { timeout: 5_000, interval: 50 },
    );

    await cold.close();
    await warm.close();
  });
});
