// @vitest-environment node
/**
 * End-to-end live convergence through the real main-thread proxy, writer
 * worker core, and read-replica core: an external device writes to a shared
 * sealed relay (WS ops frames accelerate the open web session) and local
 * writes resolve with every cached read fresh — without a manual pull or
 * page reload.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import type { ContentAst } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkerClient } from "../src/core/worker-client.js";
import { WorkspaceClient } from "../src/core/workspace-client/client.js";
import type { BlockTreeNode } from "../src/core/workspace-client/types.js";
import { ReaderCore } from "../src/worker/reader-core.js";
import {
  WorkerCore,
  handleMessage,
  type WorkerContext,
  type WorkerRequestMessage,
} from "../src/worker/worker-core.js";
import type { OpfsStore } from "../src/worker/opfs.js";
import { TEST_WORKSPACE_KEY_BYTES } from "./seal.js";

const WS = "0192a000-0000-7000-8000-0000000009a1";
const ACTOR_PREP = "0192a000-0000-7000-8000-0000000009b1";
const ACTOR_CLI = "0192a000-0000-7000-8000-0000000009b2";

let SQL: SqlJsStatic;

beforeAll(async () => {
  SQL = await initSqlJs();
});

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const close = cleanups.pop()!;
    await close();
  }
  vi.restoreAllMocks();
});

function memoryOpfs(): OpfsStore {
  const files = new Map<string, Uint8Array>();
  return {
    loadFile: async (name) => files.get(name) ?? null,
    saveFile: async (name, bytes) => {
      files.set(name, new Uint8Array(bytes));
    },
  };
}

interface Shell {
  worker: Worker;
  emit: (data: unknown) => void;
}

function makeShell(
  send: (message: WorkerRequestMessage, port?: MessagePort) => Promise<unknown>,
  onTerminate: () => void,
): Shell {
  const target = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: unknown) => void) | null,
    postMessage(message: WorkerRequestMessage, transfer?: Transferable[]) {
      void send(message, transfer?.[0] as MessagePort | undefined).then(
        (response) => {
          queueMicrotask(() => target.onmessage?.({ data: response } as MessageEvent));
        },
        (error: unknown) => {
          queueMicrotask(() =>
            target.onmessage?.({
              data: {
                id: message.id,
                error: error instanceof Error ? error.message : String(error),
              },
            } as MessageEvent),
          );
        },
      );
    },
    terminate() {
      onTerminate();
    },
  };
  return {
    worker: target as unknown as Worker,
    emit: (data) => {
      queueMicrotask(() => target.onmessage?.({ data } as MessageEvent));
    },
  };
}

interface Rig {
  web: WorkerClient;
  cli: WorkspaceClient;
  pageId: string;
  childId: string;
  classId: string;
  stats: { readerMultiReads: number };
}

async function makeRig(): Promise<Rig> {
  const relay = new MemoryRelay();

  const prep = await WorkspaceClient.create({
    transport: new MemoryTransport(relay),
    sqlJs: SQL,
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
    actorId: ACTOR_PREP,
    deviceId: "prep-host",
  });
  await prep.bootstrapWorkspace(WS);
  const classId = await prep.createClass("Live Project");
  const pageId = await prep.createObject({ isEmbedded: false, name: "Open page" });
  const childId = await prep.createObject({
    parentId: pageId,
    isEmbedded: true,
    contentAst: [{ type: "text", text: "Child block" }],
  });
  await prep.sync();
  prep.close();

  const cli = await WorkspaceClient.create({
    transport: new MemoryTransport(relay),
    sqlJs: SQL,
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
    actorId: ACTOR_CLI,
    deviceId: "cli-host",
  });
  cleanups.push(() => cli.close());
  await cli.bootstrapWorkspace(WS);

  let writerCore: WorkerCore | null = null;
  const writerCtx: WorkerContext = {
    core: null,
    init: async (init, port) => {
      writerCore = await WorkerCore.create({
        SQL,
        opfs: memoryOpfs(),
        fileName: `${init.workspaceId}.db`,
        workspaceId: init.workspaceId,
        transport: new MemoryTransport(relay),
        workspaceKey: TEST_WORKSPACE_KEY_BYTES,
        ...(init.deviceId !== undefined ? { deviceId: init.deviceId } : {}),
        ...(port !== undefined ? { readerPort: port } : {}),
        onNotify: (change) => writerShell.emit({ type: "changed", ...change }),
        notifyDebounceMs: 15,
      });
      writerCtx.core = writerCore;
    },
  };
  const writerShell = makeShell(
    (message, port) => handleMessage(writerCtx, message, port),
    () => {
      void writerCore?.close();
    },
  );

  let readerCore: ReaderCore | null = null;
  const stats = { readerMultiReads: 0 };
  const readerCtx: WorkerContext = {
    core: null,
    init: async (init, port) => {
      if (port === undefined) throw new Error("test reader init missing replication port");
      readerCore = await ReaderCore.create({
        SQL,
        port,
        workspaceId: init.workspaceId,
        workspaceKey: TEST_WORKSPACE_KEY_BYTES,
        transport: new MemoryTransport(relay),
        ...(init.workspaceKeyring !== undefined ? { workspaceKeyring: init.workspaceKeyring } : {}),
        ...(init.offline !== undefined ? { offline: init.offline } : {}),
        onReady: () => readerShell.emit({ type: "readerReady" }),
        onNotReady: () => readerShell.emit({ type: "readerNotReady" }),
        onFailed: (reason) => readerShell.emit({ type: "readerFailed", reason }),
        onDeferred: (reason) => readerShell.emit({ type: "readerDeferred", reason }),
        onNeedWriterBootstrap: () => readerShell.emit({ type: "needWriterBootstrap" }),
      });
      readerCtx.core = readerCore;
    },
  };
  const readerShell = makeShell(
    (message, port) => {
      if (message.method === "multiRead") stats.readerMultiReads += 1;
      return handleMessage(readerCtx, message, port);
    },
    () => {
      readerCore?.close();
    },
  );

  const web = await WorkerClient.create({
    serverUrl: "http://memory-relay",
    apiKey: "test-key",
    workspaceId: WS,
    sqlWasmUrl: "/sql-wasm.wasm",
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
    deviceId: "web-device",
    spawn: () => writerShell.worker,
    spawnReader: () => readerShell.worker,
  });
  cleanups.push(() => web.close());
  await web.startRealtime();

  await vi.waitFor(
    () => expect((web as unknown as { readerReady: boolean }).readerReady).toBe(true),
    { timeout: 5_000, interval: 20 },
  );
  web.getNode(pageId);
  web.getBlockTree(pageId, 50);
  await vi.waitFor(
    () => expect(treeIds(web.getBlockTree(pageId, 50))).toContain(childId),
    { timeout: 5_000, interval: 20 },
  );

  return { web, cli, pageId, childId, classId, stats };
}

function treeIds(tree: BlockTreeNode[]): string[] {
  const out: string[] = [];
  for (const entry of tree) {
    out.push(entry.node.id, ...treeIds(entry.children));
  }
  return out;
}

function textOf(ast: ContentAst): string {
  return ast.map((token) => (token.type === "text" ? token.text : "")).join("");
}

describe("live worker convergence (real proxy + writer + read replica + external client)", () => {
  it("replica-served listPages and listPageSummaries carry workspace pages (favorites/recents pool)", async () => {
    const rig = await makeRig();
    const before = rig.stats.readerMultiReads;
    rig.web.listPages();
    rig.web.listPageSummaries();
    await vi.waitFor(
      () => {
        expect(rig.stats.readerMultiReads).toBeGreaterThan(before);
        expect(rig.web.listPageSummaries().some((p) => p.id === rig.pageId)).toBe(true);
        expect(rig.web.listPages().some((p) => p.id === rig.pageId)).toBe(true);
      },
      { timeout: 3_000, interval: 20 },
    );
  }, 20_000);

  it("local promotion updates replica-served block tree, child pages, and node as soon as the write resolves", async () => {
    const rig = await makeRig();
    const treeReadsBefore = rig.stats.readerMultiReads;
    rig.web.getBlockTree(rig.pageId, 50);
    rig.web.getChildPages(rig.pageId);
    rig.web.getNode(rig.childId);
    await vi.waitFor(() => {
      expect(rig.stats.readerMultiReads).toBeGreaterThan(treeReadsBefore);
      expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).toContain(rig.childId);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    await rig.web.updateObject(rig.childId, { isEmbedded: false });

    expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).not.toContain(rig.childId);
    expect(rig.web.getChildPages(rig.pageId).map((n) => n.id)).toContain(rig.childId);
    expect(rig.web.getNode(rig.childId)?.isEmbedded).toBe(false);
  }, 20_000);

  it("local content update updates replica-served node and tree as soon as it resolves", async () => {
    const rig = await makeRig();
    rig.web.getBlockTree(rig.pageId, 50);
    rig.web.getNode(rig.childId);
    await vi.waitFor(() => expect(textOf(rig.web.getNode(rig.childId)?.contentAst ?? [])).toBe("Child block"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    await rig.web.updateObject(rig.childId, {
      contentAst: [{ type: "text", text: "Local structural edit" }],
    });
    expect(textOf(rig.web.getNode(rig.childId)?.contentAst ?? [])).toBe("Local structural edit");
    const afterUpdateRow = rig.web.getBlockTree(rig.pageId, 50)[0]?.node;
    expect(textOf(afterUpdateRow?.contentAst ?? [])).toBe("Local structural edit");
  }, 20_000);

  it("local RGA mergeObjectText updates replica-served node and tree as soon as it resolves", async () => {
    const rig = await makeRig();
    rig.web.getBlockTree(rig.pageId, 50);
    rig.web.getNode(rig.childId);
    await vi.waitFor(() => expect(textOf(rig.web.getNode(rig.childId)?.contentAst ?? [])).toBe("Child block"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    await rig.web.mergeObjectText(rig.childId, [{ type: "text", text: "Child block, merged" }]);
    expect(textOf(rig.web.getNode(rig.childId)?.contentAst ?? [])).toBe("Child block, merged");
    const afterMergeRow = rig.web.getBlockTree(rig.pageId, 50)[0]?.node;
    expect(textOf(afterMergeRow?.contentAst ?? [])).toBe("Child block, merged");
  }, 20_000);

  it("local class assignment refreshes replica-served class members and node classIds", async () => {
    const rig = await makeRig();
    rig.web.getClassMembers(rig.classId);
    rig.web.getNode(rig.childId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rig.web.getClassMembers(rig.classId)).toEqual([]);

    await rig.web.assignClass(rig.childId, rig.classId);

    expect(rig.web.getClassMembers(rig.classId).map((n) => n.id)).toContain(rig.childId);
    expect(rig.web.getNode(rig.childId)?.classIds).toContain(rig.classId);
  }, 20_000);

  it("local delete updates replica-served block tree and node liveness as soon as delete resolves", async () => {
    const rig = await makeRig();
    rig.web.getBlockTree(rig.pageId, 50);
    rig.web.getNode(rig.childId);
    await vi.waitFor(() => expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).toContain(rig.childId));
    await new Promise((resolve) => setTimeout(resolve, 30));

    await rig.web.deleteObject(rig.childId);

    expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).not.toContain(rig.childId);
    expect(rig.web.getNode(rig.childId)?.isActive ?? false).toBe(false);
  }, 20_000);

  it("an external CLI block create and edit appear live on the open page without manual pull", async () => {
    const rig = await makeRig();
    rig.web.getBlockTree(rig.pageId, 50);

    const addedId = await rig.cli.createObject({
      parentId: rig.pageId,
      isEmbedded: true,
      contentAst: [{ type: "text", text: "Added by CLI on another host" }],
    });
    await rig.cli.push();

    await vi.waitFor(
      () => expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).toContain(addedId),
      { timeout: 3_000, interval: 20 },
    );
    await vi.waitFor(
      () => expect(textOf(rig.web.getNode(addedId)?.contentAst ?? [])).toBe("Added by CLI on another host"),
      { timeout: 3_000, interval: 20 },
    );

    await rig.cli.updateObject(addedId, { contentAst: [{ type: "text", text: "Edited by CLI remotely" }] });
    await rig.cli.push();
    await vi.waitFor(
      () => expect(textOf(rig.web.getNode(addedId)?.contentAst ?? [])).toBe("Edited by CLI remotely"),
      { timeout: 3_000, interval: 20 },
    );
  }, 20_000);

  it("an external CLI class assignment updates node classIds and class member lists live", async () => {
    const rig = await makeRig();
    rig.web.getNode(rig.childId);
    rig.web.getClassMembers(rig.classId);
    await vi.waitFor(
      () => expect(rig.web.getNode(rig.childId)).toBeDefined(),
      { timeout: 3_000, interval: 20 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    await rig.cli.assignClass(rig.childId, rig.classId);
    await rig.cli.push();

    await vi.waitFor(
      () => expect(rig.web.getClassMembers(rig.classId).map((n) => n.id)).toContain(rig.childId),
      { timeout: 3_000, interval: 20 },
    );
    expect(rig.web.getNode(rig.childId)?.classIds).toContain(rig.classId);
  }, 20_000);

  it("an external CLI block delete disappears from the open page live", async () => {
    const rig = await makeRig();
    rig.web.getBlockTree(rig.pageId, 50);
    await vi.waitFor(() => expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).toContain(rig.childId));

    await rig.cli.deleteObject(rig.childId);
    await rig.cli.push();

    await vi.waitFor(
      () => expect(treeIds(rig.web.getBlockTree(rig.pageId, 50))).not.toContain(rig.childId),
      { timeout: 3_000, interval: 20 },
    );
  }, 20_000);
});
