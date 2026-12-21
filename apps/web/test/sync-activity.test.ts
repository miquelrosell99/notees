// @vitest-environment node
/**
 * Sync activity journal: the durable per-client history behind Settings →
 * Sync → Activity log. Terminal outcomes only — pushed acks, applied
 * remotes, quarantined ops with their error — newest first, capped FIFO,
 * persisting across reloads through the storage seam (OPFS sidecar in the
 * app, Map-backed fake here). The modal's Queue tab stays the live session
 * view; this is the record the user asked to survive restarts.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport, TransportError } from "@notees/sync";

import { WorkspaceClient, type SyncActivityEntry } from "../src/core/workspace-client/index.js";
import {
  createSyncActivityLog,
  SYNC_ACTIVITY_CAP,
  type ActivityLogStorage,
} from "../src/core/sync-activity-log.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

// --- the log module ----------------------------------------------------------

function memoryStorage(): ActivityLogStorage & { files: Map<string, Uint8Array> } {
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

function entry(overrides: Partial<SyncActivityEntry> = {}): SyncActivityEntry {
  return {
    id: crypto.randomUUID(),
    direction: "out",
    opType: "object.create",
    verb: "create",
    nodeId: null,
    at: Date.now(),
    result: "pushed",
    lastError: null,
    ...overrides,
  };
}

describe("sync activity log (the durable journal)", () => {
  it("appends, lists newest first, and persists across instances", async () => {
    const storage = memoryStorage();
    const log = createSyncActivityLog(storage, "ws-activity.json");
    const first = entry({ at: 1000 });
    const second = entry({ at: 2000 });
    log.append(first);
    log.append(second);
    expect(await log.list()).toEqual([second, first]);

    // A reload: a fresh log over the same storage sees the same history.
    const reloaded = createSyncActivityLog(storage, "ws-activity.json");
    expect(await reloaded.list()).toEqual([second, first]);
  });

  it("trims the oldest past the cap", async () => {
    const storage = memoryStorage();
    const log = createSyncActivityLog(storage, "ws-activity.json", 3);
    for (let i = 0; i < 5; i += 1) log.append(entry({ at: i, id: `e${i}` }));
    await log.list();
    const list = await log.list();
    expect(list.map((row) => row.id)).toEqual(["e4", "e3", "e2"]);
  });

  it("clear empties the history durably", async () => {
    const storage = memoryStorage();
    const log = createSyncActivityLog(storage, "ws-activity.json");
    log.append(entry());
    await log.clear();
    expect(await log.list()).toEqual([]);
    const reloaded = createSyncActivityLog(storage, "ws-activity.json");
    expect(await reloaded.list()).toEqual([]);
  });

  it("a corrupt sidecar reads as empty — diagnostics never block sync", async () => {
    const storage = memoryStorage();
    storage.files.set("ws-activity.json", new TextEncoder().encode("not json"));
    const log = createSyncActivityLog(storage, "ws-activity.json");
    expect(await log.list()).toEqual([]);
    log.append(entry());
    expect((await log.list()).length).toBe(1);
  });

  it("the default cap is exported for the settings surface", () => {
    expect(SYNC_ACTIVITY_CAP).toBeGreaterThan(0);
  });
});

// --- client wiring -------------------------------------------------------------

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
  /** Reject pushed chunks with deterministic HTTP 422 (outbox bisects and quarantines singletons). */
  rejectValidation?: boolean;
}

async function createClient(relay: MemoryRelay, gate: Gate, storage: ActivityLogStorage): Promise<WorkspaceClient> {
  const transport = new MemoryTransport(relay, {
    hooks: {
      beforeSendBatch: async (wires) => {
        if (gate.offline) throw new TransportError("network_error", "transport offline (test gate)", 0);
        if (gate.rejectValidation && wires.length === 1) {
          throw new TransportError("validation_failed", "relay 422 validation_failed (test gate)", 422);
        }
        if (gate.rejectValidation) {
          // Force chunk isolation: reject every multi-envelope batch deterministically too.
          throw new TransportError("validation_failed", "relay 422 validation_failed (test gate)", 422);
        }
      },
    },
  });
  const client = await WorkspaceClient.create({
    transport,
    actorId: ACTOR,
    sqlJs: sqlModule,
    activityLog: createSyncActivityLog(storage, "ws-activity.json"),
  });
  clients.push(client);
  return client;
}

describe("client journaling", () => {
  it("an acked push lands in the durable history as Pushed", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const storage = memoryStorage();
    const client = await createClient(relay, gate, storage);
    await client.bootstrapWorkspace(WS);
    await client.sync(); // flush the client-seed batch

    const pageId = await client.createObject({ isEmbedded: false, name: "Journal Page" });
    await client.sync();

    const history = await client.syncActivity();
    const row = history.find((item) => item.nodeId === pageId);
    expect(row).toBeDefined();
    expect(row!.direction).toBe("out");
    expect(row!.result).toBe("pushed");
    expect(row!.verb).toBe("create");
    expect(row!.lastError).toBeNull();
  });

  it("a pulled remote op lands as Applied", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const clientA = await createClient(relay, gate, memoryStorage());
    const clientB = await createClient(relay, gate, memoryStorage());
    await clientA.bootstrapWorkspace(WS);
    await clientB.bootstrapWorkspace(WS);

    const pageId = await clientA.createObject({ isEmbedded: false, name: "Remote Page" });
    await clientA.sync();
    await clientB.sync();

    const history = await clientB.syncActivity();
    const row = history.find((item) => item.nodeId === pageId);
    expect(row).toBeDefined();
    expect(row!.direction).toBe("in");
    expect(row!.result).toBe("applied");
  });

  it("network push failures never quarantine into the history — they stay failed with retry scheduled", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const storage = memoryStorage();
    const client = await createClient(relay, gate, storage);
    await client.bootstrapWorkspace(WS);
    await client.sync();

    gate.offline = true;
    const pageId = await client.createObject({ isEmbedded: false, name: "Offline Retry Page" });
    await client.push().catch(() => {});

    const status = client.status();
    expect(status.quarantined).toBe(0);
    expect(status.failed).toBeGreaterThanOrEqual(1);
    const history = await client.syncActivity();
    expect(history.find((item) => item.nodeId === pageId && item.result === "quarantined")).toBeUndefined();
  });

  it("a deterministic 4xx rejection quarantines into the history with the error", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const storage = memoryStorage();
    const client = await createClient(relay, gate, storage);
    await client.bootstrapWorkspace(WS);
    await client.sync();

    gate.rejectValidation = true;
    const pageId = await client.createObject({ isEmbedded: false, name: "Rejected Page" });
    await client.push();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.status().quarantined).toBe(1);
    const history = await client.syncActivity();
    const row = history.find((item) => item.nodeId === pageId);
    expect(row).toBeDefined();
    expect(row!.result).toBe("quarantined");
    expect(row!.lastError).toContain("validation_failed");
  });

  it("clearSyncActivity empties the durable history", async () => {
    const relay = new MemoryRelay();
    const gate: Gate = { offline: false };
    const storage = memoryStorage();
    const client = await createClient(relay, gate, storage);
    await client.bootstrapWorkspace(WS);
    await client.sync();
    await client.createObject({ isEmbedded: false, name: "Soon forgotten" });
    await client.sync();
    expect((await client.syncActivity()).length).toBeGreaterThan(0);

    await client.clearSyncActivity();
    expect(await client.syncActivity()).toEqual([]);
  });
});
