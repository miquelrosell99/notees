import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { dayNodeId, monthNodeId, yearNodeId } from "@notees/domain";
import { Clock, newEnvelope, type Envelope } from "@notees/protocol";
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

const BASE = "http://notees-mock.test";
const WORKSPACE_ID = DEFAULT_WORKSPACE_ID;
const ORG_ID = "11111111-1111-7111-8111-111111111111";
const BLOCK_ID = "22222222-2222-7222-8222-222222222222";
const TAG_ID = "33333333-3333-7333-8333-333333333333";
const ASSET_ID = "44444444-4444-7444-8444-444444444444";
const SCHEMA_NOTES = "55555555-5555-7555-8555-555555555555";
const SCHEMA_NAME_PROP = "66666666-6666-7666-8666-666666666666";
const ACTOR_ID = "99999999-8888-4777-8666-555555555555";

const relay = new FakeRelay();
const clock = new Clock("agent-ergonomics-test");
let stateDir = "";

function stamp(opType: string, payload: Record<string, unknown>, affected: string[] = []): Envelope {
  return newEnvelope({
    workspaceId: WORKSPACE_ID,
    actorId: ACTOR_ID,
    deviceId: "agent-ergonomics-test",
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

async function openedOps(): Promise<Array<{ opType: string; payload: Record<string, unknown> }>> {
  const out: Array<{ opType: string; payload: Record<string, unknown> }> = [];
  for (const batch of relay.batchBodies()) {
    for (const wire of batch.envelopes) {
      const opened = await openTestEnvelope(wire);
      out.push({ opType: opened.opType, payload: opened.payload });
    }
  }
  return out;
}

function stdinOf(text: string): NodeJS.ReadableStream {
  return Readable.from([Buffer.from(text, "utf8")]);
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "notees-cli-agent-ergonomics-test-"));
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
});

afterEach(() => {
  relay.responders = [];
});

async function runCli(io: Capture, ...args: string[]): Promise<number> {
  return run(["--server", BASE, "--key", "test-key", ...args], io);
}

describe("asset detach", () => {
  it("detaches via asset.detach without calling /api/assets/:id/info and leaves CAS bytes downloadable", async () => {
    await seedPage(ORG_ID, "Asset host");
    await relay.append(stamp("asset.attach", { objectId: ORG_ID, assetId: ASSET_ID, hash: "ab".repeat(32), mimeType: "image/png", size: 4, originalName: "a.png" }, [ORG_ID, ASSET_ID]));
    relay.responders.push({
      method: "GET",
      pattern: /\/api\/assets\/[^/]+\/info$/,
      status: 404,
      body: () => ({ error: { code: "not_found", message: "CAS info already collected" } }),
    });

    const io = new Capture();
    expect(await runCli(io, "--json", "asset", "detach", ASSET_ID, "--object", ORG_ID)).toBe(EXIT.ok);
    expect(JSON.parse(io.stdoutText)).toEqual({ assetId: ASSET_ID, objectId: ORG_ID, detached: true });
    expect(io.stderrText).toBe("");
    const ops = await openedOps();
    expect(ops.at(-1)).toEqual({ opType: "asset.detach", payload: { objectId: ORG_ID, assetId: ASSET_ID } });

    const verify = new Capture();
    expect(await runCli(verify, "asset", "detach", ASSET_ID, "--object", ORG_ID)).toBe(EXIT.ok);
    expect(verify.stdoutText).toBe(`detached ${ASSET_ID} from ${ORG_ID}\n`);

    const missingFlag = new Capture();
    expect(await runCli(missingFlag, "asset", "detach", ASSET_ID)).toBe(EXIT.usage);
    const danglingNode = new Capture();
    expect(await runCli(danglingNode, "asset", "detach", ASSET_ID, "--object", "00000000-0000-0000-0000-00000000cafe")).toBe(EXIT.domain);
    expect((await openedOps()).filter((op) => op.opType === "asset.detach")).toHaveLength(2);
  });

  it("shell detachAsset(assetId, objectId) mirrors the command", async () => {
    await seedPage(ORG_ID, "Asset host");
    const io = new Capture();
    io.stdin = stdinOf(`const res = await detachAsset("${ASSET_ID}", "${ORG_ID}"); console.log(JSON.stringify(res));\n`);
    const code = await runCli(io, "shell");
    expect(code, io.stderrText).toBe(EXIT.ok);
    expect(io.stdoutText).toContain(`{"assetId":"${ASSET_ID}","objectId":"${ORG_ID}","detached":true}`);
    expect((await openedOps()).at(-1)?.opType).toBe("asset.detach");
  });
});

