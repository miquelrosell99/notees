/**
 * Property-wire batch — PG5 (per-element value UUID + OR-Set
 * multi-values), PC4 (class_property.active), PC6 (date-node-backed
 * qualifiers): store semantics asserted on BOTH shipped adapters, plus
 * forward/backward fixture convergence (single global log, both delivery
 * orders → byte-identical derived state).
 *
 * LOCKSTEP-PENDING: the new payload keys (elementId, active) and the
 * qualifier ref shape ship inert — no TS writer emits them until the GTK
 * m6+/Flutter m16+ releases parse them. These tests
 * exercise the appliers directly.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import initSqlJs, { type SqlJsStatic } from "sql.js";

import Database from "better-sqlite3";

import { envelopeSchema, newEnvelope, type Envelope } from "@notees/protocol";
import { b64uDecode, decryptEnvelope, importWorkspaceKey, wireEnvelopeSchema } from "@notees/protocol";
import { dayNodeId } from "@notees/domain";

import { Store, type StoreBackend } from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";
import { sqljsBackend } from "../src/adapters/sqljs.js";
import { sqliteWasmBackend } from "../src/adapters/sqlitewasm.js";
import { SCHEMA_VERSION, schemaSql } from "../src/schema.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR_A = "0192a000-0000-7000-8000-000000000002";
const ACTOR_B = "0192a000-0000-7000-8000-000000000003";

const PAGE = "0192a000-0000-7000-8000-000000000010";
const TARGET = "0192a000-0000-7000-8000-000000000020";
const CLASS_A = "0192a000-0000-7000-8000-0000000000c1";
const CLASS_B = "0192a000-0000-7000-8000-0000000000c2";
const SCHEMA_MULTI_TEXT = "0192a000-0000-7000-8000-0000000000a1";
const SCHEMA_SINGLE_TEXT = "0192a000-0000-7000-8000-0000000000a2";
const SCHEMA_QUALIFIED = "0192a000-0000-7000-8000-0000000000a3";
const SCHEMA_PLAIN = "0192a000-0000-7000-8000-0000000000a4";
const ELEM_A = "0192a000-0000-7000-8000-0000000000e1";
const ELEM_B = "0192a000-0000-7000-8000-0000000000e2";
const ELEM_C = "0192a000-0000-7000-8000-0000000000e3";
const CARRIER = "0192a000-0000-7000-8000-0000000000f1";

function env(
  opType: string,
  payload: Record<string, unknown>,
  physical: number,
  logical = 0,
  actor = ACTOR_A,
): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: actor,
    deviceId: "test-device-elements",
    hlc: { physical, logical },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

let sqlModule: SqlJsStatic;
let sqliteWasm: import("../src/adapters/sqlitewasm.js").SqliteWasmModule;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  const { default: initSqliteWasm } = await import("@sqlite.org/sqlite-wasm");
  sqliteWasm = (await initSqliteWasm()) as unknown as import("../src/adapters/sqlitewasm.js").SqliteWasmModule;
});

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const adapters: { name: string; makeBackend: () => StoreBackend }[] = [
  { name: "sqljs", makeBackend: () => sqljsBackend(sqlModule) },
  {
    name: "better-sqlite3",
    makeBackend: () => {
      const dir = mkdtempSync(join(tmpdir(), "notees-elements-test-"));
      tmpDirs.push(dir);
      return betterSqlite3Backend(join(dir, "store.db"));
    },
  },
];

/** Whole-database dump for convergence checks (deterministic ordering).
 *  search_index_docid is excluded: its docid is an insertion-order surrogate
 *  key, not semantic state (cross-ORDER comparisons of legal replays may
 *  legitimately renumber it; the indexed text itself is compared). */
function dumpDb(store: Store): Record<string, unknown[]> {
  const tables = (
    store.database
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         AND name NOT IN (
           'search_index_data', 'search_index_idx', 'search_index_config',
           'search_index_docsize', 'search_index_content',
           'search_index_segments', 'search_index_segdir', 'search_index_stat',
           'search_index_docid'
         )
         AND name != 'sync_state' AND name != 'applied_envelope'
         AND name NOT IN ('node_text_crdt', 'node_text_crdt_state')
         ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((r) => r.name);
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = store.database.prepare(`SELECT * FROM "${table}"`).all() as Record<
      string,
      unknown
    >[];
    rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    dump[table] = rows;
  }
  return dump;
}

