/**
 * Sync engine tests: two-device convergence over one in-process relay,
 * retry/backoff/quarantine, restoreEpoch wipe+park recovery, catch-up replay
 * idempotency, and conflict reporting. Verifies the engine against the real
 * @notees/store (derived-state convergence via ordered full-database dumps,
 * the same approach as the store package's own tests).
 */

import { describe, expect, it, vi } from "vitest";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  encryptPayload,
  importWorkspaceKey,
  Clock,
  newEnvelope,
  type Envelope,
  type LegacyEnvelopeInput,
  type WireEnvelope,
} from "@notees/protocol";
import { Store, validateEnvelope } from "@notees/store";

import {
  keyCryptoProvider,
  MemoryRelay,
  MemoryTransport,
  SyncEngine,
  TransportError,
  detectConflicts,
  isServerLogComplete,
  type SyncConflict,
  type Transport,
} from "../src/index.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const DEVICE_A = "device-a";
const DEVICE_B = "device-b";
const PARENT = "0192a000-0000-7000-8000-000000000010";
const NODE = "0192a000-0000-7000-8000-000000000011";
const CLASS_X = "0192a000-0000-7000-8000-0000000000c1";
const CLASS_Y = "0192a000-0000-7000-8000-0000000000c2";
const PROP_SCHEMA = "0192a000-0000-7000-8000-0000000000a1";
const T0 = 1_727_200_000_000;

// E2EE is the only mode: every engine in this file rides the shared test
// workspace key (the published-test-key idiom — importWorkspaceKey +
// keyCryptoProvider), so the wire is sealed and the local stores converge
// on plaintext.
const TEST_KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x42));
const testCrypto = (): ReturnType<typeof keyCryptoProvider> => keyCryptoProvider(TEST_KEY);
/** Seal plaintext test envelopes for direct MemoryRelay.ingest (the E2EE wire refuses plaintext). */
const sealAll = (envelopes: Envelope[]): Promise<WireEnvelope[]> => {
  const crypto = testCrypto();
  return Promise.all(envelopes.map((envelope) => crypto.encryptEnvelope(envelope)));
};

// The realtime drain awaits decryption (which can outlast a macrotask on a
// loaded host) — tests that drive onRemoteBatch directly await quiescence.
const flushRealtime = (engine: SyncEngine): Promise<void> => engine.whenRealtimeIdle();

/** Deterministic envelope factory (explicit HLC physical time per device op). */
function makeEnvelope(
  deviceId: string,
  physical: number,
  opType: string,
  payload: Record<string, unknown>,
  logical = 0,
): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId,
    hlc: { physical, logical },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

/** Base workspace: two classes, one property schema, a parent page, one child block. */
function baseEnvelopes(deviceId: string): Envelope[] {
  return [
    makeEnvelope(deviceId, T0 + 10, "class.create", { classId: CLASS_X, contentAst: [{ type: "text", text: "Class X" }] }),
    makeEnvelope(deviceId, T0 + 20, "class.create", { classId: CLASS_Y, contentAst: [{ type: "text", text: "Class Y" }] }),
    makeEnvelope(deviceId, T0 + 30, "propertySchema.create", {
      propertySchemaId: PROP_SCHEMA,
      name: "Rating",
      type: "text",
    }),
    makeEnvelope(deviceId, T0 + 40, "object.create", {
      objectId: PARENT,
      contentAst: [{ type: "text", text: "Parent" }],
    }),
    makeEnvelope(deviceId, T0 + 50, "object.create", {
      objectId: NODE,
      parentId: PARENT,
      contentAst: [{ type: "text", text: "Node" }],
    }),
  ];
}

/**
 * Full-database dump, deterministic ordering, for convergence checks.
 * Excludes sync_state (environmental), app_meta (device-local engine
 * bookkeeping), applied_envelope (the local apply log — cross-device apply
 * order legitimately differs), and FTS5 internals.
 */
function titleOf(store: Store, id: string): string {
  const row = store.getNode(id);
  if (row === undefined) return "";
  const ast = JSON.parse(row.content) as Array<{ type?: string; text?: string }>;
  return ast.map((t) => t.text ?? "").join(" ");
}

function dumpDb(store: Store): Record<string, unknown[]> {
  const tables = (
    store.database
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         AND name NOT IN (
           'search_index_data', 'search_index_idx', 'search_index_config',
           'search_index_docsize', 'search_index_content',
           -- The index rows + docid map are path-dependent (online per-op
           -- inserts vs the bulk tail's rebuild order assign different
           -- docids; search.ts's documented residue) — a restored device
           -- used to match byte-for-byte only because it cloned the
           -- uploader's image. Equivalence rides search() results, not row
           -- identity.
           'search_index', 'search_index_docid',
           -- node_stats is the other deferred-maintenance family: populated
           -- wholesale by the bulk tail, incrementally (edge ops only)
           -- online — presence per node is the documented residue, not
           -- convergence signal (stats.ts seam; the wipe-rebuild slice).
           'node_stats',
           -- node_text_crdt retains internal RGA tombstones from superseded
           -- LWW object.update splices (arrival-order history); node.content converges.
           'node_text_crdt', 'node_text_crdt_state'
         )
         AND name != 'sync_state'
         AND name != 'app_meta'
         AND name != 'applied_envelope'
         ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = store.database.prepare(`SELECT * FROM "${table}"`).all() as Record<
      string,
      unknown
    >[];
    rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    dump[table] = rows;
  }
  return dump;
}

function propertyValue(store: Store, nodeId: string, schemaId: string): unknown {
  const row = store.database
    .prepare(
      "SELECT value FROM property_value WHERE node_id = ? AND property_schema_id = ? AND idx = 0",
    )
    .get(nodeId, schemaId) as { value: string } | undefined;
  return row === undefined ? undefined : JSON.parse(row.value);
}

interface Device {
  store: Store;
  transport: MemoryTransport;
  engine: SyncEngine;
}

function makeDevice(
  relay: MemoryRelay,
  deviceId: string,
  now: () => number,
  onConflict?: (conflicts: SyncConflict[]) => void,
  onError?: (error: Error) => void,
): Device {
  const store = new Store();
  const transport = new MemoryTransport(relay);
  const engine = new SyncEngine(store, transport, new Clock(deviceId), {
    crypto: testCrypto(),
    workspaceId: WS,
    now,
    random: () => 0.5,
    ...((onConflict !== undefined || onError !== undefined)
      ? { callbacks: { ...(onConflict !== undefined ? { onConflict } : {}), ...(onError !== undefined ? { onError } : {}) } }
      : {}),
  });
  return { store, transport, engine };
}

describe("two-device convergence", () => {
  it("converges divergent offline edits over one MemoryTransport", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const conflictsA: SyncConflict[] = [];
    const conflictsB: SyncConflict[] = [];
    const a = makeDevice(relay, DEVICE_A, () => nowMs, (c) => conflictsA.push(...c));
    const b = makeDevice(relay, DEVICE_B, () => nowMs, (c) => conflictsB.push(...c));

    // A seeds the base state; its pull uploads the first snapshot.
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    expect(relay.envelopeCount).toBe(5);
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);

    // B seeds from the same snapshot point.
    await b.engine.pull();
    expect(b.engine.getCursorSeq()).toBe(5);
    expect(dumpDb(b.store)).toEqual(dumpDb(a.store));

    // Divergent offline edits on both devices.
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 1000, "object.update", { objectId: NODE, contentAst: [{ type: "text", text: "name-from-A" }] }),
    );
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 1010, "object.create", { objectId: NODE, classIds: [CLASS_X] }),
    );
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 1020, "property.set", {
        objectId: NODE,
        propertySchemaId: PROP_SCHEMA,
        value: "value-from-A",
      }),
    );
    b.engine.enqueue(
      makeEnvelope(DEVICE_B, T0 + 2000, "object.update", { objectId: NODE, contentAst: [{ type: "text", text: "name-from-B" }] }),
    );
    b.engine.enqueue(
      makeEnvelope(DEVICE_B, T0 + 2010, "object.create", { objectId: NODE, classIds: [CLASS_Y] }),
    );
    b.engine.enqueue(
      makeEnvelope(DEVICE_B, T0 + 2020, "property.set", {
        objectId: NODE,
        propertySchemaId: PROP_SCHEMA,
        value: "value-from-B",
      }),
    );

    await a.engine.syncOnce();
    await b.engine.syncOnce();
    await a.engine.syncOnce();

    // Identical derived state on both devices.
    expect(dumpDb(a.store)).toEqual(dumpDb(b.store));

    // Name LWW: B's HLC is higher, so B wins on both devices.
    expect(titleOf(a.store, NODE)).toBe("name-from-B");
    expect(titleOf(b.store, NODE)).toBe("name-from-B");

    // Class membership is an OR-Set: the union converges on both devices.
    const classIdsA = new Set(JSON.parse(a.store.getNode(NODE)!.class_ids) as string[]);
    const classIdsB = new Set(JSON.parse(b.store.getNode(NODE)!.class_ids) as string[]);
    expect(classIdsA).toEqual(new Set([CLASS_X, CLASS_Y]));
    expect(classIdsB).toEqual(new Set([CLASS_X, CLASS_Y]));

    // Property LWW: B's write wins on both devices.
    expect(propertyValue(a.store, NODE, PROP_SCHEMA)).toBe("value-from-B");
    expect(propertyValue(b.store, NODE, PROP_SCHEMA)).toBe("value-from-B");

    // Every op was pushed exactly once (idempotent retries, no duplicates).
    expect(relay.envelopeCount).toBe(11);
    expect(conflictsA).toEqual([]);
    expect(conflictsB).toEqual([]);
  });
});

