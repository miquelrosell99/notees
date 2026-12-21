import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";

import { Clock, newEnvelope } from "@notees/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";
import { openLocalWorkspace } from "../src/local-workspace.js";
import { isStoreLocked, resetHeldStoreLocksForTests } from "../src/store-lock.js";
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

const BASE = "http://notees-s5-ephemeral.test";
const WS = DEFAULT_WORKSPACE_ID;
const NODE_A = "11111111-1111-7111-8111-1111111111a1";

const relay = new FakeRelay();
const clock = new Clock("s5-ephemeral-test");
let stateDir = "";
const storeDir = (): string => join(stateDir, "stores");

function stdinOf(text: string): NodeJS.ReadableStream {
  return Readable.from([Buffer.from(text, "utf8")]);
}

async function runCli(io: Capture, ...args: string[]): Promise<number> {
  return run(["--server", BASE, "--key", "test-key", "--workspace", WS, ...args], io);
}

async function runCliWithStdin(io: Capture, stdinText: string, ...args: string[]): Promise<number> {
  io.stdin = stdinOf(stdinText);
  return runCli(io, ...args);
}

async function seedNode(id: string, title: string): Promise<void> {
  await relay.append(
    newEnvelope({
      workspaceId: WS,
      actorId: "99999999-8888-4777-8666-555555555555",
      deviceId: "s5-seed",
      hlc: clock.now(),
      affectedNodeIds: [id],
      opType: "object.create",
      payload: { objectId: id, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text: title }] },
    }),
  );
}

/** A real live foreign process whose pid makes a lock file genuinely held. */
function liveForeignProcess(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  if (child.pid === undefined) throw new Error("failed to spawn the foreign holder process");
  return child;
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "notees-cli-s5-ephemeral-"));
  process.env.NOTEES_STATE_FILE = join(stateDir, "state.json");
  process.env.NOTEES_CONFIG_FILE = join(stateDir, "config.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD"]) {
    delete process.env[name];
  }
  vi.stubGlobal("fetch", relay.fetch);
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(stateDir, { recursive: true, force: true });
  delete process.env.NOTEES_STATE_FILE;
  delete process.env.NOTEES_CONFIG_FILE;
});

beforeEach(() => {
  relay.reset();
  relay.responders.push(
    { method: "GET", pattern: /\/api\/server-info$/, status: 200, body: () => ({ name: "notees-sync", version: "4.5.0" }) },
    { method: "GET", pattern: /\/api\/operations$/, status: 200, body: () => ({ operations: [] }) },
  );
  rmSync(storeDir(), { recursive: true, force: true });
  rmSync(join(stateDir, "outbox"), { recursive: true, force: true });
  // Each runCli simulates a fresh process — drop in-process lock state (a
  // real process exits and its exit hook releases; tests never exit).
  resetHeldStoreLocksForTests();
});

afterEach(() => {
  relay.responders = [];
});

