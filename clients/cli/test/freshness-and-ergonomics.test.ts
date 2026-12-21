import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { dayNodeId, monthNodeId, yearNodeId } from "@notees/domain";
import { Clock, newEnvelope, type Envelope } from "@notees/protocol";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";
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

const BASE = "http://notees-freshness-ergonomics.test";
const WS = DEFAULT_WORKSPACE_ID;
const ACTOR_ID = "99999999-8888-4777-8666-555555555555";
const PARENT_ID = "11111111-1111-7111-8111-111111111111";
const NODE_A = "11111111-1111-7111-8111-1111111111a1";
const NODE_B = "11111111-1111-7111-8111-1111111111b2";
const NODE_ASSET = "11111111-1111-7111-8111-1111111111c3";
const ASSET_CLASS_UUID = "00000000-0000-0000-0001-000000000009";
const SCHEMA_TEXT = "55555555-5555-7555-8555-5555555555a1";
const SCHEMA_EMAIL = "55555555-5555-7555-8555-5555555555a2";
const SCHEMA_NUMBER = "55555555-5555-7555-8555-5555555555a3";
const SCHEMA_BOOL = "55555555-5555-7555-8555-5555555555a4";
const SCHEMA_SELECT = "55555555-5555-7555-8555-5555555555a5";
const SCHEMA_MULTI_SELECT = "55555555-5555-7555-8555-5555555555a6";
const SCHEMA_DATETIME = "55555555-5555-7555-8555-5555555555a7";
const SCHEMA_OBJECT = "55555555-5555-7555-8555-5555555555a8";
const SCHEMA_ASSET = "55555555-5555-7555-8555-5555555555a9";
const SCHEMA_IMAGE = "55555555-5555-7555-8555-5555555555aa";
const SCHEMA_NUMBER_MULTI = "55555555-5555-7555-8555-5555555555ab";
const OPTION_ONE = "66666666-6666-7666-8666-6666666666a1";
const OPTION_TWO = "66666666-6666-7666-8666-6666666666a2";
const MISSING_UUID = "11111111-1111-7111-8111-11111111ffff";

const relay = new FakeRelay();
const clock = new Clock("freshness-ergonomics-test");
let stateDir = "";

function stamp(opType: string, payload: Record<string, unknown>, affected: string[] = []): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR_ID,
    deviceId: "freshness-ergonomics-test",
    hlc: clock.now(),
    affectedNodeIds: affected,
    opType,
    payload,
  });
}

async function seedPage(id: string, title: string, extra: Record<string, unknown> = {}): Promise<void> {
  await relay.append(
    stamp(
      "object.create",
      {
        objectId: id,
        isEmbedded: false,
        classIds: [],
        contentAst: [{ type: "text", text: title }],
        ...extra,
      },
      [id],
    ),
  );
}

function stdinOf(text: string): NodeJS.ReadableStream {
  return Readable.from([Buffer.from(text, "utf8")]);
}

function outboxRowCount(): number {
  const file = join(stateDir, "outbox", `${WS}.db`);
  if (!existsSync(file)) return 0;
  const db = betterSqlite3Backend(file).open();
  const row = db.prepare("SELECT COUNT(*) AS n FROM sync_outbox").get() as { n: number };
  db.close?.();
  return row.n;
}

async function seedSchemas(): Promise<void> {
  await relay.append(
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_TEXT, name: "ergText", type: "text", multi: false }, [SCHEMA_TEXT]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_EMAIL, name: "ergEmail", type: "email", multi: false }, [SCHEMA_EMAIL]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_NUMBER, name: "ergNumber", type: "number", multi: false }, [SCHEMA_NUMBER]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_BOOL, name: "ergBool", type: "boolean", multi: false }, [SCHEMA_BOOL]),
    stamp(
      "propertySchema.create",
      {
        propertySchemaId: SCHEMA_SELECT,
        name: "ergSelect",
        type: "select",
        multi: false,
        options: [
          { id: OPTION_ONE, label: "First" },
          { id: OPTION_TWO, label: "Second" },
        ],
      },
      [SCHEMA_SELECT],
    ),
    stamp(
      "propertySchema.create",
      {
        propertySchemaId: SCHEMA_MULTI_SELECT,
        name: "ergMultiSelect",
        type: "multi_select",
        multi: true,
        options: [
          { id: OPTION_ONE, label: "First" },
          { id: OPTION_TWO, label: "Second" },
        ],
      },
      [SCHEMA_MULTI_SELECT],
    ),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_DATETIME, name: "ergWhen", type: "datetime", multi: false }, [SCHEMA_DATETIME]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_OBJECT, name: "ergLink", type: "object", multi: false }, [SCHEMA_OBJECT]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_ASSET, name: "ergAsset", type: "asset", multi: false }, [SCHEMA_ASSET]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_IMAGE, name: "ergImage", type: "image", multi: false }, [SCHEMA_IMAGE]),
    stamp("propertySchema.create", { propertySchemaId: SCHEMA_NUMBER_MULTI, name: "ergScores", type: "number", multi: true }, [SCHEMA_NUMBER_MULTI]),
  );
}

