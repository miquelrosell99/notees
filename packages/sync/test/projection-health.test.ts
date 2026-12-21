import { describe, expect, it } from "vitest";

import {
  Clock,
  importWorkspaceKey,
  newEnvelope,
  type Envelope,
  type WireEnvelope,
} from "@notees/protocol";
import { Store } from "@notees/store";

import {
  MemoryRelay,
  MemoryTransport,
  SyncEngine,
  keyCryptoProvider,
} from "../src/index.js";

const WS = "0192c000-0000-7000-8000-00000000aa01";
const ACTOR = "0192c000-0000-7000-8000-00000000aa02";
const T0 = 1_735_000_000_000;

const KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x51));
const cryptoProvider = () => keyCryptoProvider(KEY);

let counter = 0;
function makeEnv(physicalOffset: number, opType: string, payload: Record<string, unknown>): Envelope {
  counter += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "dev-health",
    client: "test",
    hlc: { physical: T0 + physicalOffset, logical: counter },
    opType,
    payload,
    timestamp: new Date(T0 + physicalOffset).toISOString(),
  });
}

function createNode(id: string, text: string, offset: number): Envelope {
  return makeEnv(offset, "object.create", {
    objectId: id,
    contentAst: [{ type: "text", text }],
    isEmbedded: false,
  });
}

function updateTitle(id: string, text: string, offset: number): Envelope {
  return makeEnv(offset, "object.update", {
    objectId: id,
    contentAst: [{ type: "text", text }],
  });
}

