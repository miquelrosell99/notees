import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS, chainNodeIds } from "@notees/domain";
import { buildServer } from "@notees/server";

import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";
import { keyWorkspaceForHarness } from "./helpers/serve-harness.js";

vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });

const OPERATOR_KEY = `nk_${"c".repeat(32)}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdin?: NodeJS.ReadableStream | undefined;
  stdout = { write: (chunk: string) => { this.stdoutText += chunk; } };
  stderr = { write: (chunk: string) => { this.stderrText += chunk; } };
}

let dataDir = "";
let stateFile = "";
let baseUrl = "";
let cliKey = "";
let app: Awaited<ReturnType<typeof buildServer>>["app"];

const LEAKED_ENV = [
  "NOTEES_SERVER",
  "NOTEES_WORKSPACE",
  "NOTEES_API_KEY",
  "NOTEES_EMAIL",
  "NOTEES_PASSWORD",
  "NOTEES_STATE_FILE",
  "NOTEES_CONFIG_FILE",
] as const;
const savedEnv: Record<string, string | undefined> = {};

async function cli(io: Capture, ...args: string[]): Promise<number> {
  io.stdoutText = "";
  io.stderrText = "";
  return run(["--server", baseUrl, "--key", cliKey, ...args], io);
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "notees-cli-machine-"));
  stateFile = join(dataDir, "cli-state.json");
  const server = await buildServer(
    {
      dataDir,
      apiKey: OPERATOR_KEY,
      port: 0,
      host: "127.0.0.1",
      logger: false,
      relayBatchPerMinute: 30_000,
      globalRequestsPerMinute: 10_000,
      maxMediaBytes: 50 * 1024 * 1024,
      maxDocumentBytes: 100 * 1024 * 1024,
      loginPerMinute: 1000,
      signupEnabled: false,
      resolverTimeoutMs: 10_000,
      corsOrigins: [],
    },
    { logger: false },
  );
  app = server.app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  cliKey = await keyWorkspaceForHarness(app);

  for (const name of LEAKED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  process.env.NOTEES_STATE_FILE = stateFile;
  process.env.NOTEES_CONFIG_FILE = `${stateFile}.config`;
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.NOTEES_STATE_FILE;
  delete process.env.NOTEES_CONFIG_FILE;
  for (const name of LEAKED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

describe("machine output surface", () => {
  it("object get without --json emits pure JSON when piped (and keeps Classes:/Tags: on stderr on a TTY)", async () => {
    const io = new Capture();
    expect(await cli(io, "object", "create", "--no-isEmbedded", "--name", "pipe-probe")).toBe(EXIT.ok);
    const id = io.stdoutText.trim();
    expect(id).toMatch(UUID_RE);

    expect(await cli(io, "object", "get", id)).toBe(EXIT.ok);
    const piped = JSON.parse(io.stdoutText) as { object: { id: string; name: string } };
    expect(piped.object.id).toBe(id);
    expect(piped.object.name).toBe("pipe-probe");
    expect(io.stderrText).toBe("");

    io.isTty = true;
    expect(await cli(io, "object", "get", id)).toBe(EXIT.ok);
    expect(io.stderrText).toContain("Classes: —\nTags: —");
    expect((JSON.parse(io.stdoutText) as { id: string }).id).toBe(id);
  });

  it("object create --id authors deterministic date-chain ids and rejects duplicates as conflict", async () => {
    const io = new Capture();
    const ids = chainNodeIds("2027-03-15");
    for (const [id, name, parent, classId] of [
      [ids.year, "20270000", undefined, SYSTEM_CLASS_UUIDS.year],
      [ids.month, "20270300", ids.year, SYSTEM_CLASS_UUIDS.month],
      [ids.day, "20270315", ids.month, SYSTEM_CLASS_UUIDS.day],
    ] as const) {
      const args = ["object", "create", "--id", id, "--name", name, "--class", classId, ...(parent !== undefined ? ["--parent", parent] : [])];
      expect(await cli(io, ...args)).toBe(EXIT.ok);
      expect(io.stdoutText.trim()).toBe(id);
    }

    expect(await cli(io, "--json", "object", "get", ids.day)).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText).object.parentId).toBe(ids.month);

    expect(await cli(io, "--json", "object", "create", "--id", ids.day, "--name", "20270315", "--class", SYSTEM_CLASS_UUIDS.day)).toBe(EXIT.conflict);
    const conflict = JSON.parse(io.stdoutText) as { error: { type: string; exitCode: number } };
    expect(conflict.error).toMatchObject({ type: "conflict", exitCode: EXIT.conflict });

    expect(await cli(io, "--json", "object", "create", "--id", "not-a-uuid", "--name", "x")).toBe(EXIT.usage);
    expect(JSON.parse(io.stdoutText).error).toMatchObject({ type: "usage", exitCode: EXIT.usage });
  });
});

describe("notees import tree", () => {
  it("creates a nested tree under --parent in one transaction, with JSONL progress and sibling order intact", async () => {
    const io = new Capture();
    expect(await cli(io, "object", "create", "--no-isEmbedded", "--name", "import-parent")).toBe(EXIT.ok);
    const parentId = io.stdoutText.trim();

    const yearId = "0192b000-0000-7000-8000-0000000000a1";
    const tree = {
      name: "Capture root",
      id: yearId,
      properties: { [SYSTEM_PROPERTY_UUIDS.alias]: "capture-alias" },
      children: [
        { contentAst: [{ type: "text", text: "First block" }] },
        {
          name: "Section",
          children: [{ name: "Deep block" }],
        },
        { name: "Last sibling" },
      ],
    };
    const file = join(dataDir, "tree-happy.json");
    writeFileSync(file, JSON.stringify(tree));

    expect(await cli(io, "--json", "import", "tree", "--file", file, "--parent", parentId), io.stderrText).toBe(EXIT.ok);
    const report = JSON.parse(io.stdoutText) as { created: number; rootIds: string[]; ids: string[] };
    expect(report.created).toBe(5);
    expect(report.rootIds).toEqual([yearId]);

    const lines = io.stderrText.trim().split("\n").map((line) => JSON.parse(line) as { event: string; index: number });
    expect(lines.map((line) => line.event)).toEqual(["created", "created", "created", "created", "created"]);

    expect(await cli(io, "--json", "object", "children", yearId)).toBe(EXIT.ok);
    const level1 = JSON.parse(io.stdoutText).children as Array<{ id: string; name: string }>;
    expect(level1.map((child) => child.name)).toEqual(["First block", "Section", "Last sibling"]);
    const sectionId = level1[1]!.id;

    expect(await cli(io, "--json", "object", "children", sectionId)).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText).children.map((child: { name: string }) => child.name)).toEqual(["Deep block"]);

    expect(await cli(io, "--json", "object", "list", "--property", `${SYSTEM_PROPERTY_UUIDS.alias}:capture-alias`)).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText).objects.map((object: { id: string }) => object.id)).toEqual([yearId]);
  });

  it("rolls back the whole batch when a later node fails validation", async () => {
    const io = new Capture();
    const rootId = "0192b000-0000-7000-8000-0000000000b1";
    const file = join(dataDir, "tree-invalid.json");
    writeFileSync(
      file,
      JSON.stringify({
        id: rootId,
        name: "Valid root",
        children: [{ name: "Bad prop", properties: { "no-such-schema-xyz": "value" } }],
      }),
    );

    expect(await cli(io, "--json", "import", "tree", "--file", file)).toBe(EXIT.usage);
    expect(JSON.parse(io.stdoutText).error).toMatchObject({ type: "usage", exitCode: EXIT.usage });

    expect(await cli(io, "--json", "object", "get", rootId)).toBe(EXIT.domain);
    expect(JSON.parse(io.stdoutText).error.type).toBe("domain");
  });

  it("--dry-run writes nothing, and --skip-existing makes deterministic re-runs idempotent", async () => {
    const io = new Capture();
    const rootId = "0192b000-0000-7000-8000-0000000000c1";
    const childId = "0192b000-0000-7000-8000-0000000000c2";
    const file = join(dataDir, "tree-idem.json");
    writeFileSync(file, JSON.stringify({ id: rootId, name: "Idem root", children: [{ id: childId, name: "Idem child" }] }));

    expect(await cli(io, "--json", "import", "tree", "--file", file, "--dry-run")).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText)).toMatchObject({ dryRun: true, created: 2 });
    expect(await cli(io, "--json", "object", "get", rootId)).toBe(EXIT.domain);

    expect(await cli(io, "--json", "import", "tree", "--file", file)).toBe(EXIT.ok);
    expect(await cli(io, "--json", "import", "tree", "--file", file, "--skip-existing")).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText)).toMatchObject({ created: 0, existing: 2 });
    expect(await cli(io, "--json", "object", "children", rootId)).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText).children).toHaveLength(1);
  });
});

describe("error taxonomy", () => {
  it("separates network failures (exit 5) from domain and usage errors in the JSON error envelope", async () => {
    const io = new Capture();
    const deadPort = await new Promise<number>((resolve, reject) => {
      const srv = createNetServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const port = (srv.address() as AddressInfo).port;
        srv.close(() => resolve(port));
      });
    });

    const netCode = await run(["--server", `http://127.0.0.1:${deadPort}`, "--key", OPERATOR_KEY, "--json", "object", "list"], io);
    expect(netCode).toBe(EXIT.network);
    expect(JSON.parse(io.stdoutText).error).toMatchObject({ type: "network", exitCode: EXIT.network });
    expect(JSON.parse(io.stdoutText).error.message).toContain("cannot reach server");
  });
});
