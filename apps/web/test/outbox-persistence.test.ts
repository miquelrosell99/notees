// @vitest-environment node
/**
 * Web separate outbox persistence: OPFS sidecar for the sql.js fallback path
 * (and second OPFS DB for the OPFS-VFS path in store-worker.ts). Proves
 * unacknowledged local write intent survives complete projection loss and
 * closed-worker reloads without relying on projection `local_op_log`.
 */

import { beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { newEnvelope, type Envelope } from "@notees/protocol";
import { sqljsBackend } from "@notees/store/sqljs";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import { SqliteOutboxPersistence } from "@notees/sync";

import { createOpfsPersistedOutbox } from "../src/worker/outbox-persistence.js";
import type { OpfsStore } from "../src/worker/opfs.js";
import { WorkerCore } from "../src/worker/worker-core.js";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

const WS = "0192e000-0000-7000-8000-000000000001";
const WORKSPACE_KEY = new Uint8Array(32).fill(0x42);

let SQL: SqlJsStatic;
beforeAll(async () => {
  SQL = await initSqlJs();
});

function mapStorage(): OpfsStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async loadFile(name) {
      return files.get(name) ?? null;
    },
    async saveFile(name, bytes) {
      files.set(name, new Uint8Array(bytes));
    },
  };
}

describe("web outbox persistence outside projection lifecycle", () => {
  it("sidecar outbox persists rows and meta across close/reopen without touching projection OPFS storage", async () => {
    const projectionStorage = mapStorage();
    const outboxStorage = mapStorage();
    const backend = sqljsBackend(SQL);
    const first = await createOpfsPersistedOutbox(backend, outboxStorage, "ws.db.outbox");
    const env: Envelope = newEnvelope({
      workspaceId: WS,
      actorId: "0192e000-0000-7000-8000-0000000000a1",
      deviceId: "dev-web",
      hlc: { physical: Date.now(), logical: 0 },
      opType: "object.create",
      payload: { objectId: "0192e000-0000-7000-8000-0000000000b1", contentAst: [{ type: "text", text: "sidecar" }] },
      affectedNodeIds: ["0192e000-0000-7000-8000-0000000000b1"],
    });
    first.persistence.save([
      {
        envelope: env,
        state: "pending",
        attemptCount: 0,
        nextRetryAt: null,
        lastError: null,
        errorClass: null,
        createdAt: Date.now(),
        parked: false,
      },
    ]);
    await first.flush();
    expect(outboxStorage.files.has("ws.db.outbox")).toBe(true);
    expect(projectionStorage.files.size).toBe(0);
    await first.close();

    const second = await createOpfsPersistedOutbox(backend, outboxStorage, "ws.db.outbox");
    const loaded = second.persistence.loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.envelope.id).toBe(env.id);
    await second.close();
  });

  it("WorkerCore with outboxStorage recovers an offline write after total projection byte loss and pushes it once to the relay", async () => {
    const relay = new MemoryRelay();
    const baseTransport = new MemoryTransport(relay);
    let offline = false;
    const transport = {
      sendBatch: (wires: Parameters<MemoryTransport["sendBatch"]>[0]) =>
        offline
          ? Promise.reject(new Error("offline gate: push blocked"))
          : baseTransport.sendBatch(wires),
      catchUp: (a: number, l?: number) => baseTransport.catchUp(a, l),
      getSnapshotMeta: () => baseTransport.getSnapshotMeta(),
      getSnapshotData: (id?: string) => baseTransport.getSnapshotData(id),
      uploadSnapshot: (b: Uint8Array, u: number, k?: number, s?: number) =>
        baseTransport.uploadSnapshot(b, u, k, s),
    };

    const projectionOpfs1 = mapStorage();
    const outboxOpfs = mapStorage();
    const core1 = await WorkerCore.create({
      SQL,
      backend: sqljsBackend(SQL),
      retryDelaysMs: [0],
      transport,
      opfs: projectionOpfs1,
      outboxStorage: outboxOpfs,
      fileName: `${WS}.db`,
      workspaceId: WS,
      workspaceKey: WORKSPACE_KEY,
    });
    // Let initial bootstrap + seed push settle cleanly while online.
    await core1.syncOnce();
    const relayCountBefore = relay.envelopeCount;

    offline = true;
    const pageId = "0192e000-0000-7000-8000-0000000000c1";
    const created = await core1.createObject({ id: pageId, name: "survives projection loss", isEmbedded: false });
    expect(created).toBe(pageId);
    await core1.push().catch(() => {});
    await core1.flush();
    expect(outboxOpfs.files.get(`${WS}.db.outbox`)?.byteLength ?? 0).toBeGreaterThan(0);
    expect(core1.status().pending + core1.status().failed).toBeGreaterThanOrEqual(1);
    await core1.close();

    // Wipe projection OPFS bytes completely; outbox OPFS sidecar survives.
    projectionOpfs1.files.clear();
    offline = false;
    const projectionOpfs2 = mapStorage();
    const core2 = await WorkerCore.create({
      SQL,
      backend: sqljsBackend(SQL),
      retryDelaysMs: [0],
      transport,
      opfs: projectionOpfs2,
      outboxStorage: outboxOpfs,
      fileName: `${WS}.db`,
      workspaceId: WS,
      workspaceKey: WORKSPACE_KEY,
    });
    await core2.syncOnce();
    await core2.push();

    expect(core2.getNode(pageId)).not.toBeNull();
    // Envelope reached relay exactly once despite projection wipe and reconnect pushes.
    expect(relay.envelopeCount).toBe(relayCountBefore + 1);

    // Independent fresh client with no local copy pulls the relay log and materializes the node.
    const projectionOpfs3 = mapStorage();
    const core3 = await WorkerCore.create({
      SQL,
      backend: sqljsBackend(SQL),
      transport,
      opfs: projectionOpfs3,
      fileName: `${WS}-third.db`,
      workspaceId: WS,
      workspaceKey: WORKSPACE_KEY,
    });
    const remoteNode = core3.getNode(pageId);
    expect(remoteNode != null).toBe(true);
    expect(JSON.stringify(remoteNode)).toContain("survives projection loss");
    await core2.close();
    await core3.close();
  });

  it("SqliteOutboxPersistence over in-memory backend holds independent schema from projection Store", () => {
    const db = betterSqlite3Backend(":memory:").open();
    const p = new SqliteOutboxPersistence(db);
    expect(p.loadAll()).toEqual([]);
    p.close();
  });
});
