// @vitest-environment node
/**
 * Sync queue (client-sync): the sync details modal's Queue tab reads live
 * outbox rows (outgoing — pending / in_flight / failed with attempts and
 * error) plus the session done-feed (outgoing acks as "pushed", incoming
 * applies as "applied"). System seed envelopes stay off the feed and the
 * done log is bounded.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { newEnvelope } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { sealSeedEnvelopes } from "./keyed-relay.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];
afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
});

interface Gate {
  offline: boolean;
}

async function createClient(relay: MemoryRelay, gate?: Gate): Promise<WorkspaceClient> {
  const transport = new MemoryTransport(relay, {
    hooks: {
      beforeSendBatch: async () => {
        if (gate?.offline) throw new Error("transport offline (test gate)");
      },
    },
  });
  const client = await WorkspaceClient.create({
    transport,
    actorId: ACTOR,
    sqlJs: sqlModule,
    // Short retry backoff so a failed push retries inside the test's tick;
    // enough rungs that the write's kicked push plus the explicit one stay
    // "failed" instead of exhausting the ladder into quarantine.
    sync: { retryDelaysMs: [20, 20, 20, 20, 20] },
  });
  clients.push(client);
  return client;
}

describe("sync queue", () => {
  it("an outgoing write shows as an active OUT row, then a done Pushed row after the ack", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: true };
    const client = await createClient(relay, gate);
    await client.bootstrapWorkspace(WS);

    const pageId = await client.createObject({ isEmbedded: false, name: "Queue Page" });
    // The kicked push fails at the gate — the row is live in the outbox.
    await client.push().catch(() => {});
    const active = client.syncQueue().find((item) => item.nodeId === pageId);
    expect(active).toBeDefined();
    expect(active!.direction).toBe("out");
    expect(["pending", "in_flight", "failed"]).toContain(active!.state);
    expect(active!.verb).toBe("create");
    expect(active!.result).toBeNull();

    // The transport heals: the push acks, the row leaves the outbox and
    // lands on the done feed as Pushed. (The 20 ms backoff must elapse
    // before the failed entry is due again.)
    gate.offline = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    await client.sync();
    const after = client.syncQueue();
    expect(after.some((item) => item.nodeId === pageId && item.state !== "done")).toBe(false);
    const done = after.find((item) => item.nodeId === pageId && item.state === "done");
    expect(done).toBeDefined();
    expect(done!.direction).toBe("out");
    expect(done!.result).toBe("pushed");
  });

  it("a failed push surfaces attempts and the error on the row", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const client = await createClient(relay, gate);
    await client.bootstrapWorkspace(WS);
    // Flush the client-seed batch with the transport OPEN: the failing
    // push below must contain ONLY the test's page (the seeds would fill
    // the first 100-op chunk and the page would never be attempted).
    await client.sync();

    gate.offline = true;
    const pageId = await client.createObject({ isEmbedded: false, name: "Failing Page" });
    await client.push().catch(() => {});
    const row = client.syncQueue().find((item) => item.nodeId === pageId);
    expect(row).toBeDefined();
    expect(row!.state).toBe("failed");
    expect(row!.attempts).toBeGreaterThan(0);
    expect(row!.lastError).toContain("transport offline");
    expect(row!.nextRetryAt).not.toBeNull();
  });

  it("a pulled remote op lands on the done feed as an IN Applied row", async () => {
    const relay = new MemoryRelay();
    const clientA = await createClient(relay);
    const clientB = await createClient(relay);
    await clientA.bootstrapWorkspace(WS);
    await clientB.bootstrapWorkspace(WS);

    const pageId = await clientA.createObject({ isEmbedded: false, name: "Remote Page" });
    await clientA.sync();
    await clientB.sync();

    const row = clientB.syncQueue().find((item) => item.nodeId === pageId);
    expect(row).toBeDefined();
    expect(row!.direction).toBe("in");
    expect(row!.state).toBe("done");
    expect(row!.result).toBe("applied");
    expect(row!.verb).toBe("create");
  });

  it("orders active and done rows together newest-first, and clearCompletedSyncQueue drops only completed rows", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const client = await createClient(relay, gate);
    await client.bootstrapWorkspace(WS);
    await client.sync();

    gate.offline = true;
    const olderId = await client.createObject({ isEmbedded: false, name: "Older pending" });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const remoteNodeId = "0192a000-0000-7000-8000-0000000000c1";
    const now = Date.now();
    client.applyRemoteBatch(await sealSeedEnvelopes([
      newEnvelope({
        workspaceId: WS,
        actorId: ACTOR,
        deviceId: "other-device",
        hlc: { physical: now, logical: 0 },
        opType: "object.create",
        payload: {
          objectId: remoteNodeId,
          contentAst: [{ type: "text", text: "Remote done" }],
          isEmbedded: false,
        },
        affectedNodeIds: [remoteNodeId],
        timestamp: new Date(now).toISOString(),
      }),
    ]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newerId = await client.createObject({ isEmbedded: false, name: "Newer pending" });

    const queue = client.syncQueue();
    expect(queue.map((item) => item.nodeId)).toEqual([newerId, remoteNodeId, olderId]);
    expect(queue.map((item) => item.state)).toEqual([
      expect.not.stringContaining("done"),
      "done",
      expect.not.stringContaining("done"),
    ]);

    client.clearCompletedSyncQueue();
    const remaining = client.syncQueue();
    expect(remaining).toHaveLength(2);
    expect(remaining.every((item) => item.state !== "done")).toBe(true);
    expect(remaining.map((item) => item.nodeId)).toEqual([newerId, olderId]);
  });

  it("a local resync (rebuildFromServer) does not flood the completed feed with historical replay entries", async () => {
    const relay = new MemoryRelay();
    const clientA = await createClient(relay);
    const clientB = await createClient(relay);
    await clientA.bootstrapWorkspace(WS);
    await clientA.createObject({ name: "Historical page", isEmbedded: false });
    await clientA.sync();
    await clientB.bootstrapWorkspace(WS);
    await clientB.sync();

    const incomingBefore = clientB.syncQueue().filter((item) => item.direction === "in").length;
    await clientB.rebuildFromServer();
    const incomingAfter = clientB.syncQueue().filter((item) => item.direction === "in");
    expect(incomingAfter).toHaveLength(incomingBefore);
    expect(incomingAfter.some((item) => item.verb === "create")).toBe(incomingBefore > 0);
  });

  it("captures before → after values on local property edits and live incoming property edits", async () => {
    const relay = new MemoryRelay();
    const clientA = await createClient(relay);
    const clientB = await createClient(relay);
    await clientA.bootstrapWorkspace(WS);
    const schemaId = crypto.randomUUID();
    const pageId = await clientA.createObject({ name: "Diff page", isEmbedded: false });
    await clientA.createPropertySchema({ id: schemaId, name: "Stage", type: "text" });
    await clientA.setProperty(pageId, schemaId, "Draft", 0);
    await clientA.sync();
    await clientB.bootstrapWorkspace(WS);
    await clientB.sync();

    await clientA.setProperty(pageId, schemaId, "Review", 0);
    await clientA.sync();
    const localRow = clientA.syncQueue().find((item) => item.verb === "set property");
    expect(localRow?.change).toEqual({ label: "Stage", before: "Draft", after: "Review", unchanged: false });

    await clientB.pull();
    const remoteRow = clientB.syncQueue().find((item) => item.direction === "in" && item.verb === "set property");
    expect(remoteRow?.change).toEqual({ label: "Stage", before: "Draft", after: "Review", unchanged: false });
  });

  it("keeps system seed envelopes off the queue's done feed", async () => {
    const relay = new MemoryRelay();
    const client = await createClient(relay);
    await client.bootstrapWorkspace(WS);
    const before = client.syncQueue().length;

    const seedNodeId = "0192a000-0000-7000-8000-0000000000b1";
    const seedEnvelope = newEnvelope({
      workspaceId: WS,
      actorId: ACTOR,
      deviceId: "seed-device",
      client: "seed",
      hlc: { physical: 1_800_000_000_000, logical: 0 },
      opType: "object.create",
      payload: {
        objectId: seedNodeId,
        contentAst: [{ type: "text", text: "Seed" }],
        isEmbedded: false,
      },
      affectedNodeIds: [seedNodeId],
      timestamp: "2026-12-01T12:00:00.000Z",
    });
    client.applyRemoteBatch(await sealSeedEnvelopes([seedEnvelope]));

    expect(client.syncQueue().length).toBe(before);
    expect(client.syncQueue().every((item) => item.nodeId !== seedNodeId)).toBe(true);
  });

  it("bounds the done feed at the cap, keeping the newest entries", async () => {
    const relay = new MemoryRelay();
    const client = await createClient(relay);
    await client.bootstrapWorkspace(WS);

    const envelopes = Array.from({ length: 120 }, (_, i) => {
      const nodeId = `0192a000-0000-7000-8000-${String(i).padStart(12, "0")}`;
      return newEnvelope({
        workspaceId: WS,
        actorId: ACTOR,
        deviceId: "other-device",
        hlc: { physical: 1_800_000_000_000 + i, logical: 0 },
        opType: "object.create",
        payload: {
          objectId: nodeId,
          contentAst: [{ type: "text", text: `Bulk ${i}` }],
          isEmbedded: false,
        },
        affectedNodeIds: [nodeId],
        timestamp: "2026-12-01T12:00:00.000Z",
      });
    });
    client.applyRemoteBatch(await sealSeedEnvelopes(envelopes));
    // The realtime drain awaits decryption — flush before reading the queue.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const done = client.syncQueue().filter((item) => item.state === "done");
    expect(done.length).toBe(100);
    // Newest first: the last bulk create heads the done section.
    expect(done[0]!.nodeId).toBe("0192a000-0000-7000-8000-000000000119");
  });
});