describe("cold catch-up maintenance", () => {
  it("defers a fresh full-log pull to one bulk tail and returns the rebuilt search index", async () => {
    const relay = new MemoryRelay();
    const envelopes = [
      ...baseEnvelopes(DEVICE_A),
      ...Array.from({ length: 100 }, (_, index) =>
        makeEnvelope(DEVICE_A, T0 + 100 + index, "object.create", {
          objectId: `0192a000-0000-7000-8000-${String(index + 1000).padStart(12, "0")}`,
          parentId: PARENT,
          contentAst: [{ type: "text", text: `Bulk child ${index}` }],
        }),
      ),
    ];
    await relay.ingest(await sealAll(envelopes));
    const device = makeDevice(relay, DEVICE_B, () => T0 + 1000);
    const applySpy = vi.spyOn(device.store, "applyRemoteDeterministic");
    const catchUpSpy = vi.spyOn(device.transport, "catchUp");
    const beginSpy = vi.spyOn(device.store, "beginBulk");
    const endSpy = vi.spyOn(device.store, "endBulk");

    await device.engine.pull();

    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(applySpy.mock.calls.map(([input]) => input.length)).toEqual([envelopes.length]);
    expect(catchUpSpy.mock.calls[0]?.[1]).toBe(10_000);
    expect(device.store.inBulk).toBe(false);
    expect(device.store.search("Node").map((hit) => hit.nodeId)).toContain(NODE);

    await device.engine.pull({ skipSnapshotUpload: true });
    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(catchUpSpy.mock.calls.at(-1)?.[1]).toBe(1_000);

    const restored = makeDevice(relay, "device-c", () => T0 + 2000);
    await restored.engine.pull({ skipSnapshotUpload: true });
    expect(restored.store.search("Node").map((hit) => hit.nodeId)).toContain(NODE);
    restored.store.close();
    device.store.close();
  });

  it("re-opens the bulk window on a restored checkpoint connection so the tail applies whole pages and closes before upload", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
    expect(relay.getSnapshotMeta().upToSeq).toBe(5);

    const tailCount = 250;
    const tailIds: string[] = [];
    const tailOps: Envelope[] = [];
    for (let i = 0; i < tailCount; i++) {
      const id = `0192a000-0000-7000-8000-0000000${String(10000 + i)}`;
      tailIds.push(id);
      tailOps.push(
        makeEnvelope(DEVICE_A, T0 + 1000 + i, "object.create", {
          objectId: id,
          parentId: PARENT,
          contentAst: [{ type: "text", text: `PostRestoreTail ${i}` }],
        }),
      );
    }
    await relay.ingest(await sealAll(tailOps));

    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    const beginSpy = vi.spyOn(b.store, "beginBulk");
    const endSpy = vi.spyOn(b.store, "endBulk");
    const applySpy = vi.spyOn(b.store, "applyRemoteDeterministic");
    const catchUpSpy = vi.spyOn(b.transport, "catchUp");

    await b.engine.pull({ skipSnapshotUpload: true });

    expect(b.engine.getCursorSeq()).toBe(5 + tailCount);
    expect(applySpy.mock.calls.map(([input]) => input.length)).toEqual([tailCount]);
    expect(catchUpSpy.mock.calls[0]?.[1]).toBe(10_000);
    expect(beginSpy).toHaveBeenCalledTimes(2);
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(b.store.inBulk).toBe(false);
    expect(b.store.getNode(tailIds[tailCount - 1]!)).toBeDefined();
    expect(b.store.search("PostRestoreTail", tailCount)).toHaveLength(tailCount);
    const counts = b.store.database
      .prepare("SELECT (SELECT COUNT(*) FROM node) AS nodes, (SELECT COUNT(*) FROM node_stats) AS stats")
      .get() as { nodes: number; stats: number };
    expect(counts.stats).toBe(counts.nodes);
    expect(
      b.store.database.prepare("SELECT 1 FROM app_meta WHERE key = ?").get("notees:bulk_window_open"),
    ).toBeUndefined();
    a.store.close();
    b.store.close();
  });
});

describe("retry and quarantine", () => {
  it("waits for Retry-After instead of retrying rate limits hot or quarantining them", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    let attempts = 0;
    let limited = true;
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          attempts += 1;
          if (limited) {
            throw new TransportError("rate_limited", "slow down", 429, { retryAfterMs: 60_000 });
          }
        },
      },
    });
    const store = new Store();
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      retryDelaysMs: [],
    });
    engine.enqueue(makeEnvelope(DEVICE_A, T0 + 100, "object.create", {
      objectId: PARENT,
      contentAst: [{ type: "text", text: "Patient write" }],
    }));

    await expect(engine.push()).rejects.toMatchObject({ status: 429 });
    expect(engine.getOutboxEntries()[0]).toMatchObject({ state: "failed", nextRetryAt: 160_000 });
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 1, quarantined: 0 });

    nowMs = 159_999;
    await engine.push();
    expect(attempts).toBe(1);

    nowMs = 160_000;
    await expect(engine.push()).rejects.toMatchObject({ status: 429 });
    expect(attempts).toBe(2);
    expect(engine.getOutboxEntries()[0]).toMatchObject({ state: "failed", nextRetryAt: 220_000 });

    limited = false;
    nowMs = 220_000;
    await engine.push();
    expect(attempts).toBe(3);
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(engine.getStatus()).toBe("idle");
    expect(engine.getLastError()).toBeNull();
    expect(relay.envelopeCount).toBe(1);
    store.close();
  });

  it("uses a 60-second fallback when an older relay omits Retry-After", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          throw new TransportError("rate_limited", "slow down", 429);
        },
      },
    });
    const store = new Store();
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
      now: () => 100_000,
    });
    engine.enqueue(makeEnvelope(DEVICE_A, T0 + 100, "object.create", {
      objectId: PARENT,
      contentAst: [{ type: "text", text: "Fallback delay" }],
    }));

    await expect(engine.push()).rejects.toMatchObject({ status: 429 });
    expect(engine.getOutboxEntries()[0]).toMatchObject({ nextRetryAt: 160_000 });
    store.close();
  });

  it("honors a custom retryDelaysMs schedule (the test-shortened seam)", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    let failSend = true;
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          if (failSend) throw new Error("network down");
        },
      },
    });
    const store = new Store();
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      retryDelaysMs: [10, 100],
      random: () => 0.5,
    });
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 3000, "object.create", {
        objectId: "0192a000-0000-7000-8000-0000000000c9",
        contentAst: [{ type: "text", text: "custom-schedule" }],
      }),
    );
    const failedCycle = await engine.syncOnce();
    expect(failedCycle.pull.success).toBe(true);
    expect(failedCycle.push.success).toBe(false);
    expect(failedCycle.push.error?.message).toBe("network down");
    // The production ladder's first slot is 5 s — the custom 10 ms one makes
    // the very next push due.
    nowMs += 11;
    failSend = false;
    await engine.syncOnce();
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
  });

  it("backs off transient failures and recovers without ever quarantining network errors", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    let sendAttempts = 0;
    let failSend = true;
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          sendAttempts += 1;
          if (failSend) throw new TransportError("network_error", "network down", 0);
        },
      },
    });
    const store = new Store();
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      random: () => 0.5,
    });
    const create = (id: string, name: string, physical: number) =>
      makeEnvelope(DEVICE_A, physical, "object.create", { objectId: id, contentAst: [{ type: "text", text: name }] });

    // Flaky transport: two failures, then the third attempt succeeds.
    const RETRY_NODE = "0192a000-0000-7000-8000-0000000000d1";
    engine.enqueue(create(RETRY_NODE, "retry-me", T0 + 3000));

    const first = await engine.syncOnce();
    expect(first.pull.success).toBe(true);
    expect(first.push.success).toBe(false);
    expect(first.push.pendingIds).toEqual([engine.getOutboxEntries()[0]!.envelope.id]);
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 1, quarantined: 0 });
    expect(engine.getStatus()).toBe("error");

    // Not due yet: a push sends nothing (and resolves rather than throwing).
    const attemptsAfterFailure = sendAttempts;
    const notDue = await engine.push();
    expect(notDue.success).toBe(false);
    expect(sendAttempts).toBe(attemptsAfterFailure);

    nowMs += 5_000;
    const second = await engine.syncOnce();
    expect(second.pull.success).toBe(true);
    expect(second.push.success).toBe(false);
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 1, quarantined: 0 });

    nowMs += 15_000;
    failSend = false;
    const third = await engine.syncOnce();
    expect(third.push.success).toBe(true);
    expect(third.push.acknowledgedIds).toHaveLength(1);
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(engine.getStatus()).toBe("idle");
    expect(titleOf(store, RETRY_NODE)).toBe("retry-me");

    // Permanently failing network: retries forever past the old 5-rung budget — NEVER quarantines.
    failSend = true;
    const STICKY_NODE = "0192a000-0000-7000-8000-0000000000d2";
    engine.enqueue(create(STICKY_NODE, "sticky-network-write", T0 + 4000));
    for (let round = 0; round < 12; round += 1) {
      nowMs += 2_000_000; // past every backoff cap
      const cycle = await engine.syncOnce();
      expect(cycle.pull.success).toBe(true);
      expect(cycle.push.success).toBe(false);
      expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 1, quarantined: 0 });
    }
    failSend = false;
    nowMs += 2_000_000;
    await engine.push();
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(titleOf(store, STICKY_NODE)).toBe("sticky-network-write");
  });

  it("never fires onQuarantined for exhausted-budget network failures, even with an empty ladder", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          throw new Error("network down");
        },
      },
    });
    const store = new Store();
    const quarantinedLog: Array<{ ids: string[]; error: string }> = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      retryDelaysMs: [],
      random: () => 0.5,
      callbacks: {
        onQuarantined: (ids, error) => quarantinedLog.push({ ids, error }),
      },
    });
    const env = makeEnvelope(DEVICE_A, T0 + 3000, "object.create", {
      objectId: "0192a000-0000-7000-8000-0000000000e7",
      contentAst: [{ type: "text", text: "no-quarantine-callback" }],
    });
    engine.enqueue(env);
    for (let round = 0; round < 10; round += 1) {
      nowMs += 60_000;
      const cycle = await engine.syncOnce();
      expect(cycle.pull.success).toBe(true);
      expect(cycle.push.success).toBe(false);
      expect(cycle.push.pendingIds).toEqual([env.id]);
      expect(cycle.push.quarantinedIds).toEqual([]);
    }
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 1, quarantined: 0 });
    expect(quarantinedLog).toEqual([]);
  });
});

