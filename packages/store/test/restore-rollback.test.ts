import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";

import type { SqliteDB, StoreBackend } from "../src/db.js";
import { SCHEMA_VERSION } from "../src/schema.js";
import { Store } from "../src/store.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";

const WS = "0192b000-0000-7000-8000-000000000001";
const ACTOR = "0192b000-0000-7000-8000-000000000002";
const NODE_A = "0192b000-0000-7000-8000-0000000000a1";
const NODE_B = "0192b000-0000-7000-8000-0000000000b1";
const T0 = 1_730_000_000_000;

let n = 0;
function env(objectId: string, text: string, physical = ++n): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "restore-rollback-test",
    hlc: { physical: T0 + physical, logical: 0 },
    opType: "object.create",
    payload: { objectId, contentAst: [{ type: "text", text }], isEmbedded: false },
    timestamp: new Date(T0 + physical).toISOString(),
  });
}

function titleOf(store: Store, id: string): string {
  const row = store.getNode(id);
  expect(row).toBeDefined();
  return (JSON.parse(row!.content ?? "[]") as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "notees-restore-rollback-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function failingOnceBackend(base: StoreBackend, kind: "restore" | "restoreAsync" | "reset"): StoreBackend {
  let pendingFailure = true;
  const maybeFail = (target: "restore" | "restoreAsync" | "reset"): void => {
    if (target === kind && pendingFailure) {
      pendingFailure = false;
      throw new Error(`injected ${kind} failure after storage swap`);
    }
  };
  const backend: StoreBackend = {
    ftsModule: base.ftsModule,
    open: () => base.open(),
    openScratch: () => base.openScratch(),
    restore: (bytes) => {
      maybeFail("restore");
      return base.restore(bytes);
    },
    reset: () => {
      maybeFail("reset");
      return base.reset();
    },
  };
  if (kind === "restoreAsync") {
    backend.restoreAsync = async (bytes) => {
      maybeFail("restoreAsync");
      return base.restore(bytes);
    };
  }
  return backend;
}

describe("Store restore/reset failure rollback", () => {
  it("restore() rolls back to the prior image when adopt/migrate rejects newer user_version, preserving unpushed local_op_log", () => {
    const base = betterSqlite3Backend();
    const store = Store.open(base);
    store.apply(env(NODE_A, "prior node"));
    const unpushed = env(NODE_B, "unpushed local write");
    store.recordLocalEnvelope(unpushed);

    const newer = new Store();
    newer.apply(env(NODE_B, "foreign image"));
    newer.database.pragma(`user_version = ${SCHEMA_VERSION + 9}`);
    const newerBytes = newer.snapshot();

    expect(() => store.restore(newerBytes)).toThrow(/newer store required/);
    expect(titleOf(store, NODE_A)).toBe("prior node");
    expect(store.getNode(NODE_B)).toBeUndefined();
    expect(store.unpushedEnvelopes()).toHaveLength(1);
    expect(store.unpushedEnvelopeCount()).toBe(1);
    expect((store.unpushedEnvelopes()[0] as Envelope).id).toBe(unpushed.id);
    store.close();
    expect(() => store.close()).not.toThrow();
  });

  it("restoreAsync() rolls back when staged backend write fails and still serves reads and unpushed intent", async () => {
    const base = betterSqlite3Backend();
    const store = Store.open(failingOnceBackend(base, "restoreAsync"));
    store.apply(env(NODE_A, "before async restore"));
    store.recordLocalEnvelope(env(NODE_B, "pending outbox"));

    await expect(store.restoreAsync(new Uint8Array(256).fill(7))).rejects.toThrow(/injected restoreAsync failure/);
    expect(titleOf(store, NODE_A)).toBe("before async restore");
    expect(store.unpushedEnvelopeCount()).toBe(1);
    store.close();
  });

  it("reset() rolls back a backend failure that wiped storage after closing the old connection", () => {
    const base = betterSqlite3Backend();
    const store = Store.open(failingOnceBackend(base, "reset"));
    store.apply(env(NODE_A, "survives failed reset"));
    store.recordLocalEnvelope(env(NODE_B, "survives failed reset"));

    expect(() => store.reset()).toThrow(/injected reset failure/);
    expect(titleOf(store, NODE_A)).toBe("survives failed reset");
    expect(store.unpushedEnvelopeCount()).toBe(1);
    store.close();
  });

  it("file-backed restoreAsync failure preserves prior image on disk for a fresh process open", async () => {
    const dir = tempDir();
    const path = join(dir, "store.db");
    const base = betterSqlite3Backend(path);
    let failNext = true;
    const backend: StoreBackend = {
      ftsModule: base.ftsModule,
      open: () => base.open(),
      openScratch: () => base.openScratch(),
      restore: (bytes) => base.restore(bytes),
      reset: () => base.reset(),
      restoreAsync: async (bytes) => {
        if (failNext) {
          failNext = false;
          throw new Error("injected crash during staged file restore");
        }
        return base.restore(bytes);
      },
    };
    const store = Store.open(backend);
    store.apply(env(NODE_A, "on disk prior"));
    store.recordLocalEnvelope(env(NODE_B, "on disk unpushed"));

    await expect(store.restoreAsync(new Uint8Array(128).fill(1))).rejects.toThrow(/staged file restore/);
    store.close();

    const reopened = Store.openFile(path);
    expect(titleOf(reopened, NODE_A)).toBe("on disk prior");
    expect(reopened.unpushedEnvelopeCount()).toBe(1);
    expect(reopened.unpushedEnvelopes()[0] as Envelope).toMatchObject({ id: expect.any(String) });
    reopened.close();
  });

  it("count helpers reflect unpushed and quarantined rows without loading envelopes", () => {
    const store = new Store();
    expect(store.unpushedEnvelopeCount()).toBe(0);
    expect(store.quarantinedEnvelopeCount()).toBe(0);
    const a = env(NODE_A, "a");
    store.recordLocalEnvelope(a);
    store.recordLocalEnvelope(a);
    expect(store.unpushedEnvelopeCount()).toBe(1);
    store.markLocalEnvelopesPushed([a.id]);
    expect(store.unpushedEnvelopeCount()).toBe(0);
    store.close();
  });

  it("rollback candidate connections are closed and store.close stays idempotent after failed restore", () => {
    const base = betterSqlite3Backend();
    let openedCandidate: SqliteDB | undefined;
    let closedCandidate = false;
    const backend: StoreBackend = {
      ftsModule: base.ftsModule,
      open: () => base.open(),
      openScratch: () => base.openScratch(),
      restore: (bytes) => {
        const db = base.restore(bytes);
        openedCandidate = db;
        const origClose = db.close?.bind(db);
        db.close = () => {
          closedCandidate = true;
          origClose?.();
        };
        return db;
      },
      reset: () => base.reset(),
    };
    const store = Store.open(backend);
    store.apply(env(NODE_A, "origin"));
    const bad = new Store();
    bad.database.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => store.restore(bad.snapshot())).toThrow();
    expect(closedCandidate).toBe(true);
    expect(openedCandidate).toBeDefined();
    expect(titleOf(store, NODE_A)).toBe("origin");
    store.close();
  });
});
