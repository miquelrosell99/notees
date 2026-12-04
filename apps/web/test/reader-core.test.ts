// @vitest-environment node
/**
 * ReaderCore tests — the read-replica worker over a real MessageChannel
 * against a real writer (WorkerCore). Covers the bootstrap export, the
 * envelope-forwarding convergence, the reset/restore control messages, the
 * multiRead delta protocol on the replica, and the read-only refusal.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import type { OpfsStore } from "../src/worker/opfs.js";
import { ReaderCore } from "../src/worker/reader-core.js";
import { READ_UNCHANGED } from "../src/core/workspace-client/read-revisions.js";
import { WorkerCore, type WorkerCoreOptions } from "../src/worker/worker-core.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const FILE = `${WS}.db`;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const cores: Array<{ close(): Promise<void> | void }> = [];

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.close();
  }
});

function createMemoryOpfs(): OpfsStore {
  const files = new Map<string, Uint8Array>();
  return {
    loadFile: async (name) => {
      const bytes = files.get(name);
      return bytes === undefined ? null : new Uint8Array(bytes);
    },
    saveFile: async (name, bytes) => {
      files.set(name, new Uint8Array(bytes));
    },
  };
}

interface Rig {
  writer: WorkerCore;
  reader: ReaderCore;
  channel: MessageChannel;
  ready: () => boolean;
}

async function createRig(): Promise<Rig> {
  const channel = new MessageChannel();
  let ready = false;
  const writer = await WorkerCore.create({
    SQL: sqlModule,
    opfs: createMemoryOpfs(),
    fileName: FILE,
    workspaceId: WS,
    transport: new MemoryTransport(new MemoryRelay()),
    readerPort: channel.port1,
  } as WorkerCoreOptions);
  cores.push(writer);
  const reader = await ReaderCore.create({
    SQL: sqlModule,
    port: channel.port2,
    onReady: () => {
      ready = true;
    },
  });
  cores.push(reader);
  return { writer, reader, channel, ready: () => ready };
}

describe("ReaderCore", () => {
  it("bootstraps from the writer's export and serves reads over multiRead (with the delta protocol)", async () => {
    const rig = await createRig();
    const pageId = await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });

    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    const hits = (await rig.reader.invoke("search", ["Alpha", null])) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).toContain(pageId);

    // The replica runs the same multiRead delta protocol: a second serve of
    // an unchanged key answers READ_UNCHANGED.
    const key = JSON.stringify(["search", ["Alpha", null]]);
    const first = (await rig.reader.invoke("multiRead", [[key]])) as unknown[];
    expect((first[0] as Array<{ id: string }>).map((h) => h.id)).toContain(pageId);
    const second = (await rig.reader.invoke("multiRead", [[key]])) as unknown[];
    expect(second[0]).toBe(READ_UNCHANGED);
  });

  it("converges on forwarded envelopes without a re-bootstrap", async () => {
    const rig = await createRig();
    await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    // Applied on the writer AFTER the bootstrap export — the replication
    // wrapper forwards it over the channel.
    const betaId = await rig.writer.createObject({ isEmbedded: false, name: "Beta" });
    await vi.waitFor(async () => {
      const hits = (await rig.reader.invoke("search", ["Beta", null])) as Array<{ id: string }>;
      expect(hits.map((h) => h.id)).toContain(betaId);
    });
  });

  it("follows reset and restore control messages", async () => {
    const rig = await createRig();
    await rig.writer.createObject({ isEmbedded: false, name: "Alpha" });
    await rig.writer.exportForReader();
    await vi.waitFor(() => expect(rig.ready()).toBe(true));

    // A reset (the epoch-wipe shape) empties the replica; the replayed
    // envelopes that follow re-converge it.
    const image = rig.writer.exportBytes();
    rig.channel.port1.postMessage({ type: "reset" });
    await vi.waitFor(async () => {
      expect(((await rig.reader.invoke("search", ["Alpha", null])) as unknown[]).length).toBe(0);
    });
    rig.channel.port1.postMessage({ type: "restore", bytes: image });
    await vi.waitFor(async () => {
      const hits = (await rig.reader.invoke("search", ["Alpha", null])) as unknown[];
      expect(hits.length).toBe(1);
    });
  });

  it("refuses write methods — the replica is a read surface, never a write path", async () => {
    const rig = await createRig();
    await expect(rig.reader.invoke("createObject", [{ isEmbedded: false, name: "Nope" }])).rejects.toThrow(
      /not served by the read replica/,
    );
  });
});