describe.each(adapters)("$name", ({ makeBackend }) => {
  function makeStore(): Store {
    return Store.open(makeBackend());
  }

  /** Owner page + target + class + the schema menu the suite writes through. */
  function seededStore(): Store {
    const store = makeStore();
    let ts = 1727200000000;
    const step = (): number => (ts += 100);
    store.apply(env("object.create", { objectId: PAGE, contentAst: [{ type: "text", text: "Page" }] }, step()));
    store.apply(env("object.create", { objectId: TARGET, contentAst: [{ type: "text", text: "Target" }] }, step()));
    store.apply(env("object.create", { objectId: CARRIER, parentId: PAGE, contentAst: [{ type: "text", text: "carrier body" }] }, step()));
    store.apply(env("class.create", { classId: CLASS_A, contentAst: [{ type: "text", text: "ClassA" }] }, step()));
    store.apply(env("class.create", { classId: CLASS_B, contentAst: [{ type: "text", text: "ClassB" }] }, step()));
    store.applyMany([
      env("propertySchema.create", { propertySchemaId: SCHEMA_MULTI_TEXT, name: "tags", type: "text", multi: true }, step()),
      env("propertySchema.create", { propertySchemaId: SCHEMA_SINGLE_TEXT, name: "title", type: "text" }, step()),
      env("propertySchema.create", { propertySchemaId: SCHEMA_QUALIFIED, name: "member", type: "object", multi: true, dateQualified: true }, step()),
      env("propertySchema.create", { propertySchemaId: SCHEMA_PLAIN, name: "plain", type: "object" }, step()),
    ]);
    return store;
  }

  const authoredValues = (store: Store, schemaId: string): Array<{ idx: number; value: unknown; elementId: string }> =>
    store
      .getEffectiveProperties(PAGE)
      .filter((row) => row.propertySchemaId === schemaId && row.source === "authored")
      .map((row) => ({ idx: row.idx, value: row.value, elementId: row.elementId }));

  describe("PG5 — element identity + OR-Set multi-values", () => {
    it("element adds at the same idx coexist, ordered by (idx, element id)", () => {
      const store = seededStore();
      let ts = 1727200010000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "alpha", elementId: ELEM_A, idx: 0 }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "beta", elementId: ELEM_B, idx: 1 }, (ts += 100), 0, ACTOR_B));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "gamma", elementId: ELEM_C, idx: 1 }, (ts += 100)));
      // ELEM_B < ELEM_C: the idx-1 tie breaks on the element id.
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 0, value: "alpha", elementId: ELEM_A },
        { idx: 1, value: "beta", elementId: ELEM_B },
        { idx: 1, value: "gamma", elementId: ELEM_C },
      ]);
      // The row ids ARE the element ids.
      const rows = store.database
        .prepare("SELECT id FROM property_value WHERE node_id = ? ORDER BY id")
        .all(PAGE) as Array<{ id: string }>;
      expect(rows.map((r) => r.id).sort()).toEqual([ELEM_A, ELEM_B, ELEM_C].sort());
    });

    it("element remove tombstones the element; a newer re-add revives it (add-wins)", () => {
      const store = seededStore();
      let ts = 1727200011000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "beta", elementId: ELEM_B, idx: 1 }, (ts += 100)));
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_B }, (ts += 100)));
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([]);
      expect(
        (store.database.prepare("SELECT COUNT(*) AS n FROM property_value_element_tombstone").get() as { n: number }).n,
      ).toBe(1);
      // A stale re-add (older than the tombstone) is dropped.
      const stale = store.apply(
        env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "resurrected-old", elementId: ELEM_B, idx: 1 }, ts - 50),
      );
      expect(stale.ignored).toBe(true);
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([]);
      // A newer re-add revives the element.
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "resurrected", elementId: ELEM_B, idx: 2 }, (ts += 100)));
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 2, value: "resurrected", elementId: ELEM_B },
      ]);
    });

    it("add wins the exact-HLC tie regardless of actor (membership comparator is HLC-only)", () => {
      const store = seededStore();
      const h = 1727200012000;
      // Add at (h, 0, A); a remove from B at the SAME hlc cannot kill it…
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "alive", elementId: ELEM_A, idx: 0 }, h, 0, ACTOR_A));
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_A }, h, 0, ACTOR_B));
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 0, value: "alive", elementId: ELEM_A },
      ]);
      // …and a re-add at the same hlc as the tombstone revives the element
      // even though the stored tombstone carries a BIGGER actor id — the
      // membership gate compares HLC only.
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "gone", elementId: ELEM_B, idx: 1 }, h, 0, ACTOR_A));
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_B }, h, 1, ACTOR_B));
      expect(
        store.database.prepare("SELECT 1 FROM property_value WHERE id = ?").get(ELEM_B),
      ).toBeUndefined(); // the strictly-newer remove won
      const revived = store.apply(
        env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "revived", elementId: ELEM_B, idx: 1 }, h, 1, ACTOR_A),
      );
      expect(revived.ignored).toBe(false);
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 0, value: "alive", elementId: ELEM_A },
        { idx: 1, value: "revived", elementId: ELEM_B },
      ]);
    });

    it("value LWW per element uses the full (hlc, actor) tuple", () => {
      const store = seededStore();
      let ts = 1727200013000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "first", elementId: ELEM_A, idx: 0 }, (ts += 100), 0, ACTOR_B));
      // Same element, newer HLC from a smaller actor: HLC wins.
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "second", elementId: ELEM_A, idx: 0 }, (ts += 100), 0, ACTOR_A));
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 0, value: "second", elementId: ELEM_A },
      ]);
      // A stale full tuple (lower HLC) is dropped.
      const stale = store.apply(
        env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "ancient", elementId: ELEM_A, idx: 0 }, ts - 50),
      );
      expect(stale.ignored).toBe(true);
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)[0]?.value).toBe("second");
    });

    it("the legacy positional path coexists: positional ops address only the deterministic positional element", () => {
      const store = seededStore();
      let ts = 1727200014000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "element", elementId: ELEM_A, idx: 1 }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "positional", idx: 1 }, (ts += 100)));
      // Same-idx tie orders by element id: the composite positional id
      // ("…0010:…") sorts before ELEM_A ("…0e1").
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 1, value: "positional", elementId: `${PAGE}:${SCHEMA_MULTI_TEXT}:1` },
        { idx: 1, value: "element", elementId: ELEM_A },
      ]);
      // A positional unset addresses the whole SLOT positionally: the
      // deterministic positional element dies AND element rows at that idx
      // whose adds are not strictly newer are tombstone-suppressed…
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, idx: 1 }, (ts += 100)));
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([]);
      // …until a newer element add at the slot lands (add-wins by causality).
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "element-again", elementId: ELEM_A, idx: 1 }, (ts += 100)));
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 1, value: "element-again", elementId: ELEM_A },
      ]);
    });

    it("edge rebuild consistency: a removed element's edges vanish with it", () => {
      const store = seededStore();
      let ts = 1727200015000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_PLAIN, value: { nodeId: TARGET }, elementId: ELEM_A, idx: 0 }, (ts += 100)));
      const edgeCount = (): number =>
        (store.database
          .prepare("SELECT COUNT(*) AS n FROM edge WHERE source_id = ? AND type = 'property'")
          .get(PAGE) as { n: number }).n;
      expect(edgeCount()).toBe(1);
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_PLAIN, elementId: ELEM_A }, (ts += 100)));
      expect(edgeCount()).toBe(0);
      // …and the target's backlink stats followed.
      const stats = store.database
        .prepare("SELECT backlink_count FROM node_stats WHERE node_id = ?")
        .get(TARGET) as { backlink_count: number } | undefined;
      expect(stats?.backlink_count ?? 0).toBe(0);
    });

    it("FTS consistency: a removed element's scalar text leaves the index", () => {
      const store = seededStore();
      let ts = 1727200016000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "zzuniqueword", elementId: ELEM_A, idx: 0 }, (ts += 100)));
      expect(store.search("zzuniqueword").map((h) => h.nodeId)).toContain(PAGE);
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_A }, (ts += 100)));
      expect(store.search("zzuniqueword").map((h) => h.nodeId)).not.toContain(PAGE);
    });

    it("element unset of a node-backed text value trashes the orphaned carrier (PB2 guards)", () => {
      const store = seededStore();
      let ts = 1727200017000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: { nodeId: CARRIER }, elementId: ELEM_A, idx: 0 }, (ts += 100)));
      expect(store.getNode(CARRIER)?.is_active).toBe(1);
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_A }, (ts += 100)));
      expect(store.getNode(CARRIER)?.is_active).toBe(0);
      expect(
        store.database.prepare("SELECT 1 FROM trash WHERE node_id = ?").get(CARRIER),
      ).toBeDefined();
    });

    it("population reads (propertyValueCarriers / scalarPropertyValues) skip tombstoned elements", () => {
      const store = seededStore();
      let ts = 1727200018000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "visible", elementId: ELEM_A, idx: 0 }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "hidden", elementId: ELEM_B, idx: 1 }, (ts += 100)));
      store.apply(env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_B }, (ts += 100)));
      const carriers = store.propertyValueCarriers(SCHEMA_MULTI_TEXT);
      expect(carriers).toHaveLength(1);
      expect(carriers[0]?.slots.map((s) => s.value)).toEqual(["visible"]);
      expect(store.scalarPropertyValues(PAGE, SCHEMA_MULTI_TEXT)).toEqual(["visible"]);
    });

    it("an unset addressed at an element under a different (node, schema) is a deterministic no-op", () => {
      const store = seededStore();
      let ts = 1727200019000;
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "mine", elementId: ELEM_A, idx: 0 }, (ts += 100)));
      store.apply(
        env("property.unset", { objectId: TARGET, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_A }, (ts += 100)),
      );
      // The element survives; the tombstone targets (TARGET, schema) only.
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 0, value: "mine", elementId: ELEM_A },
      ]);
    });

    it("concurrent add/remove at the same HLC converges under EITHER delivery order", () => {
      // The only legally-reorderable ops are genuinely concurrent ones: a
      // same-(hlc) pair may catch up in either order on a fresh replica.
      const results: string[] = [];
      for (const order of ["add-first", "remove-first"] as const) {
        const store = seededStore();
        const h = 1727200019500;
        const add = env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "concurrent", elementId: ELEM_A, idx: 0 }, h, 0, ACTOR_A);
        const remove = env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_A }, h, 0, ACTOR_B);
        store.applyMany(order === "add-first" ? [add, remove] : [remove, add]);
        results.push(JSON.stringify(dumpDb(store)));
      }
      expect(results[1]).toEqual(results[0]);
      // …and the add won the tie: the element is visible in both orders.
      const store = seededStore();
      store.applyMany([
        env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, value: "concurrent", elementId: ELEM_A, idx: 0 }, 1727200019500, 0, ACTOR_A),
        env("property.unset", { objectId: PAGE, propertySchemaId: SCHEMA_MULTI_TEXT, elementId: ELEM_A }, 1727200019500, 0, ACTOR_B),
      ]);
      expect(authoredValues(store, SCHEMA_MULTI_TEXT)).toEqual([
        { idx: 0, value: "concurrent", elementId: ELEM_A },
      ]);
    });
  });

  describe("PC4 — class_property.active", () => {
    it("an inactive binding stops contributing defaults + metadata; the row survives", () => {
      const store = seededStore();
      let ts = 1727200020000;
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_A] }, ts)); // re-issue: OR-Set add
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      // The default is SCHEMA-level.
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SINGLE_TEXT, defaultValue: "fallback" }, (ts += 50)));
      const before = store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT);
      expect(before).toEqual([
        expect.objectContaining({ source: "default", value: "fallback", boundBy: CLASS_A }),
      ]);
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT)).toEqual([]);
      // The ROW survives (soft-unbind, not a removal).
      expect(
        store.database
          .prepare("SELECT active FROM class_property WHERE class_id = ? AND property_schema_id = ?")
          .get(CLASS_A, SCHEMA_SINGLE_TEXT),
      ).toEqual({ active: 0 });
    });

    it("authored values survive an inactive binding (read as unbound, boundBy null)", () => {
      const store = seededStore();
      let ts = 1727200021000;
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_A] }, ts));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SINGLE_TEXT, defaultValue: "fallback" }, (ts += 50)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_SINGLE_TEXT, value: "authored" }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT)).toEqual([
        expect.objectContaining({ source: "authored", value: "authored", boundBy: null }),
      ]);
      // Re-enable: the authored value shadows the default again, boundBy back.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: true }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT)).toEqual([
        expect.objectContaining({ source: "authored", value: "authored", boundBy: CLASS_A }),
      ]);
    });

    it("the active flag rides the row LWW (the fixture's enable-loses race)", () => {
      const store = seededStore();
      let ts = 1727200022000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SINGLE_TEXT, defaultValue: "fallback" }, (ts += 50)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: true }, (ts += 50)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, (ts += 50), 0, ACTOR_B));
      expect(
        (store.database.prepare("SELECT active FROM class_property WHERE class_id = ? AND property_schema_id = ?").get(CLASS_A, SCHEMA_SINGLE_TEXT) as { active: number }).active,
      ).toBe(0);
      // A stale re-enable is dropped by the row LWW.
      const stale = store.apply(
        env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: true }, ts - 25),
      );
      expect(stale.ignored).toBe(true);
      expect(
        (store.database.prepare("SELECT active FROM class_property WHERE class_id = ? AND property_schema_id = ?").get(CLASS_A, SCHEMA_SINGLE_TEXT) as { active: number }).active,
      ).toBe(0);
    });

    it("an inactive ANCESTOR binding stops supplying inherited defaults (extends-aware read)", () => {
      const store = seededStore();
      let ts = 1727200023000;
      store.apply(env("class.setExtends", { classId: CLASS_B, parentClassIds: [CLASS_A] }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SINGLE_TEXT, defaultValue: "inherited" }, (ts += 50)));
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_B] }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT)).toEqual([
        expect.objectContaining({ source: "default", value: "inherited", boundBy: CLASS_A }),
      ]);
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT)).toEqual([]);
    });

    it("an omitted active keeps the stored flag (patch semantics)", () => {
      const store = seededStore();
      let ts = 1727200024000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, (ts += 100)));
      // A fieldless patch still rides the row LWW: causality updates, the
      // stored flag survives (sequence retired — active is the
      // only binding field left).
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      expect(
        store.database.prepare("SELECT active FROM class_property WHERE class_id = ? AND property_schema_id = ?").get(CLASS_A, SCHEMA_SINGLE_TEXT),
      ).toEqual({ active: 0 });
    });

    it("concurrent active flips at the same HLC converge under EITHER delivery order", () => {
      const results: string[] = [];
      for (const order of ["enable-first", "disable-first"] as const) {
        const store = seededStore();
        let ts = 1727200024500;
        store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
        store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SINGLE_TEXT, defaultValue: "fallback" }, (ts += 50)));
        const enable = env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: true }, 1727200025000, 0, ACTOR_A);
        const disable = env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, 1727200025000, 0, ACTOR_B);
        store.applyMany(order === "enable-first" ? [enable, disable] : [disable, enable]);
        results.push(JSON.stringify(dumpDb(store)));
      }
      expect(results[1]).toEqual(results[0]);
      // The disable (bigger actor id) won the tie: no default derives.
      const store = seededStore();
      let ts = 1727200024500;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SINGLE_TEXT, defaultValue: "fallback" }, (ts += 50)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: true }, 1727200025000, 0, ACTOR_A));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, active: false }, 1727200025000, 0, ACTOR_B));
      expect(store.getEffectiveProperties(PAGE).filter((r) => r.propertySchemaId === SCHEMA_SINGLE_TEXT)).toEqual([]);
    });
  });

  describe("class_property.pinned (additive 2026-10-27 — the binary tier flag)", () => {
    /** Seed the class-tier fixture: PAGE classed CLASS_A, three bindings
     *  (member + tags pinned, plain unpinned) and an authored value on the
     *  UNBOUND title schema. */
    function tieredStore(): Store {
      const store = seededStore();
      let ts = 1727200026000;
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_A] }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, pinned: true }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_MULTI_TEXT, pinned: true }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_PLAIN }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_SINGLE_TEXT, value: "authored" }, (ts += 100)));
      return store;
    }

    const names = (store: Store): string[] =>
      store.getEffectiveProperties(PAGE).map((row) => row.schema?.name ?? row.propertySchemaId);

    const pinnedRow = (store: Store, schemaId: string): { pinned: number } | undefined =>
      store.database
        .prepare("SELECT pinned FROM class_property WHERE class_id = ? AND property_schema_id = ?")
        .get(CLASS_A, schemaId) as { pinned: number } | undefined;

    it("pinned bindings render in the FIRST tier (alphabetical within each tier); unbound authored rows still sort last", () => {
      const store = tieredStore();
      // Pinned tier (alphabetical): member, tags — then the unpinned bound
      // row (plain) — then the unbound authored row (title) last.
      expect(names(store)).toEqual(["member", "tags", "plain", "title"]);
      expect(pinnedRow(store, SCHEMA_QUALIFIED)).toEqual({ pinned: 1 });
      expect(pinnedRow(store, SCHEMA_MULTI_TEXT)).toEqual({ pinned: 1 });
      expect(pinnedRow(store, SCHEMA_PLAIN)).toEqual({ pinned: 0 });
      store.close();
    });

    it("the pinned flag patches like active: omitted keeps the stored flag; a flip re-tiers the read", () => {
      const store = tieredStore();
      let ts = 1727200028000;
      // Flip member back to the unpinned tier.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, pinned: false }, (ts += 100)));
      expect(pinnedRow(store, SCHEMA_QUALIFIED)).toEqual({ pinned: 0 });
      expect(names(store)).toEqual(["tags", "member", "plain", "title"]);
      // An active-only patch keeps the stored pinned flag (patch semantics
      // identical to `active`); a fieldless patch likewise.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, active: true }, (ts += 100)));
      expect(pinnedRow(store, SCHEMA_QUALIFIED)).toEqual({ pinned: 0 });
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED }, (ts += 100)));
      expect(pinnedRow(store, SCHEMA_QUALIFIED)).toEqual({ pinned: 0 });
      expect(names(store)).toEqual(["tags", "member", "plain", "title"]);
      store.close();
    });

    it("the pinned flag rides the row LWW (the fixture's interleaved-phone race)", () => {
      const store = seededStore();
      let ts = 1727200029000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: true }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: true }, (ts += 50), 0, ACTOR_B));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: false }, (ts += 50)));
      expect(pinnedRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ pinned: 0 });
      // A stale re-pin is dropped by the row LWW.
      const stale = store.apply(
        env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: true }, ts - 25),
      );
      expect(stale.ignored).toBe(true);
      expect(pinnedRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ pinned: 0 });
      store.close();
    });

    it("concurrent pinned flips at the same HLC converge under EITHER delivery order", () => {
      const results: string[] = [];
      for (const order of ["pin-first", "unpin-first"] as const) {
        const store = seededStore();
        let ts = 1727200029500;
        store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
        const pin = env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: true }, 1727200030000, 0, ACTOR_A);
        const unpin = env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: false }, 1727200030000, 0, ACTOR_B);
        store.applyMany(order === "pin-first" ? [pin, unpin] : [unpin, pin]);
        results.push(JSON.stringify(dumpDb(store)));
      }
      expect(results[1]).toEqual(results[0]);
      // The unpin (bigger actor id) won the tie.
      const store = seededStore();
      let ts = 1727200029500;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: true }, 1727200030000, 0, ACTOR_A));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, pinned: false }, 1727200030000, 0, ACTOR_B));
      expect(pinnedRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ pinned: 0 });
      store.close();
    });

    it("class.property.unset deletes the pinned row outright (pinning state never gates removal)", () => {
      const store = tieredStore();
      let ts = 1727200031000;
      store.apply(env("class.property.unset", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED }, (ts += 100)));
      expect(pinnedRow(store, SCHEMA_QUALIFIED)).toBeUndefined();
      // The remaining order re-derives: the pinned tier loses member.
      expect(names(store)).toEqual(["tags", "plain", "title"]);
      store.close();
    });
  });

  describe("class_property.showInNodeRows (additive 2026-11-08 — the binary node-row preview flag)", () => {
    const previewRow = (store: Store, schemaId: string): { show_in_node_rows: number } | undefined =>
      store.database
        .prepare("SELECT show_in_node_rows FROM class_property WHERE class_id = ? AND property_schema_id = ?")
        .get(CLASS_A, schemaId) as { show_in_node_rows: number } | undefined;

    it("a fresh binding defaults to NO preview; an explicit flag lands on the row", () => {
      const store = seededStore();
      let ts = 1727200032000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      expect(previewRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ show_in_node_rows: 0 });
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: true }, (ts += 100)));
      expect(previewRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ show_in_node_rows: 1 });
      store.close();
    });

    it("the flag patches like active/pinned: omitted keeps the stored flag; an explicit false clears it", () => {
      const store = seededStore();
      let ts = 1727200033000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, showInNodeRows: true }, (ts += 100)));
      expect(previewRow(store, SCHEMA_QUALIFIED)).toEqual({ show_in_node_rows: 1 });
      // An active-only patch keeps the stored flag (patch semantics
      // identical to `active`/`pinned`); a fieldless patch likewise.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, active: true }, (ts += 100)));
      expect(previewRow(store, SCHEMA_QUALIFIED)).toEqual({ show_in_node_rows: 1 });
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED }, (ts += 100)));
      expect(previewRow(store, SCHEMA_QUALIFIED)).toEqual({ show_in_node_rows: 1 });
      // An explicit false turns the preview off.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, showInNodeRows: false }, (ts += 100)));
      expect(previewRow(store, SCHEMA_QUALIFIED)).toEqual({ show_in_node_rows: 0 });
      store.close();
    });

    it("the flag rides the row LWW (the fixture's interleaved-phone race)", () => {
      const store = seededStore();
      let ts = 1727200034000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: true }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: true }, (ts += 50), 0, ACTOR_B));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: false }, (ts += 50)));
      expect(previewRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ show_in_node_rows: 0 });
      // A stale re-flag is dropped by the row LWW.
      const stale = store.apply(
        env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: true }, ts - 25),
      );
      expect(stale.ignored).toBe(true);
      expect(previewRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ show_in_node_rows: 0 });
      store.close();
    });

    it("concurrent flag flips at the same HLC converge under EITHER delivery order", () => {
      const results: string[] = [];
      for (const order of ["flag-first", "unflag-first"] as const) {
        const store = seededStore();
        let ts = 1727200035000;
        store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
        const flag = env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: true }, 1727200036000, 0, ACTOR_A);
        const unflag = env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: false }, 1727200036000, 0, ACTOR_B);
        store.applyMany(order === "flag-first" ? [flag, unflag] : [unflag, flag]);
        results.push(JSON.stringify(dumpDb(store)));
      }
      expect(results[1]).toEqual(results[0]);
      // The unflag (bigger actor id) won the tie.
      const store = seededStore();
      let ts = 1727200035000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: true }, 1727200036000, 0, ACTOR_A));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT, showInNodeRows: false }, 1727200036000, 0, ACTOR_B));
      expect(previewRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ show_in_node_rows: 0 });
      store.close();
    });

    it("class.property.unset deletes the flagged row outright (preview state never gates removal)", () => {
      const store = seededStore();
      let ts = 1727200037000;
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED, showInNodeRows: true }, (ts += 100)));
      expect(previewRow(store, SCHEMA_QUALIFIED)).toEqual({ show_in_node_rows: 1 });
      store.apply(env("class.property.unset", { classId: CLASS_A, propertySchemaId: SCHEMA_QUALIFIED }, (ts += 100)));
      expect(previewRow(store, SCHEMA_QUALIFIED)).toBeUndefined();
      store.close();
    });

    it("v36 -> v37 migration: an old-version database gains the column with the convergent default (better-sqlite3)", () => {
      const dir = mkdtempSync(join(tmpdir(), "notees-node-rows-migrate-"));
      tmpDirs.push(dir);
      const dbPath = join(dir, "store.db");

      // A database at the pre-node-rows schema: the current shape minus the
      // show_in_node_rows column, user_version pinned to 36.
      const raw = new Database(dbPath);
      raw.exec(schemaSql());
      raw.exec("ALTER TABLE class_property DROP COLUMN show_in_node_rows;");
      raw.pragma("user_version = 36");
      raw.close();

      const store = Store.openFile(dbPath);
      const cols = store.database.prepare("PRAGMA table_info(class_property)").all() as { name: string }[];
      expect(cols.some((c) => c.name === "show_in_node_rows")).toBe(true);
      expect(store.database.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      // A binding authored before the migration reads the convergent default.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SINGLE_TEXT }, 1727200038000));
      expect(previewRow(store, SCHEMA_SINGLE_TEXT)).toEqual({ show_in_node_rows: 0 });
      store.close();
    });
  });

  describe("schema-level render contracts (display/hideWhenEmpty) + option icon", () => {
    const SCHEMA_SELECT = "0192a000-0000-7000-8000-0000000000a6";

    it("display persists on the schema and rides the effective read (panel default; unbound values included)", () => {
      const store = seededStore();
      let ts = 1727200030000;
      store.apply(env("propertySchema.create", { propertySchemaId: SCHEMA_SELECT, name: "stage", type: "select", options: [{ id: "opt-a", label: "A", icon: "mdiCircle", color: "yellow" }] }, (ts += 100)));
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_A] }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT }, (ts += 100)));
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, defaultValue: "opt-a" }, (ts += 50)));
      // Absent display = the NULL 'panel' default.
      expect(
        (store.database.prepare("SELECT display FROM property_schema WHERE id = ?").get(SCHEMA_SELECT) as { display: string | null }).display,
      ).toBeNull();
      expect(store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT)?.display).toBeNull();
      // A display write lands on the SCHEMA and surfaces on authored +
      // default rows (and on UNBOUND authored rows — the owner's case:
      // the position is a property characteristic, not a binding one).
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, display: "bullet" }, (ts += 100)));
      expect(
        (store.database.prepare("SELECT display FROM property_schema WHERE id = ?").get(SCHEMA_SELECT) as { display: string | null }).display,
      ).toBe("bullet");
      expect(store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT)?.display).toBe("bullet");
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_SELECT, value: "opt-a", idx: 0 }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT && r.source === "authored")?.display).toBe("bullet");
      store.apply(env("class.property.unset", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT && r.source === "authored")?.display).toBe("bullet");
      // Patch semantics: an omitted display keeps the stored position; a
      // present null CLEARS it (the keep/clear contract).
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, name: "stage2" }, (ts += 100)));
      expect(
        (store.database.prepare("SELECT display FROM property_schema WHERE id = ?").get(SCHEMA_SELECT) as { display: string | null }).display,
      ).toBe("bullet");
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, display: null }, (ts += 100)));
      expect(store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT)?.display).toBeNull();
    });

    it("the binding carries active only — every retired key fails loud at apply", () => {
      const store = seededStore();
      let ts = 1727200030500;
      store.apply(env("propertySchema.create", { propertySchemaId: SCHEMA_SELECT, name: "stage", type: "select" }, (ts += 100)));
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_A] }, (ts += 100)));
      // Display/readonly/hideWhenEmpty/required/defaultValue/sequence are
      // retired on the binding op — the store validates envelopes at apply
      // and rejects them loud (the strict-wire law, same as nodeType;
      // for required/defaultValue, for
      // sequence — class panels render alphabetically by property name).
      expect(() =>
        store.apply(
          env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT, sequence: 3 } as unknown as Record<string, unknown>, (ts += 100)),
        ),
      ).toThrow(/invalid class\.property\.set payload/);
      expect(() =>
        store.apply(
          env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT, display: "bullet" } as unknown as Record<string, unknown>, (ts += 100)),
        ),
      ).toThrow(/display/);
      expect(() =>
        store.apply(
          env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT, required: true } as unknown as Record<string, unknown>, (ts += 100)),
        ),
      ).toThrow(/invalid class\.property\.set payload/);
      expect(() =>
        store.apply(
          env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT, defaultValue: "opt-a" } as unknown as Record<string, unknown>, (ts += 100)),
        ),
      ).toThrow(/invalid class\.property\.set payload/);
      // The legal binding field rides the row.
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_SELECT, value: "opt-a", idx: 0 }, (ts += 100)));
      const row = store.database
        .prepare("SELECT active FROM class_property WHERE class_id = ? AND property_schema_id = ?")
        .get(CLASS_A, SCHEMA_SELECT) as { active: number };
      expect(row).toEqual({ active: 1 });
      // The schema-level render contracts read from the schema, not the row.
      expect(store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT)?.display).toBeNull();
    });

    it("hideWhenEmpty persists on the schema and rides every effective row; "
       + "readonly retired outright", () => {
      const store = seededStore();
      let ts = 1727200031000;
      // The strict payload rejects the retired readonly key outright.
      expect(() =>
        store.apply(env("propertySchema.create", { propertySchemaId: SCHEMA_SELECT, name: "stage", type: "select", readonly: true, hideWhenEmpty: false } as unknown as Record<string, unknown>, (ts += 100))),
      ).toThrow(/invalid propertySchema\.create payload/);
      expect(() =>
        store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, readonly: true } as unknown as Record<string, unknown>, (ts += 100))),
      ).toThrow(/invalid propertySchema\.update payload/);
      store.apply(env("propertySchema.create", { propertySchemaId: SCHEMA_SELECT, name: "stage", type: "select", hideWhenEmpty: false }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_SELECT, value: "opt-x", idx: 0 }, (ts += 100)));
      const row = store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT);
      expect(row?.hideWhenEmpty).toBe(false);
      expect(row).not.toHaveProperty("readonly");
      // Clear rides the same update path.
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, hideWhenEmpty: null }, (ts += 100)));
      const cleared = store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT);
      expect(cleared?.hideWhenEmpty).toBeNull();
    });

    it("a v13 database upgrades through v27: the schema gains the columns, the rebuilds drop every retired one", () => {
      // A dedicated FILE-backed store: close + reopen exercises migrate()
      // against the on-disk v13 shape (the sqljs/in-memory adapters cannot).
      const dir = mkdtempSync(join(tmpdir(), "notees-v25-migration-test-"));
      tmpDirs.push(dir);
      const file = join(dir, "store.db");
      const open = (): Store => Store.open(betterSqlite3Backend(file));
      const store = open();
      let ts = 1727200031500;
      store.apply(env("propertySchema.create", { propertySchemaId: SCHEMA_SELECT, name: "stage", type: "select" }, (ts += 100)));
      store.apply(env("object.create", { objectId: PAGE, classIds: [CLASS_A] }, (ts += 100)));
      store.apply(env("class.property.set", { classId: CLASS_A, propertySchemaId: SCHEMA_SELECT }, (ts += 100)));
      // Downgrade to the v3.3.0 shape: binding carries display, schema lacks
      // the render columns, user_version back to 13.
      store.database.exec("ALTER TABLE class_property ADD COLUMN display TEXT;");
      store.database.prepare("UPDATE class_property SET display = ? WHERE class_id = ? AND property_schema_id = ?").run("bullet", CLASS_A, SCHEMA_SELECT);
      store.database.exec("PRAGMA user_version = 13;");
      store.close();
      const reopened = open();
      const columns = (reopened.database.prepare("PRAGMA table_info(class_property)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).not.toContain("display");
      expect(columns).not.toContain("hide_when_empty");
      expect(columns).not.toContain("readonly");
      // required/default_value retired/moved to the schema.
      expect(columns).not.toContain("required");
      expect(columns).not.toContain("default_value");
      // sequence retired outright.
      expect(columns).not.toContain("sequence");
      const schemaCols = (reopened.database.prepare("PRAGMA table_info(property_schema)").all() as Array<{ name: string }>).map((c) => c.name);
      // readonly retired outright at v27.
      expect(schemaCols).not.toContain("readonly");
      for (const col of ["display", "hide_when_empty", "default_value"]) expect(schemaCols).toContain(col);
      // The surviving binding row is intact across the rebuild; new writes
      // land on the new shape.
      const row = reopened.database
        .prepare("SELECT active FROM class_property WHERE class_id = ? AND property_schema_id = ?")
        .get(CLASS_A, SCHEMA_SELECT) as { active: number };
      expect(row).toEqual({ active: 1 });
      reopened.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, display: "bullet" }, (ts += 100)));
      reopened.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, defaultValue: "opt-a" }, (ts += 100)));
      reopened.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_SELECT, value: "opt-a", idx: 0 }, (ts += 100)));
      expect(reopened.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_SELECT)?.display).toBe("bullet");
      reopened.close();
    });

    it("option icons ride the options JSON verbatim through create and wholesale update", () => {
      const store = seededStore();
      let ts = 1727200032000;
      store.apply(env("propertySchema.create", { propertySchemaId: SCHEMA_SELECT, name: "stage", type: "select", options: [{ id: "opt-a", label: "A", icon: "mdiCircle", color: "yellow" }] }, (ts += 100)));
      const stored = (): Array<Record<string, unknown>> =>
        JSON.parse((store.database.prepare("SELECT options FROM property_schema WHERE id = ?").get(SCHEMA_SELECT) as { options: string }).options) as Array<Record<string, unknown>>;
      expect(stored()[0]).toEqual({ id: "opt-a", label: "A", icon: "mdiCircle", color: "yellow" });
      // The settings-freeze contract: options replace wholesale, icons included.
      store.apply(env("propertySchema.update", { propertySchemaId: SCHEMA_SELECT, options: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B", icon: "mdiCheckCircle" }] }, (ts += 100)));
      expect(stored()).toEqual([
        { id: "opt-a", label: "A" },
        { id: "opt-b", label: "B", icon: "mdiCheckCircle" },
      ]);
    });
  });

  describe("PC6 — date-node-backed qualifiers", () => {
    it("canonical refs ride the metadata verbatim; legacy ISO strings normalize on write", () => {
      const store = seededStore();
      let ts = 1727200025000;
      const startRef = { nodeId: dayNodeId("2020-03-04") };
      const endRef = { nodeId: dayNodeId("2022-05-06") };
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_QUALIFIED, value: { nodeId: TARGET }, elementId: ELEM_A, idx: 0, metadata: { startDate: startRef, endDate: endRef, locator: "p. 1" } }, (ts += 100)));
      // Legacy strings on a dateQualified schema → deterministic day-node refs.
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_QUALIFIED, value: { nodeId: TARGET }, elementId: ELEM_B, idx: 1, metadata: { startDate: "2019-01-15", endDate: "2021-12-31" } }, (ts += 100)));
      const rows = authoredValues(store, SCHEMA_QUALIFIED);
      expect(rows[0]?.elementId).toBe(ELEM_A);
      const metaA = store.getEffectiveProperties(PAGE).find((r) => r.elementId === ELEM_A)?.metadata;
      expect(metaA).toEqual({ startDate: startRef, endDate: endRef, locator: "p. 1" });
      const metaB = store.getEffectiveProperties(PAGE).find((r) => r.elementId === ELEM_B)?.metadata;
      expect(metaB).toEqual({
        startDate: { nodeId: dayNodeId("2019-01-15") },
        endDate: { nodeId: dayNodeId("2021-12-31") },
      });
    });

    it("normalization only fires for the reserved keys on dateQualified schemas", () => {
      const store = seededStore();
      let ts = 1727200026000;
      // A non-qualified schema: strings ride through untouched.
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_PLAIN, value: { nodeId: TARGET }, idx: 0, metadata: { startDate: "2019-01-15" } }, (ts += 100)));
      expect(
        store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_PLAIN)?.metadata,
      ).toEqual({ startDate: "2019-01-15" });
      // A dateQualified schema: unrelated keys + malformed dates ride through.
      store.apply(env("propertySchema.create", { propertySchemaId: "0192a000-0000-7000-8000-0000000000a5", name: "q2", type: "object", dateQualified: true }, (ts += 100)));
      store.apply(env("property.set", { objectId: PAGE, propertySchemaId: "0192a000-0000-7000-8000-0000000000a5", value: { nodeId: TARGET }, idx: 0, metadata: { since: "1962", startDate: "not-a-date" } }, (ts += 100)));
      expect(
        store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === "0192a000-0000-7000-8000-0000000000a5")?.metadata,
      ).toEqual({ since: "1962", startDate: "not-a-date" });
    });

    it("read-leniency: a legacy string row stored by another client reads back as authored", () => {
      const store = seededStore();
      let ts = 1727200027000;
      // Simulate a foreign client's stored row (string metadata, verbatim).
      const foreign = env("property.set", { objectId: PAGE, propertySchemaId: SCHEMA_QUALIFIED, value: { nodeId: TARGET }, idx: 0, metadata: { startDate: "2018-06-01" } }, (ts += 100));
      store.apply(foreign);
      // Rewrite the stored row the way a pre-PC6 replica would hold it.
      store.database
        .prepare("UPDATE property_value SET metadata = ? WHERE node_id = ? AND property_schema_id = ?")
        .run(JSON.stringify({ startDate: "2018-06-01" }), PAGE, SCHEMA_QUALIFIED);
      expect(
        store.getEffectiveProperties(PAGE).find((r) => r.propertySchemaId === SCHEMA_QUALIFIED)?.metadata,
      ).toEqual({ startDate: "2018-06-01" });
    });
  });
});