function titleOf(store: Store, id: string): string {
  const row = store.getNode(id);
  expect(row).toBeDefined();
  return (JSON.parse(row!.content ?? "[]") as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
}

async function seal(envelopes: readonly Envelope[]): Promise<WireEnvelope[]> {
  const crypto = cryptoProvider();
  return Promise.all(envelopes.map((e) => crypto.encryptEnvelope(e)));
}

describe("SyncEngine ProjectionHealth and deterministic pull halts", () => {
  it("halts on decrypt failure at the durable page boundary with cursor unchanged, zero dispositions, and clean resume after repair", async () => {
    const relay = new MemoryRelay();
    const n1 = "0192c000-0000-7000-8000-00000000ab01";
    const n2 = "0192c000-0000-7000-8000-00000000ab02";
    const n3 = "0192c000-0000-7000-8000-00000000ab03";
    relay.ingest(await seal([createNode(n1, "one", 10), createNode(n2, "two", 20), createNode(n3, "three", 30)]));

    const transport = new MemoryTransport(relay);
    const origCatchUp = transport.catchUp.bind(transport);
    let corruptPage = true;
    transport.catchUp = async (afterSeq: number, limit?: number) => {
      const page = await origCatchUp(afterSeq, limit);
      if (corruptPage && afterSeq === 2 && page.envelopes.length > 0) {
        const target = page.envelopes[0]!;
        const inner = target.payload.$e;
        const flipped = inner.ct.startsWith("A") ? `B${inner.ct.slice(1)}` : `A${inner.ct.slice(1)}`;
        page.envelopes[0] = { ...target, payload: { $e: { ...inner, ct: flipped } } };
      }
      return page;
    };

    const store = new Store();
    const engine = new SyncEngine(store, transport, new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
      catchUpLimit: 2,
      applySubBatchSize: 1,
    });

    expect(engine.getProjectionHealth()).toBe("behind");
    await expect(engine.pull({ skipSnapshotUpload: true })).rejects.toThrow();
    expect(engine.getCursorSeq()).toBe(2);
    expect(store.remoteQuarantinedCount()).toBe(0);
    expect(store.pendingDependencyCount()).toBe(0);
    expect(engine.getProjectionHealth()).toBe("behind");

    corruptPage = false;
    await engine.pull({ skipSnapshotUpload: true });
    expect(engine.getCursorSeq()).toBe(3);
    expect(titleOf(store, n1)).toBe("one");
    expect(titleOf(store, n2)).toBe("two");
    expect(titleOf(store, n3)).toBe("three");
    expect(engine.getProjectionHealth()).toBe("fresh");
    store.close();
  });

  it("halts on unknown opType after decrypt without advancing cursor or writing dispositions", async () => {
    const relay = new MemoryRelay();
    const n1 = "0192c000-0000-7000-8000-00000000ac01";
    const n2 = "0192c000-0000-7000-8000-00000000ac02";
    const bad = { ...makeEnv(20, "object.update", { objectId: n2 }), opType: "future.unknownOp" } as Envelope;
    relay.ingest(await seal([createNode(n1, "ok", 10), bad]));

    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
      catchUpLimit: 1,
    });
    await expect(engine.pull({ skipSnapshotUpload: true })).rejects.toThrow(/unknown opType/);
    expect(engine.getCursorSeq()).toBe(1);
    expect(store.remoteQuarantinedCount()).toBe(0);
    expect(store.hasApplied(bad.id)).toBe(false);
    store.close();
  });

  it("parks WS NotFound in pending_dependency (behind), heals via WS create drain, and reports unavailable once closed", async () => {
    const relay = new MemoryRelay();
    const nodeId = "0192c000-0000-7000-8000-00000000ad01";
    const create = createNode(nodeId, "base", 10);
    const update = updateTitle(nodeId, "from update", 20);
    const [wireUpdate, wireCreate] = await seal([update, create]);

    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    await engine.pull({ skipSnapshotUpload: true });
    expect(engine.getProjectionHealth()).toBe("fresh");

    engine.onRemoteBatch([wireUpdate!], { [update.id]: 1 });
    await engine.whenRealtimeIdle();
    expect(store.pendingDependencyCount()).toBe(1);
    expect(store.hasApplied(update.id)).toBe(false);
    expect(store.getNode(nodeId)).toBeUndefined();
    expect(engine.getProjectionHealth()).toBe("behind");

    engine.onRemoteBatch([wireCreate!], { [create.id]: 2 });
    await engine.whenRealtimeIdle();
    expect(store.pendingDependencyCount()).toBe(0);
    expect(store.hasApplied(update.id)).toBe(true);
    expect(titleOf(store, nodeId)).toBe("from update");
    expect(engine.getProjectionHealth()).toBe("fresh");

    store.close();
    expect(engine.getProjectionHealth()).toBe("unavailable");
  });

  it("never jumps the WS cursor over a seq gap: triggers HTTP catch-up and applies the missing middle op", async () => {
    const relay = new MemoryRelay();
    const ids = [1, 2, 3, 4, 5, 6].map((i) => `0192c000-0000-7000-8000-00000000ae0${i}`);
    relay.ingest(await seal(ids.slice(0, 4).map((id, i) => createNode(id, `n${i + 1}`, (i + 1) * 10))));

    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    await engine.pull({ skipSnapshotUpload: true });
    expect(engine.getCursorSeq()).toBe(4);

    const [w5, w6] = await seal([createNode(ids[4]!, "n5", 50), createNode(ids[5]!, "n6", 60)]);
    relay.ingest([w5!, w6!]);
    engine.onRemoteBatch([w6!], { [w6!.id]: 6 });
    await engine.whenRealtimeIdle();

    expect(engine.getCursorSeq()).toBe(6);
    expect(titleOf(store, ids[4]!)).toBe("n5");
    expect(titleOf(store, ids[5]!)).toBe("n6");
    expect(engine.getProjectionHealth()).toBe("fresh");
    store.close();
  });

  it("does not lose a WS frame arriving while an in-flight pull captured its page before the new relay envelope landed", async () => {
    const relay = new MemoryRelay();
    const n1 = "0192c000-0000-7000-8000-00000000af01";
    const n2 = "0192c000-0000-7000-8000-00000000af02";
    const n3 = "0192c000-0000-7000-8000-00000000af03";
    relay.ingest(await seal([createNode(n1, "one", 10)]));

    const transport = new MemoryTransport(relay);
    const origCatchUp = transport.catchUp.bind(transport);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let holdPage = true;
    transport.catchUp = async (afterSeq: number, limit?: number) => {
      const captured = await origCatchUp(afterSeq, limit);
      if (holdPage && afterSeq === 1) {
        holdPage = false;
        await gate; // page snapshot held while a new envelope lands on relay + WS frame arrives
      }
      return captured;
    };

    const store = new Store();
    const engine = new SyncEngine(store, transport, new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    await engine.pull({ skipSnapshotUpload: true });
    expect(engine.getCursorSeq()).toBe(1);

    // Ingest n2 (seq 2) first — held page will include seq 2 with hasMore=false at capture time.
    relay.ingest(await seal([createNode(n2, "two", 20)]));
    const inFlightPull = engine.pull({ skipSnapshotUpload: true });
    // Wait until transport captured its page and is parked on the gate.
    while (holdPage) await new Promise((r) => setTimeout(r, 1));

    // New envelope n3 (seq 3) lands AFTER page capture; only its WS frame carries it to this client right now.
    const [w3] = await seal([createNode(n3, "three", 30)]);
    relay.ingest([w3!]);
    engine.onRemoteBatch([w3!], { [w3!.id]: 3 });

    releaseGate();
    await inFlightPull;
    await engine.whenRealtimeIdle();

    expect(titleOf(store, n2)).toBe("two");
    expect(titleOf(store, n3)).toBe("three");
    expect(engine.getCursorSeq()).toBe(3);
    expect(engine.getProjectionHealth()).toBe("fresh");
    store.close();
  });

});
