import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";
import { Store, type StoreBackend } from "@notees/store";

import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";
import { durableFileBackend, openLocalWorkspace, type LocalWorkspace } from "../src/local-workspace.js";
import { DEFAULT_WORKSPACE_ID } from "../src/uuid.js";

import { FakeRelay } from "./fake-relay.js";

class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdin?: NodeJS.ReadableStream | undefined;
  stdout = {
    write: (chunk: string) => {
      this.stdoutText += chunk;
    },
  };
  stderr = {
    write: (chunk: string) => {
      this.stderrText += chunk;
    },
  };
}

const BASE = "http://notees-mock.test";
const NODE_A = "aaaaaaaa-1111-7111-8111-aaaaaaaaaaaa";
const NODE_B = "bbbbbbbb-2222-7222-8222-bbbbbbbbbbbb";
const LATE_NODE = "cccccccc-3333-7333-8333-cccccccccccc";

const relay = new FakeRelay();
let hlcPhysical = 1_736_000_000_000;
let stateDir = "";
const tempDirs: string[] = [];

function nextHlc(): { physical: number; logical: number } {
  hlcPhysical += 1;
  return { physical: hlcPhysical, logical: 0 };
}

function stamp(opType: string, payload: Record<string, unknown>, affected: string[] = []): Envelope {
  return newEnvelope({
    workspaceId: DEFAULT_WORKSPACE_ID,
    actorId: "99999999-8888-4777-8666-555555555555",
    deviceId: "cli-containment-test",
    hlc: nextHlc(),
    affectedNodeIds: affected,
    opType,
    payload,
  });
}

function createEnv(id: string, text: string): Envelope {
  return newEnvelope({
    workspaceId: DEFAULT_WORKSPACE_ID,
    actorId: "99999999-8888-4777-8666-555555555555",
    deviceId: "cli-store-atomicity-test",
    hlc: nextHlc(),
    opType: "object.create",
    payload: { objectId: id, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text }] },
    timestamp: new Date(1_736_000_000_000).toISOString(),
  });
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "notees-cli-atomic-"));
  tempDirs.push(dir);
  return dir;
}

function titleOf(store: Store, id: string): string {
  const row = store.getNode(id);
  expect(row).toBeDefined();
  return (JSON.parse(row!.content ?? "[]") as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "notees-cli-s0-state-"));
  tempDirs.push(stateDir);
  process.env.NOTEES_STATE_FILE = join(stateDir, "state.json");
  process.env.NOTEES_CONFIG_FILE = join(stateDir, "config.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD"]) {
    delete process.env[name];
  }
  vi.stubGlobal("fetch", relay.fetch);
});

afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.NOTEES_STATE_FILE;
  delete process.env.NOTEES_CONFIG_FILE;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  relay.reset();
  relay.responders = [];
  rmSync(join(stateDir, "stores"), { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  relay.responders = [];
});

function runCli(io: Capture, ...args: string[]): Promise<number> {
  return run(["--server", BASE, "--key", "test-key", ...args], io);
}

function openSession(storeDir: string): Promise<LocalWorkspace> {
  return openLocalWorkspace({
    server: BASE,
    apiKey: "test-key",
    workspaceId: DEFAULT_WORKSPACE_ID,
    storeDir,
    fetchImpl: relay.fetch,
  });
}

describe("durableFileBackend atomic snapshot restore", () => {
  it("commits a staged image into the real store file with no leftover temp files", () => {
    const dir = tempDir();
    const path = join(dir, "store.db");
    const first = Store.open(durableFileBackend(path));
    first.apply(createEnv(NODE_A, "original image node"));
    first.close();

    const nextImage = new Store();
    nextImage.apply(createEnv(NODE_B, "replacement image node"));
    const bytes = nextImage.snapshot();
    nextImage.close();

    const store = Store.open(durableFileBackend(path));
    store.restore(bytes);
    store.close();

    expect(readdirSync(dir).filter((name) => name.includes(".restore-"))).toEqual([]);
    const reopened = Store.open(durableFileBackend(path));
    expect(titleOf(reopened, NODE_B)).toBe("replacement image node");
    expect(reopened.getNode(NODE_A)).toBeUndefined();
    reopened.close();
  });

  it("a failed stage leaves the prior main DB file and its unpushed rows recoverable on fresh open", () => {
    if (process.getuid?.() === 0) return;
    const dir = tempDir();
    const path = join(dir, "store.db");
    const store = Store.open(durableFileBackend(path));
    store.apply(createEnv(NODE_A, "keep on disk"));
    store.recordLocalEnvelope(createEnv(NODE_B, "unpushed durable row"));

    const other = new Store();
    other.apply(createEnv(NODE_B, "replacement"));
    const otherBytes = other.snapshot();
    other.close();

    try {
      chmodSync(dir, 0o555);
      expect(() => store.restore(otherBytes)).toThrow();
    } finally {
      chmodSync(dir, 0o755);
    }
    try {
      store.close();
    } catch {
      // Handle may already be closed from failed swap rollback.
    }

    const reopened = Store.open(durableFileBackend(path));
    expect(titleOf(reopened, NODE_A)).toBe("keep on disk");
    expect(reopened.unpushedEnvelopeCount()).toBe(1);
    reopened.close();
  });

  it("reset() failure rolls back into the durable file so disk reopen sees prior rows and outbox", () => {
    const dir = tempDir();
    const path = join(dir, "store.db");
    const inner: StoreBackend = durableFileBackend(path);
    let failOnce = true;
    const backend: StoreBackend = {
      ...inner,
      reset: () => {
        const db = inner.reset();
        if (failOnce) {
          failOnce = false;
          throw new Error("injected reset failure after drop");
        }
        return db;
      },
    };
    const store = Store.open(backend);
    store.apply(createEnv(NODE_A, "before reset"));
    store.recordLocalEnvelope(createEnv(NODE_B, "unpushed before reset"));

    expect(() => store.reset()).toThrow(/injected reset failure/);
    expect(titleOf(store, NODE_A)).toBe("before reset");
    store.close();

    const reopened = Store.open(durableFileBackend(path));
    expect(titleOf(reopened, NODE_A)).toBe("before reset");
    expect(reopened.unpushedEnvelopeCount()).toBe(1);
    reopened.close();
  });
});

