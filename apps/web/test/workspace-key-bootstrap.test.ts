// @vitest-environment node
/**
 * Workspace-key threading: a client bootstrapped with a raw
 * workspace key seals the wire — pushed envelopes carry the $e slot — and a
 * second keyed client decrypts them on pull. The key is MANDATORY (E2EE is
 * the only mode): the suite setup injects the published test key wherever a
 * spec omits one, so every client on the wire is sealed.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { envelopeKeyEpoch, isEncryptedPayload } from "@notees/protocol";
import { MemoryRelay, MemoryTransport, TransportError } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const KEY = new Uint8Array(32).fill(0x42);

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];
afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
});

async function createClient(relay: MemoryRelay, workspaceKey?: Uint8Array): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(relay),
    actorId: ACTOR,
    sqlJs: sqlModule,
    ...(workspaceKey !== undefined ? { workspaceKey } : {}),
  });
  clients.push(client);
  return client;
}

describe("workspace key into the sync engine", () => {
  it("keyed bootstrap seals the wire; a second keyed client reads plaintext", async () => {
    // Keyed writer.
    const keyedRelay = new MemoryRelay();
    const writer = await createClient(keyedRelay, KEY);
    await writer.bootstrapWorkspace(WS);
    const pageId = await writer.createObject({ name: "Sealed page" });
    await writer.push();

    const sealed = keyedRelay.envelopes();
    expect(sealed.length).toBeGreaterThan(0);
    for (const envelope of sealed) {
      expect(isEncryptedPayload(envelope.payload)).toBe(true);
    }

    // Keyed reader converges on plaintext.
    const reader = await createClient(keyedRelay, KEY);
    await reader.bootstrapWorkspace(WS);
    const row = reader.getNode(pageId);
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).toContain("Sealed page");

    // There is no keyless writer: a client without an explicit key rides
    // the suite's injected test key — the fresh relay's wire is sealed too.
    const plainRelay = new MemoryRelay();
    const plain = await createClient(plainRelay);
    await plain.bootstrapWorkspace(WS);
    await plain.createObject({ name: "Open page" });
    await plain.push();
    const open = plainRelay.envelopes();
    expect(open.length).toBeGreaterThan(0);
    for (const envelope of open) {
      expect(isEncryptedPayload(envelope.payload)).toBe(true);
    }
  });
});


describe("mixed-epoch workspace keyrings", () => {
  it("replays historical epochs and seals new writes under the current epoch", async () => {
    const relay = new MemoryRelay();
    const epoch0 = new Uint8Array(32).fill(0x51);
    const epoch1 = new Uint8Array(32).fill(0x52);
    const writer = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR,
      sqlJs: sqlModule,
      workspaceKeys: { currentEpoch: 0, keys: [{ keyEpoch: 0, key: epoch0 }] },
    });
    clients.push(writer);
    await writer.bootstrapWorkspace(WS);
    const oldPage = await writer.createObject({ name: "Epoch zero page" });
    await writer.push();

    await writer.updateWorkspaceKeys({
      currentEpoch: 1,
      keys: [{ keyEpoch: 0, key: epoch0 }, { keyEpoch: 1, key: epoch1 }],
    });
    const newPage = await writer.createObject({ name: "Epoch one page" });
    await writer.push();

    const epochs = new Set(relay.envelopes().map((envelope) => envelopeKeyEpoch(envelope)));
    expect(epochs.has(0)).toBe(true);
    expect(epochs.has(1)).toBe(true);

    const reader = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR,
      sqlJs: sqlModule,
      workspaceKeys: {
        currentEpoch: 1,
        keys: [{ keyEpoch: 0, key: epoch0 }, { keyEpoch: 1, key: epoch1 }],
      },
    });
    clients.push(reader);
    await reader.bootstrapWorkspace(WS);
    expect(reader.getNode(oldPage)).toBeDefined();
    expect(reader.getNode(newPage)).toBeDefined();
  });

  it("reseals the durable outbox under a newly installed epoch", async () => {
    const relay = new MemoryRelay();
    const epoch0 = new Uint8Array(32).fill(0x53);
    const epoch1 = new Uint8Array(32).fill(0x54);
    let online = false;
    const transport = new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          if (!online) throw new Error("offline outbox gate");
        },
      },
    });
    const writer = await WorkspaceClient.create({
      transport,
      actorId: ACTOR,
      sqlJs: sqlModule,
      workspaceKeys: { currentEpoch: 0, keys: [{ keyEpoch: 0, key: epoch0 }] },
    });
    clients.push(writer);
    await writer.bootstrapWorkspace(WS);
    await writer.createObject({ name: "Queued before rotation" });
    await expect(writer.push()).rejects.toThrow(/offline outbox gate/i);

    await writer.updateWorkspaceKeys({
      currentEpoch: 1,
      keys: [{ keyEpoch: 0, key: epoch0 }, { keyEpoch: 1, key: epoch1 }],
    });
    online = true;
    await writer.push();

    expect(relay.envelopes().length).toBeGreaterThan(0);
    expect(new Set(relay.envelopes().map((envelope) => envelopeKeyEpoch(envelope)))).toEqual(new Set([1]));
  });

  it("refreshes recipient custody once after a stale-epoch response and retries the push", async () => {
    const relay = new MemoryRelay();
    const transport = new MemoryTransport(relay);
    const sendBatch = transport.sendBatch.bind(transport);
    let stale = true;
    transport.sendBatch = async (envelopes) => {
      if (stale) {
        stale = false;
        throw new TransportError(
          "conflict",
          "sealed envelope keyEpoch 0 does not match current workspace epoch 1",
          409,
        );
      }
      return sendBatch(envelopes);
    };
    const epoch0 = new Uint8Array(32).fill(0x55);
    const epoch1 = new Uint8Array(32).fill(0x56);
    let refreshes = 0;
    const writer = await WorkspaceClient.create({
      transport,
      actorId: ACTOR,
      sqlJs: sqlModule,
      workspaceKeys: { currentEpoch: 0, keys: [{ keyEpoch: 0, key: epoch0 }] },
      refreshWorkspaceKeys: async () => {
        refreshes += 1;
        return {
          currentEpoch: 1,
          keys: [{ keyEpoch: 0, key: epoch0 }, { keyEpoch: 1, key: epoch1 }],
        };
      },
    });
    clients.push(writer);
    await writer.bootstrapWorkspace(WS);

    await writer.push();

    expect(refreshes).toBe(1);
    const pageId = await writer.createObject({ name: "Refreshed epoch page" });
    await writer.push();
    expect(relay.envelopes().every((envelope) => envelopeKeyEpoch(envelope) === 1)).toBe(true);
    const reader = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR,
      sqlJs: sqlModule,
      workspaceKeys: {
        currentEpoch: 1,
        keys: [{ keyEpoch: 0, key: epoch0 }, { keyEpoch: 1, key: epoch1 }],
      },
    });
    clients.push(reader);
    await reader.bootstrapWorkspace(WS);
    expect(reader.getNode(pageId)).toBeDefined();
  });
});
