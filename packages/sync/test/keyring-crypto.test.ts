import { describe, expect, it } from "vitest";

import {
  Clock,
  encryptBytes,
  encryptEnvelope,
  envelopeKeyEpoch,
  importWorkspaceKey,
  newEnvelope,
  snapshotKeyEpoch,
  type Envelope,
} from "@notees/protocol";
import { Store } from "@notees/store";

import {
  keyCryptoProvider,
  keyringCryptoProvider,
  MemoryRelay,
  MemoryTransport,
  SyncEngine,
  type WorkspaceKeyring,
} from "../src/index.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PARENT = "0192a000-0000-7000-8000-000000000010";
const CHILD = "0192a000-0000-7000-8000-000000000011";
const T0 = 1_727_200_000_000;

function envelope(id: string, objectId: string, text: string, parentId?: string): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "keyring-test",
    hlc: { physical: T0, logical: 0 },
    opType: "object.create",
    payload: {
      objectId,
      ...(parentId === undefined ? {} : { parentId }),
      contentAst: [{ type: "text", text }],
    },
    timestamp: new Date(T0).toISOString(),
  });
}

async function makeKeyring(currentEpoch = 1): Promise<WorkspaceKeyring> {
  return {
    keys: new Map([
      [0, await importWorkspaceKey(new Uint8Array(32).fill(0x20))],
      [1, await importWorkspaceKey(new Uint8Array(32).fill(0x30))],
    ]),
    currentEpoch,
  };
}

function titleOf(store: Store, id: string): string {
  const content = store.getNode(id)?.content;
  if (content === undefined) return "";
  return (JSON.parse(content) as Array<{ text?: string }>).map((token) => token.text ?? "").join("");
}

