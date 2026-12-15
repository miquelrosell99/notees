import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";

import { closeTestServer, makeTestServer, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

interface FrameCollector {
  frames: Record<string, unknown>[];
  waitFor(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
}

function collect(ws: WebSocket): FrameCollector {
  const frames: Record<string, unknown>[] = [];
  const waiters: Array<{ predicate: (frame: Record<string, unknown>) => boolean; resolve: (frame: Record<string, unknown>) => void }> = [];
  ws.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.predicate(frame)) {
        waiters[i]!.resolve(frame);
        waiters.splice(i, 1);
      }
    }
  });
  return {
    frames,
    waitFor(predicate, timeoutMs = 3000) {
      const existing = frames.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
  };
}

async function connect(workspaceId: string): Promise<{ ws: WebSocket; collector: FrameCollector }> {
  await server!.app.ready();
  let collector!: FrameCollector;
  const ws = await server!.app.injectWS(
    `/api/relay/v2/ws/${workspaceId}`,
    { headers: server!.authHeaders },
    { onInit: (socket) => { collector = collect(socket as WebSocket); } },
  );
  await collector.waitFor((frame) => frame.type === "hello");
  return { ws, collector };
}

describe("ephemeral WS presence frames", () => {
  it("fans presence out to other room sockets with server-stamped identity, never echoes, and never persists to relay.db", async () => {
    server = await makeTestServer();
    const a = await connect(server.workspaceId);
    const b = await connect(server.workspaceId);
    const nodeId = "0192a000-0000-7000-8000-000000000e01";

    a.ws.send(JSON.stringify({ type: "presence", nodeId, anchor: 2, head: 5, typing: true, deviceId: "dev-a" }));
    const seen = await b.collector.waitFor((frame) => frame.type === "presence");
    expect(seen).toMatchObject({
      type: "presence",
      workspaceId: server.workspaceId,
      actorId: server.ctx.actorId,
      userId: null,
      deviceId: "dev-a",
      nodeId,
      anchor: 2,
      head: 5,
      typing: true,
    });
    expect(typeof seen.at).toBe("number");
    expect(a.collector.frames.filter((frame) => frame.type === "presence")).toEqual([]);

    const stats = (
      await server.app.inject({
        method: "GET",
        url: `/api/relay/v2/stats?workspaceId=${server.workspaceId}`,
        headers: server.authHeaders,
      })
    ).json() as { envelopeCount: number; latestSeq: number };
    expect(stats).toMatchObject({ envelopeCount: 0, latestSeq: 0 });
    const disk = new Database(join(server.dataDir, "relay.db"), { readonly: true });
    try {
      const row = disk.prepare("SELECT COUNT(*) AS n FROM envelope").get() as { n: number };
      expect(row.n).toBe(0);
    } finally {
      disk.close();
    }

    const closed = b.collector.waitFor((frame) => frame.type === "presence" && frame.left === true);
    a.ws.terminate();
    expect(await closed).toMatchObject({ type: "presence", deviceId: "dev-a", nodeId: null, left: true });
    b.ws.terminate();
  });

  it("rejects spoofed identity fields and invalid offsets without fanning out", async () => {
    server = await makeTestServer();
    const a = await connect(server.workspaceId);
    const b = await connect(server.workspaceId);
    const nodeId = "0192a000-0000-7000-8000-000000000e01";

    a.ws.send(JSON.stringify({ type: "presence", nodeId, anchor: 0, head: 1, actorId: "spoofed-actor" }));
    const err1 = await a.collector.waitFor((frame) => frame.type === "error");
    expect(err1.message).toBe("invalid presence frame");

    a.ws.send(JSON.stringify({ type: "presence", nodeId, anchor: -3, head: 1 }));
    const err2 = await a.collector.waitFor((frame) => frame.type === "error" && frame !== err1);
    expect(err2.message).toBe("invalid presence frame");
    expect(b.collector.frames.filter((frame) => frame.type === "presence")).toEqual([]);

    a.ws.terminate();
    b.ws.terminate();
  });
});