describe("fixture convergence (property-wire batch)", () => {
  const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "protocol", "fixtures");
  /** Like the store suite's loader: fixtures carrying a `crypto` block have
   * $e payloads that are opened with the published test workspace key before
   * replay (the decrypt-then-apply lockstep contract). */
  async function loadFixture(name: string): Promise<Record<string, unknown>[]> {
    const raw = JSON.parse(readFileSync(join(fixturesDir, name), "utf8")) as {
      envelopes?: Record<string, unknown>[];
      crypto?: { workspaceKey?: string; workspaceKeys?: Record<string, string> };
    };
    const envelopes = Array.isArray(raw.envelopes)
      ? raw.envelopes
      : [raw as Record<string, unknown>];
    if (raw.crypto?.workspaceKeys !== undefined) {
      const keys = new Map<number, Awaited<ReturnType<typeof importWorkspaceKey>>>();
      for (const [epoch, encoded] of Object.entries(raw.crypto.workspaceKeys)) {
        keys.set(Number(epoch), await importWorkspaceKey(b64uDecode(encoded)));
      }
      const opened: Record<string, unknown>[] = [];
      for (const env of envelopes) {
        const wire = wireEnvelopeSchema.parse(env);
        const key = keys.get(wire.keyEpoch);
        if (key === undefined) throw new Error(`fixture has no workspace key for epoch ${wire.keyEpoch}`);
        opened.push(await decryptEnvelope(key, wire));
      }
      return opened;
    }
    if (raw.crypto?.workspaceKey === undefined) return envelopes;
    const key = await importWorkspaceKey(b64uDecode(raw.crypto.workspaceKey));
    const opened: Record<string, unknown>[] = [];
    for (const env of envelopes) {
      opened.push(await decryptEnvelope(key, wireEnvelopeSchema.parse(env)));
    }
    return opened;
  }

  function backendFor(name: string): StoreBackend {
    if (name === "sqljs") return sqljsBackend(sqlModule);
    if (name === "sqlitewasm") return sqliteWasmBackend(sqliteWasm, { kind: "memory" });
    const dir = mkdtempSync(join(tmpdir(), "notees-fixconv-test-"));
    tmpDirs.push(dir);
    return betterSqlite3Backend(join(dir, "store.db"));
  }

  // The fixtures are CAUSAL chains (each op builds on the last) — the relay
  // delivers the single global log in seq order to every replica, so forward
  // replay is the one legal order; the both-orders dimension belongs to
  // genuinely CONCURRENT ops (pinned separately in the PG5/PC4 suites above
  // with same-HLC pairs applied in both orders).
  const FORWARD_ONLY = [
    "property-value-elements.json",
    "class-property-active.json",
    "property-date-qualifier.json",
  ];

  it.each(FORWARD_ONLY)("%s converges byte-identical on all adapters (causal forward replay)", async (name) => {
    const fixture = await loadFixture(name);
    const dumps: Record<string, unknown>[] = [];
    for (const backend of ["sqljs", "sqlitewasm", "better-sqlite3"]) {
      const store = Store.open(backendFor(backend));
      store.applyMany(fixture);
      dumps.push(dumpDb(store));
      // Re-application is a pure idempotency no-op.
      const again = store.applyMany(fixture);
      expect(again.every((s) => s.ignored)).toBe(true);
      store.close();
    }
    expect(dumps[1]).toEqual(dumps[0]);
  });

  it("the whole corpus replays into all adapters with the batch fixtures included", async () => {
    const files = readdirSync(fixturesDir)
      .filter(
        (f) =>
          f.endsWith(".json") &&
          f !== "class-extends-cycle.json" &&
          f !== "class-extends-system-lock.json" &&
          f !== "is-embedded-date-chain.json" &&
          f !== "is-embedded-parent-page.json" &&
          f !== "object-delete-class-routing.json" &&
          f !== "object-delete-date-chain.json" &&
          f !== "object-delete-inbox-lock.json" &&
          f !== "object-update-inbox-archive-lock.json" &&
          f !== "property-validation-rules.json",
      )
      .sort();
    const all: Record<string, unknown>[] = [];
    for (const f of files) {
      all.push(...(await loadFixture(f)));
    }
    const dumps: Record<string, unknown>[] = [];
    for (const backend of ["sqljs", "sqlitewasm", "better-sqlite3"]) {
      const store = Store.open(backendFor(backend));
      store.applyMany(all);
      dumps.push(dumpDb(store));
      store.close();
    }
    expect(dumps[1]).toEqual(dumps[0]);
  });
});
