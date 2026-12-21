import { describe, expect, it } from "vitest";

import {
  Clock,
  b64uEncode,
  importWorkspaceKey,
  newEnvelope,
  type Envelope,
  type WireEnvelope,
} from "@notees/protocol";
import { Store } from "@notees/store";

import {
  FreshnessError,
  MemoryRelay,
  MemoryTransport,
  SyncEngine,
  keyCryptoProvider,
} from "../src/index.js";

const WS = "0192c000-0000-7000-8000-00000000ba01";
const ACTOR = "0192c000-0000-7000-8000-00000000ba02";
const T0 = 1_735_000_000_000;
const KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x63));
const cryptoProvider = () => keyCryptoProvider(KEY);

let counter = 0;
function makeEnv(physicalOffset: number, opType: string, payload: Record<string, unknown>): Envelope {
  counter += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "freshness-test",
    client: "test",
    hlc: { physical: T0 + physicalOffset, logical: counter },
    affectedNodeIds: [],
    opType,
    payload,
    timestamp: new Date(T0 + physicalOffset).toISOString(),
  });
}

function titleOf(store: Store, id: string): string {
  const row = store.getNode(id);
  return (JSON.parse(row!.content ?? "[]") as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
}

describe("freshness barriers", () => {
  it("ensureFresh returns the stable head target when already fresh", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal([makeEnv(10, "object.create", {
      objectId: "0192c000-0000-7000-8000-00000000bb01",
      contentAst: [{ type: "text", text: "x" }],
      isEmbedded: false,
    })]));
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    await engine.pull({ skipSnapshotUpload: true });
    const target = await engine.ensureFresh();
    expect(target.latestSeq).toBe(1);
    expect(target.verifiedAtSeq).toBe(1);
    expect(target.restoreEpoch).toBe(0);
    store.close();
  });

  it("ensureFresh re-observes while the relay head is unstable, then converges", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal([makeEnv(10, "object.create", {
      objectId: "0192c000-0000-7000-8000-00000000bb02",
      contentAst: [{ type: "text", text: "x" }],
      isEmbedded: false,
    })]));
    const store = new Store();
    const transport = new MemoryTransport(relay);
    const origMeta = transport.getSnapshotMeta.bind(transport);
    let calls = 0;
    transport.getSnapshotMeta = async () => {
      calls += 1;
      const meta = await origMeta();
      if (calls === 1) return { ...meta, latestSeq: (meta.latestSeq ?? 0) + 5 };
      return meta;
    };
    const engine = new SyncEngine(store, transport, new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    const target = await engine.ensureFresh({ pollDelayMs: 0 });
    expect(target.latestSeq).toBe(1);
    expect(engine.getCursorSeq()).toBe(1);
    store.close();
  });

  it("ensureFresh throws a structured FreshnessError when health is quarantined", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal([
      makeEnv(10, "object.update", {
        objectId: "0192c000-0000-7000-8000-00000000bb03",
        contentAst: [{ type: "text", text: "never" }],
      }),
    ]));
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    const error = await engine.ensureFresh().then(() => null, (e) => e);
    expect(error).toBeInstanceOf(FreshnessError);
    expect(error.health).toBe("quarantined");
    expect(error.detail.remoteQuarantinedCount).toBe(1);
    expect(error.detail.latestSeq).toBe(1);
    store.close();
  });

  it("withFreshRead runs the critical section only when fresh, and honors explicit targets", async () => {
    const relay = new MemoryRelay();
    relay.ingest(await seal([makeEnv(10, "object.create", {
      objectId: "0192c000-0000-7000-8000-00000000bb04",
      contentAst: [{ type: "text", text: "ok" }],
      isEmbedded: false,
    })]));
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    await engine.pull({ skipSnapshotUpload: true });
    const target = await engine.ensureFresh();
    expect(engine.withFreshRead(() => "read", target)).toBe("read");
    expect(() => engine.withFreshRead(() => "x", { ...target, latestSeq: target.latestSeq + 10 })).toThrow(FreshnessError);

    relay.ingest(await seal([makeEnv(20, "object.update", {
      objectId: "0192c000-0000-7000-8000-00000000bb05",
      contentAst: [{ type: "text", text: "missing" }],
    })]));
    await engine.pull({ skipSnapshotUpload: true });
    expect(() => engine.withFreshRead(() => "x")).toThrow(FreshnessError);
    store.close();
  });

  it("submitAndAwaitAck pushes through to relay acknowledgement and throws with the outcome when unacked", async () => {
    const relay = new MemoryRelay();
    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    await engine.pull({ skipSnapshotUpload: true });

    const env = makeEnv(10, "object.create", {
      objectId: "0192c000-0000-7000-8000-00000000bb06",
      contentAst: [{ type: "text", text: "acked" }],
      isEmbedded: false,
    });
    const outcome = await engine.submitAndAwaitAck(env);
    expect(outcome.verified).toBe(true);
    expect(outcome.acknowledgedIds).toEqual([env.id]);
    expect(store.getNode(env.payload.objectId as string)).toBeDefined();

    const failing = new MemoryTransport(relay, {
      hooks: { beforeSendBatch: () => Promise.reject(new Error("offline")) },
    });
    const engine2 = new SyncEngine(store, failing, new Clock(ACTOR), {
      crypto: cryptoProvider(),
      workspaceId: WS,
    });
    const env2 = makeEnv(20, "object.update", {
      objectId: env.payload.objectId as string,
      contentAst: [{ type: "text", text: "unacked" }],
    });
    const error = await engine2.submitAndAwaitAck(env2).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.pushOutcome.pendingIds).toEqual([env2.id]);
    expect(engine2.getOutboxState(env2.id)?.state).not.toBe("acknowledged");
    store.close();
  });
});

async function seal(envelopes: readonly Envelope[]): Promise<WireEnvelope[]> {
  const crypto = cryptoProvider();
  return Promise.all(envelopes.map((e) => crypto.encryptEnvelope(e)));
}
void b64uEncode;
void titleOf;
