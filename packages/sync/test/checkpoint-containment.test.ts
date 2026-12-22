import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  SqliteOutboxPersistence,
  SnapshotCheckpointError,
  SyncEngine,
  TransportError,
  inspectSnapshotImageHeader,
  keyCryptoProvider,
} from "../src/index.js";

const WS = "0192c000-0000-7000-8000-000000000001";
const ACTOR = "0192c000-0000-7000-8000-000000000002";
const BASE_NODE = "0192c000-0000-7000-8000-0000000000b1";
const BASE_NODE_2 = "0192c000-0000-7000-8000-0000000000b2";
const EXTRA_NODE = "0192c000-0000-7000-8000-0000000000e1";
const LOCAL_NODE = "0192c000-0000-7000-8000-0000000000f1";
const T0 = 1_735_000_000_000;

const TEST_KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x37));
const testCrypto = () => keyCryptoProvider(TEST_KEY);

let counter = 0;
function makeEnv(physicalOffset: number, opType: string, payload: Record<string, unknown>, deviceId = "dev-a"): Envelope {
  counter += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId,
    client: "cli",
    hlc: { physical: T0 + physicalOffset, logical: counter % 1000 },
    opType,
    payload,
    timestamp: new Date(T0 + physicalOffset).toISOString(),
  });
}

function createNodeEnv(id: string, title: string, physicalOffset: number, deviceId = "dev-a"): Envelope {
  return makeEnv(physicalOffset, "object.create", {
    objectId: id,
    contentAst: [{ type: "text", text: title }],
    isEmbedded: false,
    classIds: [],
  }, deviceId);
}

function updateTitleEnv(id: string, title: string, physicalOffset: number, deviceId = "dev-a"): Envelope {
  return makeEnv(physicalOffset, "object.update", {
    objectId: id,
    contentAst: [{ type: "text", text: title }],
  }, deviceId);
}