describe("file-backed values and content", () => {
  beforeEach(async () => {
    await seedPage(ORG_ID, "Property host");
    await relay.append(
      stamp("propertySchema.create", { propertySchemaId: SCHEMA_NOTES, name: "notes", type: "text", multi: true }, [SCHEMA_NOTES]),
    );
  });

  it("--value-file --raw-value preserves Windows backslashes, quotes, CRLF and trailing newline byte-for-byte", async () => {
    const file = join(stateDir, "win-path.txt");
    const exact = '"C:\\Users\\miquel\\notees"\r\nsecond line\r\n';
    writeFileSync(file, `﻿${exact}`, "utf8");

    const io = new Capture();
    expect(await runCli(io, "--json", "object", "property", "set", ORG_ID, "notes", "--idx", "1", "--value-file", file, "--raw-value")).toBe(EXIT.ok);
    const report = JSON.parse(io.stdoutText) as { object: { properties: Array<{ idx: number; value: unknown }> } };
    expect(report.object.properties.find((p) => p.idx === 1)?.value).toBe(exact);

    const ops = await openedOps();
    const setOp = ops.find((op) => op.opType === "property.set");
    expect(setOp?.payload).toMatchObject({ objectId: ORG_ID, propertySchemaId: SCHEMA_NOTES, idx: 1, value: exact });
  });

  it("--value-stdin keeps JSON-looking strings verbatim under --raw-value and parses JSON without it", async () => {
    const rawIo = new Capture();
    rawIo.stdin = stdinOf('{"not":"parsed"}');
    expect(await runCli(rawIo, "--json", "object", "property", "set", ORG_ID, "notes", "--value-stdin", "--raw-value")).toBe(EXIT.ok);
    expect(JSON.parse(rawIo.stdoutText).object.properties[0].value).toBe('{"not":"parsed"}');

    const jsonIo = new Capture();
    jsonIo.stdin = stdinOf('{"nodeId":"' + ORG_ID + '"}');
    expect(await runCli(jsonIo, "--json", "object", "property", "set", ORG_ID, "notes", "--value-stdin")).toBe(EXIT.ok);
    expect(JSON.parse(jsonIo.stdoutText).object.properties[0].value).toEqual({ nodeId: ORG_ID });
  });

  it("rejects mixed value sources, unreadable files, and junk --idx values with exit 2 and zero writes", async () => {
    const file = join(stateDir, "v.txt");
    writeFileSync(file, "hello");
    for (const args of [
      ["object", "property", "set", ORG_ID, "notes", "pos", "--value-file", file],
      ["object", "property", "set", ORG_ID, "notes", "--value-file", join(stateDir, "missing.txt")],
      ["object", "property", "set", ORG_ID, "notes", "x", "--idx", "2abc"],
      ["object", "property", "set", ORG_ID, "notes", "x", "--idx", "0x10"],
      ["object", "property", "set", ORG_ID, "notes", "x", "--idx", "-1"],
      ["object", "property", "set", ORG_ID, "notes", "x", "--idx", "1.5"],
    ]) {
      const io = new Capture();
      expect(await runCli(io, ...args)).toBe(EXIT.usage);
    }
    expect(await openedOps()).toHaveLength(0);
  });

  it("--content-file and --content-stdin validate the content grammar before writing", async () => {
    const astFile = join(stateDir, "ast.json");
    writeFileSync(astFile, `﻿[{"type":"mention","targetNodeId":"${ORG_ID}"}]\r\n`);
    const createIo = new Capture();
    expect(await runCli(createIo, "--json", "object", "create", "--content-file", astFile)).toBe(EXIT.ok);
    const createdId = JSON.parse(createIo.stdoutText).id as string;

    const updateIo = new Capture();
    updateIo.stdin = stdinOf('[{"type":"text","text":"updated from stdin"}]');
    expect(await runCli(updateIo, "--json", "object", "update", createdId, "--content-stdin")).toBe(EXIT.ok);
    expect(JSON.parse(updateIo.stdoutText).object.name).toBe("updated from stdin");

    const retired = join(stateDir, "retired.json");
    writeFileSync(retired, `[{"type":"mention","targetNodeId":"${ORG_ID}","text":"captured"}]`);
    const badIo = new Capture();
    expect(await runCli(badIo, "object", "create", "--content-file", retired)).toBe(EXIT.usage);
    const mixedIo = new Capture();
    expect(await runCli(mixedIo, "object", "create", "--name", "x", "--content-file", astFile)).toBe(EXIT.usage);
    expect((await openedOps()).filter((op) => op.opType === "object.create" && op.payload.objectId !== ORG_ID)).toHaveLength(1);
  });
});

