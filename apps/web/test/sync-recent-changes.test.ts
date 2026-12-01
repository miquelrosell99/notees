// @vitest-environment node
/**
 * Recent-changes feed (client-sync): the sync details modal's Latest-changes
 * tab reads a bounded session feed — locally-authored envelopes record
 * direction "local" at enqueue, applied remote batches record direction
 * "remote", and system seed envelopes stay off the feed.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { newEnvelope } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";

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

async function createClient(relay: MemoryRelay): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(relay),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  return client;
}

describe("recent-changes feed", () => {
  it("records a local write as direction local with the verb and node id", async () => {
    const relay = new MemoryRelay();
    const client = await createClient(relay);
    await client.bootstrapWorkspace(WS);

    const pageId = await client.createObject({ isEmbedded: false, name: "Feed Page" });

    const entry = client.recentChanges().find((e) => e.nodeId === pageId);
    expect(entry).toBeDefined();
    expect(entry!.direction).toBe("local");
    expect(entry!.opType).toBe("object.create");
    expect(entry!.verb).toBe("create");
  });

  it("records a pulled remote op as direction remote", async () => {
    const relay = new MemoryRelay();
    const clientA = await createClient(relay);
    const clientB = await createClient(relay);
    await clientA.bootstrapWorkspace(WS);
    await clientB.bootstrapWorkspace(WS);

    const pageId = await clientA.createObject({ isEmbedded: false, name: "Remote Page" });
    await clientA.sync();
    await clientB.sync();

    const entry = clientB.recentChanges().find((e) => e.nodeId === pageId);
    expect(entry).toBeDefined();
    expect(entry!.direction).toBe("remote");
    expect(entry!.verb).toBe("create");
  });

  it("keeps system seed envelopes off the feed", async () => {
    const relay = new MemoryRelay();
    const client = await createClient(relay);
    await client.bootstrapWorkspace(WS);
    const before = client.recentChanges().length;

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
    client.applyRemoteBatch([seedEnvelope]);

    expect(client.recentChanges().length).toBe(before);
    expect(client.recentChanges().every((e) => e.nodeId !== seedNodeId)).toBe(true);
  });

  it("bounds the feed at the cap, keeping the newest entries", async () => {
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
    client.applyRemoteBatch(envelopes);

    const feed = client.recentChanges();
    expect(feed.length).toBe(100);
    // The newest survived: the last bulk create closes the feed.
    expect(feed.at(-1)!.nodeId).toBe("0192a000-0000-7000-8000-000000000119");  });
});
