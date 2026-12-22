import { describe, expect, it, vi } from "vitest";

import { Clock, importWorkspaceKey, newEnvelope } from "@notees/protocol";
import { Store } from "@notees/store";

import {
  HttpTransport,
  isBenignSyncDiagnostic,
  keyCryptoProvider,
  MemoryRelay,
  MemoryTransport,
  PrunedRebuildSkippedError,
  SnapshotUploadCapError,
  SyncEngine,
  TransportError,
} from "../src/index.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PARENT = "0192a000-0000-7000-8000-000000000010";
const NODE_A = "0192a000-0000-7000-8000-000000000011";
const NODE_B = "0192a000-0000-7000-8000-000000000012";
const T0 = 1_727_200_000_000;

const TEST_KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x42));
const testCrypto = (): ReturnType<typeof keyCryptoProvider> => keyCryptoProvider(TEST_KEY);

function makeEnvelope(physical: number, opType: string, payload: Record<string, unknown>) {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "device-a",
    hlc: { physical, logical: 0 },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

describe("HttpTransport error typing", () => {
  it("maps a fetch-level rejection to TransportError(network_error), never a bare TypeError", async () => {
    const cause = new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    const transport = new HttpTransport({
      baseUrl: "http://relay.test",
      apiKey: "k",
      workspaceId: WS,
      fetchImpl: vi.fn(async () => {
        throw cause;
      }) as unknown as typeof fetch,
    });

    await expect(transport.getSnapshotMeta()).rejects.toMatchObject({
      name: "TransportError",
      code: "network_error",
      status: 0,
      cause,
    });
  });

  it("surfaces Retry-After timing on relay rate limits", async () => {
    const transport = new HttpTransport({
      baseUrl: "http://relay.test",
      apiKey: "k",
      workspaceId: WS,
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "17" },
        }),
      ) as unknown as typeof fetch,
    });

    await expect(transport.sendBatch([])).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
      retryAfterMs: 17_000,
    });
  });

  it("parses an HTTP-date Retry-After value", async () => {
    const transport = new HttpTransport({
      baseUrl: "http://relay.test",
      apiKey: "k",
      workspaceId: WS,
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": new Date(Date.now() + 30_000).toUTCString(),
          },
        }),
      ) as unknown as typeof fetch,
    });

    await expect(transport.getSnapshotMeta()).rejects.toMatchObject({
      status: 429,
      retryAfterMs: expect.any(Number),
    });
    const error = (await transport.getSnapshotMeta().catch((caught: unknown) => caught as TransportError)) as TransportError;
    expect(error.retryAfterMs).toBeGreaterThan(20_000);
    expect(error.retryAfterMs).toBeLessThanOrEqual(30_000);
  });

  it("keeps wire HTTP errors distinct from network failures", async () => {
    const transport = new HttpTransport({
      baseUrl: "http://relay.test",
      apiKey: "k",
      workspaceId: WS,
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "unauthorized", message: "bad key" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      ) as unknown as typeof fetch,
    });

    await expect(transport.getSnapshotMeta()).rejects.toMatchObject({
      code: "unauthorized",
      status: 401,
    });
  });
});

describe("SyncEngine.enqueueMany", () => {
  it("applies a valid batch in one shot and queues every op", async () => {
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(new MemoryRelay()), new Clock("device-a"), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    engine.enqueueMany([
      makeEnvelope(T0, "object.create", { objectId: PARENT, contentAst: [{ type: "text", text: "Parent" }] }),
      makeEnvelope(T0 + 1, "object.create", {
        objectId: NODE_A,
        parentId: PARENT,
        contentAst: [{ type: "text", text: "Child A" }],
      }),
      makeEnvelope(T0 + 2, "object.create", {
        objectId: NODE_B,
        parentId: PARENT,
        contentAst: [{ type: "text", text: "Child B" }],
      }),
    ]);

    expect(store.getNode(NODE_A)?.parent_id).toBe(PARENT);
    expect(store.getNode(NODE_B)?.parent_id).toBe(PARENT);
    expect(engine.getOutboxEntries()).toHaveLength(3);
    store.close();
  });

  it("rolls back every op when a later envelope in the batch is invalid", () => {
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(new MemoryRelay()), new Clock("device-a"), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    const enqueued: string[] = [];
    engine.setCallbacks({
      onEnqueued: (envelope) => enqueued.push(envelope.id),
    });

    expect(() =>
      engine.enqueueMany([
        makeEnvelope(T0, "object.create", { objectId: PARENT, contentAst: [{ type: "text", text: "Parent" }] }),
        makeEnvelope(T0 + 1, "object.create", {
          objectId: NODE_A,
          parentId: "0192a000-0000-7000-8000-00000000dead",
          contentAst: [{ type: "text", text: "Dangling parent" }],
        }),
      ]),
    ).toThrow();

    expect(store.getNode(PARENT)).toBeUndefined();
    expect(store.getNode(NODE_A)).toBeUndefined();
    expect(engine.getOutboxEntries()).toHaveLength(0);
    expect(enqueued).toEqual([]);
    store.close();
  });
});