describe("epoch-aware sync crypto", () => {
  it("seals new envelopes and snapshots under the current epoch and opens legacy data under epoch 0", async () => {
    const keyring = await makeKeyring();
    const crypto = keyringCryptoProvider(keyring);
    const plain = envelope(PARENT, PARENT, "Parent");

    const sealedEnvelope = await crypto.encryptEnvelope(plain);
    expect(sealedEnvelope.keyEpoch).toBe(1);
    expect((await crypto.decryptEnvelope(sealedEnvelope)).payload).toEqual(plain.payload);

    const legacyEnvelope = await encryptEnvelope(keyring.keys.get(0)!, plain);
    expect(legacyEnvelope).not.toHaveProperty("keyEpoch");
    expect(envelopeKeyEpoch(legacyEnvelope)).toBe(0);
    expect((await crypto.decryptEnvelope(legacyEnvelope)).payload).toEqual(plain.payload);

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const legacySnapshot = await encryptBytes(keyring.keys.get(0)!, bytes);
    expect(snapshotKeyEpoch(legacySnapshot)).toBe(0);
    expect(await crypto.decryptSnapshot(legacySnapshot)).toEqual(bytes);

    const currentSnapshot = await crypto.encryptSnapshot(bytes);
    expect(snapshotKeyEpoch(currentSnapshot)).toBe(1);
    expect(await crypto.decryptSnapshot(currentSnapshot)).toEqual(bytes);
  });

  it("seals and opens asset bytes through the same provider contract", async () => {
    const keyring = await makeKeyring();
    const crypto = keyringCryptoProvider(keyring);
    const plaintext = new Uint8Array([5, 4, 3, 2, 1]);
    const sealed = await crypto.encryptAsset(plaintext);
    expect(sealed.iv).toHaveLength(12);
    expect(sealed.keyEpoch).toBe(1);
    expect(await crypto.decryptAsset(sealed.iv, sealed.blob, sealed.keyEpoch)).toEqual(plaintext);

    const legacyCrypto = keyCryptoProvider(keyring.keys.get(0)!);
    const legacy = await legacyCrypto.encryptAsset(plaintext);
    expect(await legacyCrypto.decryptAsset(legacy.iv, legacy.blob)).toEqual(plaintext);
    expect(await crypto.decryptAsset(legacy.iv, legacy.blob, 0)).toEqual(plaintext);
  });

  it("replays a mixed-epoch relay log and seals subsequent outbox pushes with the newest key", async () => {
    const keyring = await makeKeyring();
    const relay = new MemoryRelay();
    const legacy = await encryptEnvelope(keyring.keys.get(0)!, envelope(PARENT, PARENT, "Parent"));
    const current = await encryptEnvelope(keyring.keys.get(1)!, envelope(CHILD, CHILD, "Child", PARENT), 1);
    relay.ingest([legacy, current]);

    const store = new Store();
    const engine = new SyncEngine(store, new MemoryTransport(relay), new Clock("reader"), {
      workspaceId: WS,
      crypto: keyringCryptoProvider(keyring),
    });
    await engine.pull();
    expect(titleOf(store, PARENT)).toBe("Parent");
    expect(titleOf(store, CHILD)).toBe("Child");

    engine.enqueue(envelope("0192a000-0000-7000-8000-000000000012", PARENT, "Renamed"));
    await engine.push();
    expect(relay.envelopes().at(-1)?.keyEpoch).toBe(1);
  });

  it("restores a current-epoch snapshot through the same keyring used for replay", async () => {
    const keyring = await makeKeyring();
    const relay = new MemoryRelay();
    const writerStore = new Store();
    const writer = new SyncEngine(writerStore, new MemoryTransport(relay), new Clock("writer"), {
      workspaceId: WS,
      crypto: keyringCryptoProvider(keyring),
    });
    writer.enqueue(envelope(PARENT, PARENT, "Parent"));
    await writer.syncOnce();
    expect(snapshotKeyEpoch(relay.snapshotBlob()!)).toBe(1);

    const readerStore = new Store();
    const reader = new SyncEngine(readerStore, new MemoryTransport(relay), new Clock("reader"), {
      workspaceId: WS,
      crypto: keyringCryptoProvider(keyring),
    });
    await reader.pull();
    expect(titleOf(readerStore, PARENT)).toBe("Parent");
  });

  it("fails loudly for a missing epoch key, the wrong epoch key, and malformed epoch metadata", async () => {
    const keyring = await makeKeyring();
    const crypto = keyringCryptoProvider(keyring);
    const plain = envelope(PARENT, PARENT, "Parent");
    const legacy = await encryptEnvelope(keyring.keys.get(0)!, plain);

    const withoutLegacy = keyringCryptoProvider({ keys: new Map([[1, keyring.keys.get(1)!]]), currentEpoch: 1 });
    await expect(withoutLegacy.decryptEnvelope(legacy)).rejects.toThrow(/missing workspace key for epoch 0/);
    await expect(crypto.decryptEnvelope({ ...legacy, keyEpoch: -1 })).rejects.toThrow(/nonnegative/);
    await expect(crypto.decryptEnvelope({ ...legacy, keyEpoch: 2 })).rejects.toThrow(/epoch 2/);

    const wrongCurrent = keyringCryptoProvider({
      keys: new Map([[0, keyring.keys.get(1)!]]),
      currentEpoch: 0,
    });
    await expect(wrongCurrent.decryptEnvelope(legacy)).rejects.toThrow();

    const currentSnapshot = await crypto.encryptSnapshot(new Uint8Array([1, 2, 3]));
    const withoutCurrent = keyringCryptoProvider({ keys: new Map([[0, keyring.keys.get(0)!]]), currentEpoch: 0 });
    await expect(withoutCurrent.decryptSnapshot(currentSnapshot)).rejects.toThrow(/epoch 1/);
    await expect(
      crypto.decryptSnapshot(new TextEncoder().encode("notees-key-epoch:v2:1\nnot-a-snapshot")),
    ).rejects.toThrow(/unsupported/);
  });

  it("fails closed on plaintext envelopes instead of bypassing the keyring", async () => {
    const crypto = keyringCryptoProvider({ keys: new Map(), currentEpoch: 0 });
    const plain = envelope(PARENT, PARENT, "Parent");
    await expect(crypto.decryptEnvelope(plain)).rejects.toThrow(/plaintext envelopes are not accepted/);
  });
});