function titleOf(store: Store, id: string): string {
  const row = store.getNode(id);
  expect(row).toBeDefined();
  return (JSON.parse(row!.content ?? "[]") as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
}

async function seal(envelopes: readonly Envelope[]): Promise<WireEnvelope[]> {
  const crypto = testCrypto();
  return Promise.all(envelopes.map((env) => crypto.encryptEnvelope(env)));
}

function baseLogEnvs(): Envelope[] {
  return [
    createNodeEnv(BASE_NODE, "Base title", 10, "dev-base"),
    createNodeEnv(BASE_NODE_2, "Second base", 20, "dev-base"),
  ];
}

function makeEngine(
  store: Store,
  transport: MemoryTransport,
  options: Partial<ConstructorParameters<typeof SyncEngine>[3]> = {},
): SyncEngine {
  return new SyncEngine(store, transport, new Clock(`clk-${++counter}`), {
    crypto: testCrypto(),
    workspaceId: WS,
    ...options,
  });
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "notees-s0-containment-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SYNC_PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function openOutboxDb(path: string): SqliteOutboxPersistence {
  return new SqliteOutboxPersistence(betterSqlite3Backend(path).open());
}

const CHILD_SCRIPT = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import { Store } from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import { SyncEngine, SqliteOutboxPersistence, MemoryRelay, MemoryTransport, keyCryptoProvider } from "@notees/sync";
import { Clock, importWorkspaceKey, b64uDecode } from "@notees/protocol";

const input = JSON.parse(readFileSync(process.argv[1], "utf8"));
const key = await importWorkspaceKey(b64uDecode(input.keyB64));
const crypto = keyCryptoProvider(key);

if (input.mode === "ack-window") {
  const store = Store.openFile(input.dbPath);
  const outboxPersistence = new SqliteOutboxPersistence(betterSqlite3Backend(input.outboxPath).open());
  const relay = new MemoryRelay();
  const transport = new MemoryTransport(relay, {
    hooks: {
      beforeSendBatch: (wire) => {
        writeFileSync(input.serverWirePath, JSON.stringify(wire));
        process.kill(process.pid, "SIGKILL");
      },
    },
  });
  const engine = new SyncEngine(store, transport, new Clock("child-ack"), {
    crypto,
    workspaceId: input.workspaceId,
    outboxPersistence,
  });
  await engine.push();
  process.exit(98);
}

if (input.mode === "rebuild-crash") {
  const relay = new MemoryRelay();
  relay.ingest(input.baseWire);
  const transport = new MemoryTransport(relay, {
    hooks: {
      beforeSendBatch: () => {
        writeFileSync(input.markerPath, "killed-in-post-rebuild-push");
        process.kill(process.pid, "SIGKILL");
      },
    },
  });
  const store = Store.openFile(input.dbPath);
  const outboxPersistence = new SqliteOutboxPersistence(betterSqlite3Backend(input.outboxPath).open());
  const engine = new SyncEngine(store, transport, new Clock("child-rebuild"), {
    crypto,
    workspaceId: input.workspaceId,
    outboxPersistence,
  });
  await engine.pull();
  engine.enqueue(input.localEnvelope);
  await engine.rebuildFromServer();
  process.exit(97);
}
`;

function runCrashChild(input: Record<string, unknown>, dir: string): ReturnType<typeof spawnSync> {
  const inputPath = join(dir, "child-input.json");
  writeFileSync(inputPath, JSON.stringify(input));
  return spawnSync(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT, inputPath], {
    cwd: SYNC_PKG_DIR,
    timeout: 60_000,
    encoding: "utf8",
  });
}

describe("checkpoint upload purity gate", () => {
  it("pull-only upload never publishes a store carrying unacknowledged local intent; resumes after acks converge", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const uploadSpy = vi.spyOn(transport, "uploadSnapshot");
    const store = new Store();
    const engine = makeEngine(store, transport);

    engine.enqueue(createNodeEnv(LOCAL_NODE, "local-only page", 100, "dev-local"));
    expect(engine.getOutboxCounts().pending).toBe(1);
    expect(store.unpushedEnvelopeCount()).toBe(0); // outbox lives outside the projection local_op_log

    await engine.pull();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(relay.getSnapshotMeta().hasSnapshot).toBe(false);

    await engine.push();
    expect(engine.getOutboxCounts().pending).toBe(0);
    expect(store.unpushedEnvelopeCount()).toBe(0);
    const rawRows = store.database.prepare("SELECT COUNT(*) AS n FROM local_op_log").get() as { n: number };
    expect(rawRows.n).toBe(0);

    await engine.pull();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const opened = await testCrypto().decryptSnapshot(relay.getSnapshotData());
    const imageStore = new Store();
    imageStore.restoreCanonical(opened);
    const imageLocalRows = imageStore.database.prepare("SELECT COUNT(*) AS n FROM local_op_log").get() as { n: number };
    expect(imageLocalRows.n).toBe(0);
    imageStore.close();
    store.close();
  });

  it("also blocks upload for on-disk unpushed rows absent from the in-memory outbox and for failed outbox entries", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));

    const storeA = new Store();
    const transportA = new MemoryTransport(relay);
    const uploadSpyA = vi.spyOn(transportA, "uploadSnapshot");
    const orphanDiskRow = createNodeEnv(EXTRA_NODE, "disk-only unpushed", 500, "dev-disk");
    storeA.recordLocalEnvelope(orphanDiskRow);
    const engineA = makeEngine(storeA, transportA);
    await engineA.pull();
    expect(uploadSpyA).not.toHaveBeenCalled();

    const storeB = new Store();
    const failingTransport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: () => {
          throw new TransportError("network_error", "offline for test", 0);
        },
      },
    });
    const uploadSpyB = vi.spyOn(failingTransport, "uploadSnapshot");
    const engineB = makeEngine(storeB, failingTransport);
    engineB.enqueue(createNodeEnv(LOCAL_NODE, "queued offline write", 600, "dev-offline"));
    await expect(engineB.push()).rejects.toThrow();
    await engineB.pull();
    expect(uploadSpyB).not.toHaveBeenCalled();
    expect(engineB.getOutboxCounts().failed).toBe(1);
    expect(storeB.unpushedEnvelopeCount()).toBe(0);
    storeA.close();
    storeB.close();
  });

  it("cross-page dependency parks and drains cleanly in one generation and publishes a pure checkpoint", async () => {
    const relay = new MemoryRelay();
    const lateUpdate = updateTitleEnv(EXTRA_NODE, "applied after create", 40, "dev-causal");
    const lateCreate = createNodeEnv(EXTRA_NODE, "initial create", 10, "dev-causal");
    // Causally inverted in seq: update lands at seq 1, its target create at seq 2.
    relay.ingest(await seal([lateUpdate, lateCreate]));

    const transport = new MemoryTransport(relay);
    const uploadSpy = vi.spyOn(transport, "uploadSnapshot");
    const store = new Store();
    const engine = makeEngine(store, transport, { catchUpLimit: 1, applySubBatchSize: 1 });

    await engine.pull();
    expect(store.pendingDependencyCount()).toBe(0);
    expect(store.quarantinedEnvelopeCount()).toBe(0);
    expect(titleOf(store, EXTRA_NODE)).toBe("applied after create");
    expect(engine.getProjectionHealth()).toBe("fresh");
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    store.close();
  });

  it("never reports fresh or uploads a checkpoint when cursor reaches head with an unresolved not_found_unresolved disposition", async () => {
    const relay = new MemoryRelay();
    const unresolvedUpdate = updateTitleEnv(EXTRA_NODE, "target never arrives", 40, "dev-causal");
    relay.ingest(await seal([unresolvedUpdate]));

    const transport = new MemoryTransport(relay);
    const uploadSpy = vi.spyOn(transport, "uploadSnapshot");
    const store = new Store();
    const engine = makeEngine(store, transport, { catchUpLimit: 1, applySubBatchSize: 1 });

    await engine.pull();
    expect(engine.getCursorSeq()).toBe(1);
    expect(store.pendingDependencyCount()).toBe(0);
    expect(store.remoteQuarantinedCount()).toBe(1);
    const rows = store.remoteDispositions();
    expect(rows[0]!.dispositionKind).toBe("not_found_unresolved");
    expect(JSON.parse(rows[0]!.envelopeJson!) as { id: string }).toMatchObject({ id: unresolvedUpdate.id });
    expect(engine.getProjectionHealth()).toBe("quarantined");
    expect(uploadSpy).not.toHaveBeenCalled();

    await engine.pull();
    expect(engine.getProjectionHealth()).toBe("quarantined");
    expect(uploadSpy).not.toHaveBeenCalled();
    store.close();
  });
});

describe("snapshot restore and rebuild outbox preservation", () => {
  it("non-canonical snapshot carrying producer local_op_log refuses untouched; canonical snapshot keeps receiver unpushed intent + local echoes", async () => {
    const relay = new MemoryRelay();
    const base = baseLogEnvs();
    relay.ingest(await seal(base));

    const producer = new Store();
    producer.applyMany(base);
    const producerUnpushed = createNodeEnv(EXTRA_NODE, "producer private draft", 30, "dev-producer");
    producer.apply(producerUnpushed);
    producer.recordLocalEnvelope(producerUnpushed);
    relay.putSnapshot(await testCrypto().encryptSnapshot(producer.snapshot()), 2, 0, 1);

    const receiver = new Store();
    receiver.applyMany(base);
    const engine = makeEngine(receiver, new MemoryTransport(relay));
    const localCreate = createNodeEnv(LOCAL_NODE, "receiver local create", 900, "dev-receiver");
    const localEdit = updateTitleEnv(BASE_NODE, "receiver local edit", 950, "dev-receiver");
    engine.enqueue(localCreate);
    engine.enqueue(localEdit);
    expect(engine.getOutboxEntries()).toHaveLength(2);
    expect(receiver.unpushedEnvelopeCount()).toBe(0);

    // A whole-DB image carrying producer local_op_log rows violates checkpoint
    // purity and is refused BEFORE any swap — never silently stripped. On a
    // COMPLETE log the refusal downgrades to a full log replay (the pull
    // succeeds without restoring anything; the producer's private draft
    // still never reaches the receiver — the log never held it).
    await engine.pull();
    expect(engine.getCursorSeq()).toBe(2);
    expect(receiver.getNode(EXTRA_NODE)).toBeUndefined();
    expect(engine.getOutboxEntries()).toHaveLength(2);

    // The producer's canonical image strips local_op_log and restores cleanly.
    relay.putSnapshot(await testCrypto().encryptSnapshot(producer.canonicalSnapshot()), 2, 0, 1);
    producer.close();
    await engine.pull();

    const unpushedIds = engine.getOutboxEntries().map((entry) => entry.envelope.id).sort();
    expect(unpushedIds).toEqual([localCreate.id, localEdit.id].sort());
    expect(unpushedIds).not.toContain(producerUnpushed.id);
    expect(titleOf(receiver, LOCAL_NODE)).toBe("receiver local create");
    expect(titleOf(receiver, BASE_NODE)).toBe("receiver local edit");
    expect(titleOf(receiver, BASE_NODE_2)).toBe("Second base");
    expect(engine.getCursorSeq()).toBe(2);
    expect(engine.getOutboxCounts().pending).toBe(2);

    await engine.push();
    expect(engine.getOutboxEntries()).toHaveLength(0);
    expect(relay.envelopes().filter((e) => e.id === localCreate.id || e.id === localEdit.id)).toHaveLength(2);
    expect(relay.envelopes().some((e) => e.id === producerUnpushed.id)).toBe(false);
    receiver.close();
  });

  it("epoch resync re-persists unpushed rows and local echoes BEFORE a failing post-resync push", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));

    let offline = false;
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: () => {
          if (offline) throw new TransportError("network_error", "push offline after epoch wipe", 0);
        },
      },
    });
    const store = new Store();
    const engine = makeEngine(store, transport);
    await engine.sync();
    expect(engine.getCursorSeq()).toBe(2);

    const localEdit = updateTitleEnv(BASE_NODE, "local overlay survives epoch wipe", 900, "dev-local");
    engine.enqueue(localEdit);

    offline = true;
    relay.bumpRestoreEpoch({ clearLog: true });
    relay.ingest(await seal([createNodeEnv(BASE_NODE, "New epoch server title", 50, "dev-server")]));

    await expect(engine.pull()).rejects.toThrow(/push offline after epoch wipe/);
    expect(engine.getRestoreEpoch()).toBe(1);
    expect(engine.getOutboxEntries()).toHaveLength(1);
    expect(engine.getOutboxEntries()[0]!.envelope.id).toBe(localEdit.id);
    // Local overlay re-applied on top of the new-epoch replayed rows, not lost.
    expect(titleOf(store, BASE_NODE)).toBe("local overlay survives epoch wipe");
    store.close();
  });

  it("enqueueUnpushed keeps a locally unapplicable backlog row durable and retry-scheduled instead of throwing", () => {
    const store = new Store();
    const engine = makeEngine(store, new MemoryTransport(new MemoryRelay()));
    const missingTarget = updateTitleEnv(EXTRA_NODE, "cannot apply yet", 500, "dev-backlog");

    expect(() => engine.enqueueUnpushed(missingTarget)).not.toThrow();
    expect(engine.getOutboxEntries()).toHaveLength(1);
    expect(store.unpushedEnvelopeCount()).toBe(0);
    expect(store.hasApplied(missingTarget.id)).toBe(false);
    expect(engine.getOutboxCounts().failed).toBe(1);
    expect(engine.getOutboxCounts().quarantined).toBe(0);

    // Re-open style rehydrate is idempotent (no duplicate outbox rows).
    engine.enqueueUnpushed(missingTarget);
    expect(engine.getOutboxEntries()).toHaveLength(1);
    store.close();
  });

  it("engine clears outbox on WS ack and tracks lastObservedHeadSeq from meta and hello", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));
    const transport = new MemoryTransport(relay);
    let handlers: Parameters<NonNullable<MemoryTransport["subscribe"]>>[0] | undefined;
    const origSubscribe = transport.subscribe.bind(transport);
    vi.spyOn(transport, "subscribe").mockImplementation((h) => {
      handlers = h;
      return origSubscribe(h);
    });

    const store = new Store();
    const engine = makeEngine(store, transport);
    await engine.pull();
    expect(engine.getLastObservedHeadSeq()).toBe(2);

    const env = createNodeEnv(LOCAL_NODE, "ws acked local", 700, "dev-ws");
    engine.enqueue(env);
    expect(engine.getOutboxEntries()).toHaveLength(1);

    const stop = engine.startRealtime();
    expect(handlers).toBeDefined();
    handlers!.onAck?.([env.id]);
    expect(engine.getOutboxEntries()).toHaveLength(0);
    expect(store.database.prepare("SELECT COUNT(*) AS n FROM local_op_log").get()).toEqual({ n: 0 });

    handlers!.onHello?.({ latestSeq: engine.getCursorSeq(), restoreEpoch: engine.getRestoreEpoch() });
    expect(engine.getLastObservedHeadSeq()).toBeGreaterThanOrEqual(engine.getCursorSeq());
    stop();
    store.close();
  });
});

describe("snapshot image header preflight and epoch wipe guards", () => {
  it("refused snapshot (user_version=0) on a COMPLETE log falls back to the contiguous log replay automatically (no restore, no throw); the partial checkpoint content stays excluded", async () => {
    const relay = new MemoryRelay();
    const base = baseLogEnvs();
    relay.ingest(await seal(base));

    const partial = new Store();
    partial.applyMany(base);
    partial.apply(createNodeEnv(EXTRA_NODE, "only in partial snapshot", 99));
    partial.database.pragma("user_version = 0");
    const bytes = partial.snapshot();
    expect(inspectSnapshotImageHeader(bytes)).toMatchObject({ ok: false, code: "checkpoint_unsupported_schema" });
    relay.putSnapshot(await testCrypto().encryptSnapshot(bytes), 2, 0);
    partial.close();

    const sentinel = createNodeEnv(LOCAL_NODE, "pre-existing local row", 5, "dev-local");
    const store = new Store();
    store.apply(sentinel);
    const engine = makeEngine(store, new MemoryTransport(relay));

    // No throw: the log is complete, so the refusal downgrades to a replay.
    await engine.pull();
    expect(engine.getCursorSeq()).toBe(2);
    // The log's content converges; the checkpoint-only EXTRA_NODE (never in
    // the log) stays absent; the local pre-existing row survives the replay.
    expect(titleOf(store, BASE_NODE)).toBe("Base title");
    expect(titleOf(store, BASE_NODE_2)).toBe("Second base");
    expect(store.getNode(EXTRA_NODE)).toBeUndefined();
    expect(titleOf(store, LOCAL_NODE)).toBe("pre-existing local row");
    store.close();
  });

  it("pruned log + refused checkpoint: falls back to the TAIL-ONLY log replay (pre-prune state unrecoverable — the only checkpoint covering it was refused)", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));
    relay.pruneUpToSeq(1);

    const partial = new Store();
    partial.applyMany(baseLogEnvs());
    partial.database.pragma("user_version = 0");
    relay.putSnapshot(await testCrypto().encryptSnapshot(partial.snapshot()), 2, 0);
    partial.close();

    const sentinel = createNodeEnv(EXTRA_NODE, "keep local sentinel", 50, "dev-local");
    const store = new Store();
    store.apply(sentinel);
    store.recordLocalEnvelope(sentinel);
    const engine = makeEngine(store, new MemoryTransport(relay));

    // No throw: the refused checkpoint contributes nothing, so the engine
    // replays whatever the pruned log still serves (seq 2; seq 1 is gone).
    await engine.pull();
    expect(engine.getCursorSeq()).toBe(2);
    expect(titleOf(store, EXTRA_NODE)).toBe("keep local sentinel");
    expect(store.getNode(BASE_NODE)).toBeUndefined();
    expect(titleOf(store, BASE_NODE_2)).toBe("Second base");
    expect(store.unpushedEnvelopeCount()).toBe(1);
    store.close();
  });

  it("pre-canonical (missing), older (0), and newer (2) storeSchemaVersion refuse BEFORE blob download: complete logs fall back to replay, pruned logs stay fatal", async () => {
    for (const pruned of [false, true]) {
      for (const version of [null, 0, 2]) {
        const relay = new MemoryRelay();
        relay.ingest(await seal(baseLogEnvs()));
        if (pruned) relay.pruneUpToSeq(1);
        const producer = new Store();
        producer.applyMany(baseLogEnvs());
        relay.putSnapshot(
          await testCrypto().encryptSnapshot(producer.canonicalSnapshot()),
          2,
          0,
          version,
        );
        producer.close();

        const transport = new MemoryTransport(relay);
        const downloadSpy = vi.spyOn(transport, "getSnapshotData");
        const store = new Store();
        store.apply(createNodeEnv(LOCAL_NODE, "local intact", 77, "dev-local"));
        store.recordLocalEnvelope(createNodeEnv(EXTRA_NODE, "unpushed intact", 78, "dev-local"));
        const engine = makeEngine(store, transport);

        if (pruned) {
          // Refused checkpoint + pruned log: tail-only replay (seq 2 survives;
          // pruned seq 1 is unrecoverable — the only checkpoint covering it
          // was refused).
          await engine.pull();
          expect(titleOf(store, BASE_NODE_2)).toBe("Second base");
          expect(store.getNode(BASE_NODE)).toBeUndefined();
          expect(titleOf(store, LOCAL_NODE)).toBe("local intact");
        } else {
          // Complete log: the meta-stage refusal never downloads the blob;
          // the pull rebuilds from the log instead of throwing.
          await engine.pull();
          expect(titleOf(store, BASE_NODE)).toBe("Base title");
          expect(engine.getCursorSeq()).toBe(2);
        }
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(store.unpushedEnvelopeCount()).toBe(1);
        store.close();
      }
    }
  });

  it("owner incident: pruned log + pre-canonical checkpoint — a fresh device replays tail-only AND re-publishes a canonical checkpoint at head in the same pull", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));
    // The live-incident shape: the log is pruned below the only checkpoint,
    // and that checkpoint predates the canonical format.
    relay.pruneUpToSeq(1);
    relay.putSnapshot(
      await testCrypto().encryptSnapshot(new Store().snapshot()),
      2,
      0,
      null, // pre-canonical: no storeSchemaVersion
    );

    const transport = new MemoryTransport(relay);
    const uploadSpy = vi.spyOn(transport, "uploadSnapshot");
    const store = new Store();
    const engine = makeEngine(store, transport);

    // No refusal: tail-only replay (seq 1 is pruned; the refused checkpoint
    // was the only thing covering it).
    await engine.pull();
    expect(engine.getCursorSeq()).toBe(2);
    expect(store.getNode(BASE_NODE)).toBeUndefined();
    expect(titleOf(store, BASE_NODE_2)).toBe("Second base");

    // The fresh device verified the whole served window from cursor 0, so the
    // upload gate opens and the SAME pull supersedes the pre-canonical
    // checkpoint with a canonical one at head — the relay heals for every
    // future device.
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const meta = relay.getSnapshotMeta();
    expect(meta.storeSchemaVersion).toBe(1);
    expect(meta.upToSeq).toBe(2);
    expect(meta.hasSnapshot).toBe(true);
    store.close();
  });

  it("preflight rejects user_version above supported SCHEMA_VERSION explicitly", () => {
    const s = new Store();
    s.database.pragma("user_version = 999");
    const result = inspectSnapshotImageHeader(s.snapshot());
    expect(result).toMatchObject({ ok: false, code: "checkpoint_unsupported_schema" });
    s.close();
    expect(inspectSnapshotImageHeader(new Uint8Array(40).fill(0))).toMatchObject({
      ok: false,
      code: "checkpoint_invalid_image",
    });
  });

  it("epoch change on pruned log without a checkpoint refuses BEFORE wiping local store or outbox", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));
    const store = new Store();
    const engine = makeEngine(store, new MemoryTransport(relay));
    await engine.sync();
    engine.enqueue(updateTitleEnv(BASE_NODE, "unpushed before epoch", 800, "dev-local"));

    relay.pruneUpToSeq(1);
    relay.bumpRestoreEpoch();

    let caught: unknown;
    try {
      await engine.pull();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SnapshotCheckpointError);
    expect((caught as SnapshotCheckpointError).code).toBe("checkpoint_incompatible_pruned_log");
    expect(engine.getRestoreEpoch()).toBe(0);
    expect(engine.getCursorSeq()).toBe(2);
    expect(titleOf(store, BASE_NODE)).toBe("unpushed before epoch");
    expect(engine.getOutboxEntries()).toHaveLength(1);
    store.close();
  });

  it("plaintext sealed=false snapshot on epoch change refuses BEFORE wiping local store", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal(baseLogEnvs()));
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const engine = makeEngine(store, transport);
    await engine.sync();
    engine.enqueue(updateTitleEnv(BASE_NODE, "still here", 810, "dev-local"));

    const bumpedEpoch = engine.getRestoreEpoch() + 1;
    vi.spyOn(transport, "getSnapshotMeta").mockImplementation(async () => ({
      snapshotId: "plaintext-snap",
      hasSnapshot: true,
      restoreEpoch: bumpedEpoch,
      upToSeq: 99,
      keyEpoch: 0,
      sealed: false,
      prunedEnvelopeCount: 0,
      latestSeq: 99,
    }));

    await expect(engine.pull()).rejects.toThrow(/plaintext \(sealed=false\)/);
    expect(engine.getRestoreEpoch()).toBe(0);
    expect(titleOf(store, BASE_NODE)).toBe("still here");
    expect(engine.getOutboxEntries()).toHaveLength(1);
    store.close();
  });
});

describe("real SIGKILL crash injection over file-backed SQLite stores", () => {
  it("R2: crash after relay batch accept before local ack bookkeeping → separate durable outbox survives SIGKILL and dedupes", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "ws.db");
    const outboxPath = join(dir, "outbox.db");
    const serverWirePath = join(dir, "accepted-batch.json");
    const localCreate = createNodeEnv(LOCAL_NODE, "crash window write", 1200, "dev-crash");

    const initialStore = Store.openFile(dbPath);
    const initialOutbox = openOutboxDb(outboxPath);
    const initialEngine = makeEngine(initialStore, new MemoryTransport(new MemoryRelay()), {
      outboxPersistence: initialOutbox,
    });
    initialEngine.enqueue(localCreate);
    expect(initialOutbox.loadAll()).toHaveLength(1);
    expect(initialStore.unpushedEnvelopeCount()).toBe(0);
    initialOutbox.close();
    initialStore.close();

    const child = runCrashChild(
      {
        mode: "ack-window",
        dbPath,
        outboxPath,
        serverWirePath,
        workspaceId: WS,
        keyB64: b64uEncode(new Uint8Array(32).fill(0x37)),
      },
      dir,
    );
    expect(child.signal).toBe("SIGKILL");
    expect(existsSync(serverWirePath)).toBe(true);

    const serverWire = JSON.parse(readFileSync(serverWirePath, "utf8")) as WireEnvelope[];
    expect(serverWire).toHaveLength(1);
    expect(serverWire[0]!.id).toBe(localCreate.id);

    const relay = new MemoryRelay();
    relay.ingest(serverWire);
    expect(relay.envelopeCount).toBe(1);

    // Server has the envelope, client SIGKILLed mid-push: separate outbox file still holds the row
    // in persisted `in_flight` state, which reopening resets to `pending` (lease recovery).
    const reopened = Store.openFile(dbPath);
    const reopenedOutbox = openOutboxDb(outboxPath);
    const rawPersisted = reopenedOutbox.loadAll();
    expect(rawPersisted).toHaveLength(1);
    expect(rawPersisted[0]!.envelope.id).toBe(localCreate.id);
    expect(rawPersisted[0]!.state).toBe("in_flight");

    const recoveredEngine = makeEngine(reopened, new MemoryTransport(relay), {
      outboxPersistence: reopenedOutbox,
    });
    expect(recoveredEngine.getOutboxEntries()[0]?.state).toBe("pending");
    expect(titleOf(reopened, LOCAL_NODE)).toBe("crash window write");
    await recoveredEngine.sync();

    expect(relay.envelopeCount).toBe(1);
    expect(reopenedOutbox.loadAll()).toHaveLength(0);
    expect(reopened.unpushedEnvelopeCount()).toBe(0);
    expect(reopened.database.prepare("SELECT COUNT(*) AS n FROM local_op_log").get()).toEqual({ n: 0 });
    expect(recoveredEngine.getOutboxCounts()).toEqual({ pending: 0, failed: 0, quarantined: 0 });

    const freshStore = new Store();
    const freshEngine = makeEngine(freshStore, new MemoryTransport(relay));
    await freshEngine.pull();
    expect(titleOf(freshStore, LOCAL_NODE)).toBe("crash window write");
    reopenedOutbox.close();
    reopened.close();
    freshStore.close();
  });

  it("R3/crash injection: SIGKILL in rebuild post-requeue push keeps separate durable outbox and rebuilt local echo on disk", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "rebuild.db");
    const outboxPath = join(dir, "rebuild-outbox.db");
    const markerPath = join(dir, "killed-marker.txt");
    const base = baseLogEnvs();
    const baseWire = await seal(base);
    const localEdit = updateTitleEnv(BASE_NODE, "survives-rebuild-crash", 1500, "dev-crash-rebuild");

    const child = runCrashChild(
      {
        mode: "rebuild-crash",
        dbPath,
        outboxPath,
        markerPath,
        baseWire,
        localEnvelope: localEdit,
        workspaceId: WS,
        keyB64: b64uEncode(new Uint8Array(32).fill(0x37)),
      },
      dir,
    );
    expect(existsSync(markerPath)).toBe(true);
    expect(child.signal).toBe("SIGKILL");

    const reopened = Store.openFile(dbPath);
    const reopenedOutbox = openOutboxDb(outboxPath);
    const rows = reopenedOutbox.loadAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.id).toBe(localEdit.id);

    const relay = new MemoryRelay();
    relay.ingest(baseWire);
    const engine = makeEngine(reopened, new MemoryTransport(relay), {
      outboxPersistence: reopenedOutbox,
    });
    expect(titleOf(reopened, BASE_NODE)).toBe("survives-rebuild-crash");
    expect(titleOf(reopened, BASE_NODE_2)).toBe("Second base");
    await engine.sync();

    expect(engine.getOutboxEntries()).toHaveLength(0);
    expect(reopenedOutbox.loadAll()).toHaveLength(0);
    expect(relay.envelopes().filter((e) => e.id === localEdit.id)).toHaveLength(1);

    const freshStore = new Store();
    const freshEngine = makeEngine(freshStore, new MemoryTransport(relay));
    await freshEngine.pull();
    expect(titleOf(freshStore, BASE_NODE)).toBe("survives-rebuild-crash");
    expect(titleOf(freshStore, BASE_NODE_2)).toBe("Second base");
    reopenedOutbox.close();
    reopened.close();
    freshStore.close();
  });
});