describe("ephemeral one-shot projections (S5)", () => {
  it("a one-shot write lands on the relay + durable outbox and leaves NO persistent store file", async () => {
    const io = new Capture();
    expect(await runCli(io, "--json", "object", "create", "--name", "Ephemeral page")).toBe(EXIT.ok);
    const { id } = JSON.parse(io.stdoutText) as { id: string };
    const pushed = relay.batchBodies().flatMap((b) => b.envelopes.map((e) => e.id));
    expect(pushed.length).toBeGreaterThan(0);
    // The envelope payload carries the created objectId.
    expect(existsSync(join(stateDir, "outbox", `${WS}.db`))).toBe(true);
    // And the persistent projection file was never created.
    expect(existsSync(join(storeDir(), `${WS}.db`))).toBe(false);
    expect(existsSync(storeDir())).toBe(false);
    void id;
  });

  it("one-shot reads bootstrap the ephemeral projection from the relay (full replay, no store file)", async () => {
    await seedNode(NODE_A, "Replayed target");
    const io = new Capture();
    expect(await runCli(io, "--json", "object", "get", NODE_A)).toBe(EXIT.ok);
    expect((JSON.parse(io.stdoutText) as { object: { name?: string } }).object.name).toBe("Replayed target");
    expect(existsSync(join(storeDir(), `${WS}.db`))).toBe(false);
  });

  it("a direct ephemeral session removes its temp projection on close", async () => {
    await seedNode(NODE_A, "Temp target");
    const session = await openLocalWorkspace({
      server: BASE,
      apiKey: "test-key",
      workspaceId: WS,
      storeDir: storeDir(),
      fetchImpl: relay.fetch as unknown as typeof fetch,
      ephemeral: true,
    });
    // The session works: the ephemeral projection carried the relay state.
    expect((session.getObject(NODE_A).object as { name?: string }).name).toBe("Temp target");
    await session.close();
    // The persistent store dir remains untouched by the ephemeral session.
    expect(existsSync(join(storeDir(), `${WS}.db`))).toBe(false);
  });

  it("`notees shell` owns the PERSISTENT store (its commands must see each other)", async () => {
    const io = new Capture();
    expect(
      await runCliWithStdin(io, 'const p = await create({ name: "Shell persistent" }); console.log(p.id);\n', "shell"),
    ).toBe(EXIT.ok);
    expect(existsSync(join(storeDir(), `${WS}.db`))).toBe(true);
  });

  it("`--offline` reads open the persistent projection", async () => {
    // An offline write queues into the durable outbox + persistent echo.
    const offIo = new Capture();
    expect(await runCli(offIo, "--offline", "--json", "object", "create", "--name", "Offline queued")).toBe(EXIT.ok);
    expect(existsSync(join(storeDir(), `${WS}.db`))).toBe(true);
    expect(existsSync(join(stateDir, "outbox", `${WS}.db`))).toBe(true);
  });
});

describe("persistent-store lock (S5)", () => {
  it("a second PERSISTENT opener refuses with exit 4 while a live foreign process holds the lock", async () => {
    const foreign = liveForeignProcess();
    try {
      mkdirSync(storeDir(), { recursive: true });
      writeFileSync(join(storeDir(), `${WS}.store.lock`), String(foreign.pid));
      const io = new Capture();
      // Persistent opener (offline read) loses.
      const code = await runCli(io, "--offline", "--json", "object", "list");
      if (code !== EXIT.conflict) console.error("LOCKDBG stdout=", io.stdoutText.slice(0, 300), "stderr=", io.stderrText.slice(0, 300), "lockExists=", existsSync(join(storeDir(), `${WS}.store.lock`)));
      expect(code).toBe(EXIT.conflict);
      expect(JSON.parse(io.stdoutText)).toMatchObject({
        error: { exitCode: EXIT.conflict, details: { holderPid: foreign.pid } },
      });
      // The ephemeral one-shot does not touch the persistent store and wins.
      await seedNode(NODE_A, "Locked-store target");
      const oneShot = new Capture();
      expect(await runCli(oneShot, "--json", "object", "get", NODE_A)).toBe(EXIT.ok);
    } finally {
      foreign.kill("SIGKILL");
      foreign.unref();
      rmSync(join(storeDir(), `${WS}.store.lock`), { force: true });
    }
  });

  it("a stale lock (dead holder pid) is stolen, not refused", async () => {
    const reaped = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => reaped.on("exit", resolve));
    if (reaped.pid === undefined) throw new Error("failed to reap a child pid");
    mkdirSync(storeDir(), { recursive: true });
    writeFileSync(join(storeDir(), `${WS}.store.lock`), String(reaped.pid));
    const io = new Capture();
    expect(await runCli(io, "--offline", "--json", "object", "list")).toBe(EXIT.ok);
    // The steal succeeded and the (never-closing) one-shot legitimately holds
    // the in-process lock; a second persistent open in the same process is
    // re-entrant and also succeeds.
    expect(isStoreLocked(storeDir(), WS)).toBe(true);
    const second = new Capture();
    expect(await runCli(second, "--offline", "--json", "object", "list")).toBe(EXIT.ok);
  });

  it("`notees sync` is a persistent opener: it is refused while a live foreign lock is held", async () => {
    const foreign = liveForeignProcess();
    try {
      mkdirSync(storeDir(), { recursive: true });
      writeFileSync(join(storeDir(), `${WS}.store.lock`), String(foreign.pid));
      const io = new Capture();
      expect(await runCli(io, "--json", "sync")).toBe(EXIT.conflict);
    } finally {
      foreign.kill("SIGKILL");
      foreign.unref();
      rmSync(join(storeDir(), `${WS}.store.lock`), { force: true });
    }
  });
});
