/**
 * The differential harness: for every corpus case, the compiled SQL (run
 * against BOTH store adapters — sql.js/FTS4 and better-sqlite3/FTS5) and the
 * independent in-memory evaluator must return the SAME ordered id set, and
 * both must equal the case's hand-reviewed expectation. Cases marked
 * `knownDivergence` assert the evaluator against the normative expectation
 * and the SQL against the documented current behavior — the divergence stays
 * visible in the test name and the note instead of being silently certified.
 *
 * The file pins process.env.TZ to Europe/Madrid before any Date use: the date
 * corpus's hand-reviewed expectations are computed in that frame (the DST
 * edges live in dst.test.ts).
 */

process.env.TZ = "Europe/Madrid";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initSqlJs, { type SqlJsStatic } from "sql.js";

import { parseQueryAst, runQuery, type QueryAst } from "../../src/index.js";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";

import { CORPUS, type CorpusCase } from "./corpus.js";
import { evaluateQuery } from "./evaluator.js";
import { buildEvalGraph, worldEnvelopes, type EvalGraph, type WorldSpec } from "./graph.js";
import { DATE_WORLD, DST_WORLD, MAIN_WORLD, TOMBSTONE_WORLD } from "./worlds.js";

const WORLDS: Record<CorpusCase["world"], WorldSpec> = {
  main: MAIN_WORLD,
  tombstone: TOMBSTONE_WORLD,
  date: DATE_WORLD,
};

// TZ sanity: the whole corpus's date math rides this pin.
if (new Date(2026, 8, 1).getTimezoneOffset() !== -120) {
  throw new Error("the differential corpus requires the Europe/Madrid TZ pin to hold");
}

let sqlModule: SqlJsStatic;
const tmpDirs: string[] = [];

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  // Politeness for any later file sharing the fork.
  delete process.env.TZ;
});

type Adapter = { name: string; makeStore: () => Store };

const adapters = (): Adapter[] => [
  { name: "sqljs", makeStore: () => Store.open(sqljsBackend(sqlModule)) },
  {
    name: "better-sqlite3",
    makeStore: () => {
      const dir = mkdtempSync(join(tmpdir(), "notees-differential-"));
      tmpDirs.push(dir);
      return Store.openFile(join(dir, "store.db"));
    },
  },
];

/** One materialized world: the evaluator's graph plus a store factory per adapter. */
interface BuiltWorld {
  graph: EvalGraph;
  stores: { name: string; store: Store }[];
}

const built = new Map<string, BuiltWorld>();

function world(name: CorpusCase["world"]): BuiltWorld {
  const cached = built.get(name);
  if (cached !== undefined) return cached;
  const spec = WORLDS[name];
  const envelopes = worldEnvelopes(spec);
  // The reference build (better-sqlite3) supplies the created_at/updated_at
  // bookkeeping readback for the graph — the ONLY store-derived facts the
  // evaluator consumes.
  const refDir = mkdtempSync(join(tmpdir(), "notees-diff-ref-"));
  tmpDirs.push(refDir);
  const reference = Store.openFile(join(refDir, "ref.db"));
  reference.applyMany(envelopes);
  const stamps = reference.database
    .prepare("SELECT id, created_at AS createdAt, updated_at AS updatedAt FROM node")
    .all() as { id: string; createdAt: string | null; updatedAt: string | null }[];
  const readback = new Map(stamps.map((row) => [row.id, { createdAt: row.createdAt, updatedAt: row.updatedAt }]));
  const graph = buildEvalGraph(spec, readback);
  const stores = adapters().map((adapter) => {
    const store = adapter.makeStore();
    store.applyMany(worldEnvelopes(spec));
    return { name: adapter.name, store };
  });
  // The reference store doubles as a third comparison when useful — kept open
  // with the others and closed by the afterAll sweep.
  stores.push({ name: "reference", store: reference });
  const entry = { graph, stores };
  built.set(name, entry);
  return entry;
}

afterAll(() => {
  for (const entry of built.values()) {
    for (const { store } of entry.stores) store.close();
  }
  built.clear();
});

