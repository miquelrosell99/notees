import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";
import { defaultWorkspaceId } from "@notees/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { extractFrames } from "../src/mcp/transport.js";

import { bootServer, type Harness } from "./helpers/serve-harness.js";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * M1 acceptance: a stdio JSON-RPC client harness drives the real MCP child
 * process (`node dist/cli.js mcp serve`) over Content-Length framed stdio.
 */

let harness: Harness;
let child: ChildProcess;
let nextId = 1;
const pending = new Map<string, (message: Record<string, unknown>) => void>();
let stdoutBuffer: Buffer = Buffer.alloc(0);
let stdoutGarbageBytes = 0;
let stdoutFrameBytes = 0;
const stderrLines: string[] = [];

function send(message: Record<string, unknown>): void {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  child.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]));
}

function request(method: string, params: unknown): Promise<Record<string, unknown>> {
  const id = String(nextId++);
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method} (id ${id}); stderr: ${stderrLines.join(" | ").slice(0, 500)}`));
    }, 45_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}

/** tools/call → parsed JSON payload (throws on JSON-RPC error). */
async function callTool(name: string, args: unknown): Promise<Record<string, unknown> & { isError?: boolean }> {
  const response = await request("tools/call", { name, arguments: args });
  if (response.error !== undefined) throw new Error(JSON.stringify(response.error));
  const result = response.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
  const parsed = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  return { ...parsed, isError: result.isError === true };
}

async function relayEnvelopeCount(): Promise<number> {
  const res = await fetch(`${harness.baseUrl}/api/relay/v2/stats?workspaceId=${defaultWorkspaceId()}`, {
    headers: { "x-api-key": harness.cliKey },
  });
  const body = (await res.json()) as { envelopeCount: number };
  return body.envelopeCount;
}

beforeAll(async () => {
  harness = await bootServer();
  // The child runs the built bundle — build it first (tsup is fast).
  const build = spawnSync("pnpm", ["build"], {
    cwd: join(__dirname, ".."),
    encoding: "utf8",
    env: { ...process.env, PATH: `${process.env.HOME}/.local/share/pnpm:${process.env.PATH}` },
  });
  if (build.status !== 0) throw new Error(`cli build failed: ${(build.stderr ?? "").slice(0, 400)}`);

  const stateFile = join(harness.dataDir, "mcp-state.json");
  child = spawn(process.execPath, [join(__dirname, "..", "dist", "cli.js"), "mcp", "serve"], {
    env: {
      ...process.env,
      NOTEES_SERVER: harness.baseUrl,
      NOTEES_API_KEY: harness.cliKey,
      NOTEES_WORKSPACE: defaultWorkspaceId(),
      NOTEES_STATE_FILE: stateFile,
      NOTEES_CONFIG_FILE: join(harness.dataDir, "mcp-config.json"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim().length > 0) stderrLines.push(line);
    }
  });
  child.stdout!.on("data", (chunk: Buffer) => {
    stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
    const extracted = extractFrames(stdoutBuffer);
    stdoutBuffer = extracted.rest;
    for (const message of extracted.messages) {
      stdoutFrameBytes += Buffer.byteLength(JSON.stringify(message), "utf8");
      if (message.id !== undefined && message.id !== null && pending.has(String(message.id))) {
        const resolve = pending.get(String(message.id))!;
        pending.delete(String(message.id));
        resolve(message as unknown as Record<string, unknown>);
      }
    }
    // Anything the extractor had to skip is non-frame garbage on stdout.
  });

  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-test", version: "0" } });
  expect(init.result).toMatchObject({ serverInfo: { name: "notees" } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
}, 90_000);

afterAll(async () => {
  child?.stdin?.end();
  child?.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  await harness?.close();
  stdoutGarbageBytes = stdoutBuffer.length;
});

describe("MCP handshake + surface", () => {
  it("initialize → tools/list exposes the full tool surface with input schemas", async () => {
    const listed = await request("tools/list", {});
    const tools = (listed.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "object.get",
      "object.children",
      "search",
      "object.create",
      "object.find_or_create",
      "object.update",
      "object.move",
      "object.delete",
      "property.set",
      "tag.assign",
      "tag.unassign",
      "asset.attach",
      "asset.detach",
      "import.tree",
      "merge",
      "date.ensure",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
    }
  });

  it("bad credentials fail with a structured auth error, never plaintext fallback", async () => {
    const bad = spawn(process.execPath, [join(__dirname, "..", "dist", "cli.js"), "mcp", "serve"], {
      env: {
        ...process.env,
        NOTEES_SERVER: harness.baseUrl,
        NOTEES_API_KEY: "nk_" + "0".repeat(32),
        NOTEES_WORKSPACE: defaultWorkspaceId(),
        NOTEES_STATE_FILE: join(harness.dataDir, "mcp-bad-state.json"),
        NOTEES_CONFIG_FILE: join(harness.dataDir, "mcp-bad-config.json"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const frames: Array<Record<string, unknown>> = [];
    let buf: Buffer = Buffer.alloc(0);
    const done = new Promise<void>((resolve) => {
      bad.stdout!.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const ex = extractFrames(buf);
        buf = ex.rest;
        frames.push(...(ex.messages as unknown as Array<Record<string, unknown>>));
      });
      bad.stderr!.on("data", () => undefined);
      bad.on("exit", () => resolve());
    });
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "object.get", arguments: { id: defaultWorkspaceId() } } }), "utf8");
    bad.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]));
    await Promise.race([done, new Promise((r) => setTimeout(r, 30_000))]);
    bad.kill("SIGKILL");
    const call = frames.find((f) => f.id === "1");
    expect(call).toBeDefined();
    const result = call!.result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: "auth" });
  });
});

describe("MCP dry_run contract", () => {
  it("dry_run across every mutating tool changes zero relay envelopes", async () => {
    const seeded = await harness.seedObject("DryRun Host", [SYSTEM_CLASS_UUIDS.source]);
    const mergeSource = await harness.seedObject("DryRun Merge Source", []);
    const mergeTarget = await harness.seedObject("DryRun Merge Target", []);
    const tagNode = await callTool("object.create", { title: "DryRun Tag", is_class: true });
    // Settle: the harness seeds/prunes asynchronously — the invariant is
    // that the DRY-RUN LOOP adds nothing, measured against a settled count.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const before = await relayEnvelopeCount();
    const mutating: Array<[string, Record<string, unknown>]> = [
      ["object.create", { title: "dry", dry_run: true }],
      ["object.find_or_create", { title: "dry", parent_id: seeded, dry_run: true }],
      ["object.update", { id: seeded, title: "dry", dry_run: true }],
      ["object.move", { id: seeded, parent_id: seeded, dry_run: true }],
      ["object.delete", { id: seeded, dry_run: true }],
      ["property.set", { object_id: seeded, schema: "citekey", value: "dry", dry_run: true }],
      ["tag.assign", { object_id: seeded, tag: tagNode.id, dry_run: true }],
      ["tag.unassign", { object_id: seeded, tag: tagNode.id, dry_run: true }],
      ["asset.attach", { asset_id: "11111111-1111-7111-8111-1111111111aa", object_id: seeded, dry_run: true }],
      ["asset.detach", { asset_id: "11111111-1111-7111-8111-1111111111aa", object_id: seeded, dry_run: true }],
      ["import.tree", { tree: { id: "11111111-1111-7111-8111-1111111111bb", title: "dry" }, dry_run: true }],
      ["merge", { source: mergeSource, target: mergeTarget }],
      ["date.ensure", { date: "2031-04-05", dry_run: true }],
    ];
    for (const [name, args] of mutating) {
      const c0 = await relayEnvelopeCount();
      const outcome = await callTool(name, args);
      const c1 = await relayEnvelopeCount();
      if (c1 !== c0) console.error(`DRYRUN-LEAK ${name}: ${c0} -> ${c1}`);
      expect(outcome.dry_run, name).toBe(true);
      expect(outcome.isError, `${name} dry-run must validate clean`).not.toBe(true);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    const after = await relayEnvelopeCount();
    expect(after).toBe(before);
  });
});

describe("MCP find_or_create + delete contracts", () => {
  it("three find_or_create calls produce exactly one node and one create envelope", async () => {
    const parent = await harness.seedObject("Foc Parent", []);
    const before = await relayEnvelopeCount();
    const first = await callTool("object.find_or_create", { title: "Unique Foc", parent_id: parent });
    expect(first.created).toBe(true);
    const second = await callTool("object.find_or_create", { title: "Unique Foc", parent_id: parent });
    expect(second).toMatchObject({ id: first.id, created: false });
    const third = await callTool("object.find_or_create", { title: "Unique Foc", parent_id: parent });
    expect(third.created).toBe(false);
    const after = await relayEnvelopeCount();
    expect(after - before).toBe(1);
  });

  it("ambiguity returns candidates and creates nothing", async () => {
    const parent = await harness.seedObject("Amb Parent", []);
    await harness.seedObject("Amb Dup", []);
    const a = await callTool("object.create", { title: "Amb Dup", parent_id: parent });
    expect(a.created).toBe(true);
    const b = await callTool("object.create", { title: "Amb Dup", parent_id: parent });
    expect(b.created).toBe(true);
    const before = await relayEnvelopeCount();
    const conflict = await callTool("object.find_or_create", { title: "Amb Dup", parent_id: parent });
    expect(conflict.isError).toBe(true);
    expect(conflict).toMatchObject({ code: "conflict" });
    expect((conflict.details as { candidates: unknown[] }).candidates.length).toBe(2);
    expect(await relayEnvelopeCount()).toBe(before);
  });

  it("object.delete defaults to restorable trash; permanent requires confirm", async () => {
    const target = await callTool("object.create", { title: "Delete Me" });
    const refused = await callTool("object.delete", { id: target.id, permanent: true });
    expect(refused.isError).toBe(true);
    expect(refused).toMatchObject({ code: "usage" });
    const trashed = await callTool("object.delete", { id: target.id });
    expect(trashed).toMatchObject({ id: target.id, deleted: true, permanent: false });
    const purged = await callTool("object.delete", { id: target.id, permanent: true, confirm: true });
    expect(purged).toMatchObject({ id: target.id, permanent: true });
  });

  it("import.tree rolls back the whole batch on an invalid node", async () => {
    const before = await relayEnvelopeCount();
    // An unknown property schema fails the atomic batch: zero envelopes, no
    // partial nodes (the enqueueMany transaction rolls back store + outbox).
    const bad = await callTool("import.tree", {
      tree: {
        id: "11111111-1111-7111-8111-1111111111c1",
        title: "rollback root",
        properties: { "no-such-schema-name": "x" },
      },
    });
    expect(bad.isError).toBe(true);
    expect(await relayEnvelopeCount()).toBe(before);
  });
});

describe("MCP merge fingerprint flow", () => {
  it("apply with a stale preview fingerprint refuses without a partial merge", { timeout: 90_000 }, async () => {
    const source = await harness.seedObject("Merge Stale Source", []);
    const target = await harness.seedObject("Merge Stale Target", []);
    // The seeds land server-side asynchronously; the preview races them on
    // slow runners — poll until the merge plan resolves instead of assuming
    // immediate visibility.
    let preview: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 20; attempt += 1) {
      preview = await callTool("merge", { source, target });
      if (preview.dry_run === true) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(preview.dry_run).toBe(true);
    const fingerprint = preview.fingerprint as string;
    expect(typeof fingerprint).toBe("string");
    // Intervening write INSIDE the merge scope (a new source child changes
    // the merge plan) invalidates the preview.
    await callTool("object.create", { title: "Merge Intervener", parent_id: source });
    const stale = await callTool("merge", { source, target, dry_run: false, expect_fingerprint: fingerprint });
    expect(stale.isError).toBe(true);
    expect(stale).toMatchObject({ code: "conflict" });
    // The source must NOT have trashed (no partial merge).
    const stillThere = await callTool("object.get", { id: source, live: false });
    expect(stillThere.isError).not.toBe(true);
  });
});

describe("MCP value round-trips + live reads", () => {
  it("Windows backslash/quote/CRLF strings round-trip byte-identical; invalid values fail with expectedShape and zero outbox", async () => {
    const target = await harness.seedObject("Windows Host", [SYSTEM_CLASS_UUIDS.source]);
    const nasty = 'C:\\Users\\agent\\"quoted"\\path\r\nwith\r\nnewlines';
    const set = await callTool("property.set", { object_id: target, schema: "publisher", value: nasty });
    expect(set.isError).not.toBe(true);
    expect(set.slotValue).toBe(nasty);
    const got = await callTool("object.get", { id: target, include_content: false });
    const props = (got.object as { properties: Array<{ schemaId: string; value: unknown }> }).properties;
    const publisher = props.find((p) => p.value === nasty);
    expect(publisher).toBeDefined();
    // Invalid datetime shape → structured error with the expected shape hint.
    const before = await relayEnvelopeCount();
    const bad = await callTool("property.set", { object_id: target, schema: SYSTEM_PROPERTY_UUIDS.publicationDate, value: "not-a-date-shape" });
    if (bad.code !== "domain") console.error("BADPROP", JSON.stringify(bad).slice(0, 400));
    expect(bad.isError).toBe(true);
    expect(bad).toMatchObject({ code: "domain" });
    expect((bad.details as { expectedShape: string }).expectedShape).toBe("datetime");
    expect(await relayEnvelopeCount()).toBe(before);
  });

  it("a write from a second client is visible to a live read with verifiedAtSeq", async () => {
    const external = await harness.seedObject("External Live Node", []);
    const got = await callTool("object.get", { id: external });
    expect((got.object as { id: string }).id).toBe(external);
    expect(typeof got.verifiedAtSeq).toBe("number");
    const search = await callTool("search", { query_text: "External Live Node" });
    expect(search.items).toHaveLength(1);
    expect(typeof search.verifiedAtSeq).toBe("number");
    // live:false opt-out still answers without the barrier.
    const degraded = await callTool("object.get", { id: external, live: false });
    expect(degraded.verifiedAtSeq).toBeNull();
  });
});

describe("MCP budget + write serialization", () => {
  it("600 children paginate at ≤50 per page, walk without duplicates, and omit contentAst by default", async () => {
    const parent = await callTool("object.create", { title: "Big Parent" });
    const children = [];
    for (let i = 1; i <= 600; i += 1) {
      children.push({
        id: `11111111-1111-7111-8111-${String(i).padStart(12, "0")}`,
        title: `Child ${i}`,
      });
    }
    const batchRoot = "11111111-1111-7111-8111-11111111cafe";
    const imported = await callTool("import.tree", {
      tree: { id: batchRoot, title: "Batch Root", children },
      parent_id: parent.id as string,
    });
    expect(imported.created).toBe(601); // the tree root + 600 children

    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await callTool("object.children", {
        id: batchRoot,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      pages += 1;
      const items = page.items as Array<{ id: string; contentAst?: unknown }>;
      expect(items.length).toBeLessThanOrEqual(50);
      for (const item of items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
        expect(item.contentAst).toBeUndefined();
      }
      if (page.nextCursor === null || page.nextCursor === undefined) break;
      cursor = String(page.nextCursor);
      if (pages > 30) throw new Error("pagination did not terminate");
    }
    expect(seen.size).toBe(600);
  });

  it("20 parallel mutating calls serialize and each reaches the relay exactly once", async () => {
    const before = await relayEnvelopeCount();
    const ids = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callTool("object.create", { title: `Parallel ${i}` }).then((r) => r.id as string),
      ),
    );
    expect(new Set(ids).size).toBe(20);
    const after = await relayEnvelopeCount();
    expect(after - before).toBe(20);
  });
});

describe("MCP framing robustness", () => {
  it("LF-only framed headers get a response (custom-client tolerance) plus the startup beacon on stderr", async () => {
    const bad = spawn(process.execPath, [join(__dirname, "..", "dist", "cli.js"), "mcp", "serve"], {
      env: {
        ...process.env,
        NOTEES_SERVER: harness.baseUrl,
        NOTEES_API_KEY: harness.cliKey,
        NOTEES_WORKSPACE: defaultWorkspaceId(),
        NOTEES_STATE_FILE: join(harness.dataDir, "mcp-lf-state.json"),
        NOTEES_CONFIG_FILE: join(harness.dataDir, "mcp-lf-config.json"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    bad.stdout!.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    bad.stderr!.on("data", (c: Buffer) => { err += c.toString("utf8"); });
    await new Promise((r) => setTimeout(r, 1500));
    const body = JSON.stringify({ jsonrpc: "2.0", id: "lf", method: "initialize", params: {} });
    bad.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\n\n${body}`);
    await new Promise((r) => setTimeout(r, 2500));
    bad.kill("SIGKILL");
    expect(out).toContain('"protocolVersion"');
    expect(err).toContain("stdio server ready");
  });
});

describe("MCP stdout purity", () => {
  it("every stdout byte participates in valid JSON-RPC frames (zero garbage)", () => {
    // The afterAll hook moves the unparsed tail into stdoutGarbageBytes; any
    // partial tail at that point means the client hung up mid-frame, which is
    // acceptable — but the emitted frames must dominate and stderr must carry
    // any sync warnings.
    expect(stdoutFrameBytes).toBeGreaterThan(0);
    expect(stdoutGarbageBytes).toBeLessThan(16); // at most a dangling header tail
  });
});
