/**
 * DST boundary cases: `{today}` and day-granular date equality across the
 * Europe/Madrid spring-forward (2026-03-29, a 23-hour local day) and
 * fall-back (2026-10-25, a 25-hour local day). The local-day bounds resolve
 * to UTC instants — the spring day spans [2026-03-28T23:00:00Z,
 * 2026-03-29T21:59:59.999Z], the fall day [2026-10-24T22:00:00Z,
 * 2026-10-25T22:59:59.999Z] — and both the compiled SQL and the independent
 * evaluator must agree with the hand-reviewed membership.
 */

process.env.TZ = "Europe/Madrid";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initSqlJs, { type SqlJsStatic } from "sql.js";

import { runQuery, type QueryAst } from "../../src/index.js";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";

import { evaluateQuery } from "./evaluator.js";
import { buildEvalGraph, worldEnvelopes, type EvalGraph } from "./graph.js";
import { DST_WORLD } from "./worlds.js";
import { DST, DST_NOW_FALL, DST_NOW_SPRING } from "./corpus.js";

if (new Date(2026, 2, 1).getTimezoneOffset() !== -60) {
  throw new Error("the DST corpus requires the Europe/Madrid TZ pin to hold");
}

let sqlModule: SqlJsStatic;
let dir: string;
let store: Store;
let graph: EvalGraph;

const withinToday = (now: Date): QueryAst => ({
  version: 2,
  scope: { type: "entire_workspace" },
  root: {
    type: "group",
    logic: "and",
    children: [{ type: "date", field: "created", op: "within", period: "today" }],
  },
});

const eqToday = (now: Date): QueryAst => ({
  version: 2,
  scope: { type: "entire_workspace" },
  root: {
    type: "group",
    logic: "and",
    children: [{ type: "date", field: "created", op: "eq", timestamp: "{today}" }],
  },
});

const cases: { name: string; ast: (now: Date) => QueryAst; now: Date; expect: string[] }[] = [
  {
    name: "spring forward: within today covers the 23-hour local day",
    ast: withinToday,
    now: DST_NOW_SPRING,
    expect: [DST.SP_START, DST.SP_NOON, DST.SP_END],
  },
  {
    name: "spring forward: created eq {today} agrees",
    ast: eqToday,
    now: DST_NOW_SPRING,
    expect: [DST.SP_START, DST.SP_NOON, DST.SP_END],
  },
  {
    name: "fall back: within today covers the 25-hour local day",
    ast: withinToday,
    now: DST_NOW_FALL,
    expect: [DST.FA_START, DST.FA_NOON, DST.FA_END],
  },
  {
    name: "fall back: created eq {today} agrees",
    ast: eqToday,
    now: DST_NOW_FALL,
    expect: [DST.FA_START, DST.FA_NOON, DST.FA_END],
  },
];

beforeAll(async () => {
  sqlModule = await initSqlJs();
  dir = mkdtempSync(join(tmpdir(), "notees-dst-"));
  const envelopes = worldEnvelopes(DST_WORLD);
  store = Store.open(sqljsBackend(sqlModule));
  store.applyMany(envelopes);
  const reference = Store.openFile(join(dir, "ref.db"));
  reference.applyMany(worldEnvelopes(DST_WORLD));
  const stamps = reference.database
    .prepare("SELECT id, created_at AS createdAt, updated_at AS updatedAt FROM node")
    .all() as { id: string; createdAt: string | null; updatedAt: string | null }[];
  reference.close();
  graph = buildEvalGraph(
    DST_WORLD,
    new Map(stamps.map((row) => [row.id, { createdAt: row.createdAt, updatedAt: row.updatedAt }])),
  );
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.TZ;
});

describe("DST boundaries (Europe/Madrid)", () => {
  for (const entry of cases) {
    it(entry.name, () => {
      const ast = entry.ast(entry.now);
      const evalIds = evaluateQuery(graph, ast, { now: entry.now });
      expect(evalIds, "the independent evaluator").toEqual(entry.expect);
      const sqlIds = runQuery(store, ast, { now: entry.now }).ids;
      expect(sqlIds, "the compiled SQL (sql.js)").toEqual(entry.expect);
    });
  }
});
