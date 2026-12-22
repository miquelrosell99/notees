/**
 * WorkerClient tests — the main-thread proxy over the store worker.
 *
 * Covers the read-cache contract that hid the FTS5 search outage: cachedRead
 * seeds an empty value and converges asynchronously, and a worker-side read
 * failure must stay VISIBLE (console.error) instead of silently keeping the
 * stale value.
 */

import { describe, expect, it, vi } from "vitest";

import { isBenignSyncDiagnostic } from "@notees/sync";
import { WorkerClient } from "../src/core/worker-client.js";
import { TEST_WORKSPACE_KEY_BYTES } from "./seal.js";

/** Minimal fake Worker speaking the worker-core wire protocol. A handler
 *  returning `{ __response: { result, ack? } }` shapes the full wire
 *  response (the write-through ack path); anything else is the result. */
function fakeWorker(
  handler: (method: string, args: unknown[]) => unknown | Promise<unknown>,
): Worker {
  const listeners: Array<(event: MessageEvent) => void> = [];
  const worker = {
    postMessage(message: { id: number; method: string; args: unknown[] }) {
      const run =
        message.method === "multiRead"
          ? Promise.all(
              (message.args[0] as string[]).map((key) => {
                const [method, args] = JSON.parse(key) as [string, unknown[]];
                return Promise.resolve(handler(method, args));
              }),
            )
          : Promise.resolve(handler(message.method, message.args));
      void run
        .then(
          (outcome) => {
            if (outcome !== null && typeof outcome === "object" && "__response" in outcome) {
              const shaped = (outcome as { __response: Record<string, unknown> }).__response;
              return { id: message.id, ...shaped };
            }
            return { id: message.id, result: outcome };
          },
          (error: unknown) => ({
            id: message.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
        .then((response) => {
          for (const listener of listeners) listener({ data: response } as MessageEvent);
        });
    },
    terminate() {},
  };
  Object.defineProperty(worker, "onmessage", {
    set(listener: (event: MessageEvent) => void) {
      listeners.length = 0;
      listeners.push(listener);
    },
  });
  return worker as unknown as Worker;
}

async function makeClient(handler: (method: string, args: unknown[]) => unknown): Promise<WorkerClient> {
  return WorkerClient.create({
    serverUrl: "http://localhost:8377",
    apiKey: "test-key",
    workspaceId: "<workspace-uuid>",
    sqlWasmUrl: "/sql-wasm.wasm",
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
    spawn: () => fakeWorker(handler),
  });
}

describe("WorkerClient RPC error classification", () => {
  it("restores code/benign from worker responses so a benign refusal is not mistaken for a sync failure", async () => {
    const client = await makeClient((method) => {
      if (method === "rebuildFromServer") {
        return {
          __response: {
            error: "verified rebuild skipped: the server log is pruned",
            errorCode: "server_log_pruned",
            errorBenign: true,
          },
        };
      }
      return null;
    });
    const caught: unknown = await client.rebuildFromServer().then(
      () => null,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(Error);
    expect(isBenignSyncDiagnostic(caught)).toBe(true);

    const failing = await makeClient((method) => {
      if (method === "rebuildFromServer") {
        return { __response: { error: "relay unreachable" } };
      }
      return null;
    });
    const realFailure: unknown = await failing.rebuildFromServer().then(
      () => null,
      (error: unknown) => error,
    );
    expect(realFailure).toBeInstanceOf(Error);
    expect((realFailure as Error).message).toBe("relay unreachable");
    expect(isBenignSyncDiagnostic(realFailure)).toBe(false);
  });
});

describe("WorkerClient read cache", () => {
  it("serves reads from the seed value, then converges on the worker result", async () => {
    const client = await makeClient((method) => {
      if (method === "init") return null;
      if (method === "search") return [{ id: "page-1", isEmbedded: false, name: "Hit" }];
      return null;
    });
    try {
      // First read: cache seeded with the empty value, refresh in flight.
      expect(client.search("anything")).toEqual([]);
      await vi.waitFor(() => {
        expect(client.search("anything").map((n) => n.id)).toEqual(["page-1"]);
      });
    } finally {
      client.close();
    }
  });

  it("serves roots() through the read cache", async () => {
    const client = await makeClient((method) => {
      if (method === "init") return null;
      if (method === "roots") return [{ id: "root-1", isEmbedded: false, name: "R" }];
      return null;
    });
    try {
      expect(client.roots()).toEqual([]);
      await vi.waitFor(() => {
        expect(client.roots().map((n) => n.id)).toEqual(["root-1"]);
      });
    } finally {
      client.close();
    }
  });

  it("keeps the cached value on read failure but surfaces the error loudly", async () => {
    const client = await makeClient((method) => {
      if (method === "init") return null;
      throw new Error("no such module: fts5");
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(client.search("anything")).toEqual([]);
      await vi.waitFor(() => {
        expect(spy).toHaveBeenCalledWith(
          expect.stringContaining('read "search" failed'),
          expect.stringContaining("no such module: fts5"),
        );
      });
      // Previous (stale) value is kept until a "changed" refresh succeeds.
      expect(client.search("anything")).toEqual([]);
    } finally {
      spy.mockRestore();
      client.close();
    }
  });

  it("fetches keys seeded while a refresh drain is running (no stranded seeds)", async () => {
    const client = await makeClient((method) => {
      if (method === "init") return null;
      if (method === "listPages")
        // Slow read: stays pending while the next key is seeded below.
        return new Promise((resolve) =>
          setTimeout(() => resolve([{ id: "page-1", isEmbedded: false, name: "P" }]), 25),
        );
      if (method === "search") return [{ id: "hit-1", isEmbedded: false, name: "Hit" }];
      return null;
    });
    try {
      expect(client.listPages()).toEqual([]); // seed → drain starts, listPages pending
      // Seed a second key while the drain is awaiting the listPages response.
      expect(client.search("x")).toEqual([]);
      await vi.waitFor(() => {
        expect(client.listPages().map((n) => n.id)).toEqual(["page-1"]);
        expect(client.search("x").map((n) => n.id)).toEqual(["hit-1"]);
      });
    } finally {
      client.close();
    }
  });

  it("serves getReferences / getReferenceCount through the read cache (the References tab mirror)", async () => {
    const client = await makeClient((method) => {
      if (method === "init") return null;
      if (method === "getReferences") return [{ id: "page-9", isEmbedded: false, name: "R" }];
      if (method === "getReferenceCount") return 1;
      return null;
    });
    try {
      // Seeds: empty list / 0, converging on the worker result.
      expect(client.getReferences("page-9")).toEqual([]);
      expect(client.getReferenceCount("page-9")).toBe(0);
      await vi.waitFor(() => {
        expect(client.getReferences("page-9").map((n) => n.id)).toEqual(["page-9"]);
        expect(client.getReferenceCount("page-9")).toBe(1);
      });
    } finally {
      client.close();
    }
  });
});

describe("incremental cache invalidation", () => {
  /** Fake worker that also lets the test push `{type:"changed"}` messages in. */
  function controllableWorker(
    handler: (method: string, args: unknown[]) => unknown | Promise<unknown>,
    onRequest?: (method: string) => void,
  ): { worker: Worker; pushChanged: (payload?: Record<string, unknown>) => void } {
    const listeners: Array<(event: MessageEvent) => void> = [];
    const worker = {
      postMessage(message: { id: number; method: string; args: unknown[] }) {
        onRequest?.(message.method);
        const run =
          message.method === "multiRead"
            ? Promise.all(
                (message.args[0] as string[]).map((key) => {
                  const [method, args] = JSON.parse(key) as [string, unknown[]];
                  return Promise.resolve(handler(method, args));
                }),
              )
            : Promise.resolve(handler(message.method, message.args));
        void run
          .then(
            (result) => ({ id: message.id, result }),
            (error: unknown) => ({
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          )
          .then((response) => {
            for (const listener of listeners) listener({ data: response } as MessageEvent);
          });
      },
      terminate() {},
    };
    Object.defineProperty(worker, "onmessage", {
      set(listener: (event: MessageEvent) => void) {
        listeners.length = 0;
        listeners.push(listener);
      },
    });
    return {
      worker: worker as unknown as Worker,
      pushChanged: (payload = {}) => {
        for (const listener of listeners) {
          listener({ data: { type: "changed", ...payload } } as MessageEvent);
        }
      },
    };
  }

  async function makeControlled(
    handler: (method: string, args: unknown[]) => unknown,
  ): Promise<{ client: WorkerClient; pushChanged: (payload?: Record<string, unknown>) => void; calls: Map<string, number> }> {
    const calls = new Map<string, number>();
    const counted = (method: string, args: unknown[]) => {
      calls.set(method, (calls.get(method) ?? 0) + 1);
      return handler(method, args);
    };
    const { worker, pushChanged } = controllableWorker(counted, (method) => {
      calls.set(method, (calls.get(method) ?? 0) + 1);
    });
    const client = await WorkerClient.create({
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => worker,
    });
    return { client, pushChanged, calls };
  }

  const seedHandler = (method: string, args: unknown[]) => {
    if (method === "init") return null;
    if (method === "search") return [{ id: "hit-1", isEmbedded: false, name: "Hit" }];
    if (method === "roots") return [{ id: "root-1", isEmbedded: false, name: "R" }];
    if (method === "listPages") return [{ id: "page-1", isEmbedded: false, name: "P" }];
    if (method === "getNode") return { id: (args as string[])[0], isEmbedded: true };
    if (method === "listClasses") return [];
    return null;
  };

  it("a scoped content change refetches only scoped + content-global keys", async () => {
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.search("q");
      client.roots();
      client.listPages();
      client.getNode("n1");
      client.getNode("n2");
      client.listClasses();
      await vi.waitFor(() => {
        expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1);
      });
      calls.clear();

      // Content edit of n1 (ancestor-expanded payload from the worker).
      pushChanged({ revision: 1, affectedNodeIds: ["n1"], structural: false });
      await vi.waitFor(() => {
        expect(calls.size).toBeGreaterThan(0);
      });

      expect(calls.get("getNode")).toBe(1); // only n1 — n2 untouched
      expect(calls.has("search")).toBe(true); // content-global
      expect(calls.has("roots")).toBe(true); // titles are content
      expect(calls.has("listPages")).toBe(true); // titles are content
      expect(calls.has("listClasses")).toBe(false); // structural-global: untouched
      // Exactly ONE multiRead round-trip for the whole refresh.
      expect(calls.get("multiRead")).toBe(1);
    } finally {
      client.close();
    }
  });

  it("the reference reads are scope-classed: untouched by an unrelated edit, dirtied when the payload names them", async () => {
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.getBacklinks("P");
      client.getLinkedReferences("P");
      client.getReferences("P");
      client.getReferenceCount("P");
      client.getUnlinkedReferences("P");
      client.getUnlinkedReferenceCount("P");
      client.getBacklinks("Q");
      client.getLinkedReferences("Q");
      await vi.waitFor(() => {
        expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1);
      });
      calls.clear();

      // A content edit that touches neither P nor Q: the store's
      // edge-target inclusion puts mention/link targets in the affected
      // set — this payload names neither, so no reference key dirties.
      pushChanged({ revision: 5, affectedNodeIds: ["n1"], structural: false });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.size).toBe(0);

      // An edit whose affected set includes P (a mention of P lands P via
      // edge-target inclusion): exactly the P-parameterized keys re-run.
      pushChanged({ revision: 6, affectedNodeIds: ["n1", "P"], structural: false });
      await vi.waitFor(() => {
        expect(calls.size).toBeGreaterThan(0);
      });
      expect(calls.get("getBacklinks")).toBe(1); // the P key only — Q untouched
      expect(calls.get("getLinkedReferences")).toBe(1);
      expect(calls.get("getReferences")).toBe(1);
      expect(calls.get("getReferenceCount")).toBe(1);
      expect(calls.get("getUnlinkedReferences")).toBe(1);
      expect(calls.get("getUnlinkedReferenceCount")).toBe(1);
      // Exactly ONE multiRead round-trip for the whole refresh.
      expect(calls.get("multiRead")).toBe(1);
    } finally {
      client.close();
    }
  });

  it("a structural change refetches every cached key", async () => {
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.search("q");
      client.roots();
      client.listPages();
      client.getNode("n1");
      client.listClasses();
      await vi.waitFor(() => expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1));
      calls.clear();

      pushChanged({ revision: 2, structural: true });
      await vi.waitFor(() => expect(calls.get("multiRead")).toBe(1));
      expect(calls.get("getNode")).toBe(1); // the one cached node key
      expect(calls.has("search")).toBe(true);
      expect(calls.has("roots")).toBe(true);
      expect(calls.has("listPages")).toBe(true);
      expect(calls.has("listClasses")).toBe(true);
    } finally {
      client.close();
    }
  });

  it("a structural change carrying its affected set still refetches every cached key", async () => {
    // The payload now carries the ancestor-expanded affected set on
    // structural batches (row-level render scoping), but cache invalidation
    // stays FULL: a move's vacated side is not reconstructible post-apply,
    // so scoped key dirtying would serve stale listings.
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.search("q");
      client.roots();
      client.listPages();
      client.getNode("n1");
      client.listClasses();
      await vi.waitFor(() => expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1));
      calls.clear();

      pushChanged({ revision: 7, affectedNodeIds: ["n9", "page-1"], structural: true });
      await vi.waitFor(() => expect(calls.get("multiRead")).toBe(1));
      expect(calls.get("getNode")).toBe(1);
      expect(calls.has("search")).toBe(true);
      expect(calls.has("roots")).toBe(true);
      expect(calls.has("listPages")).toBe(true);
      expect(calls.has("listClasses")).toBe(true);
    } finally {
      client.close();
    }
  });

  it("a complete local structural scope skips unrelated node reads but refreshes listings and both move parents", async () => {
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.search("q");
      client.roots();
      client.listPages();
      client.getNode("n1");
      client.getNode("n2");
      client.getBlockTree("old-parent");
      client.getBlockTree("new-parent");
      client.getBlockTree("other-parent");
      client.listClasses();
      await vi.waitFor(() => expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1));
      calls.clear();

      pushChanged({
        revision: 8,
        affectedNodeIds: ["n1", "old-parent", "new-parent"],
        structural: true,
        scopeComplete: true,
      });
      await vi.waitFor(() => expect(calls.get("multiRead")).toBe(1));

      expect(calls.get("getNode")).toBe(1);
      expect(calls.get("getBlockTree")).toBe(2);
      expect(calls.has("search")).toBe(true);
      expect(calls.has("roots")).toBe(true);
      expect(calls.has("listPages")).toBe(true);
      expect(calls.has("listClasses")).toBe(true);
    } finally {
      client.close();
    }
  });

  it("a scope-unknown change (no payload fields) refetches everything", async () => {
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.search("q");
      client.listClasses();
      await vi.waitFor(() => expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1));
      calls.clear();

      pushChanged({ revision: 3 });
      await vi.waitFor(() => expect(calls.get("multiRead")).toBe(1));
      expect(calls.has("search")).toBe(true);
      expect(calls.has("listClasses")).toBe(true);
    } finally {
      client.close();
    }
  });

  it("an empty scoped change runs the notify cycle but refetches nothing", async () => {
    const { client, pushChanged, calls } = await makeControlled(seedHandler);
    try {
      client.search("q");
      await vi.waitFor(() => expect(calls.get("multiRead")).toBeGreaterThanOrEqual(1));
      calls.clear();

      pushChanged({ revision: 4, affectedNodeIds: [], structural: false });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.size).toBe(0);
    } finally {
      client.close();
    }
  });
});