describe("live localCursor and sync/sync status truth", () => {
  it("localCursor() reflects engine pull advances after refresh() rather than the bootstrap copy", { timeout: 30_000 }, async () => {
    const session = await openSession(join(stateDir, "stores"));
    try {
      const before = session.localCursor().cursorSeq;
      await relay.append(
        stamp(
          "object.create",
          { objectId: LATE_NODE, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text: "late arrival" }] },
          [LATE_NODE],
        ),
      );
      await session.refresh();
      const after = session.localCursor().cursorSeq;
      expect(after).toBeGreaterThan(before);
      expect(session.getObject(LATE_NODE).object.id).toBe(LATE_NODE);
    } finally {
      session.close();
    }
  });

  it("sync status --json computes behind from latestSeq (never envelopeCount) and emits pure JSON on stdout", { timeout: 30_000 }, async () => {
    const io = new Capture();
    const code = await runCli(io, "--json", "sync");
    expect(code).toBe(EXIT.ok);
    const headSeq = (JSON.parse(io.stdoutText) as { localCursorSeq: number }).localCursorSeq;
    expect(headSeq).toBeGreaterThan(0);

    relay.responders.push({
      method: "GET",
      pattern: /\/api\/relay\/v2\/stats$/,
      status: 200,
      body: () => ({
        envelopeCount: 3,
        latestSeq: headSeq + 7,
        oldestSeq: 1,
        prunedEnvelopeCount: 0,
        restoreEpoch: 0,
      }),
    });

    const statusIo = new Capture();
    const statusCode = await runCli(statusIo, "--json", "sync", "status");
    expect(statusCode).toBe(EXIT.ok);
    const body = JSON.parse(statusIo.stdoutText) as {
      envelopeCount: number;
      latestSeq: number;
      localCursorSeq: number;
      behind: number;
      remoteQuarantined: number;
    };
    expect(body.envelopeCount).toBe(3);
    expect(body.latestSeq).toBe(headSeq + 7);
    expect(body.behind).toBe(7);
    expect(typeof body.remoteQuarantined).toBe("number");
  });

  it("notees sync --json reports the live post-cycle cursor and behind = 0 against relay latestSeq", { timeout: 30_000 }, async () => {
    const io = new Capture();
    const code = await runCli(io, "--json", "sync");
    expect(code).toBe(EXIT.ok);
    const body = JSON.parse(io.stdoutText) as {
      localCursorSeq: number;
      latestSeq: number;
      envelopeCount: number;
      behind: number;
    };
    expect(body.localCursorSeq).toBe(body.latestSeq);
    expect(body.behind).toBe(0);
  });

  it("post-bootstrap cursor lag warns on stderr only, keeps --json stdout pure, and never calls console.log", { timeout: 30_000 }, async () => {
    relay.responders.push({
      method: "GET",
      pattern: /\/api\/relay\/v2\/snapshot$/,
      status: 200,
      body: () => ({
        snapshotId: "",
        hasSnapshot: false,
        restoreEpoch: 0,
        upToSeq: null,
        keyEpoch: 0,
        sealed: false,
        latestSeq: 500_000,
      }),
    });
    const logSpy = vi.spyOn(console, "log");
    const io = new Capture();
    const code = await runCli(io, "--json", "--allow-degraded", "object", "list", "--limit", "5");
    expect(code).toBe(EXIT.ok);
    const parsed = JSON.parse(io.stdoutText) as { objects: unknown[] };
    expect(Array.isArray(parsed.objects)).toBe(true);
    expect(io.stdoutText).not.toContain("warn:");
    expect(io.stderrText).toContain("warn: local projection cursor");
    expect(io.stderrText).toContain("lags relay latestSeq");
    expect(logSpy).not.toHaveBeenCalled();
  });
});