describe("linkTarget hints, rendered formats, and schema grouping", () => {
  it("distinguishes a lone-mention context block from the same-titled Organization entity", async () => {
    const day = await seedDateChain("2026-12-21");
    await seedPage(ORG_ID, "GMI Dental Implantology, S.L");
    await relay.append(
      stamp("object.create", { objectId: BLOCK_ID, parentId: day, isEmbedded: true, classIds: [], contentAst: [{ type: "mention", targetNodeId: ORG_ID }] }, [BLOCK_ID]),
    );

    const io = new Capture();
    expect(await runCli(io, "--json", "object", "children", day)).toBe(EXIT.ok);
    const { children } = JSON.parse(io.stdoutText) as { children: Array<Record<string, unknown>> };
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ id: BLOCK_ID, name: "GMI Dental Implantology, S.L", linkTarget: ORG_ID, titleKind: "link" });

    const listIo = new Capture();
    expect(await runCli(listIo, "--json", "object", "list", "--q", "GMI")).toBe(EXIT.ok);
    const { objects } = JSON.parse(listIo.stdoutText) as { objects: Array<Record<string, unknown>> };
    const entity = objects.find((o) => o.id === ORG_ID);
    const link = objects.find((o) => o.id === BLOCK_ID);
    expect(entity).toMatchObject({ name: "GMI Dental Implantology, S.L", linkTarget: null, titleKind: "content" });
    expect(link).toMatchObject({ name: "GMI Dental Implantology, S.L", linkTarget: ORG_ID, titleKind: "link" });

    const tableIo = new Capture();
    expect(await runCli(tableIo, "object", "children", day)).toBe(EXIT.ok);
    expect(tableIo.stdoutText).toContain("block (link)");
  });

  it("renders --format markdown/plain with [[Title]] and [[YYYY/MM/DD]] pills while keeping contentAst intact", async () => {
    const day = await seedDateChain("2026-12-21");
    await seedPage(ORG_ID, "GMI Dental Implantology, S.L");
    const pageId = "77777777-7777-7777-8777-777777777777";
    await seedPage(pageId, "Meeting notes", {
      parentId: ORG_ID,
      isEmbedded: true,
      contentAst: [
        { type: "text", text: "Met " },
        { type: "mention", targetNodeId: ORG_ID },
        { type: "text", text: " on " },
        { type: "mention", targetNodeId: day },
        { type: "hard_break" },
        { type: "text", text: "[Example](https://example.com)" },
      ],
    });

    const md = new Capture();
    expect(await runCli(md, "--json", "object", "get", pageId, "--format", "markdown")).toBe(EXIT.ok);
    const mdBody = JSON.parse(md.stdoutText);
    expect(mdBody.object.rendered).toBe("Met [[GMI Dental Implantology, S.L]] on [[2026/12/21]]\n[Example](https://example.com)");
    expect(mdBody.object.contentAst).toHaveLength(6);

    const plain = new Capture();
    expect(await runCli(plain, "--json", "object", "get", pageId, "--format", "plain")).toBe(EXIT.ok);
    expect(JSON.parse(plain.stdoutText).object.rendered).toBe("Met GMI Dental Implantology, S.L on 2026/12/21 [Example](https://example.com)");

    const childrenMd = new Capture();
    expect(await runCli(childrenMd, "--json", "object", "children", pageId, "--format", "markdown")).toBe(EXIT.ok);
    expect(JSON.parse(childrenMd.stdoutText).children).toEqual([]);
  });

  it("groups multi-slot properties with --group-by-schema and aliases tag add/remove", async () => {
    await seedPage(ORG_ID, "Tagged host");
    await seedPage(TAG_ID, "project-x");
    await relay.append(
      stamp("propertySchema.create", { propertySchemaId: SCHEMA_NOTES, name: "notes", type: "text", multi: true }, [SCHEMA_NOTES]),
      stamp("property.set", { objectId: ORG_ID, propertySchemaId: SCHEMA_NOTES, idx: 1, value: "second" }, [ORG_ID]),
      stamp("property.set", { objectId: ORG_ID, propertySchemaId: SCHEMA_NOTES, idx: 0, value: "first" }, [ORG_ID]),
    );

    const grouped = new Capture();
    expect(await runCli(grouped, "--json", "object", "get", ORG_ID, "--group-by-schema")).toBe(EXIT.ok);
    const body = JSON.parse(grouped.stdoutText);
    expect(body.object.properties).toHaveLength(2);
    expect(body.object.propertiesBySchema[SCHEMA_NOTES].map((p: { value: string }) => p.value)).toEqual(["first", "second"]);

    const add = new Capture();
    expect(await runCli(add, "--json", "tag", "add", ORG_ID, "project-x")).toBe(EXIT.ok);
    expect(JSON.parse(add.stdoutText).tagIds).toEqual([TAG_ID]);
    const remove = new Capture();
    expect(await runCli(remove, "--json", "tag", "remove", ORG_ID, "project-x")).toBe(EXIT.ok);
    expect(JSON.parse(remove.stdoutText).tagIds).toEqual([]);
  });

  it("search title: filters node titles even when a property schema is named name", async () => {
    await seedPage(ORG_ID, "Miquel Rosell");
    await relay.append(
      stamp("propertySchema.create", { propertySchemaId: SCHEMA_NAME_PROP, name: "name", type: "text" }, [SCHEMA_NAME_PROP]),
    );
    const titleSearch = new Capture();
    expect(await runCli(titleSearch, "--json", "search", "title:Rosell")).toBe(EXIT.ok);
    expect(JSON.parse(titleSearch.stdoutText).ids).toEqual([ORG_ID]);

    const propSearch = new Capture();
    expect(await runCli(propSearch, "--json", "search", "name:Rosell")).toBe(EXIT.ok);
    expect(JSON.parse(propSearch.stdoutText).ids).toEqual([]);
  });
});