async function seedDateChain(isoDate: string): Promise<string> {
  const year = yearNodeId(isoDate);
  const month = monthNodeId(isoDate);
  const day = dayNodeId(isoDate);
  await relay.append(
    stamp("object.create", { objectId: year, parentId: null, isEmbedded: false, classIds: ["00000000-0000-0000-0001-000000000003"], contentAst: [{ type: "text", text: "20260000" }] }, [year]),
    stamp("object.create", { objectId: month, parentId: year, isEmbedded: false, classIds: ["00000000-0000-0000-0001-000000000004"], contentAst: [{ type: "text", text: "20261200" }] }, [month]),
    stamp("object.create", { objectId: day, parentId: month, isEmbedded: false, classIds: ["00000000-0000-0000-0001-000000000005"], contentAst: [{ type: "text", text: "20261221" }] }, [day]),
  );
  return day;
}

async function runCli(io: Capture, ...args: string[]): Promise<number> {
  return run(["--server", BASE, "--key", "test-key", "--workspace", WS, ...args], io);
}

async function runWithStdin(io: Capture, stdinText: string, ...args: string[]): Promise<number> {
  io.stdin = stdinOf(stdinText);
  return runCli(io, ...args);
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "notees-cli-freshness-ergonomics-"));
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
    {
      method: "GET",
      pattern: /\/api\/server-info$/,
      status: 200,
      body: () => ({ name: "notees-sync", version: "4.5.0" }),
    },
    {
      method: "GET",
      pattern: /\/api\/operations$/,
      status: 200,
      body: () => ({ operations: [] }),
    },
  );
  rmSync(join(stateDir, "stores"), { recursive: true, force: true });
  rmSync(join(stateDir, "outbox"), { recursive: true, force: true });
});

afterEach(() => {
  relay.responders = [];
});

describe("write-barrier ack default", () => {
  it("object create exits 0 only after the relay acknowledges (envelope on the log)", async () => {
    await seedPage(PARENT_ID, "Barrier parent");
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Barrier page", "--parent", PARENT_ID);
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { id: string };
    const pushedPayloads: Array<Record<string, unknown>> = [];
    for (const batch of relay.batchBodies()) {
      for (const wire of batch.envelopes) {
        pushedPayloads.push((await openTestEnvelope(wire)).payload as Record<string, unknown>);
      }
    }
    // The wire envelope id is separate from the payload's objectId — compare payloads.
    expect(pushedPayloads.map((payload) => payload.objectId)).toContain(machine.id);
    expect(outboxRowCount()).toBe(0);
  });

  it("a relay 500 on push fails the command non-zero with acknowledged:false (durable outbox row survives)", async () => {
    await seedPage(PARENT_ID, "Barrier parent");
    relay.responders.push({
      method: "POST",
      pattern: /\/api\/relay\/v2\/batch$/,
      status: 500,
      body: () => ({ error: "server_error" }),
    });
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Unlucky page", "--parent", PARENT_ID);
    expect(code).toBe(EXIT.network);
    const envelope = JSON.parse(io.stdoutText) as {
      error: { exitCode: number; details: { acknowledged: boolean; pendingIds: string[] } };
    };
    expect(envelope.error.exitCode).toBe(EXIT.network);
    expect(envelope.error.details.acknowledged).toBe(false);
    expect(envelope.error.details.pendingIds.length).toBe(1);
    expect(outboxRowCount()).toBe(1);
  });

  it("--offline queues without the barrier (exit 0, acknowledged:false, one durable outbox row)", async () => {
    await seedPage(NODE_A, "Offline queue host");
    await seedSchemas();
    relay.responders.push({
      method: "POST",
      pattern: /\/api\/relay\/v2\/batch$/,
      status: 500,
      body: () => ({ error: "server_error" }),
    });
    const io = new Capture();
    const code = await runCli(io, "--offline", "--json", "object", "property", "set", NODE_A, "ergText", "queued");
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { acknowledged: boolean; verified: string };
    expect(machine.acknowledged).toBe(false);
    expect(machine.verified).toBe("local");
    expect(outboxRowCount()).toBe(1);
  });
});

