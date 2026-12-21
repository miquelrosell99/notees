// @vitest-environment node
/**
 * Realtime sync plumbing tests (slice 3): WorkspaceClient.startRealtime
 * applies relay ops frames live (no explicit sync), exposes a status
 * snapshot (state, backlog, realtime flag), and the worker wire protocol
 * (handleMessage) routes startRealtime / stopRealtime / status. MemoryRelay
 * plays the relay: its subscribe() is the same ops-frame surface the WS
 * client drives in the app.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { deriveDisplayName , buildSystemSeedEnvelopes } from "@notees/domain";
import { newEnvelope, type ContentAst, type Envelope } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import type { OpfsStore } from "../src/worker/opfs.js";
import {
  WorkerCore,
  handleMessage,
  type WorkerContext,
  type WorkerInitMessage,
  type WorkerRequestMessage,
  type WorkerResponseMessage,
} from "../src/worker/worker-core.js";
import { sealTestEnvelopes, TEST_WORKSPACE_KEY_BYTES } from "./seal.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const T0 = 1_727_200_000_000;

// The client-seed manifest's envelope count (the bootstrap's seed gate
// enqueues this many; the outbox pins assert against it).
const SEED_ENVELOPE_COUNT = buildSystemSeedEnvelopes(
  ((_opType: string, _payload: Record<string, unknown>) => ({})) as never,
).length;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];
const cores: WorkerCore[] = [];

afterEach(async () => {
  while (clients.length > 0) clients.pop()!.close();
  while (cores.length > 0) await cores.pop()!.close();
});

function makeEnvelope(deviceId: string, physical: number, objectId: string, title: string): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId,
    hlc: { physical, logical: 0 },
    opType: "object.create",
    // Title-is-content: a page's title is its text content — the raw envelope
    // carries a text-only contentAst, never a `name` field.
    payload: { objectId, isEmbedded: false, contentAst: [{ type: "text", text: title }] },
    timestamp: new Date(physical).toISOString(),
  });
}

describe("WorkspaceClient realtime (MemoryRelay subscribe surface)", () => {
  it("applies remote ops frames live and reports status", async () => {
    const relay = new MemoryRelay();
    const clientA = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR,
      sqlJs: sqlModule,
    });
    const clientB = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR,
      sqlJs: sqlModule,
    });
    clients.push(clientA, clientB);
    await clientA.bootstrapWorkspace(WS);
    await clientB.bootstrapWorkspace(WS);
    // Flush the client-seed batch (enqueued post-sync by the bootstrap's
    // seed gate) so the outbox/status pins see only the test's own writes.
    await clientA.sync();
    await clientB.sync();

    let notifications = 0;
    const unsubscribe = clientA.subscribe(() => {
      notifications += 1;
    });

    // Realtime off: nothing wired, status says so.
    expect(clientA.status()).toMatchObject({ status: "idle", realtime: false, pending: 0 });

    clientA.startRealtime();
    expect(clientA.isRealtimeActive()).toBe(true);
    expect(clientA.status().realtime).toBe(true);

    // B commits; the relay's ops frame applies on A without an explicit sync.
    const pageId = "0192a000-0000-7000-8000-0000000000b1";
    const before = notifications;
    await clientB.createObject({ isEmbedded: false, name: "Live Page", id: pageId });
    await clientB.push();
    // The realtime drain awaits decryption (async WebCrypto) — flush before
    // the live-apply assertion.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(clientA.getPage(pageId)).toBeDefined();
    expect(deriveDisplayName(clientA.getPage(pageId)!)).toBe("Live Page");
    // The remote apply notified A's subscribers (engine onRemoteBatch → notify).
    expect(notifications).toBeGreaterThan(before);
    // The cursor sits past the bootstrap's seed push + the live frame (the
    // exact count is the manifest's business — the pin is the advance).
    expect(clientA.status().cursorSeq).toBeGreaterThan(0);

    clientA.stopRealtime();
    expect(clientA.isRealtimeActive()).toBe(false);
    expect(clientA.status().realtime).toBe(false);
    unsubscribe();
  });

  it("status() surfaces the pending backlog after a failed push", async () => {
    const relay = new MemoryRelay();
    const gate = { offline: false };
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          if (gate.offline) throw new Error("transport offline (test gate)");
        },
      },
    });
    const client = await WorkspaceClient.create({
      transport,
      actorId: ACTOR,
      sqlJs: sqlModule,
    });
    clients.push(client);
    await client.bootstrapWorkspace(WS);
    // Flush the client-seed batch so the failed-push pin counts only the
    // test's own write (the seeds enqueue post-sync on the first bootstrap).
    await client.sync();

    // Local-first: the write applies immediately; the push fails and stays pending.
    gate.offline = true;
    await client.createObject({ isEmbedded: false, name: "Pending Page" });
    await vi.waitFor(() => expect(client.status().status).toBe("error"));

    const snapshot = client.status();
    expect(snapshot.status).toBe("error");
    expect(snapshot.error).toBe("transport offline (test gate)");
    // Outbox state machine: the failed op waits out its backoff as "failed".
    expect(snapshot.pending).toBe(0);
    expect(snapshot.failed).toBe(1);

    // The backlog recovers once the transport heals.
    gate.offline = false;
    await client.sync();
    expect(client.status()).toMatchObject({ status: "idle", pending: 0 });
  });
});

describe("worker wire protocol: realtime cases", () => {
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

  function createRealtimeContext(): {
    ctx: WorkerContext;
    relay: MemoryRelay;
  } {
    const { opfs } = createMemoryOpfs();
    const relay = new MemoryRelay();
    const ctx: WorkerContext = {
      core: null,
      init: async (init: WorkerInitMessage) => {
        const core = await WorkerCore.create({
          SQL: sqlModule,
          opfs,
          fileName: `${init.workspaceId}.db`,
          workspaceId: init.workspaceId,
          transport: new MemoryTransport(relay),
        });
        cores.push(core);
        ctx.core = core;
      },
    };
    return { ctx, relay };
  }

  async function send(
    ctx: WorkerContext,
    method: string,
    args: unknown[] = [],
    id = 1,
  ): Promise<WorkerResponseMessage> {
    const message: WorkerRequestMessage = { id, method, args };
    return handleMessage(ctx, message);
  }

  const initMessage: WorkerInitMessage = {
    sqlWasmUrl: "/assets/sql-wasm.wasm",
    workspaceId: WS,
    serverUrl: "https://notees.example.com",
    apiKey: "test-key",
  };

  it("routes startRealtime / stopRealtime / status and applies ops frames", async () => {
    const { ctx, relay } = createRealtimeContext();
    const init = await send(ctx, "init", [initMessage]);
    expect(init.error).toBeUndefined();

    const started = await send(ctx, "startRealtime", [], 2);
    expect(started.error).toBeUndefined();

    const statusLive = await send(ctx, "status", [], 3);
    expect(statusLive.error).toBeUndefined();
    // The bootstrap's client-seed gate enqueues the manifest AFTER the sync
    // — the seeds ride the next push (pending until then; the cursor only
    // advances on pull/realtime applies).
    expect(statusLive.result).toMatchObject({
      status: "idle",
      pending: SEED_ENVELOPE_COUNT,
      realtime: true,
      cursorSeq: 0,
    });

    // Another device commits over the shared relay; the ops frame applies
    // inside the worker through the engine's realtime path.
    const deviceB = new MemoryTransport(relay);
    await deviceB.sendBatch(await sealTestEnvelopes([makeEnvelope("device-b", T0 + 10, "0192a000-0000-7000-8000-0000000000c1", "From B")]));
    // The realtime drain awaits decryption — flush before the read.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const listed = await send(ctx, "listPages", [], 4);
    expect(listed.error).toBeUndefined();
    const pages = listed.result as Array<{
      id: string;
      isClass: boolean;
      isEmbedded: boolean;
      contentAst: ContentAst | null;
    }>;
    expect(pages.map((page) => deriveDisplayName(page))).toContain("From B");

    const statusApplied = await send(ctx, "status", [], 5);
    // The cursor advanced past the bootstrap's seed push + the frame (the
    // exact count is the manifest's business — the pin is the ADVANCE).
    expect((statusApplied.result as { cursorSeq: number }).cursorSeq).toBeGreaterThan(0);

    const stopped = await send(ctx, "stopRealtime", [], 6);
    expect(stopped.error).toBeUndefined();
    const statusStopped = await send(ctx, "status", [], 7);
    expect(statusStopped.result).toMatchObject({ realtime: false });
  });

  it("rejects startRealtime before init like every other method", async () => {
    const { ctx } = createRealtimeContext();
    const response = await send(ctx, "startRealtime", [], 9);
    expect(response.result).toBeUndefined();
    expect(response.error).toMatch(/init required/);
  });
});


describe("realtime fallback auto-sync", () => {
  it("startRealtime runs a periodic HTTP catch-up when WS frames are missed and stopRealtime cancels it", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const client = await WorkspaceClient.create({
      transport,
      actorId: ACTOR,
      sqlJs: sqlModule,
      workspaceKey: TEST_WORKSPACE_KEY_BYTES,
    });
    clients.push(client);
    await client.bootstrapWorkspace(WS);
    await client.sync();
    vi.useFakeTimers();
    client.startRealtime();

    const metaSpy = vi.spyOn(transport, "getSnapshotMeta");
    try {
      await vi.advanceTimersByTimeAsync(16_000);
      expect(metaSpy.mock.calls.length).toBeGreaterThan(0);

      client.stopRealtime();
      metaSpy.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(metaSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
