// @vitest-environment node
/**
 * Notification payload shapes (the render-scoping slice):
 *
 *  A listing-affecting batch (object.create and friends) used to collapse
 *  to the scope-less `{ structural: true }` payload, which forced EVERY
 *  mounted BlockRow to re-render on every block creation. The payload now
 *  KEEPS the ancestor-expanded affected set alongside `structural: true`
 *  (bounded by CHANGE_AFFECT_CAP), so row-level subscribers can scope
 *  re-renders to rows naming one of those ids. Cache invalidation stays
 *  full on structural (see worker-client.test.ts); this file pins the
 *  payload shapes through the real client seam.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import type { ChangeNotification } from "../src/core/workspace-client/types.js";

const WS = "0192a000-0000-7000-8000-0000000000d1";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
});

async function seedClient(transport = new MemoryTransport(new MemoryRelay())): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport,
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  // Flush the post-sync client-seed batch so burst tests measure only their own writes.
  await client.sync();
  return client;
}

describe("notification payload shapes", () => {
  it("a block create carries the ancestor-expanded affected set with structural: true", async () => {
    const client = await seedClient();
    const payloads: ChangeNotification[] = [];
    client.subscribe((change) => payloads.push(change));
    const baseline = payloads.length;

    const pageId = await client.createObject({
      isEmbedded: false,
      contentAst: [{ type: "text", text: "Host" }],
    });
    const blockId = await client.createObject({
      isEmbedded: true,
      parentId: pageId,
      contentAst: [{ type: "text", text: "body" }],
    });

    const batch = payloads.slice(baseline);
    const createPayload = batch[batch.length - 1]!;
    expect(createPayload.structural).toBe(true);
    expect(createPayload.scopeComplete).toBe(true);
    // Both the created node and its ancestor chain ride along — rows scope
    // their re-renders against exactly these ids.
    expect(createPayload.affectedNodeIds).toContain(blockId);
    expect(createPayload.affectedNodeIds).toContain(pageId);
  });

  it("a local move carries both old and new ancestors in its complete invalidation scope", async () => {
    const client = await seedClient();
    const oldPage = await client.createObject({ isEmbedded: false, contentAst: [{ type: "text", text: "Old" }] });
    const newPage = await client.createObject({ isEmbedded: false, contentAst: [{ type: "text", text: "New" }] });
    const blockId = await client.createObject({ parentId: oldPage, contentAst: [{ type: "text", text: "body" }] });
    const payloads: ChangeNotification[] = [];
    client.subscribe((change) => payloads.push(change));

    await client.moveObject(blockId, newPage);

    const movePayload = payloads[payloads.length - 1]!;
    expect(movePayload.structural).toBe(true);
    expect(movePayload.scopeComplete).toBe(true);
    expect(movePayload.affectedNodeIds).toEqual(expect.arrayContaining([blockId, oldPage, newPage]));
  });

  it("a content edit stays scoped with structural: false", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({
      isEmbedded: false,
      contentAst: [{ type: "text", text: "Host" }],
    });
    const blockId = await client.createObject({
      isEmbedded: true,
      parentId: pageId,
      contentAst: [{ type: "text", text: "body" }],
    });
    const payloads: ChangeNotification[] = [];
    client.subscribe((change) => payloads.push(change));

    await client.updateObject(blockId, {
      contentAst: [{ type: "text", text: "body, edited" }],
    });

    const editPayload = payloads[payloads.length - 1]!;
    expect(editPayload.structural).toBe(false);
    expect(editPayload.affectedNodeIds).toContain(blockId);
    expect(editPayload.affectedNodeIds).toContain(pageId);
  });

  it("a synchronous write burst coalesces into one relay batch", async () => {
    const transport = new MemoryTransport(new MemoryRelay());
    const sendSpy = vi.spyOn(transport, "sendBatch");
    const client = await seedClient(transport);
    sendSpy.mockClear();
    vi.useFakeTimers();
    try {
      for (let index = 0; index < 10; index += 1) {
        await client.createObject({ contentAst: [{ type: "text", text: `Burst ${index}` }] });
      }
      expect(sendSpy).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(25);
      // Deterministic flush barrier awaits the coalesced push flight to completion.
      await client.push();
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]![0]).toHaveLength(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closing the client cancels a scheduled background push", async () => {
    const transport = new MemoryTransport(new MemoryRelay());
    const sendSpy = vi.spyOn(transport, "sendBatch");
    const client = await seedClient(transport);
    sendSpy.mockClear();
    vi.useFakeTimers();
    try {
      await client.createObject({ contentAst: [{ type: "text", text: "Local only" }] });
      client.close();
      await vi.advanceTimersByTimeAsync(50);
      expect(sendSpy).toHaveBeenCalledTimes(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