describe("--live freshness barrier reporting", () => {
  it("object list --json reports verifiedAtSeq after the barrier verifies the head", async () => {
    await seedPage(NODE_A, "Live listing target");
    const io = new Capture();
    const code = await runCli(io, "--live", "--json", "object", "list", "--q", "Live listing");
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { verifiedAtSeq: number; objects: unknown[] };
    expect(typeof machine.verifiedAtSeq).toBe("number");
    expect(machine.objects.length).toBe(1);
  });

  it("read policy matrix with an unreachable relay head: plain and --live fail non-zero, --allow-degraded proceeds", async () => {
    await seedPage(NODE_A, "Degraded read target");
    // A moving relay head: the first meta reads (bootstrap) see the seeded
    // head; every later poll sees one more op — the freshness barrier can
    // never verify a stable head, so barrier-enforcing reads fail while
    // opt-out reads proceed against the locally verified projection.
    let snapshotCalls = 0;
    relay.responders.push({
      method: "GET",
      pattern: /\/api\/relay\/v2\/snapshot$/,
      status: 200,
      body: () => {
        snapshotCalls += 1;
        return {
          snapshotId: "",
          hasSnapshot: false,
          restoreEpoch: 0,
          upToSeq: null,
          keyEpoch: 0,
          sealed: false,
          oldestSeq: 1,
          latestSeq: snapshotCalls <= 2 ? 1 : 2,
          prunedEnvelopeCount: 0,
        };
      },
    });
    // --live barriers at session open → the unverifiable head fails the command.
    const liveIo = new Capture();
    expect(await runCli(liveIo, "--live", "--json", "object", "get", NODE_A)).toBe(EXIT.domain);
    // Plain read: the per-read barrier fails without an opt-out.
    const plainIo = new Capture();
    expect(await runCli(plainIo, "--json", "object", "get", NODE_A)).toBe(EXIT.domain);
    // --allow-degraded reads proceed against the local projection.
    const degradedIo = new Capture();
    expect(await runCli(degradedIo, "--allow-degraded", "--json", "object", "get", NODE_A)).toBe(EXIT.ok);
    const machine = JSON.parse(degradedIo.stdoutText) as { object: { id: string }; verifiedAtSeq?: number };
    expect(machine.object.id).toBe(NODE_A);
    expect(machine.verifiedAtSeq).toBeUndefined();
    // --offline reads also skip the barrier.
    const offlineIo = new Capture();
    expect(await runCli(offlineIo, "--offline", "--json", "object", "get", NODE_A)).toBe(EXIT.ok);
  });
});

describe("property set --dry-run", () => {
  it("validates shape/scope/select with zero writes on success", async () => {
    await seedPage(NODE_A, "Dry run host");
    await seedSchemas();
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "property", "set", NODE_A, "ergText", "hello world", "--dry-run");
    if (code !== EXIT.ok) { console.error("DRYRUN DBG code=", code, "stdout=", io.stdoutText.slice(0, 600), "stderr=", io.stderrText.slice(0, 600)); }
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText)).toMatchObject({
      valid: true,
      objectId: NODE_A,
      schemaId: SCHEMA_TEXT,
      idx: 0,
      value: "hello world",
      dryRun: true,
    });
    expect(relay.batchBodies().length).toBe(0);
    expect(outboxRowCount()).toBe(0);
  });

  it("select resolution runs under --dry-run with zero writes", async () => {
    await seedPage(NODE_A, "Dry run select host");
    await seedSchemas();
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "property", "set", NODE_A, "ergSelect", "Second", "--dry-run");
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText)).toMatchObject({ valid: true, value: OPTION_TWO });
    expect(relay.batchBodies().length).toBe(0);
  });

  it("an invalid value fails with the exact real error and zero writes", async () => {
    await seedPage(NODE_A, "Dry run invalid host");
    await seedSchemas();
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "property", "set", NODE_A, "ergBool", "not a boolean", "--dry-run");
    expect(code).toBe(EXIT.domain);
    const envelope = JSON.parse(io.stdoutText) as { error: { message: string } };
    expect(envelope.error.message).toContain("boolean");
    expect(relay.batchBodies().length).toBe(0);
    expect(outboxRowCount()).toBe(0);
  });

  it("--batch rejects --dry-run as usage", async () => {
    const io = new Capture();
    const code = await runWithStdin(io, "[]", "--json", "object", "property", "set", "--batch", "--stdin", "--dry-run");
    expect(code).toBe(EXIT.usage);
  });
});

