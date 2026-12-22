// @vitest-environment node
/**
 * Worker protocol tests: drive WorkerCore through the exact `{id, method,
 * args}` → `{id, result}` | `{id, error}` message shapes the worker entry
 * (store-worker.ts) uses, via the shared handleMessage(). Init builds the
 * core in-memory (sql.js + Map-backed OpfsStore + MemoryTransport — no Worker
 * globals, no real OPFS).
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport, PrunedRebuildSkippedError } from "@notees/sync";
import { newEnvelope } from "@notees/protocol";

import type { OpfsStore } from "../src/worker/opfs.js";
import {
  WorkerCore,
  handleMessage,
  type WorkerContext,
  type WorkerCoreOptions,
  type WorkerInitMessage,
  type WorkerRequestMessage,
  type WorkerResponseMessage,
} from "../src/worker/worker-core.js";
import { READ_UNCHANGED } from "../src/core/workspace-client/read-revisions.js";
import { SEED_INBOX_ID, withoutSeedPages } from "./seeded";
import { sealTestEnvelopes, TEST_WORKSPACE_KEY_BYTES } from "./seal";

const WS = "0192a000-0000-7000-8000-000000000001";
const FILE = `${WS}.db`;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const cores: WorkerCore[] = [];

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.close();
  }
});

function createMemoryOpfs(): { opfs: OpfsStore; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const opfs: OpfsStore = {
    loadFile: async (name) => {
      const bytes = files.get(name);
      return bytes === undefined ? null : new Uint8Array(bytes);
    },
    saveFile: async (name, bytes) => {
      files.set(name, new Uint8Array(bytes));
    },
  };
  return { opfs, files };
}

/** A WorkerContext shaped like the worker entry's, but with in-memory wiring. */
function createTestContext(
  options: { serverUrl?: string; apiKey?: string; onNotify?: (change: unknown) => void; notifyDebounceMs?: number } = {},
): {
  ctx: WorkerContext;
  files: Map<string, Uint8Array>;
} {
  const { opfs, files } = createMemoryOpfs();
  const ctx: WorkerContext = {
    core: null,
    init: async (init: WorkerInitMessage) => {
      const core = await WorkerCore.create({
        SQL: sqlModule,
        opfs,
        fileName: `${init.workspaceId}.db`,
        workspaceId: init.workspaceId,
        transport: new MemoryTransport(new MemoryRelay()),
        workspaceKey: TEST_WORKSPACE_KEY_BYTES,
        // Forward the REST config like the real store-worker entry does
        // (per-user prefs calls need it in the client).
        ...(options.serverUrl !== undefined ? { serverUrl: options.serverUrl } : {}),
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
        ...(options.onNotify !== undefined
          ? { onNotify: options.onNotify as NonNullable<WorkerCoreOptions["onNotify"]> }
          : {}),
        ...(options.notifyDebounceMs !== undefined ? { notifyDebounceMs: options.notifyDebounceMs } : {}),
      });
      cores.push(core);
      ctx.core = core;
    },
  };
  return { ctx, files };
}

async function send(
  ctx: WorkerContext,
  method: string,
  args: unknown[] = [],
  id = 1,
): Promise<WorkerResponseMessage> {
  const message: WorkerRequestMessage = { id, method, args };
  return handleMessage(ctx, message);
}

