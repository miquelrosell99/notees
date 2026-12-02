/**
 * Builder ⇄ DSL parity (the filters/queries proposal, slice 2): the visual
 * builder's form edits and the equivalent DSL text produce the SAME query.
 *
 * Two equivalence tiers, honestly separated:
 *  - STRUCTURAL: the builder's composed condition deep-equals the DSL parse
 *    (the positive forms — memberships, equality/substring operators, the
 *    exists probes, the boolean wire fields);
 *  - SEMANTIC: where the builder's register sugars a negation differently
 *    than the DSL spells it (a not-in wire op vs a NOT-wrap), both forms
 *    compile to the SAME SQL + params — provably the same query, never a
 *    weaker one.
 */

import { describe, expect, it } from "vitest";

import { compile, parseQueryLanguage, type Condition, type QueryAst } from "@notees/query";

import { applyOperator } from "../src/features/collection/filterBlockModel.js";

const CLS = "0192f000-0000-7000-8000-0000000000a1";
const NODE = "0192f000-0000-7000-8000-0000000000b2";
const SCHEMA = "0192f000-0000-7000-8000-0000000000c3";

const resolvers = {
  resolveClass: (name: string) => (name === "Alpha" ? CLS : undefined),
  resolveNode: (name: string) => (name === "Home" ? NODE : undefined),
  resolvePropertySchema: (name: string) => (name === "year" ? SCHEMA : undefined),
};

const parse = (text: string): QueryAst => parseQueryLanguage(text, { resolvers });

const wrap = (children: QueryAst["root"]["children"]): QueryAst => ({
  version: 2,
  scope: { type: "entire_workspace" },
  root: { type: "group", logic: "and", children },
});

/** The compiled form — the semantic ground both shapes must share. */
const compiledForm = (ast: QueryAst): { sql: string; params: unknown[] } => compile(ast);

describe("structural parity: the builder's positive forms are the DSL's ASTs", () => {
  const classCondition: Condition = {
    type: "member",
    family: "class",
    op: "in",
    target: { mode: "ids", ids: [CLS] },
  };
  const cases: { name: string; builder: QueryAst; dsl: string }[] = [
    {
      name: "class is",
      builder: wrap([classCondition]),
      dsl: "class:Alpha",
    },
    {
      name: "content contains",
      builder: wrap([{ type: "content", op: "contains", value: "hello" }]),
      dsl: "hello",
    },
    {
      name: "content contains (a quoted phrase)",
      builder: wrap([{ type: "content", op: "contains", value: "hello world" }]),
      dsl: '"hello world"',
    },
    {
      name: "title contains",
      builder: wrap([{ type: "name", op: "contains", value: "draft" }]),
      dsl: "name:draft",
    },
    {
      name: "title is set",
      builder: wrap([{ type: "name", op: "exists" }]),
      dsl: "name:",
    },
    {
      name: "property = (number)",
      builder: wrap([{ type: "property", schemaId: SCHEMA, op: "eq", value: 1950 }]),
      dsl: "prop:year:=1950",
    },
    {
      name: "property >",
      builder: wrap([{ type: "property", schemaId: SCHEMA, op: "gt", value: 1900 }]),
      dsl: "prop:year:>1900",
    },
    {
      name: "property is set",
      builder: wrap([{ type: "property", schemaId: SCHEMA, op: "exists" }]),
      dsl: "prop:year",
    },
    {
      name: "links is",
      builder: wrap([{ type: "member", family: "links", op: "in", target: { mode: "ids", ids: [NODE] } }]),
      dsl: "linked:Home",
    },
    {
      name: "isClass true (the type row's value selector)",
      builder: wrap([{ type: "nodeField", field: "isClass", op: "eq", value: "true" }]),
      dsl: "isClass:true",
    },
    {
      name: "isEmbedded false",
      builder: wrap([{ type: "nodeField", field: "isEmbedded", op: "eq", value: "false" }]),
      dsl: "isEmbedded:false",
    },
    {
      name: "cover is set",
      builder: wrap([{ type: "nodeField", field: "coverAsset", op: "exists" }]),
      dsl: "coverAsset:",
    },
  ];
  for (const entry of cases) {
    it(entry.name, () => {
      expect(parse(entry.dsl)).toEqual(entry.builder);
    });
  }
});

describe("semantic parity: the builder's sugared negations compile identically to the DSL's", () => {
  const classCondition: Condition = {
    type: "member",
    family: "class",
    op: "in",
    target: { mode: "ids", ids: [CLS] },
  };
  const cases: { name: string; builder: QueryAst; dsl: string }[] = [
    {
      name: "class is-not — the wire not-in vs the DSL's NOT-wrap",
      builder: wrap([applyOperator(classCondition, "is-not") as Condition]),
      dsl: "class!=Alpha",
    },
    {
      name: "content does-not-contain — not-wrapped contains vs the DSL's NOT",
      builder: wrap([applyOperator({ type: "content", op: "contains", value: "hello" }, "not-contains") as Condition]),
      dsl: 'NOT "hello"',
    },
    {
      name: "property ≠ — the wire neq vs the DSL's neq",
      builder: wrap([applyOperator({ type: "property", schemaId: SCHEMA, op: "eq", value: 1950 }, "neq") as Condition]),
      dsl: "prop:year!=1950",
    },
    {
      name: "cover is-not-set — not-wrapped exists vs the DSL's NOT",
      builder: wrap([applyOperator({ type: "nodeField", field: "coverAsset", op: "exists" }, "not-exists") as Condition]),
      dsl: "NOT coverAsset:",
    },
  ];
  for (const entry of cases) {
    it(entry.name, () => {
      const fromBuilder = compiledForm(entry.builder);
      const fromDsl = compiledForm(parse(entry.dsl));
      expect(fromBuilder.sql).toBe(fromDsl.sql);
      expect(fromBuilder.params).toEqual(fromDsl.params);
    });
  }
});
