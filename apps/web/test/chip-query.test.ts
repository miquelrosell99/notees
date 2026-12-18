/**
 * chipQuery — the chip ↔ QueryAST lowering gates (the filters/queries
 * proposal, slice 1):
 *
 *  - every supported chip state round trips losslessly (chip → AST → chip,
 *    and canonical AST → chip → AST);
 *  - semantic failures fail CLOSED: commands, the bare family row, and
 *    memberOf(day) throw; unrecognized-but-valid ASTs return null — never a
 *    superficially valid but weaker chip set;
 *  - property-based rounds over generated chip states and generated/mutated
 *    ASTs (seeded PRNG — deterministic);
 *  - semantic grounding: the lowered ASTs execute (runQuery over a real
 *    store) to the SAME node sets the consumers' domain predicates
 *    (rendersWithDocumentChrome / rendersAsInlineBlock) compute.
 */

import { beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { rendersAsInlineBlock, rendersWithDocumentChrome, SYSTEM_CLASS_UUIDS } from "@notees/domain";
import { newEnvelope, type Envelope } from "@notees/protocol";
import type { QueryAst } from "@notees/query";
import { runQuery } from "@notees/query";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";

import {
  ChipLoweringError,
  chipsToQuery,
  queryToChips,
  type ChipQueryContext,
} from "../src/features/search-filters/chipQuery.js";
import { filterKey, type SearchFilter } from "../src/features/search-filters/filterModel.js";

const DAY = SYSTEM_CLASS_UUIDS.day;
const CLS_A = "0192e000-0000-7000-8000-0000000000a1";
const CLS_B = "0192e000-0000-7000-8000-0000000000b2";
const ROLE = "0192e000-0000-7000-8000-0000000000c3";
const ROLE_CHILD = "0192e000-0000-7000-8000-0000000000d4";

const CTX: ChipQueryContext = { dayClassId: DAY, blockRoleClassIds: [ROLE_CHILD, ROLE] };
const CTX_NO_ROLES: ChipQueryContext = { dayClassId: DAY, blockRoleClassIds: [] };

const chipKeys = (chips: SearchFilter[] | null): string[] | null =>
  chips === null ? null : chips.map(filterKey).sort();

// --- unit round trips ----------------------------------------------------------------

describe("chip → AST → chip round trips", () => {
  const cases: { name: string; chips: SearchFilter[]; context?: ChipQueryContext }[] = [
    { name: "the empty set", chips: [] },
    { name: "daily", chips: [{ kind: "daily" }] },
    { name: "pages", chips: [{ kind: "pages" }] },
    { name: "classes", chips: [{ kind: "classes" }] },
    { name: "blocks (role classes present)", chips: [{ kind: "blocks" }] },
    { name: "blocks (no role classes — the simplified pair)", chips: [{ kind: "blocks" }], context: CTX_NO_ROLES },
    { name: "one memberOf", chips: [{ kind: "memberOf", classId: CLS_A }] },
    { name: "two memberOf picks", chips: [{ kind: "memberOf", classId: CLS_B }, { kind: "memberOf", classId: CLS_A }] },
    {
      name: "everything at once",
      chips: [
        { kind: "daily" },
        { kind: "pages" },
        { kind: "blocks" },
        { kind: "classes" },
        { kind: "memberOf", classId: CLS_A },
        { kind: "memberOf", classId: CLS_B },
      ],
    },
    { name: "pages + memberOf", chips: [{ kind: "pages" }, { kind: "memberOf", classId: CLS_A }] },
    { name: "daily + blocks", chips: [{ kind: "daily" }, { kind: "blocks" }] },
  ];
  for (const entry of cases) {
    it(entry.name, () => {
      const context = entry.context ?? CTX;
      const ast = chipsToQuery(entry.chips, context);
      const back = queryToChips(ast, context);
      expect(chipKeys(back)).toEqual(chipKeys(entry.chips));
      // …and the re-lowering is the identical canonical AST.
      expect(chipsToQuery(back!, context)).toEqual(ast);
    });
  }

  it("lowers to the documented canonical shapes", () => {
    expect(chipsToQuery([{ kind: "daily" }], CTX)).toEqual({
      version: 2,
      scope: { type: "entire_workspace" },
      root: {
        type: "group",
        logic: "and",
        children: [{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [DAY] } }],
      },
    });
    expect(chipsToQuery([{ kind: "pages" }], CTX).scope).toEqual({ type: "pages" });
    expect(chipsToQuery([{ kind: "blocks" }], CTX_NO_ROLES).root.children).toEqual([
      { type: "nodeField", field: "isClass", op: "eq", value: "false" },
      { type: "nodeField", field: "isEmbedded", op: "eq", value: "true" },
    ]);
  });
});