describe("restoreEpoch change", () => {
  it("parks unsent envelopes, wipes, pulls from 0, and requeues without loss", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const parkedLog: number[] = [];
    const aStore = new Store();
    const aEngine = new SyncEngine(aStore, new MemoryTransport(relay), new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      callbacks: { onParkedChanges: (count) => parkedLog.push(count) },
    });

    for (const envelope of baseEnvelopes(DEVICE_A)) aEngine.enqueue(envelope);
    await aEngine.syncOnce();
    expect(aEngine.getRestoreEpoch()).toBe(0);

    // Unsent local edit, then the server announces a restore.
    aEngine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 5000, "object.update", { objectId: NODE, contentAst: [{ type: "text", text: "edited-locally" }] }),
    );
    relay.bumpRestoreEpoch();

    // pull() (not a full sync) so the edit is still unsent when the epoch hits.
    await aEngine.pull();

    expect(aEngine.getRestoreEpoch()).toBe(1);
    expect(parkedLog).toEqual([1, 0]);
    expect(aEngine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(aEngine.getCursorSeq()).toBe(6);
    expect(titleOf(aStore, NODE)).toBe("edited-locally");

    // A fresh device on the restored server converges to identical state.
    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    await b.engine.pull();
    expect(b.engine.getRestoreEpoch()).toBe(1);
    expect(dumpDb(b.store)).toEqual(dumpDb(aStore));
    // Path-dependent index internals excluded from the dump — the QUERY
    // results converge on what matters (each store finds the page by its
    // title; the tail-vs-online mention-label residue is documented in
    // search.ts and deliberately unpinned).
    const hitIds = (s: Store, q: string) => s.search(q).map((hit) => hit.nodeId);
    expect(hitIds(b.store, "Parent")).toContain(PARENT);
    expect(hitIds(aStore, "Parent")).toContain(PARENT);
  });

  it("runs the wipe-resync inside the store's bulk window and converges the deferred tables", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
    });
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    // No snapshot upload on the first sync: keeps the relay snapshot-less so
    // the epoch resync replays the log in the single outer window (a snapshot
    // restore mid-window swaps the connection and opens its own bulk window
    // on it — not the single begin/end pair this test asserts).
    await engine.syncOnce({ skipSnapshotUpload: true });
    relay.bumpRestoreEpoch();

    const beginSpy = vi.spyOn(Store.prototype, "beginBulk");
    const endSpy = vi.spyOn(Store.prototype, "endBulk");
    try {
      await engine.pull();
      // The full wipe-resync replay is wrapped in exactly one window.
      expect(beginSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).toHaveBeenCalledTimes(1);
    } finally {
      beginSpy.mockRestore();
      endSpy.mockRestore();
    }

    // The deferred maintenance landed: a stats row for every node row and a
    // live search index (both empty until endBulk if the deferral leaked).
    const counts = store.database
      .prepare(
        `SELECT (SELECT COUNT(*) FROM node) AS nodes,
                (SELECT COUNT(*) FROM node_stats) AS stats`,
      )
      .get() as { nodes: number; stats: number };
    expect(counts.stats).toBe(counts.nodes);
    expect(store.search("Parent").length).toBeGreaterThan(0);
  });
});

describe("rebuildFromServer — the manual wedge heal", () => {
  const REF_SCHEMA = "0192a000-0000-7000-8000-0000000000a2";
  const REF_TARGET = "0192a000-0000-7000-8000-0000000000e1";

  it("heals a pull cursor wedged on an envelope the local projection cannot apply, losing no local work", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 60, "propertySchema.create", {
        propertySchemaId: REF_SCHEMA,
        name: "Related",
        type: "object",
      }),
    );
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 70, "object.create", {
        objectId: REF_TARGET,
        contentAst: [{ type: "text", text: "Ref target" }],
      }),
    );
    await a.engine.syncOnce();
    expect(relay.envelopeCount).toBe(7);

    // B converges, then its projection loses the ref target WITHOUT a delete
    // op — the poisoned-checkpoint lineage (a restored image whose builder
    // never applied the create; the cursor keeps the watermark regardless).
    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    await b.engine.pull();
    expect(b.engine.getCursorSeq()).toBe(7);
    b.store.database.prepare("PRAGMA foreign_keys = OFF").run();
    b.store.database.prepare("DELETE FROM node WHERE id = ?").run(REF_TARGET);
    b.store.database.prepare("PRAGMA foreign_keys = ON").run();

    // A new op referencing the lost node no longer WEDGES B's sync: the
    // missing-ref class is poison (the deferred-apply follow-up) — the batch
    // quarantines it, the cursor still advances, reads stay unaffected; the
    // scar drains on the rebuild below (the heal this suite pins).
    nowMs += 60_000;
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 80, "property.set", {
        objectId: NODE,
        propertySchemaId: REF_SCHEMA,
        value: { nodeId: REF_TARGET },
        idx: 0,
      }),
    );
    await a.engine.syncOnce();
    await b.engine.syncOnce();
    expect(b.engine.getCursorSeq()).toBe(8);
    expect(b.engine.getStatus()).toBe("idle");
    expect(b.store.quarantinedEnvelopes()).toHaveLength(1);

    // An unsent local edit at rebuild time must survive (park → requeue → push).
    b.engine.enqueue(
      makeEnvelope(DEVICE_B, T0 + 90, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "edited-on-b" }],
      }),
    );

    // The manual rebuild replays the log from seq 0 — the create precedes
    // the reference — converges, and pushes the parked edit. Every batch
    // applied during the wipe-replay is flagged `replay: true` so UI change
    // feeds don't present historical log entries as fresh remote edits.
    const replayFlags: Array<{ count: number; replay: boolean }> = [];
    b.engine.setCallbacks({
      onBatchApplied: (envelopes, meta) =>
        replayFlags.push({ count: envelopes.length, replay: meta?.replay ?? false }),
    });
    await b.engine.rebuildFromServer();
    expect(replayFlags.length).toBeGreaterThan(0);
    expect(replayFlags[0]!.replay).toBe(true);
    expect(replayFlags.filter((batch) => batch.replay).reduce((sum, batch) => sum + batch.count, 0)).toBe(8);
    expect(b.engine.getStatus()).toBe("idle");
    expect(b.engine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(titleOf(b.store, REF_TARGET)).toBe("Ref target");
    expect(titleOf(b.store, NODE)).toBe("edited-on-b");
    expect(b.engine.getCursorSeq()).toBe(relay.envelopeCount);

    // A converges to B's edit — the parked op really re-pushed — and a fresh
    // device restoring from the relay snapshot agrees byte-for-byte.
    await a.engine.pull();
    expect(titleOf(a.store, NODE)).toBe("edited-on-b");
    const c = makeDevice(relay, "device-c", () => nowMs);
    await c.engine.pull();
    expect(dumpDb(c.store)).toEqual(dumpDb(b.store));
  });
});

describe("snapshot upload — the content-verification gate", () => {
  it("a device that restored a snapshot does not re-upload until the log is replayed locally", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);

    // B seeds from A's snapshot: the content is upstream trust (verifiedSeq
    // stays 0) while the cursor jumps to the snapshot's watermark.
    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    let bUploads = 0;
    const realUpload = b.transport.uploadSnapshot.bind(b.transport);
    b.transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      bUploads += 1;
      return realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    await b.engine.pull();
    expect(b.engine.getCursorSeq()).toBe(5);

    // New ops move the watermark; B applies them via catch-up — but the
    // sub-watermark bytes stay unverified, so the upload gate must refuse
    // (the poisoned-checkpoint lineage: a restored device
    // re-uploading its stale image re-poisons every fresh restore).
    nowMs += 60_000;
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 5000, "object.update", { objectId: NODE, contentAst: [{ type: "text", text: "after-restore" }] }),
    );
    await a.engine.syncOnce();
    nowMs += 60_000;
    await b.engine.syncOnce();
    expect(titleOf(b.store, NODE)).toBe("after-restore");
    expect(bUploads).toBe(0);

    // An epoch wipe makes B replay the log locally — the content verifies
    // and the upload resumes.
    relay.bumpRestoreEpoch();
    nowMs += 60_000;
    await b.engine.pull();
    expect(bUploads).toBe(1);
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
  });
});

describe("snapshot upload — the verified-rebuild self-heal", () => {
  /**
   * The stale-checkpoint trap the heal closes: A's uploads are throttled
   * (6 h), so the relay snapshot sits at seq 5 while the log grows; every
   * device that restores from it is upload-gated (verifiedSeq 0), so without
   * the heal the staleness would grow without bound on a sealed workspace.
   */
  async function staleSnapshotSetup(selfHealBehindOps: number) {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);

    // The log grows past the heal threshold while A's re-uploads ride out
    // the min-interval throttle (behind < snapshotUploadBehindOps).
    for (let i = 0; i < 4; i++) {
      nowMs += 60_000;
      a.engine.enqueue(
        makeEnvelope(DEVICE_A, T0 + 100 + i, "object.create", {
          objectId: `0192a000-0000-7000-8000-00000000002${i}`,
          contentAst: [{ type: "text", text: `Tail ${i}` }],
        }),
      );
      await a.engine.syncOnce();
    }
    expect(relay.getSnapshotMeta().upToSeq).toBe(5);

    const store = new Store();
    const transport = new MemoryTransport(relay);
    const phases: string[] = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_B), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotSelfHealBehindOps: selfHealBehindOps,
      callbacks: { onSyncPhase: (phase) => phases.push(phase) },
    });
    let uploads = 0;
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      uploads += 1;
      return realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    return { relay, a, store, transport, engine, phases, uploads: () => uploads, advanceClock: (ms: number) => { nowMs += ms; } };
  }

  it("an upload-gated device facing a critically stale relay snapshot rebuilds and refreshes it", async () => {
    const { relay, a, store, engine, phases, uploads, advanceClock } = await staleSnapshotSetup(3);
    // B restores from the stale snapshot (cursor jumps to its watermark,
    // verifiedSeq pins at 0) and catch-up covers the tail in the same pull —
    // the sub-watermark bytes stay unverified, so the gate is closed.
    await engine.pull();
    expect(engine.getCursorSeq()).toBe(9);
    expect(uploads()).toBe(0);

    // The next cycle sees behind = 4 > 3 with the gate closed: the heal runs
    // inside the same sync — wipe, full replay (snapshot ignored), upload.
    advanceClock(60_000);
    await engine.syncOnce();
    expect(phases).toContain("rebuilding");
    expect(uploads()).toBe(1);
    expect(engine.getCursorSeq()).toBe(9);
    expect(relay.getSnapshotMeta().upToSeq).toBe(9);
    // The rebuilt store converges with the writer's (ordered dump, the
    // path-dependent tables excluded as everywhere in this suite).
    expect(dumpDb(store)).toEqual(dumpDb(a.store));

    // Healed: the next cycle is a plain no-op — no second rebuild, no
    // second upload (the watermark suppresses it).
    advanceClock(60_000);
    await engine.syncOnce();
    expect(uploads()).toBe(1);
  });

  it("below the threshold the gate only reports — no wipe, no upload", async () => {
    const { store, engine, phases, uploads, advanceClock } = await staleSnapshotSetup(10);
    await engine.pull();
    advanceClock(60_000);
    await engine.syncOnce();
    expect(phases).not.toContain("rebuilding");
    expect(uploads()).toBe(0);
    // The store was never wiped: the restored content is still there.
    expect(titleOf(store, NODE)).toBe("Node");
  });

  it("a local edit landing mid-heal parks and requeues without loss", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    for (let i = 0; i < 4; i++) {
      nowMs += 60_000;
      a.engine.enqueue(
        makeEnvelope(DEVICE_A, T0 + 100 + i, "object.create", {
          objectId: `0192a000-0000-7000-8000-00000000003${i}`,
          contentAst: [{ type: "text", text: `Tail ${i}` }],
        }),
      );
      await a.engine.syncOnce();
    }

    const EDIT = "0192a000-0000-7000-8000-0000000000e1";
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(DEVICE_B), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotSelfHealBehindOps: 3,
      callbacks: {
        onSyncPhase: (phase) => {
          // The concurrent-write race, deterministically: the edit lands
          // after the heal is scheduled but before the wipe.
          if (phase === "rebuilding") {
            engine.enqueue(
              makeEnvelope(DEVICE_B, T0 + 9000, "object.create", {
                objectId: EDIT,
                contentAst: [{ type: "text", text: "mid-heal" }],
              }),
            );
          }
        },
      },
    });
    await engine.pull();
    nowMs += 60_000;
    await engine.syncOnce();

    // Parked across the wipe, requeued, pushed — and visible to a fresh
    // device pulling the relay log.
    expect(titleOf(store, EDIT)).toBe("mid-heal");
    const c = makeDevice(relay, "device-c", () => nowMs);
    await c.engine.pull();
    expect(titleOf(c.store, EDIT)).toBe("mid-heal");
  });

  it("a rebuild interrupted mid-replay resumes on a fresh engine without restoring the stale snapshot", async () => {
    const { relay, store, transport, engine, advanceClock } = await staleSnapshotSetup(3);
    await engine.pull();

    // The replay's first catch-up page dies (tab closed, network drop): the
    // heal aborts with rebuildPending persisted and the cursor reset.
    let failReplay = false;
    const realCatchUp = transport.catchUp.bind(transport);
    transport.catchUp = async (afterSeq, limit) => {
      if (failReplay) throw new Error("crash mid-replay");
      return realCatchUp(afterSeq, limit);
    };
    const failingEngine = new SyncEngine(store, transport, new Clock(DEVICE_B), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => Date.now(),
      snapshotSelfHealBehindOps: 3,
      callbacks: {
        onSyncPhase: (phase) => {
          if (phase === "rebuilding") failReplay = true;
        },
      },
    });
    // failingEngine shares the store (and its persisted sync state) with the
    // gated engine above — the pull below is the one that schedules + runs.
    await failingEngine.pull();
    advanceClock(60_000);
    await expect(failingEngine.syncOnce()).rejects.toThrow("crash mid-replay");

    // A fresh engine on the same store (the next session): the persisted
    // rebuildPending must keep the pull OFF the stale snapshot — restoring
    // it would re-pin verifiedSeq at 0 and the heal would never complete.
    // With the flag honored the resumed replay verifies contiguously and the
    // pull's own upload gate opens.
    transport.catchUp = realCatchUp;
    let resumedUploads = 0;
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      resumedUploads += 1;
      return realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    const resumed = new SyncEngine(store, transport, new Clock(DEVICE_B), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => Date.now(),
      snapshotSelfHealBehindOps: 3,
    });
    await resumed.pull();
    expect(resumedUploads).toBe(1);
    expect(relay.getSnapshotMeta().upToSeq).toBe(9);
    expect(titleOf(store, NODE)).toBe("Node");
  });
});

