// @vitest-environment node
/**
 * ReaderCore tests — the read-replica worker over a real MessageChannel
 * against a real writer (WorkerCore). Covers the bootstrap export, the
 * envelope-forwarding convergence, the reset/restore control messages, the
 * multiRead delta protocol on the replica, and the read-only refusal.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { encryptBytes, newEnvelope, importWorkspaceKey, type Envelope } from "@notees/protocol";
import { Store, validateEnvelope } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import type { OpfsStore } from "../src/worker/opfs.js";
import { ReaderCore } from "../src/worker/reader-core.js";
import { READ_UNCHANGED } from "../src/core/workspace-client/read-revisions.js";
import { WorkerCore, type WorkerCoreOptions } from "../src/worker/worker-core.js";
import { sealTestEnvelopes, TEST_WORKSPACE_KEY_BYTES } from "./seal.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const FILE = `${WS}.db`;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const cores: Array<{ close(): Promise<void> | void }> = [];

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.close();
  }
});

function createMemoryOpfs(): OpfsStore {
  const files = new Map<string, Uint8Array>();
  return {
    loadFile: async (name) => {
      const bytes = files.get(name);
      return bytes === undefined ? null : new Uint8Array(bytes);
    },
    saveFile: async (name, bytes) => {
      files.set(name, new Uint8Array(bytes));
    },
  };
}

interface Rig {
  writer: WorkerCore;
  reader: ReaderCore;
  channel: MessageChannel;
  ready: () => boolean;
}

async function createRig(readerOptions: Partial<Parameters<typeof ReaderCore.create>[0]> = {}): Promise<Rig> {
  const channel = new MessageChannel();
  let ready = false;
  const writer = await WorkerCore.create({
    SQL: sqlModule,
    opfs: createMemoryOpfs(),
    fileName: FILE,
    workspaceId: WS,
    transport: new MemoryTransport(new MemoryRelay()),
    readerPort: channel.port1,
  } as WorkerCoreOptions);
  cores.push(writer);
  const reader = await ReaderCore.create({
    SQL: sqlModule,
    port: channel.port2,
    workspaceId: WS,
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
    // The channel-driven tests bootstrap via the writer-export message; the
    // relay path has its own pins below.
    manualBootstrap: true,
    onReady: () => {
      ready = true;
    },
    ...readerOptions,
  });
  cores.push(reader);
  return { writer, reader, channel, ready: () => ready };
}

describe("ReaderCore", () => {
  it("bootstraps from the writer's export and serves reads over multiRead (with the delta protocol)", async () => {
    const rig = await createRig();
    const pageId = await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });

    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    const hits = (await rig.reader.invoke("search", ["Alpha", null])) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).toContain(pageId);

    // The replica runs the same multiRead delta protocol: a second serve of
    // an unchanged key answers READ_UNCHANGED.
    const key = JSON.stringify(["search", ["Alpha", null]]);
    const first = (await rig.reader.invoke("multiRead", [[key]])) as unknown[];
    expect((first[0] as Array<{ id: string }>).map((h) => h.id)).toContain(pageId);
    const second = (await rig.reader.invoke("multiRead", [[key]])) as unknown[];
    expect(second[0]).toBe(READ_UNCHANGED);
  });

  it("converges on forwarded envelopes without a re-bootstrap", async () => {
    const rig = await createRig();
    await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    // Applied on the writer AFTER the bootstrap export — the replication
    // wrapper forwards it over the channel.
    const betaId = await rig.writer.createObject({ isEmbedded: false, name: "Beta" });
    await vi.waitFor(async () => {
      const hits = (await rig.reader.invoke("search", ["Beta", null])) as Array<{ id: string }>;
      expect(hits.map((h) => h.id)).toContain(betaId);
    });
  });

  it("invalidates a served tree when a forwarded local create lands", async () => {
    const rig = await createRig();
    const pageId = await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));
    const key = JSON.stringify(["getBlockTree", [pageId, null]]);
    expect((await rig.reader.invoke("multiRead", [[key]])) as unknown[]).toEqual([[]]);
    expect((await rig.reader.invoke("multiRead", [[key]])) as unknown[]).toEqual([READ_UNCHANGED]);

    const childId = await rig.writer.createObject({ parentId: pageId, contentAst: [{ type: "text", text: "child" }] });
    let latest: unknown[] = [];
    await vi.waitFor(async () => {
      latest = (await rig.reader.invoke("multiRead", [[key]])) as unknown[];
      expect(latest[0]).not.toBe(READ_UNCHANGED);
    });
    expect(JSON.stringify(latest[0])).toContain(childId);
  });

  it("follows reset and restore control messages", async () => {
    const rig = await createRig();
    await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    // A reset (the epoch-wipe shape) empties the replica; the replayed
    // envelopes that follow re-converge it.
    const image = rig.writer.exportBytes();
    rig.channel.port1.postMessage({ type: "reset" });
    await vi.waitFor(async () => {
      expect(((await rig.reader.invoke("search", ["Alpha", null])) as unknown[]).length).toBe(0);
    });
    rig.channel.port1.postMessage({ type: "restore", bytes: image });
    await vi.waitFor(async () => {
      const hits = (await rig.reader.invoke("search", ["Alpha", null])) as unknown[];
      expect(hits.length).toBe(1);
    });
  });

  it("refuses write methods — the replica is a read surface, never a write path", async () => {
    const rig = await createRig();
    await expect(rig.reader.invoke("createObject", [{ isEmbedded: false, name: "Nope" }])).rejects.toThrow(
      /not served by the read replica/,
    );
  });
});

// --- the relay-snapshot bootstrap (slice D) ------------------------------------

const ACTOR = "0192a000-0000-7000-8000-000000000002";
const T0 = 1_727_200_000_000;

function makeEnvelope(physical: number, opType: string, payload: Record<string, unknown>): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "relay-writer",
    hlc: { physical, logical: 0 },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

function createPageEnvelope(physical: number, id: string, text: string): Envelope {
  return makeEnvelope(physical, "object.create", {
    objectId: id,
    contentAst: [{ type: "text", text }],
  });
}

describe("ReaderCore relay bootstrap", () => {
  it("restores the pinned relay snapshot and catches up to the live edge", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const pageA = "0192a000-0000-7000-8000-0000000000a1";
    const pageB = "0192a000-0000-7000-8000-0000000000a2";
    // Envelope A lands, then a snapshot covering it, then envelope B — the
    // snapshot restores A, catch-up applies B.
    await transport.sendBatch(await sealTestEnvelopes([createPageEnvelope(T0 + 10, pageA, "Snapshot page")]));
    const imageStore = Store.open(sqljsBackend(sqlModule));
    imageStore.applyMany([createPageEnvelope(T0 + 10, pageA, "Snapshot page")]);
    const key = await importWorkspaceKey(TEST_WORKSPACE_KEY_BYTES);
    const sealedImage = await encryptBytes(key, imageStore.snapshot());
    await transport.uploadSnapshot(sealedImage, 1, 0);
    imageStore.close();
    await transport.sendBatch(await sealTestEnvelopes([createPageEnvelope(T0 + 20, pageB, "Tail page")]));

    const rig = await createRig({ transport, manualBootstrap: false });
    await vi.waitFor(() => expect(rig.ready()).toBe(true));
    expect(rig.reader.bootstrapState).toBe("streaming");

    const hitsA = (await rig.reader.invoke("search", ["Snapshot", null])) as Array<{ id: string }>;
    expect(hitsA.map((h) => h.id)).toContain(pageA);
    const hitsB = (await rig.reader.invoke("search", ["Tail", null])) as Array<{ id: string }>;
    expect(hitsB.map((h) => h.id)).toContain(pageB);
  });

  it("refuses a plaintext (sealed=false) snapshot meta loud and falls back to the writer export", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    transport.getSnapshotMeta = async () => ({
      snapshotId: "plain-snap",
      hlc: { physical: T0 + 10, logical: 0 },
      hasSnapshot: true,
      restoreEpoch: 0,
      upToSeq: 1,
      sealed: false,
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let needWriter = false;
      const rig = await createRig({
        transport,
        manualBootstrap: false,
        onNeedWriterBootstrap: () => {
          needWriter = true;
        },
      });
      await vi.waitFor(() => expect(needWriter).toBe(true));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("relay bootstrap unavailable"),
        expect.stringContaining("refusing to restore or skip"),
      );
      const pageId = await rig.writer.createObject({ isEmbedded: false, name: "Writer page" });
      await rig.writer.exportForReader();
      await vi.waitFor(() => expect(rig.ready()).toBe(true));
      const hits = (await rig.reader.invoke("search", ["Writer", null])) as Array<{ id: string }>;
      expect(hits.map((h) => h.id)).toContain(pageId);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("defers an oversized cold replay to the writer without fetching pages or requesting an export", async () => {
    const transport = new MemoryTransport(new MemoryRelay());
    transport.getSnapshotMeta = async () => ({
      snapshotId: "none",
      hasSnapshot: false,
      restoreEpoch: 0,
      upToSeq: null,
      sealed: true,
      latestSeq: 1_001,
    });
    const catchUpSpy = vi.spyOn(transport, "catchUp");
    let deferred: string | null = null;
    let needWriter = false;
    const rig = await createRig({
      transport,
      manualBootstrap: false,
      maxColdReplayEnvelopes: 1_000,
      onDeferred: (reason) => {
        deferred = reason;
      },
      onNeedWriterBootstrap: () => {
        needWriter = true;
      },
    });

    await vi.waitFor(() => expect(deferred).toContain("1001 envelopes"));
    expect(rig.reader.bootstrapState).toBe("failed");
    expect(catchUpSpy).not.toHaveBeenCalled();
    expect(needWriter).toBe(false);
  });

  it("buffers channel messages during the bootstrap and drains them in order at the live edge", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const pageA = "0192a000-0000-7000-8000-0000000000c1";
    await transport.sendBatch(await sealTestEnvelopes([createPageEnvelope(T0 + 10, pageA, "Relay page")]));

    // Gate the catch-up so the bootstrap stays in flight while the channel
    // delivers a forwarded envelope.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated = new MemoryTransport(relay);
    const originalCatchUp = gated.catchUp.bind(gated);
    gated.catchUp = async (afterSeq: number, limit?: number) => {
      await gate;
      return originalCatchUp(afterSeq, limit);
    };

    const rig = await createRig({ transport: gated, manualBootstrap: false });
    const pageB = "0192a000-0000-7000-8000-0000000000c2";
    rig.channel.port1.postMessage({
      type: "envelopes",
      // The writer forwards NORMALIZED envelopes (its wrapper validates
      // before forwarding) — the replica's prevalidated path relies on it.
      envelopes: [validateEnvelope(createPageEnvelope(T0 + 20, pageB, "Forwarded page"))],
      channelSeq: 2,
      forwardedCount: 1,
      forwardedBytes: 128,
    });
    release();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    const hitsA = (await rig.reader.invoke("search", ["Relay", null])) as Array<{ id: string }>;
    expect(hitsA.map((h) => h.id)).toContain(pageA);
    const hitsB = (await rig.reader.invoke("search", ["Forwarded", null])) as Array<{ id: string }>;
    expect(hitsB.map((h) => h.id)).toContain(pageB);
  });

  it("falls back to the writer export when the relay is unreachable", async () => {
    const relay = new MemoryRelay();
    const down = new MemoryTransport(relay);
    down.getSnapshotMeta = async () => {
      throw new Error("relay down");
    };
    let needWriter = false;
    const rig = await createRig({
      transport: down,
      manualBootstrap: false,
      onNeedWriterBootstrap: () => {
        needWriter = true;
      },
    });
    await vi.waitFor(() => expect(needWriter).toBe(true));

    // Main brokers the export: the writer's bytes ride the channel.
    const pageId = await rig.writer.createObject({ isEmbedded: false, name: "Fallback page" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));
    const hits = (await rig.reader.invoke("search", ["Fallback", null])) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).toContain(pageId);
  });

  it("reports failed when the brokered writer export also fails", async () => {
    const down = new MemoryTransport(new MemoryRelay());
    down.getSnapshotMeta = async () => {
      throw new Error("relay down");
    };
    let needWriter = false;
    let failed: string | null = null;
    const rig = await createRig({
      transport: down,
      manualBootstrap: false,
      onNeedWriterBootstrap: () => {
        needWriter = true;
      },
      onFailed: (reason) => {
        failed = reason;
      },
    });
    await vi.waitFor(() => expect(needWriter).toBe(true));
    rig.reader.writerBootstrapFailed("export exploded");
    expect(rig.reader.bootstrapState).toBe("failed");
    expect(failed).toContain("export exploded");
  });
});

// --- bounded replication + the recovery state machine (slice E) -----------------

describe("ReaderCore flow control", () => {
  it("acks every applied batch with the shared channel cursor and forwarded counters", async () => {
    const rig = await createRig();
    const acks: Array<{ channelSeq: number; appliedCount: number; appliedBytes: number }> = [];
    rig.channel.port1.addEventListener("message", (event: MessageEvent) => {
      const message = event.data as { type?: string; channelSeq?: number; appliedCount?: number; appliedBytes?: number };
      if (message?.type === "applied") {
        acks.push({
          channelSeq: message.channelSeq!,
          appliedCount: message.appliedCount!,
          appliedBytes: message.appliedBytes!,
        });
      }
    });
    await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));
    const betaId = await rig.writer.createObject({ isEmbedded: false, name: "Beta" });
    await vi.waitFor(async () => {
      const hits = (await rig.reader.invoke("search", ["Beta", null])) as Array<{ id: string }>;
      expect(hits.map((h) => h.id)).toContain(betaId);
    });
    expect(acks.length).toBeGreaterThan(0);
    expect(acks.at(-1)!.channelSeq).toBeGreaterThan(0);
    expect(acks.at(-1)!.appliedCount).toBeGreaterThan(0);
    expect(acks.at(-1)!.appliedBytes).toBeGreaterThan(0);
  });

  it("a rebootstrap request drops the state and re-bootstraps from the relay", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const pageA = "0192a000-0000-7000-8000-0000000000d1";
    await transport.sendBatch(await sealTestEnvelopes([createPageEnvelope(T0 + 10, pageA, "Relay page")]));
    const rig = await createRig({ transport, manualBootstrap: false });
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    // The writer's lag bound tripped: the replica must drop + re-bootstrap.
    rig.channel.port1.postMessage({ type: "rebootstrap" });
    await vi.waitFor(() => expect(rig.reader.bootstrapState).toBe("streaming"));
    const hits = (await rig.reader.invoke("search", ["Relay", null])) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).toContain(pageA);
  });
});

describe("WorkerCore replication flow control", () => {
  it("detachReader closes the feed and stops forwarding later applies", async () => {
    const channel = new MessageChannel();
    const posted: Array<{ type?: string }> = [];
    channel.port2.onmessage = (event) => {
      posted.push(event.data as { type?: string });
    };
    const writer = await WorkerCore.create({
      SQL: sqlModule,
      opfs: createMemoryOpfs(),
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
      readerPort: channel.port1,
    } as WorkerCoreOptions);
    cores.push(writer);
    await writer.invoke("detachReader", []);
    // Bootstrap envelopes posted before detach may still be queued on port2.
    await new Promise((resolve) => setTimeout(resolve, 50));
    posted.length = 0;
    const store = (writer as unknown as { client: { store: Store } }).client.store;
    store.applyMany([createPageEnvelope(T0 + 100, "0192a000-0000-7000-8000-0000000000e1", "Detached")]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(posted).toHaveLength(0);
  });

  it("requests a re-bootstrap when the unacked backlog crosses the envelope bound", async () => {
    const channel = new MessageChannel();
    const posted: Array<{ type?: string }> = [];
    // The writer posts on port1; the replica's end (port2) receives.
    channel.port2.onmessage = (event) => {
      posted.push(event.data as { type?: string });
    };
    const writer = await WorkerCore.create({
      SQL: sqlModule,
      opfs: createMemoryOpfs(),
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
      readerPort: channel.port1,
    } as WorkerCoreOptions);
    cores.push(writer);

    // No acks ever arrive: applying past the envelope bound must trigger the
    // re-bootstrap request instead of queueing without bound.
    const envelopes = Array.from({ length: 5_001 }, (_, i) =>
      createPageEnvelope(T0 + 100 + i, `0192a000-0000-7000-8000-${String(i).padStart(12, "0")}`, `Bulk ${i}`),
    );
    const store = (writer as unknown as { client: { store: Store } }).client.store;
    store.applyMany(envelopes, { quarantinePoisonOps: true });
    await vi.waitFor(() => expect(posted.some((m) => m.type === "rebootstrap")).toBe(true));
  }, 120_000);

  it("stays quiet while the acks keep up", async () => {
    const channel = new MessageChannel();
    const posted: Array<{ type?: string }> = [];
    channel.port2.onmessage = (event) => {
      const message = event.data as {
        type?: string;
        channelSeq?: number;
        forwardedCount?: number;
        forwardedBytes?: number;
        appliedBytes?: number;
      };
      posted.push(message);
      // The replica's ack rides back over the channel, like the real one.
      if (message.type === "envelopes") {
        channel.port2.postMessage({
          type: "applied",
          channelSeq: message.channelSeq,
          appliedCount: message.forwardedCount,
          appliedBytes: message.forwardedBytes,
        });
      }
    };
    const writer = await WorkerCore.create({
      SQL: sqlModule,
      opfs: createMemoryOpfs(),
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
      readerPort: channel.port1,
    } as WorkerCoreOptions);
    cores.push(writer);
    const store = (writer as unknown as { client: { store: Store } }).client.store;
    store.applyMany(
      Array.from({ length: 100 }, (_, i) =>
        createPageEnvelope(T0 + 100 + i, `0192a000-0000-7000-8001-${String(i).padStart(12, "0")}`, `Bulk ${i}`),
      ),
      { quarantinePoisonOps: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posted.some((m) => m.type === "rebootstrap")).toBe(false);
  });
});


describe("ReaderCore live convergence barriers", () => {
  it("refuses cached and raw reads until streaming instead of serving a half-booted store", async () => {
    const rig = await createRig();
    const key = JSON.stringify(["getNode", ["0192a000-0000-7000-8000-00000000ffff"]]);
    await expect(rig.reader.invoke("multiRead", [[key]])).rejects.toThrow(/not streaming|not ready/i);
    await expect(rig.reader.invoke("search", ["anything", null])).rejects.toThrow(/not streaming|not ready/i);

    const readyPageId = await rig.writer.createObject({ isEmbedded: false, name: "Ready page" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));
    const pages = (await rig.reader.invoke("multiRead", [[JSON.stringify(["listPages", []])]])) as Array<Array<{ id: string }>>;
    expect(pages[0]!.some((p) => p.id === readyPageId)).toBe(true);
  });

  it("refuses multiRead during a re-bootstrap window rather than serving post-reset empties", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const pageA = "0192a000-0000-7000-8000-0000000000d9";
    await transport.sendBatch(await sealTestEnvelopes([createPageEnvelope(T0 + 10, pageA, "Relay page")]));

    let gateOn = false;
    let releaseCatchUp: () => void = () => {};
    let gatePromise = Promise.resolve();
    const gated = new MemoryTransport(relay);
    const originalCatchUp = gated.catchUp.bind(gated);
    gated.catchUp = async (afterSeq: number, limit?: number) => {
      if (gateOn) await gatePromise;
      return originalCatchUp(afterSeq, limit);
    };

    const rig = await createRig({ transport: gated, manualBootstrap: false });
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    gatePromise = new Promise<void>((resolve) => {
      releaseCatchUp = resolve;
    });
    gateOn = true;
    try {
      rig.channel.port1.postMessage({ type: "rebootstrap" });
      await vi.waitFor(() => expect(rig.reader.bootstrapState).toBe("rebootstrapping"));
      await expect(
        rig.reader.invoke("multiRead", [[JSON.stringify(["listPages", []])]]),
      ).rejects.toThrow(/not streaming|not ready/i);
    } finally {
      releaseCatchUp();
    }
    await vi.waitFor(() => expect(rig.reader.bootstrapState).toBe("streaming"));
  });

  it("multiRead with minChannelSeq waits until that writer feed position has been applied", async () => {
    const rig = await createRig();
    const seenSeqs: number[] = [];
    rig.channel.port2.addEventListener("message", (event: MessageEvent) => {
      const seq = (event.data as { channelSeq?: number })?.channelSeq;
      if (typeof seq === "number") seenSeqs.push(seq);
    });
    await rig.writer.createObject({ isEmbedded: false, name: "Initial page" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));

    const listPagesKey = JSON.stringify(["listPages", []]);
    await rig.reader.invoke("multiRead", [[listPagesKey]]);

    const targetSeq = Math.max(0, ...seenSeqs) + 50;
    let settled = false;
    const pending = rig.reader
      .invoke("multiRead", [[listPagesKey], targetSeq])
      .then((value) => {
        settled = true;
        return value;
      });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);

    const newId = "0192a000-0000-7000-8000-0000000000e8";
    rig.channel.port1.postMessage({
      type: "envelopes",
      envelopes: [validateEnvelope(createPageEnvelope(T0 + 90, newId, "Barrier page"))],
      channelSeq: targetSeq,
      forwardedCount: 2,
      forwardedBytes: 500,
    });

    const results = (await pending) as Array<Array<{ id: string }>>;
    expect(results[0]!.some((page) => page.id === newId)).toBe(true);
  });

  it("finishBootstrap drains messages buffered while an earlier buffered message was awaiting", async () => {
    const rig = await createRig({ onNeedWriterBootstrap: () => {} });
    await rig.reader.bootstrap();
    expect(rig.reader.bootstrapState).toBe("bootstrapping");

    const writerBytes = rig.writer.exportBytes();
    const pageB = "0192a000-0000-7000-8000-0000000000e9";
    const firstBufferedRestore = {
      type: "restore" as const,
      bytes: writerBytes,
      channelSeq: 10,
    };
    rig.channel.port1.postMessage(firstBufferedRestore);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const store = (rig.reader as unknown as { client: { store: Store } }).client.store;
    const originalRestore = store.restoreAsync.bind(store);
    let restoreCalls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    store.restoreAsync = async (bytes: Uint8Array) => {
      restoreCalls += 1;
      if (restoreCalls === 2) await gate;
      return originalRestore(bytes);
    };

    try {
      rig.channel.port1.postMessage({ type: "bootstrap", bytes: writerBytes, channelSeq: 11 });
      await vi.waitFor(() => expect(restoreCalls).toBe(2));

      rig.channel.port1.postMessage({
        type: "envelopes",
        envelopes: [validateEnvelope(createPageEnvelope(T0 + 95, pageB, "Arrived during drain"))],
        channelSeq: 12,
        forwardedCount: 1,
        forwardedBytes: 200,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();

      await vi.waitFor(() => expect(rig.ready()).toBe(true));
      await vi.waitFor(async () => {
        const hits = (await rig.reader.invoke("search", ["Arrived", null])) as Array<{ id: string }>;
        expect(hits.map((h) => h.id)).toContain(pageB);
      });
    } finally {
      store.restoreAsync = originalRestore;
      release();
    }
  });

  it("flow control uses shared feed cursors, not per-store local seq watermarks, before tripping stale", async () => {
    vi.useFakeTimers();
    const postedTypes: string[] = [];
    let portHandler: ((event: MessageEvent) => void) | null = null;
    const loopbackPort = {
      postMessage(message: {
        type?: string;
        channelSeq?: number;
        forwardedCount?: number;
        forwardedBytes?: number;
      }) {
        postedTypes.push(String(message.type));
        if (message.type === "envelopes") {
          portHandler?.({
            data: {
              type: "applied",
              channelSeq: message.channelSeq,
              appliedSeq: 1,
              appliedCount: message.forwardedCount,
              appliedBytes: message.forwardedBytes,
            },
          } as MessageEvent);
        }
      },
      get onmessage() {
        return portHandler;
      },
      set onmessage(next: ((event: MessageEvent) => void) | null) {
        portHandler = next;
      },
      close() {},
    };
    const writer = await WorkerCore.create({
      SQL: sqlModule,
      opfs: createMemoryOpfs(),
      fileName: FILE,
      workspaceId: WS,
      transport: new MemoryTransport(new MemoryRelay()),
      readerPort: loopbackPort as unknown as MessagePort,
    } as WorkerCoreOptions);
    cores.push(writer);
    try {
      const store = (writer as unknown as { client: { store: Store } }).client.store;
      store.applyMany(
        Array.from({ length: 10 }, (_, i) =>
          createPageEnvelope(T0 + 200 + i, `0192a000-0000-7000-8002-${String(i).padStart(12, "0")}`, `Page ${i}`),
        ),
      );
      await vi.advanceTimersByTimeAsync(41_000);
      expect(postedTypes).not.toContain("rebootstrap");
    } finally {
      vi.useRealTimers();
    }
  });
});
