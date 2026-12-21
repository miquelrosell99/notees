import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { Clock, newEnvelope, type Envelope, type WireEnvelope } from "@notees/protocol";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";
import { openLocalWorkspace } from "../src/local-workspace.js";
import { executeSinglePropertySet } from "../src/property-write.js";
import { DEFAULT_WORKSPACE_ID } from "../src/uuid.js";
import { FakeRelay, openTestEnvelope } from "./fake-relay.js";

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

const BASE = "http://notees-verified-set.test";
const WS = DEFAULT_WORKSPACE_ID;
const NODE_A = "11111111-1111-7111-8111-1111111111a1";
const NODE_B = "11111111-1111-7111-8111-1111111111b2";
const SCHEMA_MULTI = "55555555-5555-7555-8555-5555555555a1";
const SCHEMA_NUM = "55555555-5555-7555-8555-5555555555b2";

const relay = new FakeRelay();
let stateDir = "";
let clock: Clock;

function stdinOf(text: string): NodeJS.ReadableStream {
  return Readable.from([Buffer.from(text, "utf8")]);
}

async function seedNode(id: string, title: string): Promise<void> {
  await relay.append(
    newEnvelope({
      workspaceId: WS,
      actorId: "99999999-8888-4777-8666-555555555555",
      deviceId: "seed-device",
      hlc: clock.now(),
      affectedNodeIds: [id],
      opType: "object.create",
      payload: { objectId: id, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text: title }] },
    }),
  );
}

async function seedSchemas(): Promise<void> {
  await relay.append(
    newEnvelope({
      workspaceId: WS,
      actorId: "99999999-8888-4777-8666-555555555555",
      deviceId: "seed-device",
      hlc: clock.now(),
      affectedNodeIds: [SCHEMA_MULTI],
      opType: "propertySchema.create",
      payload: { propertySchemaId: SCHEMA_MULTI, name: "multiNote", type: "text", multi: true },
    }),
    newEnvelope({
      workspaceId: WS,
      actorId: "99999999-8888-4777-8666-555555555555",
      deviceId: "seed-device",
      hlc: clock.now(),
      affectedNodeIds: [SCHEMA_NUM],
      opType: "propertySchema.create",
      payload: { propertySchemaId: SCHEMA_NUM, name: "scoreNum", type: "number", multi: false },
    }),
  );
}

async function runCli(io: Capture, ...args: string[]): Promise<number> {
  return run(["--server", BASE, "--key", "test-key", "--workspace", WS, ...args], io);
}

async function runWithStdin(io: Capture, stdinText: string, ...args: string[]): Promise<number> {
  io.stdin = stdinOf(stdinText);
  return runCli(io, ...args);
}

function outboxRowCount(): number {
  const file = join(stateDir, "outbox", `${WS}.db`);
  if (!existsSync(file)) return 0;
  const db = betterSqlite3Backend(file).open();
  const row = db.prepare("SELECT COUNT(*) AS n FROM sync_outbox").get() as { n: number };
  db.close?.();
  return row.n;
}

function localOpLogUnpushedCount(): number {
  // S5: one-shot commands run ephemeral projections, so the persistent store
  // file may not exist at all — there are then no persistent local_op_log
  // rows by construction.
  const storeFile = join(stateDir, "stores", `${WS}.db`);
  if (!existsSync(storeFile)) return 0;
  const db = betterSqlite3Backend(storeFile).open();
  const row = db.prepare("SELECT COUNT(*) AS n FROM local_op_log WHERE pushed_at IS NULL").get() as { n: number };
  db.close?.();
  return row.n;
}

async function getSlotValueViaCli(nodeId: string, schemaId: string, idx = 0): Promise<unknown> {
  const io = new Capture();
  expect(await runCli(io, "--json", "object", "get", nodeId)).toBe(EXIT.ok);
  const parsed = JSON.parse(io.stdoutText) as {
    object: { properties: Array<{ schemaId: string; idx?: number; value: unknown }> };
  };
  return parsed.object.properties.find((p) => p.schemaId === schemaId && (p.idx ?? 0) === idx)?.value;
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "notees-cli-verified-set-"));
  process.env.NOTEES_STATE_FILE = join(stateDir, "state.json");
  process.env.NOTEES_CONFIG_FILE = join(stateDir, "config.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD"]) {
    delete process.env[name];
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(stateDir, { recursive: true, force: true });
  delete process.env.NOTEES_STATE_FILE;
  delete process.env.NOTEES_CONFIG_FILE;
});