describe("snapshot self-heal on a pruned relay log", () => {
  const PRE_PRUNE = "0192a000-0000-7000-8000-0000000000d1";
  const TAIL = "0192a000-0000-7000-8000-0000000000d2";

  /**
   * The incident shape: A uploads a sealed checkpoint covering the base +
   * PRE_PRUNE node (seq 6), then appends the tail while its re-uploads ride
   * out the throttle. The server prunes the log up to the checkpoint
   * watermark — a from-seq-0 replay can no longer rebuild PRE_PRUNE.
   */
  async function prunedSnapshotSetup(tailCount: number, selfHealBehindOps?: number) {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 60, "object.create", {
        objectId: PRE_PRUNE,
        contentAst: [{ type: "text", text: "Pre-prune" }],
      }),
    );
    await a.engine.syncOnce();
    expect(relay.getSnapshotMeta().upToSeq).toBe(6);

    // Seal the tail straight onto the wire log (A's checkpoint stays at seq
    // 6): per-op local enqueue + outbox bookkeeping for 10k ops would dominate
    // the test budget on shared CI runners without changing the restore path.
    const crypto = testCrypto();
    for (let offset = 0; offset < tailCount; offset += 500) {
      const chunk = Array.from({ length: Math.min(500, tailCount - offset) }, (_, j) => {
        const i = offset + j;
        return i === 0
          ? makeEnvelope(DEVICE_A, T0 + 100, "object.create", {
              objectId: TAIL,
              contentAst: [{ type: "text", text: "Tail" }],
            })
          : makeEnvelope(DEVICE_A, T0 + 100 + i, "object.update", {
              objectId: TAIL,
              contentAst: [{ type: "text", text: `Tail ${i}` }],
            });
      });
      relay.ingest(await Promise.all(chunk.map((envelope) => crypto.encryptEnvelope(envelope))));
    }
    nowMs += tailCount * 1_000;
    const tip = relay.envelopeCount;
    expect(relay.getSnapshotMeta().upToSeq).toBe(6);
    expect(relay.pruneUpToSeq(6)).toBe(6);
    expect(relay.getSnapshotMeta()).toMatchObject({ oldestSeq: 7, prunedEnvelopeCount: 6 });

    const store = new Store();
    const resetSpy = vi.spyOn(store, "reset");
    const transport = new MemoryTransport(relay);
    const snapshotFetches = { count: 0 };
    const realGetData = transport.getSnapshotData.bind(transport);
    transport.getSnapshotData = async (snapshotId?: string) => {
      snapshotFetches.count += 1;
      return realGetData(snapshotId);
    };
    const phases: string[] = [];
    const errors: Error[] = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_B), {
      crypto,
      workspaceId: WS,
      now: () => nowMs,
      // One page, one apply transaction: worker-read breathing yields are
      // pinned in their own suite, and 100 macrotask yields on a loaded CI
      // host only add scheduling jitter here.
      catchUpLimit: 20_000,
      applySubBatchSize: 20_000,
      ...(selfHealBehindOps !== undefined ? { snapshotSelfHealBehindOps: selfHealBehindOps } : {}),
      callbacks: {
        onSyncPhase: (phase) => phases.push(phase),
        onError: (error) => errors.push(error),
      },
    });
    const uploads = { count: 0 };
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      uploads.count += 1;
      return realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    return {
      relay,
      store,
      resetSpy,
      engine,
      phases,
      errors,
      snapshotFetches,
      uploads,
      tip,
      advanceClock: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it("restores a sealed snapshot >10,000 ops behind a pruned log, keeps pre-prune nodes, replays the tail, and never wipes", { timeout: 30_000 }, async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Default self-heal threshold (10,000): the relay checkpoint trails the
      // tip by 10,005 envelopes, well past the trigger.
      const ctx = await prunedSnapshotSetup(10_005);
      await ctx.engine.pull();
      expect(ctx.engine.getCursorSeq()).toBe(ctx.tip);
      expect(titleOf(ctx.store, PRE_PRUNE)).toBe("Pre-prune");
      expect(titleOf(ctx.store, TAIL)).toBe("Tail 10004");

      // Further cycles still never schedule or run the destructive rebuild.
      ctx.advanceClock(60_000);
      await ctx.engine.syncOnce();
      expect(ctx.phases).not.toContain("rebuilding");
      expect(ctx.resetSpy).not.toHaveBeenCalled();
      expect(ctx.uploads.count).toBe(0);
      expect(ctx.snapshotFetches.count).toBe(1);
      expect(titleOf(ctx.store, PRE_PRUNE)).toBe("Pre-prune");
      expect(ctx.errors).toHaveLength(1);
      expect(ctx.errors[0]!.message).toContain("server log is pruned");
      expect(ctx.errors[0]!.message).toContain("unpruned log");
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(ctx.engine.getStatus()).toBe("idle");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("manual rebuildFromServer() refuses on a pruned log without wiping the restored snapshot", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctx = await prunedSnapshotSetup(4, 3);
      await ctx.engine.pull();
      expect(titleOf(ctx.store, PRE_PRUNE)).toBe("Pre-prune");

      await expect(ctx.engine.rebuildFromServer()).rejects.toThrow(/server log is pruned/);
      expect(ctx.resetSpy).not.toHaveBeenCalled();
      expect(ctx.phases).not.toContain("rebuilding");
      expect(titleOf(ctx.store, PRE_PRUNE)).toBe("Pre-prune");
      expect(titleOf(ctx.store, TAIL)).toBe("Tail 3");
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("a persisted rebuildPending from a crashed heal clears on a pruned log and restores the sealed snapshot instead of replaying only the tail", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const ctx = await prunedSnapshotSetup(4, 3);
      // Simulate a session that crashed mid-heal: rebuildPending persisted,
      // cursor reset, store wiped — and the relay pruned before the resume.
      const crashedStore = new Store();
      crashedStore.database
        .prepare("INSERT INTO app_meta (key, value) VALUES (?, ?)")
        .run(
          `sync:${WS}:state`,
          JSON.stringify({
            cursorSeq: 2,
            verifiedSeq: 0,
            receivedHlc: { physical: 0, logical: 0 },
            restoreEpoch: 0,
            rebuildPending: true,
          }),
        );
      const errors: Error[] = [];
      const resumed = new SyncEngine(crashedStore, new MemoryTransport(ctx.relay), new Clock(DEVICE_B), {
        crypto: testCrypto(),
        workspaceId: WS,
        snapshotSelfHealBehindOps: 3,
        callbacks: { onError: (error) => errors.push(error) },
      });
      await resumed.pull();
      expect(titleOf(crashedStore, PRE_PRUNE)).toBe("Pre-prune");
      expect(titleOf(crashedStore, TAIL)).toBe("Tail 3");
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toContain("server log is pruned");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("a server-wide seq offset with prunedEnvelopeCount: 0 is NOT treated as pruned — the self-heal still runs", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    for (let i = 0; i < 4; i++) {
      nowMs += 60_000;
      a.engine.enqueue(
        makeEnvelope(DEVICE_A, T0 + 100 + i, "object.create", {
          objectId: `0192a000-0000-7000-8000-00000000003${i}`,
          contentAst: [{ type: "text", text: `Tail ${i}` }],
        }),
      );
      await a.engine.syncOnce();
    }

    const transport = new MemoryTransport(relay);
    const realMeta = transport.getSnapshotMeta.bind(transport);
    transport.getSnapshotMeta = async () => ({ ...(await realMeta()), oldestSeq: 5_000, prunedEnvelopeCount: 0 });
    const phases: string[] = [];
    const engine = new SyncEngine(new Store(), transport, new Clock(DEVICE_B), {
      crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotSelfHealBehindOps: 3,
      callbacks: { onSyncPhase: (phase) => phases.push(phase) },
    });
    await engine.pull();
    nowMs += 60_000;
    await engine.syncOnce();
    expect(phases).toContain("rebuilding");
    expect(relay.getSnapshotMeta().upToSeq).toBe(9);
  });

  it("isServerLogComplete honors optional/backward-compatible meta shapes", () => {
    const base = {
      snapshotId: "",
      keyEpoch: 0,
      hasSnapshot: false,
      restoreEpoch: 0,
      upToSeq: null,
      sealed: true,
    };
    expect(isServerLogComplete(base)).toBe(true);
    expect(isServerLogComplete({ ...base, oldestSeq: null })).toBe(true);
    expect(isServerLogComplete({ ...base, oldestSeq: 1 })).toBe(true);
    expect(isServerLogComplete({ ...base, oldestSeq: 42 })).toBe(false);
    expect(isServerLogComplete({ ...base, oldestSeq: 42, prunedEnvelopeCount: 0 })).toBe(true);
    expect(isServerLogComplete({ ...base, oldestSeq: 42, prunedEnvelopeCount: 3 })).toBe(false);
  });
});

describe("catch-up replay idempotency", () => {
  it("applies overlapping pages and duplicate deliveries exactly once", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();

    await b.engine.pull();
    expect(b.engine.getCursorSeq()).toBe(5);
    const appliedRows = () =>
      (
        b.store.database.prepare("SELECT COUNT(*) AS n FROM applied_envelope").get() as {
          n: number;
        }
      ).n;
    expect(appliedRows()).toBe(5);
    const before = dumpDb(b.store);

    // Duplicate WS deliveries of an already-covered catch-up page.
    const page = await b.transport.catchUp(0);
    // The relay page is sealed ($e) — the engine validates after decrypt,
    // so the frames ride through untouched.
    const envelopes = page.envelopes;
    const seqs = Object.fromEntries(envelopes.map((envelope, index) => [envelope.id, index + 1]));
    b.engine.onRemoteBatch(envelopes, seqs);
    b.engine.onRemoteBatch(envelopes, seqs);
    await flushRealtime(b.engine);
    expect(appliedRows()).toBe(5);
    expect(dumpDb(b.store)).toEqual(before);
    expect(b.engine.getCursorSeq()).toBe(5);

    // A pull on the same cursor fetches nothing new and does not retry a
    // quarantine backlog without any new evidence that could heal it.
    const drainSpy = vi.spyOn(b.store, "retryQuarantinedEnvelopes");
    const pulled: number[] = [];
    b.engine.setCallbacks({ onPull: (count) => pulled.push(count) });
    await b.engine.pull();
    expect(drainSpy).not.toHaveBeenCalled();
    expect(pulled).toEqual([0]);
    expect(appliedRows()).toBe(5);
  });
});

