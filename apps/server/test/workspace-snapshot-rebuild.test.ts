/**
 * Hydration replay mechanics (WorkspaceManager): the full replay runs
 * inside the store's bulk window — per-op node_stats/search maintenance
 * defers to one end-of-rebuild pass (the difference between minutes and
 * seconds at log scale). Hydration never restores snapshot bytes and never
 * mints one (the self-heal snapshot is deleted with the E2EE-only removal —
 * snapshots are client-destined checkpoints; the log is the only server
 * rebuild source).
 *
 * Hydration runs once per handle creation (i.e. per boot, lazily on first
 * touch), so the tests boot a server, write a log, close, and boot again.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Store } from "@notees/store";

import { buildServer } from "../src/index.js";
import {
  ingest,
  makeConfig,
  pagePayload,
  testEnvelope,
  TEST_API_KEY,
  TEST_WORKSPACE,
  type TestServer,
} from "./helpers";


let dataDir = "";
let servers: TestServer[] = [];

afterEach(async () => {
  for (const server of servers) await server.app.close();
  servers = [];
  if (dataDir !== "") {
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = "";
  }
});

/** Boot a server on a shared data dir (multi-boot tests manage it manually). */
async function boot(): Promise<TestServer> {
  const built = await buildServer(makeConfig(dataDir), { logger: false });
  const server: TestServer = {
    ...built,
    dataDir,
    apiKey: TEST_API_KEY,
    workspaceId: TEST_WORKSPACE,
    authHeaders: { "x-api-key": TEST_API_KEY },
  };
  servers.push(server);
  return server;
}

function freshDataDir(): string {
  dataDir = mkdtempSync(join(tmpdir(), "notees-server-snapshot-rebuild-"));
  return dataDir;
}

/** One batch of `count` object.create envelopes (WIRE cap: 1000 per batch). */
async function seedObjects(server: TestServer, count: number, label: string): Promise<void> {
  for (let offset = 0; offset < count; offset += 1000) {
    const envelopes = [];
    for (let i = 0; i < Math.min(1000, count - offset); i += 1) {
      envelopes.push(
        testEnvelope({ opType: "object.create", payload: pagePayload(`${label}-${offset + i}`) }),
      );
    }
    const res = await ingest(server, envelopes);
    expect(res.statusCode).toBe(200);
  }
}

describe("hydration replay inside the bulk window", () => {
  it("replays hydration inside the store's bulk window and converges the deferred tables", async () => {
    freshDataDir();
    const first = await boot();
    await seedObjects(first, 150, "seed");
    await first.app.close();
    servers = servers.filter((s) => s !== first);

    const beginSpy = vi.spyOn(Store.prototype, "beginBulk");
    const endSpy = vi.spyOn(Store.prototype, "endBulk");
    try {
      const second = await boot();
      // Touch the workspace so hydration replays the log.
      await seedObjects(second, 1, "post-boot");
      expect(beginSpy).toHaveBeenCalled();
      expect(endSpy).toHaveBeenCalled();
    } finally {
      beginSpy.mockRestore();
      endSpy.mockRestore();
    }

    const store = await servers[servers.length - 1]!.ctx.workspaces.storeFor(TEST_WORKSPACE);
    const counts = store.database
      .prepare(
        `SELECT (SELECT COUNT(*) FROM node) AS nodes,
                (SELECT COUNT(*) FROM node_stats) AS stats`,
      )
      .get() as { nodes: number; stats: number };
    expect(counts.stats).toBe(counts.nodes);
    // The search index was rebuilt by the window's tail, not per-op.
    expect(store.search("seed-42").length).toBeGreaterThan(0);
  });

});