describe("worker message protocol (handleMessage)", () => {
  it("requires init before any other method", async () => {
    const { ctx } = createTestContext();
    const response = await send(ctx, "listPages");
    expect(response.result).toBeUndefined();
    expect(response.error).toMatch(/init required/);
  });

  it("drives init → write → read → flush over the wire shapes", async () => {
    const { ctx, files } = createTestContext();

    const initResponse = await send(ctx, "init", [
      {
        sqlWasmUrl: "/assets/sql-wasm.wasm",
        workspaceId: WS,
        serverUrl: "https://notees.example.com",
        apiKey: "test-key",
      } satisfies WorkerInitMessage,
    ]);
    expect(initResponse).toEqual({ id: 1, result: null });

    const created = await send(ctx, "createObject", [{ isEmbedded: false, name: "Via Protocol" }], 2);
    expect(created.error).toBeUndefined();
    const pageId = created.result as string;
    expect(pageId).toBeTruthy();

    const listed = await send(ctx, "listPages", [], 3);
    expect(listed.error).toBeUndefined();
    const pages = listed.result as Array<{ id: string; contentAst: Array<{ type: string; text: string }> }>;
    expect(withoutSeedPages(pages)).toHaveLength(1);
    // Title-is-content: the create convenience became the page's text content;
    // there is no stored `name` field anymore. (pages[0] may be the seeded
    // inbox — the created page is identified by id.)
    const createdPage = pages.find((page) => page.id === pageId)!;
    expect(createdPage).toMatchObject({ id: pageId });
    expect(createdPage.contentAst).toEqual([{ type: "text", text: "Via Protocol" }]);

    const page = await send(ctx, "getPage", [pageId], 4);
    expect(page.error).toBeUndefined();
    expect(page.result).toMatchObject({ id: pageId, isClass: false, isEmbedded: false });

    const flushed = await send(ctx, "flush", [], 5);
    expect(flushed.error).toBeUndefined();
    expect(files.has(FILE)).toBe(true);

    const stats = await send(ctx, "stats", [], 6);
    expect(stats.error).toBeUndefined();
    // The seeded manifest rides in the store with the created page — the
    // pin is the flush seam: the OPFS file persists the projection (the
    // seeded node count plus the created page; exact counts are the
    // manifest's business).
    const statsResult = stats.result as { nodes: number; activeNodes: number; appliedEnvelopes: number };
    expect(statsResult.nodes).toBeGreaterThanOrEqual(2);
    expect(statsResult.activeNodes).toBeGreaterThanOrEqual(2);
    expect(statsResult.appliedEnvelopes).toBeGreaterThanOrEqual(1);
  });

  it("returns {id, error} for unknown methods", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [
      { sqlWasmUrl: "/x.wasm", workspaceId: WS, serverUrl: "https://x.example.com", apiKey: "k" },
    ]);
    const response = await send(ctx, "noSuchMethod", [], 7);
    expect(response.result).toBeUndefined();
    expect(response.error).toMatch(/unknown method/);
  });

  it("drives the external-id mapping methods over the wire shapes", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [
      { sqlWasmUrl: "/x.wasm", workspaceId: WS, serverUrl: "https://x.example.com", apiKey: "k" },
    ]);
    const created = await send(ctx, "createObject", [{ isEmbedded: false, name: "Event" }], 2);
    const nodeId = created.result as string;

    const ref = "gcal:event:abc123@google.com";
    const set = await send(ctx, "setExternalRef", [ref, nodeId], 3);
    expect(set.error).toBeUndefined();

    const resolved = await send(ctx, "resolveExternalRef", [ref], 4);
    expect(resolved.error).toBeUndefined();
    expect(resolved.result).toBe(nodeId);

    const refs = await send(ctx, "externalRefsOf", [nodeId], 5);
    expect(refs.error).toBeUndefined();
    expect(refs.result).toEqual([ref]);

    // The mapping reads are read-methods: a cache refresh may batch them.
    const batch = await send(ctx, "multiRead", [[JSON.stringify(["resolveExternalRef", [ref]])]], 6);
    expect(batch.error).toBeUndefined();
    expect(batch.result).toEqual([nodeId]);

    const removed = await send(ctx, "removeExternalRef", [ref], 7);
    expect(removed.error).toBeUndefined();
    const after = await send(ctx, "resolveExternalRef", [ref], 8);
    expect(after.result).toBeNull();
  });

  it("roots returns top-level pages only, while listPages includes main children", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [
      { sqlWasmUrl: "/x.wasm", workspaceId: WS, serverUrl: "https://x.example.com", apiKey: "k" },
    ]);
    const root = await send(ctx, "createObject", [{ isEmbedded: false, name: "Root Page" }], 2);
    const rootId = root.result as string;
    const sub = await send(
      ctx,
      "createObject",
      [{ parentId: rootId, isEmbedded: false, name: "Subpage" }],
      3,
    );
    expect(sub.error).toBeUndefined();

    const roots = await send(ctx, "roots", [], 4);
    expect(roots.error).toBeUndefined();
    // The seeded inbox is a root too — the pin is the set minus the seed.
    expect(
      (roots.result as Array<{ id: string }>).map((n) => n.id).filter((id) => id !== SEED_INBOX_ID),
    ).toEqual([rootId]);

    // listPages is the broader document-chrome read (parentless OR main
    // children) — the seam must keep the two distinct.
    const listed = await send(ctx, "listPages", [], 5);
    expect(listed.error).toBeUndefined();
    expect(
      (listed.result as Array<{ id: string }>)
        .map((n) => n.id)
        .filter((id) => id !== SEED_INBOX_ID)
        .sort(),
    ).toEqual([rootId, sub.result as string].sort());
  });

  it("getBlockTree treats a JSON-null depth (omitted optional over RPC) as the default cap", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [
      { sqlWasmUrl: "/x.wasm", workspaceId: WS, serverUrl: "https://x.example.com", apiKey: "k" },
    ]);
    const page = await send(ctx, "createObject", [{ isEmbedded: false, name: "P" }], 2);
    const pageId = page.result as string;
    const block = await send(
      ctx,
      "createObject",
      [{ parentId: pageId, contentAst: [{ type: "text", text: "child" }] }],
      3,
    );
    expect(block.error).toBeUndefined();

    // PageView calls getBlockTree(pageId) with the depth omitted; the worker
    // wire carries it as JSON null. null <= 0 is true — the tree must not be
    // empty (regression: every page rendered with zero block rows).
    const tree = await send(ctx, "getBlockTree", [pageId, null], 4);
    expect(tree.error).toBeUndefined();
    const rows = tree.result as Array<{ node: { isClass: boolean; isEmbedded: boolean } }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ node: { isClass: false, isEmbedded: true } });
  });

  it("getPrefs/patchPrefs round-trip through the worker (memory fallback, no REST config)", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [
      { sqlWasmUrl: "/x.wasm", workspaceId: WS, serverUrl: "", apiKey: "" },
    ]);
    const PAGE = "0192b000-0000-7000-8000-0000000000a1";
    const patched = await send(ctx, "patchPrefs", [{ favorites: [PAGE] }], 2);
    expect(patched.error).toBeUndefined();
    expect(patched.result).toMatchObject({ favorites: [PAGE], source: "local" });

    const prefs = await send(ctx, "getPrefs", [], 3);
    expect(prefs.error).toBeUndefined();
    expect(prefs.result).toMatchObject({ favorites: [PAGE], source: "local" });
  });

  it("worker getPrefs hits the REST config with the init credential", async () => {
    const calls: Array<{ url: string; credential: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.headers;
        // Headers.entries() lowercases names — normalize before indexing.
        const headers: Record<string, string> =
          raw instanceof Headers
            ? Object.fromEntries(raw.entries())
            : ((raw ?? {}) as Record<string, string>);
        const lower: Record<string, string> = {};
        for (const [key, value] of Object.entries(headers)) lower[key.toLowerCase()] = value;
        calls.push({
          url: String(url),
          // The prefs/actor primes ride X-API-Key; the grant-inbox prime
          // goes through the sharing API's Bearer idiom (a Headers instance)
          // — both are the init credential.
          credential: lower["x-api-key"] ?? lower["authorization"] ?? null,
        });
        return new Response(
          JSON.stringify({
            blob: JSON.stringify({
              v: 1,
              favorites: [],
              recents: [],
              cardsAlgorithm: "fsrs",
              defaultWorkspaceId: "",
              adsApiToken: "",
            }),
            updatedAt: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const { ctx } = createTestContext({ serverUrl: "https://notees.example.com", apiKey: "nt_workerkey" });
    await send(ctx, "init", [
      { sqlWasmUrl: "/x.wasm", workspaceId: WS, serverUrl: "https://notees.example.com", apiKey: "nt_workerkey" },
    ]);
    const prefs = await send(ctx, "getPrefs", [], 2);
    expect(prefs.error).toBeUndefined();
    expect(prefs.result).toMatchObject({ source: "server" });
    // The operator-key resolution (auth/me — the stub answers a prefs-shaped
    // body with no operator id, so the prefs probe runs) then the prefs GET
    // and the grant-inbox prime — all under the init credential.
    expect(calls).toEqual([
      { url: "https://notees.example.com/api/auth/me", credential: "nt_workerkey" },
      { url: "https://notees.example.com/api/me/prefs", credential: "nt_workerkey" },
      { url: "https://notees.example.com/api/grants/inbox", credential: "Bearer nt_workerkey" },
    ]);
    vi.unstubAllGlobals();
  });
});

describe("write-through ack (read-your-writes)", () => {
  const INIT = {
    sqlWasmUrl: "/x.wasm",
    workspaceId: WS,
    serverUrl: "https://x.example.com",
    apiKey: "k",
  } satisfies WorkerInitMessage;

  it("a write RPC carries the change + the refreshed served keys; the ledger then answers READ_UNCHANGED", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [INIT]);
    const page = await send(ctx, "createObject", [{ isEmbedded: false, name: "P" }], 2);
    const pageId = page.result as string;
    const block = await send(
      ctx,
      "createObject",
      [{ parentId: pageId, contentAst: [{ type: "text", text: "old" }] }],
      3,
    );
    const blockId = block.result as string;

    // Seed the served-stamp ledger the way the main thread's cache refresh does.
    const treeKey = JSON.stringify(["getBlockTree", [pageId, null]]);
    const nodeKey = JSON.stringify(["getNode", [blockId]]);
    const seeded = await send(ctx, "multiRead", [[treeKey, nodeKey]], 4);
    expect(seeded.error).toBeUndefined();

    const updated = await send(
      ctx,
      "updateObject",
      [blockId, { contentAst: [{ type: "text", text: "new" }] }],
      5,
    );
    expect(updated.error).toBeUndefined();
    const ack = updated.ack;
    expect(ack).toBeDefined();
    expect(ack!.change.affectedNodeIds ?? []).toContain(blockId);
    const refreshed = new Map(ack!.refreshed);
    const tree = refreshed.get(treeKey) as Array<{ node: { id: string; contentAst: unknown } }>;
    expect(tree[0]!.node.contentAst).toEqual([{ type: "text", text: "new" }]);
    expect((refreshed.get(nodeKey) as { contentAst: unknown }).contentAst).toEqual([
      { type: "text", text: "new" },
    ]);

    // The ack advanced the ledger: the follow-up refresh is all-unchanged.
    const delta = await send(ctx, "multiRead", [[treeKey, nodeKey]], 6);
    expect(delta.result).toEqual([READ_UNCHANGED, READ_UNCHANGED]);
  });

  it("read RPCs carry no ack", async () => {
    const { ctx } = createTestContext();
    await send(ctx, "init", [INIT]);
    const page = await send(ctx, "createObject", [{ isEmbedded: false, name: "P" }], 2);
    const read = await send(ctx, "getPage", [page.result as string], 3);
    expect(read.error).toBeUndefined();
    expect(read.ack).toBeUndefined();
  });

  it("the ack folds the pending notification out of the coalescing window — no double emission", async () => {
    vi.useFakeTimers();
    try {
      const emitted: unknown[] = [];
      const { ctx } = createTestContext({
        onNotify: (change) => emitted.push(change),
        notifyDebounceMs: 50,
      });
      await send(ctx, "init", [INIT]);
      const page = await send(ctx, "createObject", [{ isEmbedded: false, name: "P" }], 2);
      const pageId = page.result as string;
      // Settle the bootstrap + create burst fully.
      await vi.advanceTimersByTimeAsync(200);
      emitted.length = 0;

      const updated = await send(
        ctx,
        "updateObject",
        [pageId, { contentAst: [{ type: "text", text: "renamed" }] }],
        3,
      );
      expect(updated.ack).toBeDefined();
      // The window elapses with NOTHING emitted — the ack was the notification.
      await vi.advanceTimersByTimeAsync(500);
      expect(emitted).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("remote-apply batches stay on the coalesced path (no ack, one merged emission)", async () => {
    vi.useFakeTimers();
    try {
      const emitted: unknown[] = [];
      const { ctx } = createTestContext({
        onNotify: (change) => emitted.push(change),
        notifyDebounceMs: 50,
      });
      await send(ctx, "init", [INIT]);
      const page = await send(ctx, "createObject", [{ isEmbedded: false, name: "P" }], 2);
      const pageId = page.result as string;
      await vi.advanceTimersByTimeAsync(200);
      emitted.length = 0;

      const remote = newEnvelope({
        workspaceId: WS,
        actorId: "0192a000-0000-7000-8000-0000000000b0",
        deviceId: "other-device",
        hlc: { physical: 1_800_000_000_000, logical: 0 },
        affectedNodeIds: [pageId],
        opType: "object.update",
        payload: { objectId: pageId, contentAst: [{ type: "text", text: "remote" }] },
      });
      const applied = await send(ctx, "applyBatch", [await sealTestEnvelopes([remote])], 3);
      expect(applied.error).toBeUndefined();
      expect(applied.ack).toBeUndefined();
      await ctx.core!.whenRealtimeIdle?.();
      await vi.advanceTimersByTimeAsync(50);
      expect(emitted).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("handleMessage error metadata", () => {
  it("carries code/benign on typed refusals and omits them on plain failures", async () => {
    const ctxWithError = (error: unknown): WorkerContext => ({
      core: {
        invoke: async () => {
          throw error;
        },
        notifyRevision: 0,
        takeWriteAck: async () => null,
      },
      init: async () => {},
    });
    const request: WorkerRequestMessage = { id: 11, method: "rebuildFromServer", args: [] };

    const benign = await handleMessage(ctxWithError(new PrunedRebuildSkippedError("pruned refusal")), request);
    expect(benign).toEqual({
      id: 11,
      error: "pruned refusal",
      errorCode: "server_log_pruned",
      errorBenign: true,
    });

    const plain = await handleMessage(ctxWithError(new Error("relay unreachable")), request);
    expect(plain).toEqual({ id: 11, error: "relay unreachable" });

    expect(await handleMessage(ctxWithError(null), request)).toEqual({ id: 11, error: "null" });
  });
});