describe("catch-up sub-batching + block instrumentation", () => {
  it("applies an oversized catch-up page in sub-batches, converging identically", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 60, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "edited" }],
      }),
    );
    a.engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 70, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "edited again" }],
      }),
    );
    // No server snapshot: B's pull must replay the log through catch-up
    // (the apply path under test), not restore A's uploaded image.
    await a.engine.syncOnce({ skipSnapshotUpload: true });

    // The cold pull takes one bulk transaction. A later live page keeps
    // sub-batch 3 → three applyMany transactions with macrotask yields.
    const store = new Store();
    const transport = new MemoryTransport(relay);
    let applyManyCalls = 0;
    const originalApplyRemote = store.applyRemoteDeterministic.bind(store);
    store.applyRemoteDeterministic = ((...args: Parameters<Store["applyRemoteDeterministic"]>) => {
      applyManyCalls += 1;
      return originalApplyRemote(...args);
    }) as Store["applyRemoteDeterministic"];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_B), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      applySubBatchSize: 3,
    });
    await engine.pull({ skipSnapshotUpload: true });
    expect(engine.getCursorSeq()).toBe(7);
    expect(applyManyCalls).toBe(1);
    expect(dumpDb(store)).toEqual(dumpDb(a.store));

    for (let index = 0; index < 7; index += 1) {
      a.engine.enqueue(makeEnvelope(DEVICE_A, T0 + 80 + index * 10, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: `live edit ${index}` }],
      }));
    }
    await a.engine.syncOnce({ skipSnapshotUpload: true });
    applyManyCalls = 0;
    await engine.pull();
    expect(engine.getCursorSeq()).toBe(14);
    expect(applyManyCalls).toBe(3);
    expect(dumpDb(store)).toEqual(dumpDb(a.store));

    // The cold page and every live sub-batch left a block sample; the live
    // pull's snapshot upload adds a seal sample on top.
    const samples = engine.blockStats();
    const applySamples = samples.filter((s) => s.kind === "apply");
    expect(applySamples).toHaveLength(4);
    expect(applySamples.map((s) => s.detail)).toEqual(["7 envelopes", "3 envelopes", "3 envelopes", "1 envelopes"]);
    expect(samples.some((s) => s.kind === "snapshot-seal")).toBe(true);
  });

  it("awaits the host read-idle gate before sealing a snapshot", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makeDevice(relay, DEVICE_A, () => nowMs);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    // No server snapshot: B replays the log (verifying its content) and the
    // upload gate opens for B's own first upload.
    await a.engine.syncOnce({ skipSnapshotUpload: true });

    const store = new Store();
    const transport = new MemoryTransport(relay);
    const calls: string[] = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_B), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      waitForIdle: async () => {
        calls.push("waitForIdle");
      },
    });
    const originalUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (...args: Parameters<MemoryTransport["uploadSnapshot"]>) => {
      calls.push("upload");
      return originalUpload(...args);
    };
    await engine.pull();
    expect(calls).toEqual(["waitForIdle", "upload"]);
  });
});

describe("conflict detection", () => {
  it("reports property_conflict and node_deleted to the callback while applying", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const conflicts: SyncConflict[] = [];
    const a = makeDevice(relay, DEVICE_A, () => nowMs, (c) => conflicts.push(...c));
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();

    // Local pending ops (unsent): an unset on a slot, and an edit to PARENT.
    const localUnset = makeEnvelope(DEVICE_A, T0 + 6000, "property.unset", {
      objectId: NODE,
      propertySchemaId: PROP_SCHEMA,
      idx: 0,
    });
    const localEdit = makeEnvelope(DEVICE_A, T0 + 6010, "object.update", {
      objectId: PARENT,
      contentAst: [{ type: "text", text: "local-edit" }],
    });
    a.engine.enqueue(localUnset);
    a.engine.enqueue(localEdit);

    // Remote batch over the realtime path: a property.set on the same slot A
    // just unset, plus a delete of the node A is editing.
    const remoteSet = makeEnvelope(DEVICE_B, T0 + 7000, "property.set", {
      objectId: NODE,
      propertySchemaId: PROP_SCHEMA,
      value: "remote-value",
      idx: 0,
    });
    const remoteDelete = makeEnvelope(DEVICE_B, T0 + 7010, "object.delete", { objectId: PARENT });
    const base = a.engine.getCursorSeq();
    // The realtime path is sealed now — the crafted frames ride the wire shape.
    const crypto = testCrypto();
    a.engine.onRemoteBatch(
      [await crypto.encryptEnvelope(remoteSet), await crypto.encryptEnvelope(remoteDelete)],
      {
        [remoteSet.id]: base + 1,
        [remoteDelete.id]: base + 2,
      },
    );

    await flushRealtime(a.engine);
    expect(conflicts).toHaveLength(2);
    const byType = new Map(conflicts.map((conflict) => [conflict.conflictType, conflict]));
    expect(byType.get("property_conflict")).toMatchObject({
      nodeId: NODE,
      localEnvelopeIds: [localUnset.id],
      remoteEnvelopeIds: [remoteSet.id],
    });
    expect(byType.get("node_deleted")).toMatchObject({
      nodeId: PARENT,
      localEnvelopeIds: [localEdit.id],
      remoteEnvelopeIds: [remoteDelete.id],
    });

    // Apply proceeded regardless: the remote write won LWW over the unset
    // tombstone, and PARENT is soft-deleted.
    expect(propertyValue(a.store, NODE, PROP_SCHEMA)).toBe("remote-value");
    expect(a.store.getNode(PARENT)!.is_active).toBe(0);
  });

  it("detectConflicts flags move_move and class_conflict, and stays quiet on agreed edits", () => {
    const node = "0192a000-0000-7000-8000-0000000000aa";
    const p1 = "0192a000-0000-7000-8000-0000000000b1";
    const p2 = "0192a000-0000-7000-8000-0000000000b2";
    const remote = [
      makeEnvelope(DEVICE_B, T0 + 8000, "object.create", { objectId: node, parentId: p1 }),
      makeEnvelope(DEVICE_B, T0 + 8010, "object.create", { objectId: node, classIds: [CLASS_X] }),
      makeEnvelope(DEVICE_B, T0 + 8020, "property.set", {
        objectId: node,
        propertySchemaId: PROP_SCHEMA,
        value: "remote",
      }),
    ];
    const local = [
      makeEnvelope(DEVICE_A, T0 + 8100, "object.create", { objectId: node, parentId: p2 }),
      makeEnvelope(DEVICE_A, T0 + 8110, "object.create", { objectId: node, classIds: [CLASS_Y] }),
      makeEnvelope(DEVICE_A, T0 + 8120, "property.set", {
        objectId: node,
        propertySchemaId: PROP_SCHEMA,
        value: "local",
      }),
    ];
    const types = detectConflicts(remote, local).map((conflict) => conflict.conflictType);
    expect(types).toContain("move_move");
    expect(types).toContain("class_conflict");
    // set-vs-set on the same slot is LWW, not a conflict; agreed parents neither.
    expect(types).not.toContain("property_conflict");
    expect(types).not.toContain("node_deleted");
  });

  it("detectConflicts flags node_deleted in the local-delete direction", () => {
    const remote = [
      makeEnvelope(DEVICE_B, T0 + 8200, "object.update", { objectId: NODE, contentAst: [{ type: "text", text: "remote edit" }] }),
    ];
    const local = [makeEnvelope(DEVICE_A, T0 + 8210, "object.delete", { objectId: NODE })];
    const conflicts = detectConflicts(remote, local);
    expect(conflicts.map((conflict) => conflict.conflictType)).toEqual(["node_deleted"]);
    expect(conflicts[0]!.nodeId).toBe(NODE);
  });
});