beforeEach(async () => {
  relay.reset();
  relay.responders.push(
    { method: "GET", pattern: /\/api\/server-info$/, status: 200, body: () => ({ name: "notees-sync", version: "4.5.0" }) },
    { method: "GET", pattern: /\/api\/operations$/, status: 200, body: () => ({ operations: [] }) },
  );
  vi.stubGlobal("fetch", relay.fetch);
  clock = new Clock("verified-set-test");
  rmSync(join(stateDir, "stores"), { recursive: true, force: true });
  rmSync(join(stateDir, "outbox"), { recursive: true, force: true });
  await seedSchemas();
  await seedNode(NODE_A, "Node A");
  await seedNode(NODE_B, "Node B");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal("fetch", relay.fetch);
});

describe("durable separate outbox for CLI sessions", () => {
  it("writes intent to <state-dir>/outbox/<ws>.db and never leaves unpushed rows in projection local_op_log", async () => {
    const io = new Capture();
    expect(
      await runCli(io, "--json", "object", "property", "set", NODE_A, "multiNote", "alpha", "--idx", "0"),
    ).toBe(EXIT.ok);
    const out = JSON.parse(io.stdoutText) as Record<string, unknown>;
    expect(out).toMatchObject({
      objectId: NODE_A,
      schemaId: SCHEMA_MULTI,
      schemaName: "multiNote",
      idx: 0,
      slotValue: "alpha",
      applied: true,
      acknowledged: true,
      verified: true,
    });
    expect(existsSync(join(stateDir, "outbox", `${WS}.db`))).toBe(true);
    expect(localOpLogUnpushedCount()).toBe(0);
  });

  it("legacy local_op_log unpushed rows migrate once into durable outbox and push cleanly", async () => {
    // Seed a local-only envelope directly into store local_op_log via openLocalWorkspace store handle, without pushing.
    const local = await openLocalWorkspace({
      server: BASE,
      apiKey: "test-key",
      workspaceId: WS,
      storeDir: join(stateDir, "stores"),
      fetchImpl: relay.fetch as unknown as typeof fetch,
    });
    const legacyEnv: Envelope = local.makeEnvelope("object.create", {
      objectId: "11111111-1111-7111-8111-1111111111c3",
      contentAst: [{ type: "text", text: "legacy local log row" }],
    }, ["11111111-1111-7111-8111-1111111111c3"]);
    local.store.recordLocalEnvelope(legacyEnv);
    local.store.apply(legacyEnv);
    local.close();

    // S5: one-shot reads are ephemeral and never open the persistent store —
    // the legacy migration runs on a PERSISTENT open; `notees sync` is that
    // maintenance surface (SyncEngine constructor migration, then the push).
    const io = new Capture();
    expect(await runCli(io, "--json", "sync")).toBe(EXIT.ok);
    expect(localOpLogUnpushedCount()).toBe(0);
    const wireIds = relay.batchBodies().flatMap((b) => b.envelopes.map((e) => e.id));
    expect(wireIds.filter((id) => id === legacyEnv.id).length).toBe(1);
  });
});