// --- fail-closed -----------------------------------------------------------------------

describe("semantic failures fail closed", () => {
  it("the commands chip is not a graph filter", () => {
    expect(() => chipsToQuery([{ kind: "commands" }], CTX)).toThrow(ChipLoweringError);
  });
  it("the bare With-class family row is not an applicable chip", () => {
    expect(() => chipsToQuery([{ kind: "memberOf" }], CTX)).toThrow(ChipLoweringError);
  });
  it("memberOf(day) is the daily chip — not a canonical state", () => {
    expect(() => chipsToQuery([{ kind: "memberOf", classId: DAY }], CTX)).toThrow(ChipLoweringError);
  });
});

describe("unsupported ASTs are never weakened into chips", () => {
  const base = chipsToQuery([{ kind: "daily" }, { kind: "memberOf", classId: CLS_A }], CTX);
  const invalid: { name: string; ast: QueryAst }[] = [
    { name: "a sort", ast: { ...base, sort: [{ field: "name", dir: "asc" }] } },
    {
      name: "an aggregation",
      ast: { ...base, aggregation: { dimensions: [], measures: [{ function: "count" }] } },
    },
    { name: "a subtree scope", ast: { ...base, scope: { type: "subtree", pageId: CLS_A } } },
    { name: "an or root", ast: { ...base, root: { type: "group", logic: "or", children: base.root.children } } },
    {
      name: "a not-wrap",
      ast: {
        ...base,
        root: {
          type: "group",
          logic: "and",
          children: [{ type: "not", child: base.root.children[0] as Exclude<typeof base.root.children[0], { type: "not" }> }],
        },
      },
    },
    {
      name: "an extra content condition",
      ast: {
        ...base,
        root: { type: "group", logic: "and", children: [...base.root.children, { type: "content", op: "contains", value: "x" }] },
      },
    },
    {
      name: "two separate class-in conditions (AND would widen to ANY-of)",
      ast: {
        version: 2,
        scope: { type: "entire_workspace" },
        root: {
          type: "group",
          logic: "and",
          children: [
            { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS_A] } },
            { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS_B] } },
          ],
        },
      },
    },
    {
      name: "a memberOf pick targeting the day class",
      ast: {
        version: 2,
        scope: { type: "entire_workspace" },
        root: {
          type: "group",
          logic: "and",
          children: [
            { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [DAY, CLS_A] } },
          ],
        },
      },
    },
    {
      name: "a lone isEmbedded half of the blocks pair",
      ast: {
        version: 2,
        scope: { type: "entire_workspace" },
        root: { type: "group", logic: "and", children: [{ type: "nodeField", field: "isEmbedded", op: "eq", value: "true" }] },
      },
    },
    {
      name: "the blocks or-form with a drifted role set",
      ast: chipsToQuery([{ kind: "blocks" }], CTX),
    },
    {
      name: "a query-mode target",
      ast: {
        version: 2,
        scope: { type: "entire_workspace" },
        root: {
          type: "group",
          logic: "and",
          children: [
            {
              type: "member",
              family: "class",
              op: "in",
              target: { mode: "query", root: { type: "group", logic: "and", children: [] } },
            },
          ],
        },
      },
    },
  ];
  for (const entry of invalid) {
    it(entry.name, () => {
      const context = entry.name.includes("drifted") ? CTX_NO_ROLES : CTX;
      expect(queryToChips(entry.ast, context)).toBeNull();
    });
  }

  it("recognizes the lowered shape modulo ids order (a set, not an order)", () => {
    const ast = chipsToQuery([{ kind: "memberOf", classId: CLS_A }, { kind: "memberOf", classId: CLS_B }], CTX);
    const condition = ast.root.children[0]!;
    if (condition.type === "member" && condition.op === "in" && condition.target.mode === "ids") {
      condition.target.ids.reverse();
    }
    expect(chipKeys(queryToChips(ast, CTX))).toEqual(["memberOf:" + CLS_A, "memberOf:" + CLS_B].sort());
  });
});

// --- property-based rounds --------------------------------------------------------------