describe("remote poison quarantine", () => {
  it("a fresh device converges past a historical class-parenting move, surfacing the error once", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    // Historical log: base workspace, then a pre-Revision-11 class-parenting
    // move, then a normal op — exactly the live workspace's seq-52497 shape.
    relay.ingest(
      await sealAll([
        ...baseEnvelopes(DEVICE_A),
        makeEnvelope(DEVICE_A, T0 + 60, "object.move", { objectId: CLASS_X, parentId: PARENT }),
        makeEnvelope(DEVICE_A, T0 + 70, "object.update", {
          objectId: NODE,
          contentAst: [{ type: "text", text: "post-poison" }],
        }),
      ]),
    );

    const errors: Error[] = [];
    const b = makeDevice(relay, DEVICE_B, () => nowMs, undefined, (e) => errors.push(e));
    await b.engine.pull();

    // Converged PAST the poison: cursor at the log tail, post-poison op live.
    expect(b.engine.getCursorSeq()).toBe(7);
    expect(titleOf(b.store, NODE)).toBe("post-poison");
    expect(b.store.getNode(CLASS_X)?.parent_id ?? null).toBeNull();

    // The poison is quarantined (not retried) and surfaced via onError.
    const quarantined = b.store.quarantinedEnvelopes();
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]!.opType).toBe("object.move");
    expect(errors.some((e) => /quarantined remote object\.move/.test(e.message))).toBe(true);
  });
});

describe("snapshot upload — the pre-flight size guard", () => {
  it("skips the upload at the body cap without calling the transport, reports once, and re-arms after an under-limit success", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const errors: Error[] = [];
    const store = new Store();
    const transport = new MemoryTransport(relay);
    let uploadCalls = 0;
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      uploadCalls++;
      await realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotUploadLimit: 1, // any non-empty snapshot trips the guard
      callbacks: { onError: (e) => errors.push(e) },
    });

    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();
    expect(uploadCalls).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/snapshot upload skipped/);

    // A further sync cycle does not re-report (and still does not upload).
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9000, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "another edit" }],
      }),
    );
    await engine.syncOnce();
    expect(uploadCalls).toBe(0);
    expect(errors).toHaveLength(1);

    // The projection comes back under the cap: the upload proceeds and the
    // latch re-arms.
    (engine as unknown as { snapshotUploadLimit: number }).snapshotUploadLimit = 512 * 1024 * 1024;
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9010, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "caught up" }],
      }),
    );
    await engine.syncOnce();
    expect(uploadCalls).toBeGreaterThan(0);
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
    expect(errors).toHaveLength(1);
  });
});

describe("snapshot upload — streamed size preflight", () => {
  it("skips whole-image serialization when an OPFS-sized image already meets the cap", async () => {
    const relay = new MemoryRelay();
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const uploadSpy = vi.spyOn(transport, "uploadSnapshot");
    const snapshotSpy = vi.spyOn(store, "snapshot");
    vi.spyOn(store, "snapshotSize").mockResolvedValue(100);
    const errors: Error[] = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
      snapshotUploadLimit: 100,
      callbacks: { onError: (error) => errors.push(error) },
    });
    engine.enqueue(makeEnvelope(DEVICE_A, T0 + 100, "object.create", {
      objectId: PARENT,
      contentAst: [{ type: "text", text: "Large image" }],
    }));

    await engine.syncOnce();

    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/snapshot upload skipped/);
    store.close();
  });
});

describe("snapshot upload — the min-interval throttle", () => {
  it("rides out the interval unless critically behind, the relay has none, or the epoch resets the anchor", async () => {
    const relay = new MemoryRelay();
    let nowMs = 1_000_000;
    const store = new Store();
    const transport = new MemoryTransport(relay);
    let uploadCalls = 0;
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      uploadCalls++;
      await realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotUploadMinIntervalMs: 60_000,
      snapshotUploadBehindOps: 3,
    });

    // First sync: the relay has no snapshot, so the throttle bypasses and
    // the base-state upload proceeds (relay snapshot watermark = seq 5).
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();
    expect(uploadCalls).toBe(1);

    // Within the interval, watermark ahead but the relay snapshot fresh
    // (behind = 0) → the upload rides out.
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9000, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "edit-1" }],
      }),
    );
    await engine.syncOnce();
    expect(uploadCalls).toBe(1);

    // Another device pushes five ops WITHOUT refreshing the relay snapshot;
    // A applies them and its watermark now trails by ≥ behindOps → the
    // critically-behind escape fires even inside the interval.
    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    await b.engine.pull();
    for (let i = 0; i < 5; i += 1) {
      b.engine.enqueue(
        makeEnvelope(DEVICE_B, T0 + 9100 + i * 10, "object.update", {
          objectId: NODE,
          contentAst: [{ type: "text", text: `from-b-${i}` }],
        }),
      );
    }
    await b.engine.syncOnce({ skipSnapshotUpload: true });
    expect(uploadCalls).toBe(1);
    await engine.syncOnce();
    expect(uploadCalls).toBe(2);

    // Past the interval a plain watermark advance uploads again.
    nowMs += 120_000;
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9200, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "past-the-interval" }],
      }),
    );
    await engine.syncOnce();
    expect(uploadCalls).toBe(3);
  });

  it("resets the throttle anchor on a restoreEpoch change — the wiped relay gets a prompt re-upload", async () => {
    const relay = new MemoryRelay();
    let nowMs = 1_000_000;
    const store = new Store();
    const transport = new MemoryTransport(relay);
    let uploadCalls = 0;
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      uploadCalls++;
      await realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotUploadMinIntervalMs: 60_000,
      snapshotUploadBehindOps: 1_000_000,
    });
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();
    expect(uploadCalls).toBe(1);

    relay.bumpRestoreEpoch();
    await engine.pull();

    // Another device re-establishes a relay snapshot within A's interval.
    const b = makeDevice(relay, DEVICE_B, () => nowMs);
    await b.engine.pull();
    await b.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);

    // A's pre-wipe upload timestamp would throttle this re-upload; the epoch
    // reset must clear the anchor so the wiped relay is covered promptly.
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9300, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "post-wipe edit" }],
      }),
    );
    await engine.syncOnce();
    expect(uploadCalls).toBe(2);
  });
});

describe("snapshot upload — progress reporting", () => {
  it("reports uploading(bytes) → null across an upload and stays silent while throttled", async () => {
    const relay = new MemoryRelay();
    let nowMs = 1_000_000;
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const events: Array<import("../src/index.js").SnapshotUploadProgress | null> = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotUploadMinIntervalMs: 60_000,
      callbacks: { onSnapshotUpload: (p) => events.push(p) },
    });
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();
    // The sealed single-PUT branch: a sealing sample, one uploading sample
    // (the whole sealed body at once — byte progress is multipart-only),
    // then the clearing null.
    expect(events.length).toBe(3);
    expect(events[0]).toEqual({ phase: "sealing", sentBytes: 0, totalBytes: expect.any(Number) });
    expect(events[1]).toEqual({ phase: "uploading", sentBytes: 0, totalBytes: expect.any(Number) });
    expect((events[1] as { totalBytes: number }).totalBytes).toBeGreaterThan(0);
    expect(events[2]).toBeNull();
    // Diagnostics for the sync-details rows: the first pull saw no server
    // snapshot (the meta is read before the upload lands); the upload itself
    // is timestamped.
    expect(engine.getServerSnapshot()).toEqual({ hasSnapshot: false, upToSeq: null });
    expect(engine.getLastSnapshotUploadAt()).toBe(nowMs);

    // Inside the min-interval window the next cycle rides out: no upload,
    // no progress events — but the pull re-reads the meta, now carrying the
    // first upload.
    const countAfterFirst = events.length;
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9100, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "throttled cycle" }],
      }),
    );
    await engine.syncOnce();
    expect(events.length).toBe(countAfterFirst);
    expect(engine.getServerSnapshot()?.hasSnapshot).toBe(true);
  });
});

describe("snapshot upload — the 413 honesty", () => {
  it("surfaces an over-cap upload once per session, retries silently, and re-arms after a success", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const errors: Error[] = [];
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      snapshotUploadMinIntervalMs: 0, // the 413 latch mechanics, not the cadence
      callbacks: { onError: (e) => errors.push(e) },
    });

    // The relay permanently refuses the snapshot PUT: 413, forever — the
    // size cliff. Shadow the transport method the way a capped server answers.
    let failWith413 = true;
    const realUpload = transport.uploadSnapshot.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      if (failWith413) {
        throw new TransportError("entity_too_large", "Request body is too large", 413);
      }
      await realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };

    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();
    // First refusal: loud, once, with the honest message.
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/snapshot upload rejected/);
    expect(errors[0]!.message).toMatch(/413/);

    // Sync again (new local write): the upload is retried (and refused) but
    // NOT re-reported — once per session, not once per cycle.
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9000, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "another edit" }],
      }),
    );
    await engine.syncOnce();
    expect(errors).toHaveLength(1);

    // The server cap is lifted: the upload succeeds and the latch re-arms.
    failWith413 = false;
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9010, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "caught up" }],
      }),
    );
    await engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
    expect(errors).toHaveLength(1);

    // …and a fresh refusal afterwards reports again (the latch is per
    // streak, not per session-once-and-never-again).
    failWith413 = true;
    engine.enqueue(
      makeEnvelope(DEVICE_A, T0 + 9020, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "outgrown again" }],
      }),
    );
    await engine.syncOnce();
    expect(errors).toHaveLength(2);
    expect(errors[1]!.message).toMatch(/snapshot upload rejected/);

  });

  it("non-413 upload failures stay best-effort silent", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const errors: Error[] = [];
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      now: () => nowMs,
      callbacks: { onError: (e) => errors.push(e) },
    });
    transport.uploadSnapshot = async () => {
      throw new TransportError("http_error", "HTTP 500: Internal Server Error", 500);
    };

    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();
    expect(errors).toHaveLength(0);
  });
});

/**
 * The upload watermark is DURABLE. The CLI (a fresh engine per invocation)
 * surfaced this: uploadedSnapshotSeq was session-only, so whenever the
 * relay's checkpoint carried a lower upToSeq than the device's own watermark
 * (a lagging device's upload, a backup restore), every invocation
 * re-uploaded the whole projection — a long-lived web session self-healed
 * after one cycle; a short-lived client paid a full upload per command.
 */
