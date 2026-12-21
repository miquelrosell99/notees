/**
 * Store restore/reset close-first contract: the Store closes its current
 * connection BEFORE the backend swaps the storage. Regression — the CLI's
 * durable file backend replaces the database file in place (rmSync + write),
 * and Windows refuses to unlink an open file (EBUSY), so the first snapshot
 * restore after a server epoch change killed every command at bootstrap sync.
 * The tracking backend below fails the test if restore/reset ever observe a
 * live outgoing connection, and the round-trip pins the swap still works
 * (including the double-close adopt() performs on the outgoing connection).
 */

import { describe, expect, it } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";

import type { SqliteDB, StoreBackend } from "../src/db.js";
import { Store } from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const NODE_ID = "0192a000-0000-7000-8000-000000000099";

function makeEnvelope(): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "restore-close-test",
    hlc: { physical: 1_727_200_000_000, logical: 0 },
    opType: "object.create",
    payload: {
      objectId: NODE_ID,
      contentAst: [{ type: "text", text: "Restore close-first" }],
      isEmbedded: false,
    },
    timestamp: "2026-09-24T12:00:00.000Z",
  });
}

/** True when the connection no longer answers — the only honest closed probe. */
function isClosed(conn: SqliteDB): boolean {
  try {
    conn.prepare("SELECT 1").get();
    return false;
  } catch {
    return true;
  }
}

/** Wraps the real backend and records whether the outgoing connection was closed. */
function trackingBackend(): { backend: StoreBackend; flags: { restore: boolean; reset: boolean } } {
  const base = betterSqlite3Backend();
  let live: SqliteDB | null = null;
  const flags = { restore: false, reset: false };
  const backend: StoreBackend = {
    ftsModule: base.ftsModule,
    open: () => {
      live = base.open();
      return live;
    },
    openScratch: () => base.openScratch(),
    restore: (bytes) => {
      flags.restore = live !== null && isClosed(live);
      live = base.restore(bytes);
      return live;
    },
    reset: () => {
      flags.reset = live !== null && isClosed(live);
      live = base.reset();
      return live;
    },
  };
  return { backend, flags };
}

describe("Store restore/reset close-first contract", () => {
  it("restore() closes the outgoing connection before the backend swaps the storage (Windows EBUSY regression)", () => {
    const { backend, flags } = trackingBackend();
    const store = Store.open(backend);
    store.applyMany([makeEnvelope()]);
    store.restore(store.snapshot());
    expect(flags.restore).toBe(true);
    expect(store.getNode(NODE_ID)).toBeDefined();
    store.close();
  });

  it("reset() closes the outgoing connection before the backend drops the storage", () => {
    const { backend, flags } = trackingBackend();
    const store = Store.open(backend);
    store.applyMany([makeEnvelope()]);
    store.reset();
    expect(flags.reset).toBe(true);
    store.close();
  });

  it("adapter close() is idempotent — adopt re-closes the outgoing connection during the swap", () => {
    const { backend } = trackingBackend();
    const store = Store.open(backend);
    store.applyMany([makeEnvelope()]);
    expect(() => store.restore(store.snapshot())).not.toThrow();
    expect(store.getNode(NODE_ID)).toBeDefined();
    store.close();
    expect(() => store.close()).not.toThrow();
  });
});