describe("valueShape hints never lie", () => {
  it("every property get valueShape example passes property set --dry-run", { timeout: 60_000 }, async () => {
    await seedPage(NODE_A, "Shape host");
    await seedPage(NODE_B, "Shape target");
    await relay.append(
      stamp("object.create", { objectId: NODE_ASSET, isEmbedded: false, classIds: [ASSET_CLASS_UUID], contentAst: [{ type: "text", text: "asset.bin" }] }, [NODE_ASSET]),
    );
    await seedSchemas();
    const dayId = await seedDateChain("2026-12-21");

    const schemas: Array<{ ref: string; node: string; placeholder?: string; real?: string }> = [
      { ref: "ergText", node: NODE_A },
      { ref: "ergEmail", node: NODE_A },
      { ref: "ergNumber", node: NODE_A },
      { ref: "ergBool", node: NODE_A },
      { ref: "ergSelect", node: NODE_A },
      { ref: "ergMultiSelect", node: NODE_A },
      { ref: "ergWhen", node: NODE_A, placeholder: "<day-node-uuid>", real: dayId },
      { ref: "ergLink", node: NODE_A, placeholder: "<node-uuid>", real: NODE_B },
      { ref: "ergAsset", node: NODE_A, placeholder: "<asset-node-uuid>", real: NODE_ASSET },
      { ref: "ergImage", node: NODE_A },
      { ref: "ergScores", node: NODE_A },
    ];

    for (const { ref, node, placeholder, real } of schemas) {
      const getIo = new Capture();
      expect(await runCli(getIo, "--json", "property", "get", ref)).toBe(EXIT.ok);
      const body = JSON.parse(getIo.stdoutText) as { valueShape: { type: string; example: unknown; notes: string } };
      expect(typeof body.valueShape.notes).toBe("string");
      expect(body.valueShape.notes.length).toBeGreaterThan(0);
      let example = body.valueShape.example;
      if (placeholder !== undefined) {
        const substituted = JSON.stringify(example).replace(placeholder, real ?? placeholder);
        example = JSON.parse(substituted) as unknown;
      }
      const setIo = new Capture();
      const code = await runCli(
        setIo,
        "--json",
        "object",
        "property",
        "set",
        node,
        ref,
        JSON.stringify(example),
        "--dry-run",
      );
      expect(code, `valueShape example for ${ref} must validate (got: ${setIo.stdoutText}${setIo.stderrText})`).toBe(EXIT.ok);
      expect((JSON.parse(setIo.stdoutText) as { valid: boolean }).valid).toBe(true);
    }
    expect(relay.batchBodies().length).toBe(0);
    expect(outboxRowCount()).toBe(0);
  });

  it("property list carries the additive per-schema valueShape hint", async () => {
    await seedSchemas();
    const io = new Capture();
    expect(await runCli(io, "--json", "property", "list")).toBe(EXIT.ok);
    const body = JSON.parse(io.stdoutText) as {
      propertySchemas: Array<{ id: string; valueShape?: { type: string; example: unknown; notes: string } }>;
    };
    const withShape = body.propertySchemas.filter((schema) => schema.valueShape !== undefined);
    expect(withShape.length).toBe(body.propertySchemas.length);
  });
});