describe("snapshot upload — the watermark survives restarts", () => {
  const stateRow = (store: Store) =>
    (
      store.database
        .prepare("SELECT value FROM app_meta WHERE key = ?")
        .get(`sync:${WS}:state`) as { value: string } | undefined
    )?.value;

  function countingTransport(relay: MemoryRelay, uploads: number[]) {
    const transport = new MemoryTransport(relay);
    const realUpload = transport.uploadSnapshot!.bind(transport);
    transport.uploadSnapshot = async (bytes, upToSeq, keyEpoch, storeSchemaVersion) => {
      uploads.push(upToSeq);
      return realUpload(bytes, upToSeq, keyEpoch, storeSchemaVersion);
    };
    return transport;
  }

  it("a restarted engine does not re-upload when the relay checkpoint sits below its own watermark", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await sealAll(baseEnvelopes(DEVICE_A)));
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "notees-sync-wm-"));
    const dbPath = join(dir, "store.db");
    const uploads: number[] = [];

    // Invocation 1: fresh durable store — full catch-up, first upload.
    {
      const store = new Store(dbPath);
      const engine = new SyncEngine(store, countingTransport(relay, uploads), new Clock(DEVICE_A), {
    crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadMinIntervalMs: 0, // the watermark mechanics, not the cadence
      });
      await engine.syncOnce();
      store.close();
    }
    expect(uploads).toHaveLength(1);
    expect(relay.getSnapshotMeta().upToSeq).toBe(5);
    // The upload watermark is part of the persisted engine state.
    {
      const store = new Store(dbPath);
      expect(stateRow(store)).toContain('"uploadedSnapshotSeq"');
      store.close();
    }

    // The relay's checkpoint is replaced by a LOWER-seq image — a lagging
    // device's upload landing after ours, or a backup restore. Below our
    // watermark, so nothing this device holds is new to the world.
    relay.putSnapshot(relay.snapshotBlob()!, 2, 0);

    // Invocation 2 (a fresh engine — the CLI shape): no re-upload.
    {
      const store = new Store(dbPath);
      const engine = new SyncEngine(store, countingTransport(relay, uploads), new Clock(DEVICE_A), {
    crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadMinIntervalMs: 0, // the watermark mechanics, not the cadence
      });
      await engine.syncOnce();
      store.close();
    }
    expect(uploads).toHaveLength(1);

    // …and once the device's own watermark moves past what it uploaded, the
    // upload resumes (the watermark gates, it does not deadbolt).
    relay.ingest(
      await sealAll([
        makeEnvelope(DEVICE_B, T0 + 60, "object.update", {
          objectId: NODE,
          contentAst: [{ type: "text", text: "from another device" }],
        }),
      ]),
    );
    {
      const store = new Store(dbPath);
      const engine = new SyncEngine(store, countingTransport(relay, uploads), new Clock(DEVICE_A), {
    crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadMinIntervalMs: 0, // the watermark mechanics, not the cadence
      });
      await engine.syncOnce();
      store.close();
    }
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toBe(6);
    rmSync(dir, { recursive: true, force: true });
  });

  it("a restore-epoch wipe resets the durable watermark — the wiped relay needs the upload again", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await sealAll(baseEnvelopes(DEVICE_A)));
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "notees-sync-wm-"));
    const dbPath = join(dir, "store.db");
    const uploads: number[] = [];

    {
      const store = new Store(dbPath);
      const engine = new SyncEngine(store, countingTransport(relay, uploads), new Clock(DEVICE_A), {
    crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadMinIntervalMs: 0, // the watermark mechanics, not the cadence
      });
      await engine.syncOnce();
      store.close();
    }
    expect(uploads).toHaveLength(1);

    // Server restore/backup swap: epoch bump + fresh log (the snapshot is
    // dropped with it). Same engine state, but the relay forgets the image.
    relay.bumpRestoreEpoch({ clearLog: true });
    relay.ingest(await sealAll(baseEnvelopes(DEVICE_B)));
    {
      const store = new Store(dbPath);
      const engine = new SyncEngine(store, countingTransport(relay, uploads), new Clock(DEVICE_A), {
    crypto: testCrypto(),
        workspaceId: WS,
        snapshotUploadMinIntervalMs: 0, // the watermark mechanics, not the cadence
      });
      await engine.syncOnce();
      store.close();
    }
    // The wipe path re-uploads for the new epoch: watermark reset is durable.
    expect(uploads).toHaveLength(2);
    expect(relay.getSnapshotMeta().upToSeq).toBe(5);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("batch change-info", () => {
  it("passes scoped info for content batches and structural info for moves", async () => {
    const relay = new MemoryRelay();
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const infos: Array<{
      source: string;
      info: { affectedNodeIds: string[]; structural: boolean } | undefined;
    }> = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
    crypto: testCrypto(),
      workspaceId: WS,
      callbacks: {
        onRemoteBatch: (applied, info) => infos.push({ source: "remote", info }),
        onPull: (count, info) => infos.push({ source: "pull", info }),
      },
    });

    // Seed the base workspace locally so the remote batches have real rows.
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);

    // Content-only batch: scoped, non-structural; the applier reports the
    // edited node and its placement neighbors.
    const crypto = testCrypto();
    engine.onRemoteBatch(
      [
        await crypto.encryptEnvelope(
          makeEnvelope(DEVICE_B, T0 + 60, "object.update", {
            objectId: NODE,
            contentAst: [{ type: "text", text: "edited remotely" }],
          }),
        ),
      ],
      {},
    );
    await flushRealtime(engine);
    expect(infos.at(-1)?.source).toBe("remote");
    expect(infos.at(-1)!.info!.structural).toBe(false);
    expect(infos.at(-1)!.info!.affectedNodeIds).toContain(NODE);

    // Listing-affecting batch: structural.
    engine.onRemoteBatch(
      [
        await crypto.encryptEnvelope(
          makeEnvelope(DEVICE_B, T0 + 70, "object.move", {
            objectId: NODE,
            parentId: null,
          }),
        ),
      ],
      {},
    );
    await flushRealtime(engine);
    expect(infos.at(-1)?.source).toBe("remote");
    expect(infos.at(-1)!.info!.structural).toBe(true);
    expect(infos.at(-1)!.info!.affectedNodeIds).toContain(NODE);

    // A no-op pull applies nothing and reports an empty info.
    await engine.pull();
    expect(infos.at(-1)).toEqual({
      source: "pull",
      info: { affectedNodeIds: [], structural: false },
    });
  });

  it("whenRealtimeIdle waits for slow decryption before resolving (no setTimeout(0) race)", async () => {
    const relay = new MemoryRelay();
    const store = new Store();
    const base = testCrypto();
    const slowCrypto = {
      ...base,
      decryptEnvelope: async (envelope: WireEnvelope): Promise<Envelope> => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return base.decryptEnvelope(envelope);
      },
    };
    const applied: number[] = [];
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(DEVICE_A), {
      crypto: slowCrypto,
      workspaceId: WS,
      callbacks: { onRemoteBatch: (count) => applied.push(count) },
    });
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    const wire = await base.encryptEnvelope(
      makeEnvelope(DEVICE_B, T0 + 60, "object.update", {
        objectId: NODE,
        contentAst: [{ type: "text", text: "slow remote" }],
      }),
    );
    engine.onRemoteBatch([wire], {});
    await engine.whenRealtimeIdle();
    expect(applied).toEqual([1]);
    expect(titleOf(store, NODE)).toBe("slow remote");
  });
});

describe("snapshot upload — auto-prune", () => {
  function makePruneDevice(
    relay: MemoryRelay,
    deviceId: string,
    now: () => number,
    autoPrune: boolean,
    autoPruneRetentionDays?: number,
  ): Device {
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const engine = new SyncEngine(store, transport, new Clock(deviceId), {
    crypto: testCrypto(),
      workspaceId: WS,
      now,
      autoPrune,
      ...(autoPruneRetentionDays !== undefined ? { autoPruneRetentionDays } : {}),
    });
    return { store, transport, engine };
  }

  it("prunes with the default tail after a successful snapshot upload; the override rides", async () => {
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const a = makePruneDevice(relay, DEVICE_A, () => nowMs, true);
    const prunes: number[] = [];
    (a.transport as Transport).pruneLog = (days: number) => {
      prunes.push(days);
      return Promise.resolve();
    };
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
    expect(prunes).toEqual([30]);

    const relayB = new MemoryRelay();
    const b = makePruneDevice(relayB, DEVICE_A, () => nowMs, true, 7);
    const overridePrunes: number[] = [];
    (b.transport as Transport).pruneLog = (days: number) => {
      overridePrunes.push(days);
      return Promise.resolve();
    };
    for (const envelope of baseEnvelopes(DEVICE_A)) b.engine.enqueue(envelope);
    await b.engine.syncOnce();
    expect(overridePrunes).toEqual([7]);
  });

  it("skips the prune call when the uploaded checkpoint sits at seq 0 (nothing covered)", async () => {
    // Regression: a fresh workspace uploads an empty-log snapshot (watermark 0)
    // and the auto-prune riding it got a doomed 409 no_snapshot from the relay
    // on every fresh workspace boot — the relay rightly refuses to prune with
    // no covering snapshot, and a watermark-0 checkpoint covers nothing.
    const relay = new MemoryRelay();
    let nowMs = 100_000;
    const fresh = makePruneDevice(relay, DEVICE_A, () => nowMs, true);
    let prunes = 0;
    (fresh.transport as Transport).pruneLog = () => {
      prunes += 1;
      return Promise.resolve();
    };
    await fresh.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
    expect(relay.getSnapshotMeta().upToSeq ?? 0).toBe(0);
    expect(prunes).toBe(0);

    // Once the log carries content and the watermark advances past 0, the
    // prune rides the upload again (the clock clears the 6 h upload throttle).
    nowMs += 7 * 60 * 60 * 1000;
    for (const envelope of baseEnvelopes(DEVICE_A)) fresh.engine.enqueue(envelope);
    await fresh.engine.syncOnce();
    expect(prunes).toBe(1);
  });

  it("stays silent without the flag, and a prune failure never fails the sync", async () => {
    const relay = new MemoryRelay();
    const nowMs = 100_000;
    const off = makePruneDevice(relay, DEVICE_A, () => nowMs, false);
    let offCalls = 0;
    (off.transport as Transport).pruneLog = () => {
      offCalls += 1;
      return Promise.resolve();
    };
    for (const envelope of baseEnvelopes(DEVICE_A)) off.engine.enqueue(envelope);
    await off.engine.syncOnce();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(true);
    expect(offCalls).toBe(0);

    const relay2 = new MemoryRelay();
    const failing = makePruneDevice(relay2, DEVICE_A, () => nowMs, true);
    (failing.transport as Transport).pruneLog = () => Promise.reject(new Error("relay too old"));
    for (const envelope of baseEnvelopes(DEVICE_A)) failing.engine.enqueue(envelope);
    const res = await failing.engine.syncOnce();
    expect(res.pull.success).toBe(true);
    expect(relay2.getSnapshotMeta().hasSnapshot).toBe(true);
  });
});