describe("verifiable single object property set", () => {
  it("S5 converged clock: a relay-seeded future-HLC tombstone loses to a subsequent verifiable set (full replay converges the session HLC)", async () => {
    const seedIo = new Capture();
    expect(await runCli(seedIo, "object", "property", "set", NODE_A, SCHEMA_MULTI, "keep-me", "--idx", "1")).toBe(EXIT.ok);

    // Author a future-HLC tombstone on the relay. Under S5 every one-shot
    // replays the full log, so the tombstone's skewed HLC converges the
    // session clock past it — the next write carries a higher HLC and wins
    // (the pre-S5 persistent-cursor flow could leave a device un-converged;
    // full replay cannot).
    await relay.append(
      newEnvelope({
        workspaceId: WS,
        actorId: "00000000-0000-7000-8000-0000000000ff",
        deviceId: "skewed-device",
        hlc: { physical: Date.now() + 3_600_000, logical: 0 },
        affectedNodeIds: [NODE_A],
        opType: "property.unset",
        payload: { objectId: NODE_A, propertySchemaId: SCHEMA_MULTI, idx: 1 },
      }),
    );

    const io = new Capture();
    const code = await runCli(io, "--json", "object", "property", "set", NODE_A, SCHEMA_MULTI, "converged-wins", "--idx", "1");
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText)).toMatchObject({ applied: true, verified: true, slotValue: "converged-wins" });
    expect(await getSlotValueViaCli(NODE_A, SCHEMA_MULTI, 1)).toBe("converged-wins");
  });

  it("lww_ignored contract at the write seam: a slot row/tombstone seeded above the session clock blocks the set with exit-4 details", async () => {
    const local = await openLocalWorkspace({
      server: BASE,
      apiKey: "test-key",
      workspaceId: WS,
      storeDir: join(stateDir, "stores"),
      fetchImpl: relay.fetch as unknown as typeof fetch,
    });
    try {
      const detail = { id: SCHEMA_MULTI, name: "multiNote", type: "text", options: null };
      const prepareValue = (_detail: unknown, raw: unknown) => ({ value: raw });
      const seedAboveClock = (payload: Record<string, unknown>): void => {
        // Direct store.apply bypasses the pull-batch clock convergence, so
        // the seeded row keeps a higher HLC than the session clock — the
        // only way an incoming write can still lose LWW.
        const env = local.makeEnvelope("property.set", payload, [NODE_A]);
        local.store.apply({ ...env, hlc: { physical: Date.now() + 3_600_000, logical: 5 } });
      };

      // Higher-HLC existing row at idx 1: the set loses with expected/actual.
      seedAboveClock({ objectId: NODE_A, propertySchemaId: SCHEMA_MULTI, value: "winner", idx: 1 });
      const rowOutcome = await executeSinglePropertySet(local, {
        objectId: NODE_A,
        schemaId: SCHEMA_MULTI,
        schemaName: "multiNote",
        detail,
        rawValue: "loser",
        idx: 1,
        offline: false,
        prepareValue,
      });
      expect(rowOutcome.ok).toBe(false);
      expect(rowOutcome.exitCode).toBe(EXIT.conflict);
      expect(rowOutcome.reason).toBe("lww_ignored");
      expect(rowOutcome.slotValue).toBe("winner");

      // Higher-HLC tombstone at idx 2: the set loses with an absent slot.
      const unsetEnv = local.makeEnvelope(
        "property.unset",
        { objectId: NODE_A, propertySchemaId: SCHEMA_MULTI, idx: 2 },
        [NODE_A],
      );
      local.store.apply({ ...unsetEnv, hlc: { physical: Date.now() + 3_600_000, logical: 0 } });
      const tombOutcome = await executeSinglePropertySet(local, {
        objectId: NODE_A,
        schemaId: SCHEMA_MULTI,
        schemaName: "multiNote",
        detail,
        rawValue: "blocked",
        idx: 2,
        offline: false,
        prepareValue,
      });
      expect(tombOutcome.ok).toBe(false);
      expect(tombOutcome.exitCode).toBe(EXIT.conflict);
      expect(tombOutcome.reason).toBe("lww_ignored");
      expect(tombOutcome.slotValue).toBeNull();
    } finally {
      await local.close();
    }

    // Idempotent exact existing value: set at idx 0 same value twice.
    const first = new Capture();
    expect(await runCli(first, "--json", "object", "property", "set", NODE_A, SCHEMA_MULTI, "same", "--idx", "0")).toBe(EXIT.ok);
    const second = new Capture();
    expect(await runCli(second, "--json", "object", "property", "set", NODE_A, SCHEMA_MULTI, "same", "--idx", "0")).toBe(EXIT.ok);
    expect(JSON.parse(second.stdoutText)).toMatchObject({ verified: true, acknowledged: true, slotValue: "same" });
  });

  it("relay /batch 500 makes online property set exit 5 with acknowledged:false and outbox state; --offline exits 0 queued", async () => {
    relay.responders.push({
      method: "POST",
      pattern: /\/api\/relay\/v2\/batch$/,
      status: 500,
      body: () => ({ error: { code: "internal_error", message: "simulated relay 500" } }),
    });

    const onlineIo = new Capture();
    const onlineCode = await runCli(onlineIo, "--json", "object", "property", "set", NODE_A, SCHEMA_MULTI, "queued-after-500", "--idx", "1");
    expect(onlineCode).toBe(EXIT.network);
    const errBody = JSON.parse(onlineIo.stdoutText) as { error: { type: string; details: Record<string, unknown> } };
    expect(errBody.error.type).toBe("network");
    expect(errBody.error.details.acknowledged).toBe(false);
    expect(["failed", "pending"]).toContain(errBody.error.details.outbox as string);
    expect(errBody.error.details.outbox).not.toBeNull();
    expect(outboxRowCount()).toBe(1);
    expect(localOpLogUnpushedCount()).toBe(0);

    // Reset to isolate --offline case on fresh local state (same failing relay).
    rmSync(join(stateDir, "stores"), { recursive: true, force: true });
    rmSync(join(stateDir, "outbox"), { recursive: true, force: true });
    const offIo = new Capture();
    const offCode = await runCli(offIo, "--json", "object", "property", "set", NODE_A, SCHEMA_MULTI, "offline-ok", "--idx", "1", "--offline");
    expect(offCode).toBe(EXIT.ok);
    const offJson = JSON.parse(offIo.stdoutText) as Record<string, unknown>;
    expect(offJson).toMatchObject({ acknowledged: false, verified: "local", slotValue: "offline-ok" });
    expect(outboxRowCount()).toBe(1);
  });

  it("strict --idx rejects 2abc, 0x10, -1, 1.5 with exit 2 and zero envelopes emitted; 0 and 12 pass", async () => {
    for (const bad of ["2abc", "0x10", "-1", "1.5", " 2", "+2"]) {
      const io = new Capture();
      const code = await runCli(io, "object", "property", "set", NODE_A, SCHEMA_MULTI, "v", "--idx", bad);
      expect(code, `idx=${bad}`).toBe(EXIT.usage);
    }
    expect(relay.batchBodies()).toHaveLength(0);

    for (const good of ["0", "12"]) {
      const io = new Capture();
      expect(await runCli(io, "object", "property", "set", NODE_A, SCHEMA_MULTI, `v${good}`, "--idx", good)).toBe(EXIT.ok);
    }
  });
});