describe("object create --if-absent", () => {
  it("requires a collision scope (--parent and/or --class)", async () => {
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Scopeless", "--if-absent");
    expect(code).toBe(EXIT.usage);
  });

  it("requires --name", async () => {
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--parent", PARENT_ID, "--if-absent");
    expect(code).toBe(EXIT.usage);
  });

  it("returns the existing node with created:false and zero ops when exactly one matches", async () => {
    await seedPage(PARENT_ID, "Parent");
    await seedPage(NODE_A, "Acme", { parentId: PARENT_ID });
    const before = relay.batchBodies().length;
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Acme", "--parent", PARENT_ID, "--if-absent");
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { id: string; created: boolean };
    expect(machine.id).toBe(NODE_A);
    expect(machine.created).toBe(false);
    expect(relay.batchBodies().length).toBe(before);
  });

  it("creates with created:true when no live node matches", async () => {
    await seedPage(PARENT_ID, "Parent");
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Novel", "--parent", PARENT_ID, "--if-absent");
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { id: string; created: boolean; object: { name?: string } };
    expect(machine.created).toBe(true);
    expect(machine.object.name).toBe("Novel");
  });

  it("exact case-sensitive match by default; --ignore-case returns the existing node", async () => {
    await seedPage(PARENT_ID, "Parent");
    await seedPage(NODE_A, "Acme", { parentId: PARENT_ID });
    // Exact (default): different case creates a new node.
    const exactIo = new Capture();
    expect(await runCli(exactIo, "--json", "object", "create", "--name", "acme", "--parent", PARENT_ID, "--if-absent")).toBe(EXIT.ok);
    expect((JSON.parse(exactIo.stdoutText) as { created: boolean }).created).toBe(true);
    // --ignore-case on a title that exists only in one casing → the same node.
    await seedPage(NODE_B, "Beta", { parentId: PARENT_ID });
    const ciIo = new Capture();
    expect(await runCli(ciIo, "--json", "object", "create", "--name", "beta", "--parent", PARENT_ID, "--if-absent", "--ignore-case")).toBe(EXIT.ok);
    const ci = JSON.parse(ciIo.stdoutText) as { id: string; created: boolean };
    expect(ci.id).toBe(NODE_B);
    expect(ci.created).toBe(false);
  });

  it("refuses to pick silently on multiple matches — exit 4 with details.candidates", async () => {
    await seedPage(PARENT_ID, "Parent");
    await seedPage(NODE_A, "Dup", { parentId: PARENT_ID });
    await seedPage(NODE_B, "Dup", { parentId: PARENT_ID });
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Dup", "--parent", PARENT_ID, "--if-absent");
    expect(code).toBe(EXIT.conflict);
    const envelope = JSON.parse(io.stdoutText) as {
      error: { details: { candidates: Array<{ id: string; name: string | null }> } };
    };
    expect(envelope.error.details.candidates.length).toBe(2);
    expect(envelope.error.details.candidates.map((c) => c.id).sort()).toEqual([NODE_A, NODE_B].sort());
  });

  it("class-scoped matching requires every scoped class on the candidate", async () => {
    const classId = "77777777-7777-7777-8777-777777777777";
    await seedPage(PARENT_ID, "Parent");
    await seedPage(NODE_A, "Carrier", { parentId: PARENT_ID, classIds: [classId] });
    await seedPage(NODE_B, "Carrier", { parentId: PARENT_ID });
    // Two plain "Carrier" nodes, only one with the class → class scope disambiguates.
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "create", "--name", "Carrier", "--parent", PARENT_ID, "--class", classId, "--if-absent");
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { id: string; created: boolean };
    expect(machine.id).toBe(NODE_A);
    expect(machine.created).toBe(false);
    // Without the class scope the same title is ambiguous.
    const ambIo = new Capture();
    expect(await runCli(ambIo, "--json", "object", "create", "--name", "Carrier", "--parent", PARENT_ID, "--if-absent")).toBe(EXIT.conflict);
  });
});