describe("SyncEngine pruned-log diagnostic", () => {
  it("routes the pruned-rebuild skip to onDiagnostic as a benign typed error without touching onError", async () => {
    const crypto = testCrypto();
    const relay = new MemoryRelay();
    const producer = new Store();
    const producerEngine = new SyncEngine(producer, new MemoryTransport(relay), new Clock("device-a"), {
      crypto,
      workspaceId: WS,
    });
    producerEngine.enqueueMany([
      makeEnvelope(T0, "object.create", { objectId: PARENT, contentAst: [{ type: "text", text: "Pre-prune" }] }),
      makeEnvelope(T0 + 1, "object.update", { objectId: PARENT, contentAst: [{ type: "text", text: "Mid" }] }),
      makeEnvelope(T0 + 2, "object.update", { objectId: PARENT, contentAst: [{ type: "text", text: "Tip" }] }),
    ]);
    await producerEngine.syncOnce();
    const checkpointSeq = relay.getSnapshotMeta().upToSeq ?? 0;
    expect(checkpointSeq).toBeGreaterThan(0);
    const tail = [1, 2, 3].map((step) =>
      makeEnvelope(T0 + 10 + step, "object.update", {
        objectId: PARENT,
        contentAst: [{ type: "text", text: `Tail ${step}` }],
      }),
    );
    relay.ingest(await Promise.all(tail.map((envelope) => crypto.encryptEnvelope(envelope))));
    relay.pruneUpToSeq(checkpointSeq);

    const store = new Store();
    const diagnostics: Error[] = [];
    const errors: Error[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock("device-b"), {
        crypto,
        workspaceId: WS,
        snapshotSelfHealBehindOps: 1,
        callbacks: {
          onDiagnostic: (error) => diagnostics.push(error),
          onError: (error) => errors.push(error),
        },
      });
      await engine.pull();

      expect(store.getNode(PARENT)).toBeDefined();
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toBeInstanceOf(PrunedRebuildSkippedError);
      expect(diagnostics[0]).toMatchObject({ code: "server_log_pruned", benign: true });
      expect(errors).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      producer.close();
      store.close();
    }
  });

  it("manual rebuildFromServer() refusal stays benign: rejects typed, keeps status idle/lastError null, never calls onError", async () => {
    const crypto = testCrypto();
    const relay = new MemoryRelay();
    const producer = new Store();
    const producerEngine = new SyncEngine(producer, new MemoryTransport(relay), new Clock("device-a"), {
      crypto,
      workspaceId: WS,
    });
    producerEngine.enqueueMany([
      makeEnvelope(T0, "object.create", { objectId: PARENT, contentAst: [{ type: "text", text: "Pre-prune" }] }),
      makeEnvelope(T0 + 1, "object.update", { objectId: PARENT, contentAst: [{ type: "text", text: "Mid" }] }),
    ]);
    await producerEngine.syncOnce();
    const checkpointSeq = relay.getSnapshotMeta().upToSeq ?? 0;
    const tail = [1, 2].map((step) =>
      makeEnvelope(T0 + 10 + step, "object.update", {
        objectId: PARENT,
        contentAst: [{ type: "text", text: `Tail ${step}` }],
      }),
    );
    relay.ingest(await Promise.all(tail.map((envelope) => crypto.encryptEnvelope(envelope))));
    relay.pruneUpToSeq(checkpointSeq);

    const store = new Store();
    const diagnostics: Error[] = [];
    const errors: Error[] = [];
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock("device-b"), {
      crypto,
      workspaceId: WS,
      snapshotSelfHealBehindOps: 1,
      callbacks: {
        onDiagnostic: (error) => diagnostics.push(error),
        onError: (error) => errors.push(error),
      },
    });
    try {
      await engine.pull();
      expect(store.getNode(PARENT)).toBeDefined();

      const refusal: unknown = await engine.rebuildFromServer().then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(PrunedRebuildSkippedError);
      expect(isBenignSyncDiagnostic(refusal)).toBe(true);
      expect(store.getNode(PARENT)).toBeDefined();
      expect(engine.getStatus()).toBe("idle");
      expect(engine.getLastError()).toBeNull();
      expect(errors).toEqual([]);
      expect(diagnostics).toHaveLength(1);
    } finally {
      producer.close();
      store.close();
    }
  });

  it("routes over-cap snapshot upload advisories to onDiagnostic as typed benign errors, not onError", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const relay = new MemoryRelay();
      const store = new Store();
      const transport = new MemoryTransport(relay);
      const diagnostics: Error[] = [];
      const errors: Error[] = [];
      const engine = new SyncEngine(store, transport, new Clock("device-a"), {
        crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadLimit: 1,
        snapshotUploadMinIntervalMs: 0,
        callbacks: {
          onDiagnostic: (error) => diagnostics.push(error),
          onError: (error) => errors.push(error),
        },
      });
      engine.enqueue(makeEnvelope(T0, "object.create", { objectId: PARENT, contentAst: [{ type: "text", text: "A" }] }));
      await engine.syncOnce();
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toBeInstanceOf(SnapshotUploadCapError);
      expect(isBenignSyncDiagnostic(diagnostics[0])).toBe(true);
      expect(errors).toEqual([]);

      const relay413 = new MemoryRelay();
      const transport413 = new MemoryTransport(relay413);
      transport413.uploadSnapshot = async () => {
        throw new TransportError("entity_too_large", "Request body is too large", 413);
      };
      const diagnostics413: Error[] = [];
      const errors413: Error[] = [];
      const store413 = new Store();
      const engine413 = new SyncEngine(store413, transport413, new Clock("device-a"), {
        crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadMinIntervalMs: 0,
        callbacks: {
          onDiagnostic: (error) => diagnostics413.push(error),
          onError: (error) => errors413.push(error),
        },
      });
      engine413.enqueue(makeEnvelope(T0 + 1, "object.create", { objectId: NODE_A, contentAst: [{ type: "text", text: "B" }] }));
      await engine413.syncOnce();
      expect(diagnostics413).toHaveLength(1);
      expect(diagnostics413[0]).toBeInstanceOf(SnapshotUploadCapError);
      expect(diagnostics413[0]!.message).toMatch(/413/);
      expect(errors413).toEqual([]);
      store.close();
      store413.close();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
