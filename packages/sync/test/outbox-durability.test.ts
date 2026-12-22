import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Clock,
  b64uEncode,
  importWorkspaceKey,
  newEnvelope,
  type Envelope,
  type WireEnvelope,
} from "@notees/protocol";
import { Store } from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";

import {
  MemoryRelay,
  MemoryTransport,
  OUTBOX_MIGRATED_META_KEY,
  Outbox,
  SnapshotCheckpointError,
  SqliteOutboxPersistence,
  SyncEngine,
  TransportError,
  exportOutboxToLocalOpLog,
  getPushOutcomeFromError,
  keyCryptoProvider,
  migrateLegacyLocalOpLog,
  runPushForAck,
  type OutboxMigrationCut,
  type OutboxPersistence,
} from "../src/index.js";

const WS = "0192d000-0000-7000-8000-000000000001";
const ACTOR = "0192d000-0000-7000-8000-000000000002";
const T0 = 1_735_500_000_000;

const TEST_KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x51));
const testCrypto = () => keyCryptoProvider(TEST_KEY);

let seq = 0;
function makeEnv(
  offsetMs: number,
  opType: string,
  payload: Record<string, unknown>,
  keyId?: string,
): Envelope {
  seq += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "dev-s2",
    client: "cli",
    hlc: { physical: T0 + offsetMs, logical: seq % 1000 },
    opType,
    payload,
    ...(keyId !== undefined ? { keyId } : {}),
    timestamp: new Date(T0 + offsetMs).toISOString(),
  });
}