describe("detectConflicts — content_conflict (the offline same-block LWW window)", () => {
  const NODE_C = "0192a000-0000-7000-8000-0000000000cc";

  it("captures the losing side's content in both HLC directions", () => {
    // Remote wrote later (higher HLC): the LOCAL text loses.
    const remoteWins = detectConflicts(
      [makeEnvelope(DEVICE_B, T0 + 9000, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "remote text" }] })],
      [makeEnvelope(DEVICE_A, T0 + 8900, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "local text" }] })],
    ).filter((c) => c.conflictType === "content_conflict");
    expect(remoteWins).toHaveLength(1);
    expect(remoteWins[0]!.losingContent?.deviceId).toBe(DEVICE_A);
    expect(remoteWins[0]!.losingContent?.contentAst).toEqual([{ type: "text", text: "local text" }]);

    // Local wrote later: the REMOTE text loses.
    const localWins = detectConflicts(
      [makeEnvelope(DEVICE_B, T0 + 8900, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "remote text" }] })],
      [makeEnvelope(DEVICE_A, T0 + 9000, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "local text" }] })],
    ).filter((c) => c.conflictType === "content_conflict");
    expect(localWins).toHaveLength(1);
    expect(localWins[0]!.losingContent?.deviceId).toBe(DEVICE_B);
    expect(localWins[0]!.losingContent?.contentAst).toEqual([{ type: "text", text: "remote text" }]);
  });

  it("uses each side's LATEST content write and stays quiet on identical content or non-content updates", () => {
    // Multiple local writes: the latest one contests (and loses).
    const conflicts = detectConflicts(
      [makeEnvelope(DEVICE_B, T0 + 9100, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "winner" }] })],
      [
        makeEnvelope(DEVICE_A, T0 + 9050, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "stale draft" }] }),
        makeEnvelope(DEVICE_A, T0 + 9080, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "latest draft" }] }),
      ],
    ).filter((c) => c.conflictType === "content_conflict");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.losingContent?.contentAst).toEqual([{ type: "text", text: "latest draft" }]);

    // Identical content on both sides is convergence, not a clash.
    expect(
      detectConflicts(
        [makeEnvelope(DEVICE_B, T0 + 9200, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "same" }] })],
        [makeEnvelope(DEVICE_A, T0 + 9210, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "same" }] })],
      ).filter((c) => c.conflictType === "content_conflict"),
    ).toHaveLength(0);

    // An icon-only update never clashes textually.
    expect(
      detectConflicts(
        [makeEnvelope(DEVICE_B, T0 + 9300, "object.update", { objectId: NODE_C, icon: "star" })],
        [makeEnvelope(DEVICE_A, T0 + 9310, "object.update", { objectId: NODE_C, contentAst: [{ type: "text", text: "text" }] })],
      ).filter((c) => c.conflictType === "content_conflict"),
    ).toHaveLength(0);
  });
});

describe("pre-v4 legacy archive migration (zero-touch on any device)", () => {
  async function legacyFrom(envelopes: readonly Envelope[]): Promise<LegacyEnvelopeInput[]> {
    return Promise.all(
      envelopes.map(async (env) => ({
        id: env.id,
        workspaceId: env.workspaceId,
        keyEpoch: 0,
        actorId: env.actorId,
        deviceId: env.deviceId,
        ...(env.client !== undefined ? { client: env.client } : {}),
        hlc: env.hlc,
        timestamp: env.timestamp,
        opType: env.opType,
        affectedNodeIds: env.affectedNodeIds,
        payload: await encryptPayload(TEST_KEY, `${env.id}.${env.workspaceId}`, env.payload as Record<string, unknown>),
      })),
    );
  }

  it("preserves seq continuity, re-checkpoints from an existing device, and bootstraps a new device with no checkpoint", async () => {
    const relay = new MemoryRelay();
    const historical = baseEnvelopes(DEVICE_A);
    relay.archiveLegacy(await legacyFrom(historical));

    // Existing device A already holds all 5 ops locally (cursor = 5, verified = 5).
    const storeA = new Store();
    const engineA = new SyncEngine(storeA, new MemoryTransport(relay), new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    await engineA.pull();
    expect(titleOf(storeA, NODE)).toBe("Node");
    // No snapshot existed: A immediately publishes a v4 checkpoint, clearing the archive.
    expect(relay.getSnapshotMeta()).toMatchObject({ hasSnapshot: true, upToSeq: 5, legacyEnvelopeCount: 0 });

    // Brand-new device B (cursor = 0) bootstraps from the sealed v4 checkpoint without legacy-catch-up.
    const storeB = new Store();
    const engineB = new SyncEngine(storeB, new MemoryTransport(relay), new Clock(DEVICE_B), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    await engineB.pull();
    expect(dumpDb(storeB)).toEqual(dumpDb(storeA));

    // Post-migration writes continue at seq 6 and reach both devices via normal v4 catch-up.
    engineA.enqueue(makeEnvelope(DEVICE_A, T0 + 60, "object.update", {
      objectId: NODE,
      contentAst: [{ type: "text", text: "After upgrade" }],
    }));
    await engineA.syncOnce();
    await engineB.syncOnce();
    expect(engineA.getCursorSeq()).toBe(6);
    expect(engineB.getCursorSeq()).toBe(6);
    expect(titleOf(storeB, NODE)).toBe("After upgrade");
  });

  it("a brand-new device rebuilds directly from legacy_envelope_v3 when no checkpoint and no prior device exists", async () => {
    const relay = new MemoryRelay();
    relay.archiveLegacy(await legacyFrom(baseEnvelopes(DEVICE_A)));
    const legacySpy = vi.spyOn(MemoryTransport.prototype, "catchUpLegacy");

    const storeNew = new Store();
    const engineNew = new SyncEngine(storeNew, new MemoryTransport(relay), new Clock(DEVICE_B), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    await engineNew.pull();

    expect(legacySpy).toHaveBeenCalled();
    expect(titleOf(storeNew, PARENT)).toBe("Parent");
    expect(titleOf(storeNew, NODE)).toBe("Node");
    expect(engineNew.getCursorSeq()).toBe(5);
    // The new device published the v4 checkpoint, retiring the archive for every future device.
    expect(relay.getSnapshotMeta()).toMatchObject({ hasSnapshot: true, upToSeq: 5, legacyEnvelopeCount: 0 });

    legacySpy.mockClear();
    const storeLater = new Store();
    const engineLater = new SyncEngine(storeLater, new MemoryTransport(relay), new Clock("device-c"), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    await engineLater.pull();
    expect(legacySpy).not.toHaveBeenCalled();
    expect(dumpDb(storeLater)).toEqual(dumpDb(storeNew));
    legacySpy.mockRestore();
  });

  it("an epoch resync that restores a kept checkpoint and replays the surviving tail cleanly publishes a fresh checkpoint", async () => {
    const relay = new MemoryRelay();
    const historical = baseEnvelopes(DEVICE_A);
    relay.archiveLegacy(await legacyFrom(historical));

    // A pre-migration sealed checkpoint covers seq 1; the epoch bump voided
    // the old upload watermark but kept that checkpoint on the relay.
    const seedStore = new Store();
    seedStore.apply(historical[0]!);
    relay.bumpRestoreEpoch();
    relay.putSnapshot(await testCrypto().encryptSnapshot(seedStore.canonicalSnapshot()), 1, 0, 1);
    seedStore.close();

    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(DEVICE_B), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    await engine.pull();

    expect(engine.getRestoreEpoch()).toBe(1);
    expect(engine.getCursorSeq()).toBe(5);
    expect(titleOf(store, NODE)).toBe("Node");
    expect(store.quarantinedEnvelopes()).toHaveLength(0);
    expect(relay.getSnapshotMeta()).toMatchObject({ hasSnapshot: true, upToSeq: 5, legacyEnvelopeCount: 0 });
  });

  it("fails loud when the relay head rewinds below the client cursor without an epoch bump", async () => {
    const relay = new MemoryRelay();
    const a = makeDevice(relay, DEVICE_A, () => 100_000);
    for (const envelope of baseEnvelopes(DEVICE_A)) a.engine.enqueue(envelope);
    await a.engine.syncOnce();
    expect(a.engine.getCursorSeq()).toBe(5);

    const transport = new MemoryTransport(relay);
    const realMeta = transport.getSnapshotMeta.bind(transport);
    transport.getSnapshotMeta = async () => ({ ...(await realMeta()), latestSeq: 2 });
    const b = new SyncEngine(new Store(), transport, new Clock(DEVICE_B), {
      crypto: testCrypto(),
      workspaceId: WS,
    });
    await b.pull();

    await expect(b.pull()).rejects.toThrow(/rewound without bumping restore_epoch/);
  });
});

describe("realtime membership change-info", () => {
  it("notifies onRemoteBatch for a re-issued object.create class add and carries the class and node ids", async () => {
    const relay = new MemoryRelay();
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const batches: Array<{ applied: number; info?: { affectedNodeIds: string[]; structural: boolean } }> = [];
    const engine = new SyncEngine(store, transport, new Clock(DEVICE_A), {
      crypto: testCrypto(),
      workspaceId: WS,
      callbacks: {
        onRemoteBatch: (applied, info) => batches.push({ applied, ...(info !== undefined ? { info } : {}) }),
      },
    });
    for (const envelope of baseEnvelopes(DEVICE_A)) engine.enqueue(envelope);
    await engine.syncOnce();

    const crypto = testCrypto();
    const assignEnvelope = makeEnvelope(DEVICE_B, T0 + 100, "object.create", {
      objectId: NODE,
      classIds: [CLASS_X],
    });
    const wire = await crypto.encryptEnvelope(assignEnvelope);
    engine.onRemoteBatch([wire], { [wire.id]: engine.getCursorSeq() + 1 });
    await flushRealtime(engine);

    expect(JSON.parse(store.getNode(NODE)!.class_ids)).toContain(CLASS_X);
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.at(-1)!.info?.structural).toBe(true);
    expect(batches.at(-1)!.info?.affectedNodeIds).toEqual(expect.arrayContaining([NODE, CLASS_X]));
    store.close();
  });
});