/** mulberry32 — a tiny deterministic PRNG so failures reproduce. */
function prng(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("property-based round trips", () => {
  const CLASS_POOL = [CLS_A, CLS_B, ROLE, ROLE_CHILD];

  function randomChips(rand: () => number): SearchFilter[] {
    const chips: SearchFilter[] = [];
    if (rand() < 0.4) chips.push({ kind: "daily" });
    if (rand() < 0.4) chips.push({ kind: "pages" });
    if (rand() < 0.4) chips.push({ kind: "blocks" });
    if (rand() < 0.4) chips.push({ kind: "classes" });
    for (const id of CLASS_POOL) {
      if (rand() < 0.3) chips.push({ kind: "memberOf", classId: id });
    }
    return chips;
  }

  it("200 generated chip states round trip losslessly", () => {
    const rand = prng(20261202);
    for (let round = 0; round < 200; round += 1) {
      const chips = randomChips(rand);
      const ast = chipsToQuery(chips, CTX);
      const back = queryToChips(ast, CTX);
      expect(chipKeys(back), `round ${round}`).toEqual(chipKeys(chips));
      expect(chipsToQuery(back!, CTX)).toEqual(ast);
    }
  });

  it("200 generated chip states round trip under the no-role context", () => {
    const rand = prng(20261203);
    for (let round = 0; round < 200; round += 1) {
      const chips = randomChips(rand).filter((chip) => chip.kind !== "memberOf" || chip.classId !== ROLE);
      const ast = chipsToQuery(chips, CTX_NO_ROLES);
      const back = queryToChips(ast, CTX_NO_ROLES);
      expect(chipKeys(back), `round ${round}`).toEqual(chipKeys(chips));
    }
  });

  it("mutated lowered ASTs are either recognized exactly or refused — never weakened", () => {
    const rand = prng(20261204);
    for (let round = 0; round < 200; round += 1) {
      const chips = randomChips(rand);
      const ast = chipsToQuery(chips, CTX);
      const mutation = Math.floor(rand() * 5);
      let mutated: QueryAst = ast;
      let applied = true;
      if (mutation === 0) mutated = { ...ast, sort: [{ field: "createdAt", dir: "desc" }] };
      if (mutation === 1 && ast.root.children.length > 0) {
        mutated = {
          ...ast,
          root: { type: "group", logic: "and", children: [{ type: "not", child: ast.root.children[0] as never }] },
        };
      } else if (mutation === 1) applied = false;
      if (mutation === 2) mutated = { ...ast, scope: { type: "linkedTo", nodeId: CLS_A } };
      if (mutation === 3) {
        mutated = {
          ...ast,
          root: {
            type: "group",
            logic: "and",
            children: [...ast.root.children, { type: "name", op: "exists" }],
          },
        };
      }
      const recognized = queryToChips(mutated, CTX);
      if (mutation === 4 || !applied) {
        // Unmutated: always recognized, and the re-lowering is identical.
        expect(recognized, `round ${round}`).not.toBeNull();
        expect(chipsToQuery(recognized!, CTX)).toEqual(mutated);
      } else {
        expect(recognized, `round ${round} mutation ${mutation}`).toBeNull();
      }
    }
  });
});

// --- semantic grounding over a real store -------------------------------------------------

const WS = "0192e000-0000-7000-8000-000000000001";
const ACTOR = "0192e000-0000-7000-8000-000000000002";
const BASE = Date.UTC(2026, 8, 1);

const PAGE = "0192e000-0000-7000-8000-000000000101";
const CLS_A_PAGE = "0192e000-0000-7000-8000-000000000102";
const SUB = "0192e000-0000-7000-8000-0000000000e5";
const SUB_PAGE = "0192e000-0000-7000-8000-000000000103";
const EMBED_BLOCK = "0192e000-0000-7000-8000-000000000111";
const ROLE_STANDALONE = "0192e000-0000-7000-8000-000000000112";
const ROLE_CHILD_STANDALONE = "0192e000-0000-7000-8000-000000000113";
const YEAR_CLASS = SYSTEM_CLASS_UUIDS.year;
const MONTH_CLASS = SYSTEM_CLASS_UUIDS.month;
const DAY_CLASS = SYSTEM_CLASS_UUIDS.day;
const CHAIN_YEAR = "00000000-0000-0000-00bb-202600000000";
const CHAIN_MONTH = "00000000-0000-0000-00aa-202610000000";
const CHAIN_DAY = "00000000-0000-0000-00dd-202610040000";

let tick = 0;
function env(opType: string, payload: Record<string, unknown>): Envelope {
  const physical = BASE + tick++ * 1000;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "chip-query-test",
    hlc: { physical, logical: 0 },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

const text = (s: string) => [{ type: "text", text: s }];

function worldEnvelopes(): Envelope[] {
  const cls = (id: string, name: string, extra: Record<string, unknown> = {}) => [
    env("class.create", { classId: id, contentAst: text(name), ...extra }),
    env("class.update", { classId: id, contentAst: text(name) }),
  ];
  return [
    ...cls(CLS_A, "Alpha"),
    ...cls(CLS_B, "Beta"),
    ...cls(SUB, "Sub"),
    env("class.setExtends", { classId: SUB, parentClassIds: [CLS_A] }),
    ...cls(ROLE, "Role", { parentlessRole: "block" }),
    ...cls(ROLE_CHILD, "RoleChild"),
    env("class.setExtends", { classId: ROLE_CHILD, parentClassIds: [ROLE] }),
    ...cls(YEAR_CLASS, "Year"),
    ...cls(MONTH_CLASS, "Month"),
    ...cls(DAY_CLASS, "Day"),
    env("object.create", { objectId: PAGE, contentAst: text("Plain page") }),
    env("object.create", { objectId: CLS_A_PAGE, contentAst: text("Alpha page"), classIds: [CLS_A] }),
    env("object.create", { objectId: SUB_PAGE, contentAst: text("Sub page"), classIds: [SUB] }),
    env("object.create", { objectId: EMBED_BLOCK, parentId: PAGE, contentAst: text("Inline block") }),
    env("object.create", { objectId: ROLE_STANDALONE, contentAst: text("Loose role block"), classIds: [ROLE] }),
    env("object.create", { objectId: ROLE_CHILD_STANDALONE, contentAst: text("Loose role child block"), classIds: [ROLE_CHILD] }),
    env("object.create", { objectId: CHAIN_YEAR, contentAst: text("20260000"), classIds: [YEAR_CLASS] }),
    env("object.create", { objectId: CHAIN_MONTH, parentId: CHAIN_YEAR, contentAst: text("20261000"), classIds: [MONTH_CLASS] }),
    env("object.create", { objectId: CHAIN_DAY, parentId: CHAIN_MONTH, contentAst: text("20261004"), classIds: [DAY_CLASS] }),
  ];
}

describe("semantic grounding: the lowered AST executes to the consumers' predicate semantics", () => {
  let sqlModule: SqlJsStatic;
  let store: Store;
  /** The effectively-block-role class set, read back from the store. */
  let blockRoleClassIds: string[];

  beforeAll(async () => {
    sqlModule = await initSqlJs();
    store = Store.open(sqljsBackend(sqlModule));
    store.applyMany(worldEnvelopes());
    const roleRows = store.database
      .prepare("SELECT id, parentless_role FROM node WHERE is_class = 1")
      .all() as { id: string; parentless_role: string | null }[];
    const ownRole = new Map(roleRows.map((row) => [row.id, row.parentless_role === "block"]));
    const extendsRows = store.database.prepare("SELECT class_id, parent_class_id FROM class_extends").all() as {
      class_id: string;
      parent_class_id: string;
    }[];
    const parents = new Map<string, string[]>();
    for (const row of extendsRows) {
      parents.set(row.class_id, [...(parents.get(row.class_id) ?? []), row.parent_class_id]);
    }
    const effective = (classId: string): boolean => {
      const seen = new Set<string>();
      const queue = [classId];
      while (queue.length > 0) {
        const next = queue.shift()!;
        if (seen.has(next)) continue;
        seen.add(next);
        if (ownRole.get(next) === true) return true;
        queue.push(...(parents.get(next) ?? []));
      }
      return false;
    };
    blockRoleClassIds = roleRows.map((row) => row.id).filter(effective).sort();
  });

  interface Row {
    id: string;
    is_class: number;
    is_embedded: number;
    parent_id: string | null;
    class_ids: string;
  }

  function grounding(chips: SearchFilter[]): { sql: string[]; expected: string[] } {
    const context: ChipQueryContext = { dayClassId: DAY_CLASS, blockRoleClassIds };
    const ast = chipsToQuery(chips, context);
    const sql = runQuery(store, ast).ids;
    const isBlockClass = (classId: string): boolean => blockRoleClassIds.includes(classId);
    const rows = store.database
      .prepare("SELECT id, is_class, is_embedded, parent_id, class_ids FROM node WHERE is_active = 1")
      .all() as Row[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const expected = rows
      .filter((row) => {
        const node = {
          isClass: row.is_class === 1,
          parentId: row.parent_id,
          isEmbedded: row.is_embedded,
          classIds: JSON.parse(row.class_ids) as string[],
        };
        const parentRow = row.parent_id === null ? null : (byId.get(row.parent_id) ?? null);
        const parent =
          parentRow === null
            ? null
            : { isClass: parentRow.is_class === 1, parentId: parentRow.parent_id, isEmbedded: parentRow.is_embedded };
        if (chips.some((chip) => chip.kind === "daily") && !node.classIds.includes(DAY_CLASS)) return false;
        if (chips.some((chip) => chip.kind === "pages") && !rendersWithDocumentChrome(node, parent, isBlockClass)) return false;
        if (chips.some((chip) => chip.kind === "blocks") && !rendersAsInlineBlock(node, parent, isBlockClass)) return false;
        if (chips.some((chip) => chip.kind === "classes") && !node.isClass) return false;
        const memberOf = chips.filter((chip) => chip.kind === "memberOf").map((chip) => chip.classId!);
        if (memberOf.length > 0) {
          // The class condition is closure-aware: membership through extends.
          const parentsOf = (id: string): string[] =>
            (
              store.database
                .prepare("SELECT parent_class_id FROM class_extends WHERE class_id = ?")
                .all(id) as { parent_class_id: string }[]
            ).map((entry) => entry.parent_class_id);
          const closure = (classId: string): Set<string> => {
            const seen = new Set<string>([classId]);
            const walk = [classId];
            while (walk.length > 0) {
              const next = walk.shift()!;
              for (const parentClass of parentsOf(next)) {
                if (!seen.has(parentClass)) {
                  seen.add(parentClass);
                  walk.push(parentClass);
                }
              }
            }
            return seen;
          };
          const matched = node.classIds.some((classId) => {
            const chain = closure(classId);
            return memberOf.some((picked) => chain.has(picked));
          });
          if (!matched) return false;
        }
        return true;
      })
      .map((row) => row.id)
      .sort();
    return { sql, expected };
  }

  const groundCases: { name: string; chips: SearchFilter[] }[] = [
    { name: "daily — only the day-chain day page", chips: [{ kind: "daily" }] },
    { name: "pages — document chrome (the year node is a page; month/day are not)", chips: [{ kind: "pages" }] },
    { name: "blocks — embedded blocks AND the block-role standalones", chips: [{ kind: "blocks" }] },
    { name: "classes — every class node", chips: [{ kind: "classes" }] },
    { name: "memberOf — closure-aware membership", chips: [{ kind: "memberOf", classId: CLS_A }] },
    { name: "memberOf a role class — closure through the role child's extends", chips: [{ kind: "memberOf", classId: ROLE }] },
    { name: "daily + pages — the day page is standalone, so the day itself", chips: [{ kind: "daily" }, { kind: "pages" }] },
    { name: "blocks + memberOf", chips: [{ kind: "blocks" }, { kind: "memberOf", classId: ROLE }] },
    { name: "pages + memberOf", chips: [{ kind: "pages" }, { kind: "memberOf", classId: CLS_A }] },
    { name: "the empty chip set — everything active", chips: [] },
  ];

  for (const entry of groundCases) {
    it(entry.name, () => {
      const { sql, expected } = grounding(entry.chips);
      expect(sql).toEqual(expected);
    });
  }

  it("the block-role class set is the effective one (own flag + extends-ancestor)", () => {
    expect(blockRoleClassIds).toEqual([ROLE, ROLE_CHILD].sort());
  });

  it("the blocks lowering matches the Block role exactly, standalones included", () => {
    const { sql } = grounding([{ kind: "blocks" }]);
    expect(sql).toContain(ROLE_STANDALONE);
    expect(sql).toContain(ROLE_CHILD_STANDALONE);
    expect(sql).toContain(EMBED_BLOCK);
    // Date-chain nodes are born standalone (the platform-fixed journal role) —
    // the day page never rides the blocks lowering.
    expect(sql).not.toContain(CHAIN_DAY);
    expect(sql).not.toContain(PAGE);
  });
});