describe("verifiable object property set --batch --stdin", () => {
  it("mixed batch default mode writes only valid items, exits 1 with accurate results/failures/verifiedCount/failedCount", async () => {
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "multiNote", value: "good-one", idx: 0 },
        { objectId: NODE_A, schema: "scoreNum", value: "not-a-number", idx: 0 },
        { objectId: NODE_A, schema: "no.such.schema", value: 1 },
      ]),
      "--json", "object", "property", "set", "--batch", "--stdin",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      set: number;
      objectIds: string[];
      failures: Array<{ index: number; error: string }>;
      results: Array<{ index: number; ok: boolean; acknowledged: boolean; verified: boolean | "local"; slotValue: unknown; value: unknown }>;
      verifiedCount: number;
      failedCount: number;
      atomic: boolean;
      aborted: boolean;
    };
    expect(machine.set).toBe(1);
    expect(machine.objectIds).toEqual([NODE_A]);
    expect(machine.failures.map((f) => f.index)).toEqual([1, 2]);
    expect(machine.verifiedCount).toBe(1);
    expect(machine.failedCount).toBe(2);
    expect(machine.results).toHaveLength(3);
    expect(machine.results[0]).toMatchObject({ index: 0, ok: true, acknowledged: true, verified: true, slotValue: "good-one" });
    expect(machine.results[1]!.ok).toBe(false);
    expect(machine.results[1]!.acknowledged).toBe(false);
    expect(machine.results[2]).toMatchObject({ index: 2, ok: false, error: expect.stringContaining("no property schema named") });
    expect(await getSlotValueViaCli(NODE_A, SCHEMA_MULTI, 0)).toBe("good-one");
  });

  it("--atomic with mixed input writes ZERO properties/outbox rows/relay envelopes and exits 2 in standard error envelope", async () => {
    const relayBatchesBefore = relay.batchBodies().length;
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "scoreNum", value: 5 },
        { objectId: NODE_A, schema: "scoreNum", value: "bad-shape" },
        { objectId: NODE_A, schema: "no.such.schema", value: 1 },
      ]),
      "--json", "object", "property", "set", "--batch", "--stdin", "--atomic",
    );
    expect(code).toBe(EXIT.usage);
    const parsed = JSON.parse(io.stdoutText) as {
      error: { exitCode: number; details: { set: number; atomic: boolean; failedCount: number } };
    };
    expect(parsed.error.exitCode).toBe(EXIT.usage);
    expect(parsed.error.details.set).toBe(0);
    expect(parsed.error.details.atomic).toBe(true);
    expect(parsed.error.details.failedCount).toBe(3);
    expect(outboxRowCount()).toBe(0);
    expect(relay.batchBodies().length).toBe(relayBatchesBefore); // only bootstrap (0 writes pushed) — no property envelopes
    expect(await getSlotValueViaCli(NODE_A, SCHEMA_NUM, 0)).toBeUndefined();
  });

  it("strict idx errors exit 2 with zero writes in BOTH default and --atomic modes", async () => {
    for (const flags of [[], ["--atomic"]]) {
      const io = new Capture();
      const code = await runWithStdin(
        io,
        JSON.stringify([{ objectId: NODE_A, schema: "multiNote", value: "x", idx: "2abc" }]),
        "--json", "object", "property", "set", "--batch", "--stdin", ...flags,
      );
      expect(code).toBe(EXIT.usage);
      expect(outboxRowCount()).toBe(0);
      expect(relay.batchBodies()).toHaveLength(0);
    }
  });

  it("--stop-on-error reports aborted:true and skipped later items", async () => {
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "scoreNum", value: 11 },
        { objectId: NODE_A, schema: "scoreNum", value: "bad" },
        { objectId: NODE_B, schema: "scoreNum", value: 12 },
      ]),
      "--json", "object", "property", "set", "--batch", "--stdin", "--stop-on-error",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      aborted: boolean;
      set: number;
      failures: Array<{ index: number; error: string }>;
      results: Array<{ index: number; ok: boolean }>;
    };
    expect(machine.aborted).toBe(true);
    expect(machine.set).toBe(1);
    expect(machine.failures.map((f) => f.index)).toEqual([1, 2]);
    expect(machine.failures[1]!.error).toContain("skipped");
    expect(machine.results[2]).toMatchObject({ index: 2, ok: false });
    expect(await getSlotValueViaCli(NODE_B, SCHEMA_NUM, 0)).toBeUndefined();
  });

  it("relay 4xx rejecting one batch item after local apply marks it acknowledged:false and exits 1 (local echo never masks push)", async () => {
    // Decrypt each incoming wire batch; reject singletons carrying value "POISON" and reject multi-batches containing it.
    const customFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === "POST" && url.pathname === "/api/relay/v2/batch") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { envelopes?: WireEnvelope[] };
        const wires = body.envelopes ?? [];
        const opened = await Promise.all(wires.map((w) => openTestEnvelope(w)));
        if (opened.some((e) => (e.payload as { value?: unknown }).value === "POISON")) {
          return new Response(
            JSON.stringify({ error: { code: "validation_failed", message: "poison value rejected by relay" } }),
            { status: 422, headers: { "content-type": "application/json" } },
          );
        }
      }
      return relay.fetch(input, init);
    };
    vi.stubGlobal("fetch", customFetch);

    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "multiNote", value: "OK", idx: 0 },
        { objectId: NODE_B, schema: "multiNote", value: "POISON", idx: 0 },
      ]),
      "--json", "object", "property", "set", "--batch", "--stdin",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      verifiedCount: number;
      failedCount: number;
      results: Array<{ index: number; ok: boolean; acknowledged: boolean; verified: boolean | "local"; slotValue: unknown }>;
    };
    expect(machine.verifiedCount).toBe(1);
    expect(machine.failedCount).toBe(1);
    expect(machine.results[0]).toMatchObject({ index: 0, ok: true, acknowledged: true, verified: true });
    expect(machine.results[1]).toMatchObject({
      index: 1,
      ok: false,
      acknowledged: false,
      verified: true, // local slot holds it; ack false is what catches relay rejection
      slotValue: "POISON",
    });
    expect(outboxRowCount()).toBe(1); // quarantined POISON stays in durable outbox (never deleted)
  });

  it("push failure 500 during clean batch marks items unacknowledged and exits 1 despite local slot match", async () => {
    relay.responders.push({
      method: "POST",
      pattern: /\/api\/relay\/v2\/batch$/,
      status: 500,
      body: () => ({ error: { code: "server_error", message: "relay down" } }),
    });
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([{ objectId: NODE_A, schema: "scoreNum", value: 42 }]),
      "--json", "object", "property", "set", "--batch", "--stdin",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      failedCount: number;
      verifiedCount: number;
      results: Array<{ ok: boolean; acknowledged: boolean; verified: boolean | "local" }>;
    };
    expect(machine.failedCount).toBe(1);
    expect(machine.verifiedCount).toBe(0);
    expect(machine.results[0]).toMatchObject({ ok: false, acknowledged: false, verified: true });
    expect(outboxRowCount()).toBe(1);
  });

  it("--verify-remote pulls after acks and reports remoteVerified:true on each item", async () => {
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "scoreNum", value: 7 },
        { objectId: NODE_B, schema: "scoreNum", value: 9 },
      ]),
      "--json", "object", "property", "set", "--batch", "--stdin", "--verify-remote",
    );
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as {
      verifiedCount: number;
      results: Array<{ ok: boolean; acknowledged: boolean; remoteVerified?: boolean }>;
    };
    expect(machine.verifiedCount).toBe(2);
    for (const r of machine.results) {
      expect(r).toMatchObject({ ok: true, acknowledged: true, remoteVerified: true });
    }
  });

  it("--offline batch exits 0 with local verification and acknowledged:false items queued in durable outbox", async () => {
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "scoreNum", value: 3 },
        { objectId: NODE_B, schema: "scoreNum", value: 4 },
      ]),
      "--json", "object", "property", "set", "--batch", "--stdin", "--offline",
    );
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as {
      verifiedCount: number;
      results: Array<{ ok: boolean; acknowledged: boolean; verified: string }>;
    };
    expect(machine.verifiedCount).toBe(2);
    for (const r of machine.results) {
      expect(r).toMatchObject({ ok: true, acknowledged: false, verified: "local" });
    }
    expect(outboxRowCount()).toBe(2);
  });
});

