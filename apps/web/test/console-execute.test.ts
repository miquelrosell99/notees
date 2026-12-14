// @vitest-environment node
/**
 * consoleExecute tests — the console's plans against a seeded workspace:
 *
 *  - reads list the query's hits (count + titles);
 *  - open resolves a name to an id (and reports a miss);
 *  - writes are DRY RUNS without --yes (nothing lands) and apply as ONE
 *    undo entry with it — the regression this guards: a console write
 *    firing without the review beat, or applying partially;
 *  - the set verb coerces its value by schema type (number, select by
 *    option label) and fails loud on a bad value or unknown property;
 *  - the subject set excludes platform structure (a deterministic
 *    date-chain node answers the query but never receives the write).
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import {
  coercePropertyValue,
  runConsoleLine,
} from "../src/features/console/consoleExecute.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(async () => {
  while (clients.length > 0) clients.pop()!.close();
});

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(new MemoryRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

/** The class-create applier quirk: titles land through object.update. */
async function createTitledClass(client: WorkspaceClient, title: string): Promise<string> {
  const id = await client.createClass(title);
  await client.updateObject(id, { contentAst: [{ type: "text", text: title }] });
  return id;
}

async function seedFictionWorld(): Promise<{ client: WorkspaceClient; fictionId: string; duneId: string; tulipId: string }> {
  const client = await seedClient();
  const fictionId = await createTitledClass(client, "Fiction");
  const duneId = await client.createObject({
    isEmbedded: false,
    name: "Dune",
    classIds: [fictionId],
  });
  const tulipId = await client.createObject({ isEmbedded: false, name: "Tulip Catalog" });
  return { client, fictionId, duneId, tulipId };
}

describe("consoleExecute reads", () => {
  it("a query lists the hit count and titles", async () => {
    const { client } = await seedFictionWorld();
    const result = await runConsoleLine(client, "class:Fiction");
    expect(result.openNodeId).toBeNull();
    expect(result.lines[0]).toEqual({ tone: "in", text: "class:Fiction" });
    expect(result.lines[1]!.text).toBe("1 result");
    expect(result.lines.some((line) => line.text.includes("Dune"))).toBe(true);
    expect(result.lines.some((line) => line.text.includes("Tulip"))).toBe(false);
  });

  it("open resolves a name to an id and reports a miss", async () => {
    const { client, duneId } = await seedFictionWorld();
    const hit = await runConsoleLine(client, "open Dune");
    expect(hit.openNodeId).toBe(duneId);
    const miss = await runConsoleLine(client, "open Nowhere");
    expect(miss.openNodeId).toBeNull();
    expect(miss.lines.some((line) => line.tone === "error")).toBe(true);
  });

  it("a DSL error surfaces as an error line, never a throw", async () => {
    const { client } = await seedFictionWorld();
    const result = await runConsoleLine(client, "class:");
    expect(result.lines.some((line) => line.tone === "error")).toBe(true);
  });
});

describe("consoleExecute writes", () => {
  it("a write without --yes prints the plan and applies nothing", async () => {
    const { client, fictionId, duneId, tulipId } = await seedFictionWorld();
    const result = await runConsoleLine(client, "unassign Fiction where class:Fiction");
    expect(result.lines.some((line) => line.text.startsWith("Plan:"))).toBe(true);
    expect(result.lines.some((line) => line.text.includes("dry run"))).toBe(true);
    expect(client.getNode(duneId)!.classIds).toContain(fictionId);

    const move = await runConsoleLine(client, "move to Tulip Catalog where class:Fiction");
    expect(move.lines.some((line) => line.text.includes("dry run"))).toBe(true);
    expect(client.getNode(duneId)!.parentId).not.toBe(tulipId);
  });

  it("--yes applies the assign as ONE undo entry over exactly the query's set", async () => {
    const { client, fictionId, duneId, tulipId } = await seedFictionWorld();
    const result = await runConsoleLine(client, "assign Fiction where name:Tulip --yes");
    expect(result.lines.some((line) => line.tone === "error")).toBe(false);
    expect(client.getNode(tulipId)!.classIds).toContain(fictionId);
    expect(client.getNode(duneId)!.classIds).toEqual([fictionId]);

    const state = await client.undoState();
    expect(state.undoLabel).toBe("Undo assign class");
    await client.undo();
    expect(client.getNode(tulipId)!.classIds).not.toContain(fictionId);
  });

  it("--yes move lands the subject set under the destination as one undo entry", async () => {
    const { client, duneId, tulipId } = await seedFictionWorld();
    const result = await runConsoleLine(client, "move to Tulip Catalog where class:Fiction --yes");
    expect(result.lines.some((line) => line.tone === "error")).toBe(false);
    expect(client.getNode(duneId)!.parentId).toBe(tulipId);
    const state = await client.undoState();
    expect(state.undoLabel).toBe("Undo move pages");
    await client.undo();
    expect(client.getNode(duneId)!.parentId).not.toBe(tulipId);
  });

  it("the subject set excludes date-chain nodes: the query can answer one, the write refuses it", async () => {
    const client = await seedClient();
    await client.ensureDateChain("2026-03-04");
    // The year node's title IS "2026" (title-is-content) — the query answers
    // platform structure, and the write set must come up empty.
    const result = await runConsoleLine(client, "assign Fiction where name:2026 --yes");
    expect(result.lines.some((line) => line.text.includes("nothing to do"))).toBe(true);
  });
});

describe("consoleExecute set verb", () => {
  it("coerces a number by schema and applies at idx 0", async () => {
    const { client, fictionId, duneId } = await seedFictionWorld();
    const yearId = await client.createPropertySchema({ name: "Year", type: "number" });
    const schema = client.listPropertySchemas().find((entry) => entry.id === yearId)!;
    expect(coercePropertyValue(schema, "1985")).toBe(1985);
    expect(() => coercePropertyValue(schema, "abc")).toThrow();

    const result = await runConsoleLine(client, "set Year=1985 where class:Fiction --yes");
    expect(result.lines.some((line) => line.tone === "error")).toBe(false);
    const row = client
      .getPropertyRowShells(duneId)
      .find((entry) => entry.propertySchemaId === yearId);
    expect(row?.value).toBe(1985);
  });

  it("resolves a select option by label and fails loud on an unknown option", async () => {
    const { client, duneId } = await seedFictionWorld();
    const genreId = await client.createPropertySchema({
      name: "StoryGenre",
      type: "select",
      options: [{ id: "sf", label: "Sci-Fi" }],
    });
    const schema = client.listPropertySchemas().find((entry) => entry.id === genreId)!;
    expect(coercePropertyValue(schema, "Sci-Fi")).toBe("sf");
    expect(() => coercePropertyValue(schema, "Western")).toThrow();

    const bad = await runConsoleLine(client, "set StoryGenre=Western where name:Dune --yes");
    expect(bad.lines.some((line) => line.tone === "error")).toBe(true);

    const good = await runConsoleLine(client, "set StoryGenre=Sci-Fi where name:Dune --yes");
    expect(good.lines.some((line) => line.tone === "error")).toBe(false);
    const row = client
      .getPropertyRowShells(duneId)
      .find((entry) => entry.propertySchemaId === genreId);
    expect(row?.value).toBe("sf");
  });

  it("an unknown property name fails loud", async () => {
    const { client } = await seedFictionWorld();
    const result = await runConsoleLine(client, "set Nope=1 where class:Fiction --yes");
    expect(result.lines.some((line) => line.tone === "error")).toBe(true);
  });
});