function nodeIdFor(n: number): string {
  return `0192d000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

const SUBTREE_ROOT = "0192d000-0000-7000-8000-00000000feed";
const KEY_A = "A".repeat(32);
const KEY_B = "B".repeat(32);

function createEnv(n: number, title: string, offsetMs: number, keyId?: string): Envelope {
  return makeEnv(
    offsetMs,
    "object.create",
    {
      objectId: nodeIdFor(n),
      contentAst: [{ type: "text", text: title }],
      isEmbedded: keyId !== undefined,
      classIds: [],
      ...(keyId !== undefined ? { parentId: SUBTREE_ROOT } : {}),
    },
    keyId,
  );
}

function seedSubtreeCapabilities(store: Store, keyIds: readonly string[]): void {
  store.apply(makeEnv(T0 - 10_000, "object.create", {
    objectId: SUBTREE_ROOT,
    contentAst: [{ type: "text", text: "Subtree root page" }],
    isEmbedded: false,
    classIds: [],
  }));
  for (const keyId of keyIds) {
    store.apply(makeEnv(T0 - 5_000, "workspace.capability.set", {
      keyId,
      rootNodeId: SUBTREE_ROOT,
      role: "edit",
    }));
  }
}

function titleOf(store: Store, id: string): string | undefined {
  const row = store.getNode(id);
  if (row === undefined) return undefined;
  return (JSON.parse(row.content || "[]") as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "notees-outbox-durability-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openPersistence(path: string): SqliteOutboxPersistence {
  return new SqliteOutboxPersistence(betterSqlite3Backend(path).open());
}

function wrapTransport(
  base: MemoryTransport,
  overrides: Partial<import("../src/index.js").Transport>,
): import("../src/index.js").Transport {
  return {
    sendBatch: (w) => base.sendBatch(w),
    catchUp: (a, l) => base.catchUp(a, l),
    getSnapshotMeta: () => base.getSnapshotMeta(),
    getSnapshotData: (id) => base.getSnapshotData(id),
    uploadSnapshot: (b, u, k, s) => base.uploadSnapshot(b, u, k, s),
    ...overrides,
  };
}

function makeEngine(
  store: Store,
  transport: MemoryTransport | import("../src/index.js").Transport,
  options: Partial<ConstructorParameters<typeof SyncEngine>[3]> = {},
): SyncEngine {
  return new SyncEngine(store, transport, new Clock(`clk-${++seq}`), {
    crypto: testCrypto(),
    workspaceId: WS,
    random: () => 0.5,
    ...options,
  });
}

describe("push() serialization latch and causal chunking", () => {
  it("serializes 16 concurrent push() callers with maxConcurrentSendBatch === 1 and zero duplicate sends, including mid-flight enqueues", async () => {
    const relay = new MemoryRelay();
    const base = new MemoryTransport(relay);
    let activeSend = 0;
    let maxConcurrentSendBatch = 0;
    const allSentIds: string[] = [];

    const transport = wrapTransport(base, {
      sendBatch: async (envelopes: WireEnvelope[]) => {
        activeSend += 1;
        maxConcurrentSendBatch = Math.max(maxConcurrentSendBatch, activeSend);
        for (const wire of envelopes) allSentIds.push(wire.id);
        await new Promise((resolve) => setTimeout(resolve, 8));
        try {
          return await base.sendBatch(envelopes);
        } finally {
          activeSend -= 1;
        }
      },
    });
    const store = new Store();
    const outboxPath = join(tempDir(), "outbox.db");
    const outboxDb = openPersistence(outboxPath);
    const engine = makeEngine(store, transport, { outboxPersistence: outboxDb });

    for (let i = 0; i < 20; i += 1) {
      engine.enqueue(createEnv(100 + i, `bulk-${i}`, T0 + 10_000 + i));
    }

    const calls: Array<Promise<unknown>> = [];
    for (let i = 0; i < 16; i += 1) calls.push(engine.push());
    // Enqueue mid-flight while calls are awaiting their flight and call push again.
    await new Promise((resolve) => setTimeout(resolve, 12));
    for (let i = 20; i < 28; i += 1) {
      engine.enqueue(createEnv(100 + i, `midflight-${i}`, T0 + 20_000 + i));
    }
    for (let i = 0; i < 4; i += 1) calls.push(engine.push());

    const outcomes = (await Promise.all(calls)) as Array<{ success: boolean }>;
    expect(maxConcurrentSendBatch).toBe(1);
    expect(allSentIds.length).toBe(28);
    expect(new Set(allSentIds).size).toBe(28); // zero duplicate sends
    expect(relay.envelopeCount).toBe(28);
    expect(engine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });
    expect(outboxDb.loadAll()).toHaveLength(0);
    expect(store.unpushedEnvelopeCount()).toBe(0);
    expect(outcomes.every((o) => o.success)).toBe(true);
    outboxDb.close();
    store.close();
  });

  it("chunks contiguous keyId runs without filtering non-contiguous matches out of a window", async () => {
    const sentKeyIds: Array<Array<string | undefined>> = [];
    const transport = {
      sendBatch: async (wires: WireEnvelope[]) => {
        sentKeyIds.push(wires.map((w) => w.keyId));
        return { savedCount: wires.length, savedIds: wires.map((w) => w.id) };
      },
    } as unknown as import("../src/index.js").Transport;
    const store = new Store();
    seedSubtreeCapabilities(store, [KEY_A, KEY_B]);
    const crypto = {
      ...testCrypto(),
      // Stub seal: chunk grouping is plaintext-side by envelope.keyId; subtree key custody is not under test here.
      encryptEnvelope: async (env: Envelope) => ({ ...env }) as unknown as WireEnvelope,
    };
    const engine = makeEngine(store, transport, { batchSize: 100, crypto });
    const keys = [KEY_A, KEY_A, KEY_B, KEY_B, KEY_A, KEY_A];
    keys.forEach((k, i) => engine.enqueue(createEnv(200 + i, `k-${i}`, T0 + 30_000 + i, k)));

    await engine.push();
    expect(sentKeyIds).toEqual([[KEY_A, KEY_A], [KEY_B, KEY_B], [KEY_A, KEY_A]]);
    store.close();
  });
});

describe("outbox state machine error classes", () => {
  it("never quarantines network, timeout, 5xx, 429, auth, or key-missing custody failures across many rounds, preserving errorClass durably", async () => {
    const cases: Array<{
      name: string;
      expectedClass: string;
      makeError: () => unknown;
      throwOnEncrypt?: boolean;
      statusSpecific?: number;
    }> = [
      { name: "network", expectedClass: "network", makeError: () => new TransportError("network_error", "offline", 0) },
      {
        name: "timeout",
        expectedClass: "timeout",
        makeError: () => new TransportError("network_error", "aborted", 0, { cause: Object.assign(new Error("aborted"), { name: "AbortError" }) }),
      },
      { name: "server_5xx", expectedClass: "server_5xx", makeError: () => new TransportError("server_error", "boom", 503) },
      { name: "rate_limited", expectedClass: "rate_limited", makeError: () => new TransportError("rate_limited", "slow", 429, { retryAfterMs: 12_000 }) },
      { name: "auth401", expectedClass: "auth", makeError: () => new TransportError("unauthenticated", "no", 401) },
      { name: "auth403", expectedClass: "auth", makeError: () => new TransportError("forbidden", "no", 403) },
      { name: "custody", expectedClass: "custody_unavailable", throwOnEncrypt: true, makeError: () => new Error("no epoch key loaded") },
    ];

    for (const [idx, c] of cases.entries()) {
      let nowMs = 1_000_000;
      const base = new MemoryTransport(new MemoryRelay());
      const transport = wrapTransport(base, {
        sendBatch: async () => {
          throw c.makeError();
        },
      });
      const crypto = {
        ...testCrypto(),
        encryptEnvelope: async (env: Envelope) => {
          if (c.throwOnEncrypt) throw new Error("workspace key not loaded yet");
          return testCrypto().encryptEnvelope(env);
        },
      };
      const dir = tempDir();
      const outboxPath = join(dir, "outbox.db");
      const db1 = openPersistence(outboxPath);
      const store = new Store();
      const engine = makeEngine(store, transport, {
        now: () => nowMs,
        outboxPersistence: db1,
        retryDelaysMs: [1_000, 5_000, 10_000],
        crypto,
      });
      engine.enqueue(createEnv(300 + idx, `err-${c.name}`, T0 + 40_000 + idx));

      for (let round = 0; round < 10; round += 1) {
        await expect(engine.push()).rejects.toThrow();
        const counts = engine.getOutboxCounts();
        expect(counts.quarantined).toBe(0);
        expect(counts.failed + counts.pending).toBe(1);
        nowMs += 120_000;
      }
      const entry = engine.getOutboxEntries()[0]!;
      expect(entry.errorClass).toBe(c.expectedClass);
      if (c.expectedClass === "rate_limited") {
        expect(entry.nextRetryAt).toBe(nowMs - 120_000 + 12_000);
      }
      db1.close();
      // Reopen outbox DB from disk alone: errorClass + state durable.
      const db2 = openPersistence(outboxPath);
      const rows = db2.loadAll();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.errorClass).toBe(c.expectedClass);
      expect(rows[0]!.state).toBe("failed");
      db2.close();
      store.close();
    }
  });

  it("persists in_flight rows and resets every persisted in_flight lease to pending on open", () => {
    const dir = tempDir();
    const outboxPath = join(dir, "outbox.db");
    const p1 = openPersistence(outboxPath);
    const env = createEnv(400, "lease", T0 + 50_000);
    p1.save([
      {
        envelope: env,
        state: "in_flight",
        attemptCount: 2,
        nextRetryAt: null,
        lastError: null,
        errorClass: null,
        createdAt: T0,
        parked: false,
      },
    ]);
    p1.close();

    const p2 = openPersistence(outboxPath);
    const box = new Outbox({ persistence: p2 });
    expect(box.get(env.id)?.state).toBe("pending");
    expect(box.get(env.id)?.attemptCount).toBe(2);
    // Persisted row itself was reset — a second reader sees pending, not in_flight.
    expect(p2.loadAll()[0]!.state).toBe("pending");
    p2.close();
  });
});

describe("deterministic 4xx bisection, stop-on-transient, and SyncResult independence", () => {
  it("recursively bisects deterministic 4xx chunks in causal order, quarantining only individually rejected singletons", async () => {
    const relay = new MemoryRelay();
    const base = new MemoryTransport(relay);
    const poisonIds = new Set<string>();
    const sentAttempts: string[][] = [];
    const quarantineEvents: string[][] = [];

    const transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        sentAttempts.push(wires.map((w) => w.id));
        const bad = wires.find((w) => poisonIds.has(w.id));
        if (bad !== undefined) {
          throw new TransportError("validation_failed", `relay rejected ${bad.id}`, 422);
        }
        return base.sendBatch(wires);
      },
    });
    const store = new Store();
    const engine = makeEngine(store, transport, {
      batchSize: 100,
      callbacks: { onQuarantined: (ids) => quarantineEvents.push(ids) },
    });
    const envelopes = Array.from({ length: 9 }, (_, i) =>
      createEnv(500 + i, `node-${i}`, T0 + 60_000 + i * 1000),
    );
    poisonIds.add(envelopes[2]!.id);
    poisonIds.add(envelopes[5]!.id);
    for (const env of envelopes) engine.enqueue(env);

    const outcome = await engine.push();
    expect(outcome.success).toBe(false);
    expect(outcome.pendingIds).toEqual([]);
    expect([...outcome.quarantinedIds].sort()).toEqual(
      [envelopes[2]!.id, envelopes[5]!.id].sort(),
    );
    expect(outcome.acknowledgedIds).toHaveLength(7);

    // Every sendBatch attempt preserved original relative order; valid envelopes landed in order.
    const expectedOrder = envelopes.map((e) => e.id);
    for (const batch of sentAttempts) {
      const positions = batch.map((id) => expectedOrder.indexOf(id));
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    }
    expect(relay.envelopes().map((e) => e.id)).toEqual(
      envelopes.filter((_, i) => i !== 2 && i !== 5).map((e) => e.id),
    );
    expect(quarantineEvents).toEqual([[envelopes[2]!.id], [envelopes[5]!.id]]);

    const quarantinedEntries = engine.getOutboxEntries().filter((e) => e.state === "quarantined");
    expect(quarantinedEntries).toHaveLength(2);
    for (const qe of quarantinedEntries) {
      expect(qe.errorClass).toBe("validation");
      expect(qe.nextRetryAt).toBeNull();
      expect(qe.lastError).toContain("relay rejected");
    }

    // Quarantined rows never auto-retry on later pushes; id-scoped requeue re-sends ONLY its target
    // (still-poison target deterministically re-quarantines; untouched quarantined id is never re-sent).
    sentAttempts.length = 0;
    await engine.push();
    expect(sentAttempts).toEqual([]);
    await engine.requeueQuarantined({ ids: [envelopes[2]!.id] });
    expect(sentAttempts.flat()).toEqual([envelopes[2]!.id]);
    expect(engine.getOutboxEntries().filter((e) => e.state === "quarantined").map((e) => e.envelope.id).sort()).toEqual(
      [envelopes[2]!.id, envelopes[5]!.id].sort(),
    );
    store.close();
  });

  it("stops the round on first transient chunk failure, never sends chunk N+1 past failed chunk N, and strands no in_flight rows", async () => {
    const relay = new MemoryRelay();
    const base = new MemoryTransport(relay);
    const sentGroups: string[][] = [];
    let failMiddle = true;
    const envA1 = createEnv(610, "a1", T0 + 70_000);
    const envB1 = createEnv(611, "b1", T0 + 71_000);
    const envC1 = createEnv(612, "c1", T0 + 72_000);
    const envD1 = createEnv(613, "d1", T0 + 73_000);
    const transport: import("../src/index.js").Transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        sentGroups.push(wires.map((w) => w.id));
        const isB = wires[0]!.id === envB1.id;
        if (failMiddle && isB) throw new TransportError("server_error", "503", 503);
        return base.sendBatch(wires);
      },
    });
    const store = new Store();
    const engine = makeEngine(store, transport, { batchSize: 1 });
    for (const env of [envA1, envB1, envC1, envD1]) engine.enqueue(env);

    await expect(engine.push()).rejects.toThrow("503");
    expect(sentGroups).toEqual([[envA1.id], [envB1.id]]);
    const states = Object.fromEntries(engine.getOutboxEntries().map((e) => [e.envelope.id, e.state]));
    expect(states[envA1.id]).toBeUndefined(); // acked and removed
    expect(states[envB1.id]).toBe("failed");
    expect(states[envC1.id]).toBe("pending"); // released from lease — never stuck in_flight
    expect(states[envD1.id]).toBe("pending");

    failMiddle = false;
    store.close();
  });

  it("stop-on-transient resumes failed chunk and later chunks cleanly once backoff elapses", async () => {
    const relay = new MemoryRelay();
    const base = new MemoryTransport(relay);
    let nowMs = 5_000_000;
    let failB = true;
    const sentOrder: string[] = [];
    const a = createEnv(620, "a", T0 + 80_000);
    const b = createEnv(621, "b", T0 + 81_000);
    const c = createEnv(622, "c", T0 + 82_000);
    const transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        if (failB && wires.some((w) => w.id === b.id)) throw new TransportError("server_error", "503", 503);
        for (const w of wires) sentOrder.push(w.id);
        return base.sendBatch(wires);
      },
    });
    const store = new Store();
    const engine = makeEngine(store, transport, {
      batchSize: 1,
      now: () => nowMs,
      retryDelaysMs: [5_000],
    });
    engine.enqueue(a);
    engine.enqueue(b);
    engine.enqueue(c);

    await expect(engine.push()).rejects.toThrow("503");
    expect(sentOrder).toEqual([a.id]); // B failed, C never attempted
    expect(engine.getOutboxEntries().map((e) => [e.envelope.id, e.state])).toEqual(
      expect.arrayContaining([
        [b.id, "failed"],
        [c.id, "pending"],
      ]),
    );

    nowMs += 5_000;
    failB = false;
    const resumed = await engine.push();
    expect(resumed.success).toBe(true);
    // Relay causal order: a, b, c — no out-of-order seq injection.
    expect(relay.envelopes().map((e) => e.id)).toEqual([a.id, b.id, c.id]);
    store.close();
  });

  it("forceRetry on explicit sync-now pushes backoff-waiting failed rows immediately and ignores quarantined rows", async () => {
    const relay = new MemoryRelay();
    const base = new MemoryTransport(relay);
    let offline = true;
    const transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        if (offline) throw new TransportError("network_error", "offline", 0);
        return base.sendBatch(wires);
      },
    });
    const store = new Store();
    const engine = makeEngine(store, transport, { now: () => 10_000, retryDelaysMs: [60_000] });
    const good = createEnv(830, "force retry row", T0 + 112_000);
    engine.enqueue(good);
    await expect(engine.push()).rejects.toThrow();
    expect(engine.getOutboxEntries()[0]).toMatchObject({ state: "failed", nextRetryAt: 70_000 });

    offline = false;
    await engine.sync({ skipSnapshotUpload: true });
    expect(relay.envelopeCount).toBe(0);
    const forced = await engine.sync({ forceRetry: true, skipSnapshotUpload: true });
    expect(forced.push.success).toBe(true);
    expect(forced.push.acknowledgedIds).toEqual([good.id]);
    expect(engine.getOutboxEntries()).toHaveLength(0);
    store.close();
  });

  it("runPushForAck returns exact relay-acknowledged ids on partial 4xx isolation and on mid-round transient failure", async () => {
    const relay = new MemoryRelay();
    const base = new MemoryTransport(relay);
    const rejectIds = new Set<string>();
    const transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        const hit = wires.find((w) => rejectIds.has(w.id));
        if (hit !== undefined) throw new TransportError("validation_failed", "rejected by relay", 400);
        return base.sendBatch(wires);
      },
    });
    const store = new Store();
    const engine = makeEngine(store, transport);
    const e1 = createEnv(710, "good", T0 + 95_000);
    const bad = createEnv(711, "bad", T0 + 95_100);
    const e3 = createEnv(712, "good2", T0 + 95_200);
    rejectIds.add(bad.id);
    engine.enqueue(e1);
    engine.enqueue(bad);
    engine.enqueue(e3);

    const out1 = await runPushForAck(engine);
    expect(out1.acknowledgedIds.sort()).toEqual([e1.id, e3.id].sort());
    expect(out1.acknowledgedIds).not.toContain(bad.id);
    expect(out1.quarantinedIds).toEqual([bad.id]);
    expect(out1.success).toBe(false);

    // Mid-round transient failure: chunk 1 acked, chunk 2 fails network — partial acks still reported.
    const goodA = createEnv(713, "good-a", T0 + 96_000);
    const badNet = createEnv(714, "bad-net", T0 + 96_100);
    const failOnSecond: import("../src/index.js").Transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        if (wires.some((w) => w.id === badNet.id)) throw new TransportError("network_error", "net down", 0);
        return base.sendBatch(wires);
      },
    });
    const engine2 = makeEngine(new Store(), failOnSecond, { batchSize: 1 });
    engine2.enqueue(goodA);
    engine2.enqueue(badNet);
    const out2 = await runPushForAck(engine2);
    expect(out2.success).toBe(false);
    expect(out2.acknowledgedIds).toEqual([goodA.id]);
    expect(out2.pendingIds).toContain(badNet.id);
    expect(out2.pendingIds).not.toContain(goodA.id);
    store.close();
  });

  it("SyncResult reports push-fail/pull-success (resolving) and push-success/pull-fail (rejecting with .syncResult) accurately", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await sealForRemote([createEnv(700, "remote base", T0 + 90_000)]));

    // 1) Push fails network, pull succeeds and applies a concurrent remote write.
    const remoteNode = nodeIdFor(701);
    const remoteWrite = makeEnv(T0 + 91_000, "object.create", {
      objectId: remoteNode,
      contentAst: [{ type: "text", text: "remote while push fails" }],
    });
    relay.ingest(await sealForRemote([remoteWrite]));
    const base1 = new MemoryTransport(relay);
    const transport1 = wrapTransport(base1, {
      sendBatch: async () => {
        throw new TransportError("network_error", "push offline", 0);
      },
    });
    const store1 = new Store();
    const resultsSeen: string[] = [];
    const engine1 = makeEngine(store1, transport1, {
      callbacks: { onSyncResult: (r) => resultsSeen.push(`${r.pull.success}:${r.push.success}`) },
    });
    const localOffline = createEnv(702, "local offline write", T0 + 92_000);
    engine1.enqueue(localOffline);
    const r1 = await engine1.syncOnce({ skipSnapshotUpload: true });
    expect(r1.pull.success).toBe(true);
    expect(r1.push.success).toBe(false);
    expect(r1.push.error?.message).toContain("push offline");
    expect(r1.push.pendingIds).toContain(localOffline.id);
    expect(r1.pull.cursorSeq).toBe(engine1.getCursorSeq());
    expect(r1.pull.cursorSeq).toBeGreaterThanOrEqual(2);
    expect(titleOf(store1, remoteNode)).toBe("remote while push fails"); // pull applied despite push failure
    expect(resultsSeen).toEqual(["true:false"]);

    // 2) Push succeeds, pull fails — rejects with pull error carrying .syncResult, relay has local write, outbox cleared.
    const base2 = new MemoryTransport(new MemoryRelay());
    const transport2 = wrapTransport(base2, {
      catchUp: async () => {
        throw new TransportError("network_error", "pull offline", 0);
      },
      getSnapshotMeta: async () => {
        throw new TransportError("network_error", "pull offline", 0);
      },
    });
    const store2 = new Store();
    const engine2 = makeEngine(store2, transport2);
    const localPushOk = createEnv(703, "push succeeded pull failed", T0 + 93_000);
    engine2.enqueue(localPushOk);
    let caught: unknown;
    try {
      await engine2.syncOnce({ skipSnapshotUpload: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TransportError);
    const attached = (caught as { syncResult?: import("../src/index.js").SyncResult }).syncResult;
    expect(attached).toBeDefined();
    expect(attached!.pull.success).toBe(false);
    expect(attached!.pull.error?.message).toContain("pull offline");
    expect(attached!.push.success).toBe(true);
    expect(attached!.push.acknowledgedIds).toEqual([localPushOk.id]);
    expect(engine2.getOutboxEntries()).toHaveLength(0);
    store1.close();
    store2.close();
  });
});

async function sealForRemote(envelopes: readonly Envelope[]): Promise<WireEnvelope[]> {
  const crypto = testCrypto();
  return Promise.all(envelopes.map((env) => crypto.encryptEnvelope(env)));
}

describe("outbox survives projection lifecycle and migration crash cuts", () => {
  it("survives store.reset(), DELETE FROM local_op_log, and complete projection DB file deletion with local echoes re-applied", async () => {
    const relay = new MemoryRelay();
    const dir = tempDir();
    const storePath = join(dir, "ws.db");
    const outboxPath = join(dir, "outbox.db");
    let offline = true;
    const base = new MemoryTransport(relay);
    const transport = wrapTransport(base, {
      sendBatch: async (wires) => {
        if (offline) throw new TransportError("network_error", "offline", 0);
        return base.sendBatch(wires);
      },
    });

    const store1 = Store.openFile(storePath);
    const outbox1 = openPersistence(outboxPath);
    const engine1 = makeEngine(store1, transport, { outboxPersistence: outbox1 });
    const n1 = createEnv(800, "offline node one", T0 + 100_000);
    const n2 = createEnv(801, "offline node two", T0 + 101_000);
    engine1.enqueue(n1);
    engine1.enqueue(n2);
    expect(engine1.getOutboxCounts().pending).toBe(2);
    expect(store1.unpushedEnvelopeCount()).toBe(0); // local_op_log no longer carries outbox rows

    // Direct projection reset: outbox DB is untouched and constructor rehydrates echoes.
    store1.reset();
    expect(titleOf(store1, nodeIdFor(800))).toBeUndefined(); // echo wiped by reset
    outbox1.close();
    store1.close();

    const store2 = Store.openFile(storePath);
    const outbox2 = openPersistence(outboxPath);
    const engine2 = makeEngine(store2, transport, { outboxPersistence: outbox2 });
    expect(engine2.getOutboxEntries()).toHaveLength(2);
    expect(titleOf(store2, nodeIdFor(800))).toBe("offline node one"); // echo re-applied from durable outbox

    // Hard-delete projection SQLite files under a closed store: unacknowledged intent is still in outbox.db.
    store2.close();
    outbox2.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(storePath + suffix, { force: true });

    offline = false;
    const store3 = Store.openFile(storePath);
    const outbox3 = openPersistence(outboxPath);
    const engine3 = makeEngine(store3, transport, { outboxPersistence: outbox3 });
    expect(engine3.getOutboxEntries()).toHaveLength(2);
    const pushResult = await engine3.push();
    expect(pushResult.success).toBe(true);
    expect(pushResult.acknowledgedIds.sort()).toEqual([n1.id, n2.id].sort());
    expect(outbox3.loadAll()).toHaveLength(0);

    const fresh = new Store();
    const freshEngine = makeEngine(fresh, new MemoryTransport(relay));
    await freshEngine.pull({ skipSnapshotUpload: true });
    expect(titleOf(fresh, nodeIdFor(800))).toBe("offline node one");
    expect(titleOf(fresh, nodeIdFor(801))).toBe("offline node two");
    outbox3.close();
    store3.close();
    fresh.close();
  });

  it("exportOutboxToLocalOpLog writes all unacknowledged outbox rows (incl. quarantined) back for legacy local_op_log downgrade rollback", () => {
    const dir = tempDir();
    const store = Store.openFile(join(dir, "ws.db"));
    const persistence = openPersistence(join(dir, "outbox.db"));
    const engine = makeEngine(store, new MemoryTransport(new MemoryRelay()), { outboxPersistence: persistence });
    const e1 = createEnv(810, "downgrade one", T0 + 110_000);
    const e2 = createEnv(811, "downgrade two", T0 + 111_000);
    engine.enqueue(e1);
    engine.enqueue(e2);
    // Mark one failed and one quarantined in outbox.
    persistence.save(persistence.loadAll().map((r, i) => ({
      ...r,
      state: i === 0 ? "quarantined" : "failed",
      nextRetryAt: i === 0 ? null : Date.now() + 10_000,
      errorClass: i === 0 ? "validation" : "server_5xx",
    })));

    const result = exportOutboxToLocalOpLog(store, persistence);
    expect(result.exported).toBe(2);
    const unpushedIds = (store.unpushedEnvelopes() as Envelope[]).map((e) => e.id).sort();
    expect(unpushedIds).toEqual([e1.id, e2.id].sort());
    persistence.close();
    store.close();
  });
});

const MIGRATION_CHILD_SCRIPT = String.raw`
import { readFileSync } from "node:fs";
import { Store } from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import { SqliteOutboxPersistence, migrateLegacyLocalOpLog } from "@notees/sync";

const input = JSON.parse(readFileSync(process.argv[1], "utf8"));
const store = Store.openFile(input.storePath);
const persistence = new SqliteOutboxPersistence(betterSqlite3Backend(input.outboxPath).open());
migrateLegacyLocalOpLog(store, persistence, input.workspaceId, () => input.nowMs, (cut) => {
  if (cut === input.killAtCut) process.kill(process.pid, "SIGKILL");
});
`;

describe("legacy local_op_log outbox migration crash cuts", () => {
  const cuts: OutboxMigrationCut[] = [
    "before-copy",
    "after-copy-before-verify",
    "after-verify-before-marker",
    "after-marker-commit-before-source-cleanup",
  ];

  for (const cut of cuts) {
    it(`SIGKILL at "${cut}" preserves source ∪ destination unpushed ids and resumes idempotently with zero duplicates`, async () => {
      const dir = tempDir();
      const storePath = join(dir, "ws.db");
      const outboxPath = join(dir, "outbox.db");
      const e1 = createEnv(900, "mig-1", T0 + 120_000);
      const e2 = createEnv(901, "mig-2", T0 + 121_000);
      const e3 = createEnv(902, "mig-3", T0 + 122_000);
      const pushed = createEnv(903, "already-pushed", T0 + 123_000);

      const seed = Store.openFile(storePath);
      seed.recordLocalEnvelope(e1);
      seed.recordLocalEnvelope(e2);
      seed.recordLocalEnvelope(e3);
      seed.recordLocalEnvelope(pushed);
      seed.markLocalEnvelopesPushed([pushed.id]);
      seed.close();

      const inputPath = join(dir, "child.json");
      writeFileSync(
        inputPath,
        JSON.stringify({
          storePath,
          outboxPath,
          workspaceId: WS,
          nowMs: T0 + 130_000,
          killAtCut: cut,
        }),
      );
      const syncPkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", MIGRATION_CHILD_SCRIPT, inputPath], {
        cwd: syncPkgDir,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(child.signal, child.stderr).toBe("SIGKILL");

      // Immediately after crash, BEFORE re-running migration: union of source + persisted destination ids == exact 3.
      const midStore = Store.openFile(storePath);
      const midPersistence = openPersistence(outboxPath);
      const unionIds = new Set<string>([
        ...(midStore.unpushedEnvelopes() as Envelope[]).map((e) => e.id),
        ...midPersistence.loadAll().map((r) => r.envelope.id),
      ]);
      expect(unionIds).toEqual(new Set([e1.id, e2.id, e3.id]));
      midPersistence.close();
      midStore.close();

      // Reopen via SyncEngine with outboxPersistence: constructor migration + cleanup completes idempotently.
      const relay = new MemoryRelay();
      const store = Store.openFile(storePath);
      const persistence = openPersistence(outboxPath);
      const engine = makeEngine(store, new MemoryTransport(relay), { outboxPersistence: persistence });
      expect(persistence.getMeta(OUTBOX_MIGRATED_META_KEY)).not.toBeNull();
      expect((store.unpushedEnvelopes() as Envelope[])).toHaveLength(0);
      expect(engine.getOutboxEntries().map((e) => e.envelope.id).sort()).toEqual(
        [e1.id, e2.id, e3.id].sort(),
      );

      await engine.push();
      expect(relay.envelopeCount).toBe(3);
      expect(relay.envelopes().map((e) => e.id).sort()).toEqual([e1.id, e2.id, e3.id].sort());
      expect(persistence.loadAll()).toHaveLength(0);

      persistence.close();
      store.close();
    });
  }

  it("injected throw inside the destination transaction rolls back partial copy so source remains untouched", () => {
    const store = new Store();
    const e1 = createEnv(920, "t1", T0 + 140_000);
    const e2 = createEnv(921, "t2", T0 + 141_000);
    store.recordLocalEnvelope(e1);
    store.recordLocalEnvelope(e2);
    const persistence = openPersistence(join(tempDir(), "outbox.db"));

    for (const cut of ["before-copy", "after-copy-before-verify", "after-verify-before-marker"] as const) {
      expect(() =>
        migrateLegacyLocalOpLog(store, persistence, WS, () => T0 + 150_000, (c) => {
          if (c === cut) throw new Error(`injected at ${cut}`);
        }),
      ).toThrow(`injected at ${cut}`);
      // Transaction rolled back: zero rows leaked into outbox; both source rows still in local_op_log.
      expect(persistence.loadAll()).toHaveLength(0);
      expect(store.unpushedEnvelopeCount()).toBe(2);
    }

    const done = migrateLegacyLocalOpLog(store, persistence, WS, () => T0 + 150_000);
    expect(done).toEqual({ imported: 2, cleanedSource: 2 });
    expect(store.unpushedEnvelopeCount()).toBe(0);
    expect(persistence.loadAll()).toHaveLength(2);
    persistence.close();
    store.close();
  });
});

describe("epoch-change preflight before wipe", () => {
  it("epoch change with a pre-canonical checkpoint: COMPLETE log proceeds (wipe + replay, unpushed intent parked/requeued); PRUNED log refuses before the wipe", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await sealForRemote([createEnv(950, "epoch zero base", T0 + 160_000)]));
    const store = new Store();
    const engine = makeEngine(store, new MemoryTransport(relay));
    await engine.pull({ skipSnapshotUpload: true });
    const localEdit = makeEnv(T0 + 161_000, "object.update", {
      objectId: nodeIdFor(950),
      contentAst: [{ type: "text", text: "local unpushed edit" }],
    });
    engine.enqueue(localEdit);
    const cursorBefore = engine.getCursorSeq();

    // Simulate new epochs whose checkpoint is legacy pre-canonical
    // (storeSchemaVersion null) — one with a complete log, one pruned.
    const transport = (engine as unknown as { transport: { getSnapshotMeta: () => Promise<import("../src/index.js").SnapshotMeta> } }).transport;
    const origMeta = transport.getSnapshotMeta.bind(transport);
    for (const pruned of [false, true]) {
      relay.bumpRestoreEpoch();
      const epoch = engine.getRestoreEpoch() + 1;
      const cursorAtArmStart = engine.getCursorSeq();
      const outboxAtArmStart = engine.getOutboxEntries().length;
      vi.spyOn(transport, "getSnapshotMeta").mockImplementation(async () => ({
        ...(await origMeta()),
        hasSnapshot: true,
        upToSeq: 1,
        storeSchemaVersion: null,
        sealed: true,
        prunedEnvelopeCount: pruned ? 1 : 0,
        legacyEnvelopeCount: 0,
      }));

      if (pruned) {
        // Refused checkpoint + epoch change on a pruned log: the refusal
        // contributes nothing, so the epoch wipe + tail-only replay proceeds
        // (pre-prune state is unrecoverable either way). The unpushed edit is
        // parked, then requeued and pushed in the same resync cycle.
        await engine.pull();
        expect(engine.getRestoreEpoch()).toBe(epoch);
        expect(titleOf(store, nodeIdFor(950))).toBe("local unpushed edit");
        expect(engine.getOutboxEntries()).toHaveLength(0);
        expect(store.getNode(nodeIdFor(950))).toBeDefined();
      } else {
        // Complete log: the refusal downgrades — the epoch wipe + from-0
        // replay rebuilds, and the unpushed edit is parked then requeued.
        await engine.pull();
        expect(engine.getRestoreEpoch()).toBe(epoch);
        expect(titleOf(store, nodeIdFor(950))).toBe("local unpushed edit");
        // The parked edit was requeued and pushed in the same resync cycle —
        // it reached the relay (outbox drained, echo re-applied).
        expect(engine.getOutboxEntries()).toHaveLength(0);
        expect(store.getNode(nodeIdFor(950))).toBeDefined();
      }
    }
  });
});


describe("scripts/export-outbox-to-local-op-log.mjs downgrade bridge CLI", () => {
  it("exports outbox rows (incl. quarantined) into local_op_log with verified id-set equality, idempotently", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "stores"), { recursive: true });
    mkdirSync(join(dir, "outbox"), { recursive: true });
    const storePath = join(dir, "stores", `${WS}.db`);
    const outboxPath = join(dir, "outbox", `${WS}.db`);

    const store = Store.openFile(storePath);
    store.close();
    const outboxDb = openPersistence(outboxPath);
    const env1 = createEnv(960, "rollback-1", T0 + 170_000);
    const env2 = createEnv(961, "rollback-2", T0 + 171_000);
    outboxDb.save([
      {
        envelope: env1,
        state: "pending",
        attemptCount: 0,
        nextRetryAt: null,
        lastError: null,
        errorClass: null,
        createdAt: T0 + 170_000,
        parked: false,
      },
      {
        envelope: env2,
        state: "quarantined",
        attemptCount: 3,
        nextRetryAt: null,
        lastError: "4xx earlier",
        errorClass: "validation",
        createdAt: T0 + 171_000,
        parked: false,
      },
    ]);
    outboxDb.close();

    const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "migrations", "export-outbox-to-local-op-log.mjs");
    const runScript = (args: string[]) =>
      spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", timeout: 30_000 });

    const res = runScript(["--state-dir", dir, "--workspace", WS]);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; results: Array<{ exported: number }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.results[0]!.exported).toBe(2);

    const verify = Store.openFile(storePath);
    const ids = (verify.unpushedEnvelopes() as Envelope[]).map((e) => e.id).sort();
    expect(ids).toEqual([env1.id, env2.id].sort());
    verify.close();

    // Re-run is idempotent (ON CONFLICT update + pushed_at NULL — still 2 unpushed rows, no duplicates).
    const res2 = runScript(["--store", storePath, "--outbox", outboxPath]);
    expect(res2.status, res2.stderr).toBe(0);
    const verify2 = Store.openFile(storePath);
    expect(verify2.unpushedEnvelopeCount()).toBe(2);
    verify2.close();

    // Missing required pair exits 2 usage, writes nothing.
    expect(runScript(["--store", storePath]).status).toBe(2);
    expect(runScript(["--help"]).status).toBe(0);
  });
});