describe("shell submitOps acknowledgement truth", () => {
  it("submitOps returns real relay-acked savedIds/savedCount (0 on push failure, exact ids on success)", async () => {
    relay.responders.push({
      method: "POST",
      pattern: /\/api\/relay\/v2\/batch$/,
      status: 500,
      body: () => ({ error: { code: "server_error", message: "batch down" } }),
    });
    const failIo = new Capture();
    const failScript = `
      const op = await makeOp("object.create", { objectId: "${NODE_B}", contentAst: [{ type: "text", text: "shell fail" }] }, ["${NODE_B}"]);
      const r = await submitOps([op]);
      console.log(JSON.stringify({ ...r, selfId: op.id }));
    `;
    failIo.stdin = stdinOf(failScript);
    expect(await runCli(failIo, "shell")).toBe(EXIT.ok);
    const failedOut = JSON.parse(failIo.stdoutText.trim().split("\n").at(-1)!) as { savedCount: number; savedIds: string[]; selfId: string };
    expect(failedOut.savedCount).toBe(0);
    expect(failedOut.savedIds).toEqual([]);

    // Heal relay: fresh session's shell bootstrap flushes prior queued op; submitOps of a new op returns real ack ids.
    relay.responders = relay.responders.filter((r) => !(r.method === "POST" && r.status === 500));
    const okIo = new Capture();
    const okScript2 = `
      const op = await makeOp("object.update", { objectId: "${NODE_A}", icon: "star" }, ["${NODE_A}"]);
      const r = await submitOps([op]);
      console.log(JSON.stringify({ ...r, selfId: op.id }));
    `;
    okIo.stdin = stdinOf(okScript2);
    expect(await runCli(okIo, "shell")).toBe(EXIT.ok);
    const okOut = JSON.parse(okIo.stdoutText.trim().split("\n").at(-1)!) as { savedCount: number; savedIds: string[]; selfId: string };
    expect(okOut.savedCount).toBe(1);
    expect(okOut.savedIds).toEqual([okOut.selfId]);
  });
});