describe("WorkerClient write-through ack", () => {
  it("applies the ack before the write resolves: awaited writes read fresh, subscribers notified synchronously", async () => {
    const treeKey = JSON.stringify(["getBlockTree", ["page-1", undefined]]);
    const freshTree = [{ node: { id: "b1", contentAst: [{ type: "text", text: "new" }] }, children: [] }];
    let multiReads = 0;
    const client = await makeClient((method) => {
      if (method === "init") return null;
      if (method === "getBlockTree") return [];
      if (method === "updateObject") {
        return {
          __response: {
            result: undefined,
            ack: {
              change: { revision: 7, affectedNodeIds: ["b1", "page-1"], structural: false },
              refreshed: [[treeKey, freshTree]],
            },
          },
        };
      }
      return null;
    });
    const counting = client as unknown as { call: (m: string, a: unknown[]) => Promise<unknown> };
    const originalCall = counting.call.bind(client);
    counting.call = (m: string, a: unknown[]) => {
      if (m === "multiRead") multiReads += 1;
      return originalCall(m, a);
    };
    try {
      // Seed the cache key so the ack has an entry to refresh, and let the
      // seed drain + its notify settle before subscribing.
      expect(client.getBlockTree("page-1")).toEqual([]);
      await vi.waitFor(() => {
        expect(multiReads).toBeGreaterThan(0);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const seen: number[] = [];
      client.subscribe((change) => seen.push(change.revision));
      const multiReadsBefore = multiReads;

      await client.updateObject("b1", { contentAst: [{ type: "text", text: "new" }] });

      // Read-your-writes: fresh SYNCHRONOUSLY after the await — no drain, no
      // multiRead round-trip, no coalescing window.
      expect(client.getBlockTree("page-1")).toEqual(freshTree);
      expect(seen).toEqual([7]);
      expect(multiReads).toBe(multiReadsBefore);
    } finally {
      client.close();
    }
  });
});

describe("WorkerClient read-replica routing", () => {
  /** A fake worker whose incoming messages the test can also push (the
   *  readerReady push rides the worker→main channel, not an RPC response). */
  function fakeWorkerWithPush(handler: (method: string, args: unknown[]) => unknown): {
    worker: Worker;
    push: (data: unknown) => void;
    calls: string[];
  } {
    const listeners: Array<(event: MessageEvent) => void> = [];
    const calls: string[] = [];
    const worker = {
      postMessage(message: { id: number; method: string; args: unknown[] }) {
        calls.push(message.method);
        const run =
          message.method === "multiRead"
            ? Promise.all(
                (message.args[0] as string[]).map((key) => {
                  const [method, args] = JSON.parse(key) as [string, unknown[]];
                  return Promise.resolve(handler(method, args));
                }),
              )
            : Promise.resolve(handler(message.method, message.args));
        void run
          .then(
            (outcome) => {
              if (outcome !== null && typeof outcome === "object" && "__response" in outcome) {
                const shaped = (outcome as { __response: { result: unknown; ack?: unknown } }).__response;
                return { id: message.id, ...shaped };
              }
              return { id: message.id, result: outcome };
            },
            (error: unknown) => ({
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          )
          .then((response) => {
            for (const listener of listeners) listener({ data: response } as MessageEvent);
          });
      },
      terminate() {},
    };
    Object.defineProperty(worker, "onmessage", {
      set(listener: (event: MessageEvent) => void) {
        listeners.length = 0;
        listeners.push(listener);
      },
    });
    return {
      worker: worker as unknown as Worker,
      push: (data) => {
        for (const listener of listeners) listener({ data } as MessageEvent);
      },
      calls,
    };
  }

  it("routes the interactive read surface to the replica once ready; writes and fresh reads stay on the writer", async () => {
    const writer = fakeWorkerWithPush((method) => {
      if (method === "search") return [{ id: "writer-hit" }];
      return null;
    });
    const reader = fakeWorkerWithPush((method) => {
      if (method === "search") return [{ id: "reader-hit" }];
      return null;
    });
    const client = await WorkerClient.create({
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => writer.worker,
      spawnReader: () => reader.worker,
    });
    try {
      // The replica booted (its init carried the relay coordinates) but has
      // not reported ready: reads ride the writer.
      await vi.waitFor(() => expect(reader.calls).toContain("init"));
      expect(client.search("a")).toEqual([]);
      await vi.waitFor(() => expect(client.search("a").map((n) => n.id)).toEqual(["writer-hit"]));

      // The replica reports converged: the interactive read surface flips.
      reader.push({ type: "readerReady" });
      expect(client.search("b")).toEqual([]);
      await vi.waitFor(() => expect(client.search("b").map((n) => n.id)).toEqual(["reader-hit"]));

      // Writes stay on the writer even with the replica ready.
      await client.createObject({ isEmbedded: false, name: "X" });
      expect(writer.calls).toContain("createObject");
      expect(reader.calls).not.toContain("createObject");
    } finally {
      client.close();
    }
  });

  it("refreshes replica-served keys when a write ack has no writer-refreshed entries", async () => {
    const oldTree = [{ node: { id: "b1", contentAst: [{ type: "text", text: "old" }] }, children: [] }];
    const newTree = [{ node: { id: "b1", contentAst: [{ type: "text", text: "new" }] }, children: [] }];
    let servedTree = oldTree;
    const writer = fakeWorkerWithPush((method) => {
      if (method === "updateObject") {
        servedTree = newTree;
        return {
          __response: {
            result: undefined,
            ack: {
              change: { revision: 8, affectedNodeIds: ["b1", "page-1"], structural: false },
              refreshed: [],
            },
          },
        };
      }
      return null;
    });
    const reader = fakeWorkerWithPush((method) => {
      if (method === "getBlockTree") return servedTree;
      return null;
    });
    const client = await WorkerClient.create({
      workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => writer.worker,
      spawnReader: () => reader.worker,
    });
    try {
      await vi.waitFor(() => expect(reader.calls).toContain("init"));
      reader.push({ type: "readerReady" });
      expect(client.getBlockTree("page-1")).toEqual([]);
      await vi.waitFor(() => expect(client.getBlockTree("page-1")).toEqual(oldTree));

      await client.updateObject("b1", { contentAst: [{ type: "text", text: "new" }] });

      await vi.waitFor(() => expect(client.getBlockTree("page-1")).toEqual(newTree));
      expect(reader.calls.filter((method) => method === "multiRead").length).toBeGreaterThanOrEqual(2);
    } finally {
      client.close();
    }
  });

  it("brokers the writer export when the replica's relay bootstrap falls through", async () => {
    const writer = fakeWorkerWithPush(() => null);
    const reader = fakeWorkerWithPush(() => null);
    const client = await WorkerClient.create({
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => writer.worker,
      spawnReader: () => reader.worker,
    });
    try {
      await vi.waitFor(() => expect(reader.calls).toContain("init"));
      // The replica's relay bootstrap fell through (offline / no snapshot /
      // relay down): it asks main to broker the writer's export.
      reader.push({ type: "needWriterBootstrap" });
      await vi.waitFor(() => expect(writer.calls).toContain("exportForReader"));
    } finally {
      client.close();
    }
  });

  it("falls back to writer-served reads when the replica fails", async () => {
    const writer = fakeWorkerWithPush((method) => {
      if (method === "search") return [{ id: "writer-hit" }];
      return null;
    });
    const reader = fakeWorkerWithPush((method) => {
      if (method === "search") return [{ id: "reader-hit" }];
      return null;
    });
    const client = await WorkerClient.create({
    workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => writer.worker,
      spawnReader: () => reader.worker,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await vi.waitFor(() => expect(reader.calls).toContain("init"));
      reader.push({ type: "readerReady" });
      expect(client.search("a")).toEqual([]);
      await vi.waitFor(() => expect(client.search("a").map((n) => n.id)).toEqual(["reader-hit"]));

      // The replica dies: routing flips back to the writer, loud.
      const readerWorker = reader.worker as unknown as { onerror: (() => void) | null };
      readerWorker.onerror?.();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("read replica unavailable"));
      expect(client.search("c")).toEqual([]);
      await vi.waitFor(() => expect(client.search("c").map((n) => n.id)).toEqual(["writer-hit"]));
    } finally {
      errorSpy.mockRestore();
      client.close();
    }
  });
});


describe("WorkerClient live convergence regressions", () => {
  type WireRequest = { id: number; method: string; args: unknown[] };
  interface ManualWorker {
    worker: Worker;
    requests: WireRequest[];
    respond: (id: number, result: unknown, ack?: unknown) => void;
    fail: (id: number, message: string) => void;
    push: (data: unknown) => void;
  }

  function manualWorker(
    onPost: (req: WireRequest, api: ManualWorker) => void,
  ): ManualWorker {
    let listener: ((event: MessageEvent) => void) | null = null;
    const api: ManualWorker = {
      worker: {
        postMessage(message: WireRequest) {
          api.requests.push(message);
          onPost(message, api);
        },
        terminate() {},
      } as unknown as Worker,
      requests: [],
      respond: (id, result, ack) => {
        queueMicrotask(() => {
          listener?.({
            data: { id, result, ...(ack !== undefined ? { ack } : {}) },
          } as MessageEvent);
        });
      },
      fail: (id, message) => {
        queueMicrotask(() => {
          listener?.({ data: { id, error: message } } as MessageEvent);
        });
      },
      push: (data) => {
        queueMicrotask(() => listener?.({ data } as MessageEvent));
      },
    };
    Object.defineProperty(api.worker, "onmessage", {
      get: () => listener,
      set: (next: (event: MessageEvent) => void) => {
        listener = next;
      },
    });
    return api;
  }

  const readArgsOf = (req: WireRequest): Array<[string, unknown[]]> =>
    (req.args[0] as string[]).map((key) => JSON.parse(key) as [string, unknown[]]);

  it("an older in-flight multiRead cannot overwrite fresh write-ack values or strand them", async () => {
    const treeKey = JSON.stringify(["getBlockTree", ["page-1", undefined]]);
    const oldTree = [{ node: { id: "b1", contentAst: [{ type: "text", text: "old" }] }, children: [] }];
    const newTree = [{ node: { id: "b1", contentAst: [{ type: "text", text: "new" }] }, children: [] }];
    let servedTree = oldTree;
    let holdNext = false;
    const held: Array<() => void> = [];

    const w = manualWorker((req, api) => {
      if (req.method === "init") return api.respond(req.id, null);
      if (req.method === "updateObject") {
        return api.respond(req.id, undefined, {
          change: { revision: 9, affectedNodeIds: ["b1", "page-1"], structural: false },
          refreshed: [[treeKey, newTree]],
        });
      }
      if (req.method === "multiRead") {
        const snapshotTree = servedTree;
        const results = readArgsOf(req).map(([method]) => (method === "getBlockTree" ? snapshotTree : []));
        if (holdNext && results.length > 0) {
          holdNext = false;
          held.push(() => api.respond(req.id, results));
        } else {
          api.respond(req.id, results);
        }
      }
    });
    const client = await WorkerClient.create({
      workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => w.worker,
    });
    try {
      client.getBlockTree("page-1");
      await vi.waitFor(() => expect(client.getBlockTree("page-1")).toEqual(oldTree));
      const observed: unknown[] = [];
      client.subscribe(() => observed.push(client.getBlockTree("page-1")));

      holdNext = true;
      w.push({ type: "changed", revision: 8, affectedNodeIds: ["page-1"], structural: false });
      await vi.waitFor(() => expect(held).toHaveLength(1));

      servedTree = newTree;
      const writeDone = client.updateObject("b1", { contentAst: [{ type: "text", text: "new" }] });
      await new Promise((resolve) => setTimeout(resolve, 10));
      held[0]!();
      await writeDone;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(client.getBlockTree("page-1")).toEqual(newTree);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.at(-1)).toEqual(newTree);
    } finally {
      client.close();
    }
  });

  it("readerNotReady routes refreshes to the writer and readerReady re-refreshes cached keys", async () => {
    let writerPages = [{ id: "p1", title: "writer-v1" }];
    let readerPages = [{ id: "p1", title: "reader-v1" }];
    const makeSide = (read: () => unknown) =>
      manualWorker((req, api) => {
        if (req.method === "init") return api.respond(req.id, null);
        if (req.method === "multiRead") {
          return api.respond(req.id, readArgsOf(req).map(([m]) => (m === "listPageSummaries" ? read() : null)));
        }
        return api.respond(req.id, null);
      });
    const writer = makeSide(() => writerPages);
    const reader = makeSide(() => readerPages);
    const client = await WorkerClient.create({
      workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => writer.worker,
      spawnReader: () => reader.worker,
    });
    try {
      await vi.waitFor(() => expect(reader.requests.some((r) => r.method === "init")).toBe(true));
      reader.push({ type: "readerReady" });
      client.listPageSummaries();
      await vi.waitFor(() => expect(client.listPageSummaries()[0]?.title).toBe("reader-v1"));

      writerPages = [{ id: "p1", title: "writer-v2" }];
      reader.push({ type: "readerNotReady" });
      const readerMultiBefore = reader.requests.filter((r) => r.method === "multiRead").length;
      writer.push({ type: "changed", revision: 2, affectedNodeIds: ["p1"], structural: false });
      await vi.waitFor(() => expect(client.listPageSummaries()[0]?.title).toBe("writer-v2"));
      expect(reader.requests.filter((r) => r.method === "multiRead").length).toBe(readerMultiBefore);

      readerPages = [{ id: "p1", title: "reader-v2" }];
      reader.push({ type: "readerReady" });
      await vi.waitFor(() => expect(client.listPageSummaries()[0]?.title).toBe("reader-v2"));
    } finally {
      client.close();
    }
  });

  it("a failing replica multiRead falls back to writer values instead of keeping stale page/list caches", async () => {
    let readerFails = false;
    let readerNode = { id: "p1", name: "Before", isActive: true };
    let writerNode = { id: "p1", name: "Before", isActive: true };
    let readerList = [{ id: "p1", title: "Before" }];
    let writerList = [{ id: "p1", title: "Before" }];

    const writer = manualWorker((req, api) => {
      if (req.method === "init") return api.respond(req.id, null);
      if (req.method === "multiRead") {
        return api.respond(
          req.id,
          readArgsOf(req).map(([m]) => (m === "getNode" ? writerNode : m === "listPageSummaries" ? writerList : null)),
        );
      }
      return api.respond(req.id, null);
    });
    const reader = manualWorker((req, api) => {
      if (req.method === "init") return api.respond(req.id, null);
      if (req.method === "multiRead") {
        if (readerFails) return api.fail(req.id, "reader-core: replica is not streaming");
        return api.respond(
          req.id,
          readArgsOf(req).map(([m]) => (m === "getNode" ? readerNode : m === "listPageSummaries" ? readerList : null)),
        );
      }
      return api.respond(req.id, null);
    });
    const client = await WorkerClient.create({
      workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => writer.worker,
      spawnReader: () => reader.worker,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await vi.waitFor(() => expect(reader.requests.some((r) => r.method === "init")).toBe(true));
      reader.push({ type: "readerReady" });
      client.getNode("p1");
      client.listPageSummaries();
      await vi.waitFor(() => expect(client.listPageSummaries()[0]?.title).toBe("Before"));

      readerFails = true;
      writerNode = { id: "p1", name: "External CLI title", isActive: true };
      writerList = [{ id: "p1", title: "External CLI title" }];
      readerNode = { id: "p1", name: "Stale replica title", isActive: true };
      readerList = [];
      writer.push({ type: "changed", revision: 3, affectedNodeIds: ["p1"], structural: false });

      await vi.waitFor(() => expect(client.getNode("p1")?.name).toBe("External CLI title"));
      expect(client.listPageSummaries()[0]?.title).toBe("External CLI title");
    } finally {
      errorSpy.mockRestore();
      client.close();
    }
  });

  it("a failed writer multiRead re-dirties its batch and retries without another changed event", async () => {
    let served = [{ id: "p1", title: "v1" }];
    let failNext = false;
    const w = manualWorker((req, api) => {
      if (req.method === "init") return api.respond(req.id, null);
      if (req.method === "multiRead") {
        if (failNext) {
          failNext = false;
          return api.fail(req.id, "transient store read failure");
        }
        return api.respond(req.id, readArgsOf(req).map(([m]) => (m === "listPageSummaries" ? served : null)));
      }
      return api.respond(req.id, null);
    });
    const client = await WorkerClient.create({
      workspaceKey: TEST_WORKSPACE_KEY_BYTES,
      serverUrl: "http://localhost:8377",
      apiKey: "test-key",
      workspaceId: "<workspace-uuid>",
      sqlWasmUrl: "/sql-wasm.wasm",
      spawn: () => w.worker,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      client.listPageSummaries();
      await vi.waitFor(() => expect(client.listPageSummaries()[0]?.title).toBe("v1"));

      served = [{ id: "p1", title: "v2" }];
      failNext = true;
      w.push({ type: "changed", revision: 2, affectedNodeIds: ["p1"], structural: false });

      await vi.waitFor(() => expect(client.listPageSummaries()[0]?.title).toBe("v2"), { timeout: 3_000 });
    } finally {
      errorSpy.mockRestore();
      client.close();
    }
  });
});