describe("object update --batch --stdin", () => {
  it("applies valid entries in input order and exits 0 (objectId alias honored)", async () => {
    await seedPage(NODE_A, "Update A");
    await seedPage(NODE_B, "Update B");
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { id: NODE_A, name: "Renamed A" },
        { objectId: NODE_B, color: "red" },
      ]),
      "--json",
      "object",
      "update",
      "--batch",
      "--stdin",
    );
    expect(code).toBe(EXIT.ok);
    const machine = JSON.parse(io.stdoutText) as { updated: number; ids: string[]; failures: unknown[] };
    expect(machine.updated).toBe(2);
    expect(machine.ids).toEqual([NODE_A, NODE_B]);
    expect(machine.failures).toEqual([]);
    const verify = new Capture();
    expect(await runCli(verify, "--json", "object", "get", NODE_A)).toBe(EXIT.ok);
    expect((JSON.parse(verify.stdoutText) as { object: { name?: string } }).object.name).toBe("Renamed A");
  });

  it("structural pre-validation exits 2 before ANY write", async () => {
    await seedPage(NODE_A, "Pre validation");
    const before = relay.batchBodies().length;
    const io = new Capture();
    const code = await runWithStdin(io, JSON.stringify([{ name: "no id here" }]), "--json", "object", "update", "--batch", "--stdin");
    expect(code).toBe(EXIT.usage);
    expect(relay.batchBodies().length).toBe(before);
  });

  it("malformed entry contentAst exits 2 with zero writes", async () => {
    await seedPage(NODE_A, "Grammar guard");
    const before = relay.batchBodies().length;
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([{ id: NODE_A, contentAst: [{ type: "mention", text: "captured text is retired" }] }]),
      "--json",
      "object",
      "update",
      "--batch",
      "--stdin",
    );
    expect(code).toBe(EXIT.usage);
    expect(relay.batchBodies().length).toBe(before);
  });

  it("default mode collects per-item failures, applies the valid entries, exits 1", async () => {
    await seedPage(NODE_A, "Batch A");
    await seedPage(NODE_B, "Batch B");
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { id: NODE_A, name: "Batch A renamed" },
        { id: MISSING_UUID, name: "Never lands" },
        { id: NODE_B, name: "Batch B renamed" },
      ]),
      "--json",
      "object",
      "update",
      "--batch",
      "--stdin",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      updated: number;
      ids: string[];
      failures: Array<{ index: number; error: string }>;
    };
    expect(machine.updated).toBe(2);
    expect(machine.ids).toEqual([NODE_A, NODE_B]);
    expect(machine.failures.length).toBe(1);
    expect(machine.failures[0]!.index).toBe(1);
  });

  it("--stop-on-error aborts the remaining entries and marks them skipped", async () => {
    await seedPage(NODE_A, "Stop A");
    await seedPage(NODE_B, "Stop B");
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { id: NODE_A, name: "Stop A renamed" },
        { id: MISSING_UUID, name: "Never lands" },
        { id: NODE_B, name: "Stop B stays" },
      ]),
      "--json",
      "object",
      "update",
      "--batch",
      "--stdin",
      "--stop-on-error",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      updated: number;
      ids: string[];
      failures: Array<{ index: number; error: string }>;
    };
    expect(machine.updated).toBe(1);
    expect(machine.ids).toEqual([NODE_A]);
    expect(machine.failures.length).toBe(2);
    expect(machine.failures[1]!.index).toBe(2);
    expect(machine.failures[1]!.error).toContain("skipped");
  });

  it("non-array or empty stdin exits 2", async () => {
    const io = new Capture();
    expect(await runWithStdin(io, "{}" , "--json", "object", "update", "--batch", "--stdin")).toBe(EXIT.usage);
    const io2 = new Capture();
    expect(await runWithStdin(io2, "[]", "--json", "object", "update", "--batch", "--stdin")).toBe(EXIT.usage);
  });
});

describe("property set --batch failure model (pinned by the multi-slot incident)", () => {
  it("an unknown schema name fails its item explicitly in default mode (never writes schema-less)", async () => {
    await seedPage(NODE_A, "Batch property host");
    await seedSchemas();
    const io = new Capture();
    const code = await runWithStdin(
      io,
      JSON.stringify([
        { objectId: NODE_A, schema: "ergText", value: "fine", idx: 0 },
        { objectId: NODE_A, schema: "no-such-schema-name", value: "orphan", idx: 0 },
      ]),
      "--json",
      "object",
      "property",
      "set",
      "--batch",
      "--stdin",
    );
    expect(code).toBe(EXIT.domain);
    const machine = JSON.parse(io.stdoutText) as {
      results: Array<{ index: number; ok: boolean }>;
      failures: Array<{ index: number; error: string }>;
    };
    expect(machine.results.filter((r) => r.ok).length).toBe(1);
    expect(machine.failures.length).toBe(1);
    expect(machine.failures[0]!.index).toBe(1);
    expect(machine.failures[0]!.error).toContain("no property schema named");
  });
});