describe("differential corpus: SQL vs independent evaluator vs hand-reviewed expectations", () => {
  for (const corpusCase of CORPUS) {
    const divergenceNote = corpusCase.knownDivergence?.note;
    it(corpusCase.name, () => {
      const { graph, stores } = world(corpusCase.world);
      const evalIds = evaluateQuery(graph, corpusCase.ast, corpusCase.options ?? {});
      expect(evalIds, "the independent evaluator must match the hand-reviewed expectation").toEqual(
        corpusCase.expect,
      );
      for (const { name: adapterName, store } of stores) {
        const sqlIds = runQuery(store, corpusCase.ast, corpusCase.options ?? {}).ids;
        if (corpusCase.knownDivergence !== undefined) {
          expect(
            sqlIds,
            `KNOWN DIVERGENCE (${adapterName}): ${divergenceNote}`,
          ).toEqual(corpusCase.knownDivergence.sql);
        } else {
          expect(sqlIds, `the compiled SQL (${adapterName}) must match the hand-reviewed expectation`).toEqual(
            corpusCase.expect,
          );
        }
      }
      if (corpusCase.name.startsWith("injection")) {
        // The values stayed parameters: the population is untouched.
        const { stores: worldStores } = world(corpusCase.world);
        for (const { store } of worldStores) {
          const count = store.database.prepare("SELECT COUNT(*) AS n FROM node").get() as { n: number };
          expect(count.n).toBeGreaterThan(0);
        }
      }
    });
  }
});

// --- invalid identifiers (schema-level, adapter-independent) ---------------------------

describe("invalid identifiers fail loud at parse", () => {
  const MAIN_PLACEHOLDER = "0192b000-0000-7000-8000-000000000201";
  const base = { scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [] } };
  const bad: { name: string; input: unknown }[] = [
    { name: "a non-uuid subtree anchor", input: { version: 2, scope: { type: "subtree", pageId: "not-a-uuid" }, root: base.root } },
    { name: "a non-uuid member target id", input: { version: 2, scope: base.scope, root: { type: "group", logic: "and", children: [{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: ["nope"] } }] } } },
    { name: "a v1 AST (no dual-parse)", input: { ...base, version: 1 } },
    { name: "a future version", input: { ...base, version: 3 } },
    { name: "an unknown top-level key", input: { ...base, version: 2, extra: true } },
    { name: "member exists carrying a target", input: { version: 2, scope: base.scope, root: { type: "group", logic: "and", children: [{ type: "member", family: "class", op: "exists", target: { mode: "ids", ids: [MAIN_PLACEHOLDER] } }] } } },
    { name: "class exact with two ids", input: { version: 2, scope: base.scope, root: { type: "group", logic: "and", children: [{ type: "member", family: "class", op: "exact", target: { mode: "ids", ids: [MAIN_PLACEHOLDER, MAIN_PLACEHOLDER] } }] } } },
    { name: "an unknown condition type", input: { version: 2, scope: base.scope, root: { type: "group", logic: "and", children: [{ type: "style", styleType: "bold" }] } } },
    { name: "an unknown member family", input: { version: 2, scope: base.scope, root: { type: "group", logic: "and", children: [{ type: "member", family: "cousin", op: "exists" }] } } },
  ];
  for (const entry of bad) {
    it(entry.name, () => {
      expect(() => parseQueryAst(entry.input)).toThrow();
    });
  }
});

// --- compile-time loud failures (both sides must throw) ----------------------------------

describe("semantic failures fail loud on BOTH the compiler and the evaluator", () => {
  const PLACE = "0192b000-0000-7000-8000-000000000201";
  const failures: { name: string; ast: QueryAst; options?: { selfNodeId?: string } }[] = [
    {
      name: "a self target without a hosting page",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "member", family: "class", op: "in", target: { mode: "self" } }] } },
    },
    {
      name: "member exists on referencePath (no emptiness semantics)",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "member", family: "referencePath", op: "exists" }] } },
    },
    {
      name: "member exists on root (no emptiness semantics)",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "member", family: "root", op: "exists" }] } },
    },
    {
      name: "nodeField isClass with a non-eq op",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "nodeField", field: "isClass", op: "neq", value: "true" }] } },
    },
    {
      name: "nodeField isClass with a non-boolean value",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "nodeField", field: "isClass", op: "eq", value: "yes" }] } },
    },
    {
      name: "property gt without a value",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "property", schemaId: PLACE, op: "gt" }] } },
    },
    {
      name: "date after without a timestamp",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "date", field: "created", op: "after" }] } },
    },
    {
      name: "date between with one bound",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "date", field: "created", op: "between", from: "2026-09-01" }] } },
    },
    {
      name: "property between with one bound",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "property", schemaId: PLACE, op: "between", from: 1 }] } },
    },
    {
      name: "content fts with no searchable terms",
      ast: { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [{ type: "content", op: "fts", value: "!!!" }] } },
    },
  ];
  for (const failure of failures) {
    it(failure.name, () => {
      const { graph, stores } = world("main");
      expect(() => evaluateQuery(graph, failure.ast, failure.options ?? {})).toThrow();
      for (const { store } of stores) {
        expect(() => runQuery(store, failure.ast, failure.options ?? {})).toThrow();
      }
    });
  }
});
