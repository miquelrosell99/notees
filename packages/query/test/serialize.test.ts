/**
 * The canonical DSL serializer tests: AST → DSL text → AST meets at the
 * canonical form (same-logic chains flattened, unary groups collapsed — the
 * parser's own normalization), the text is idempotent under re-serialization,
 * and everything outside the DSL subset fails loud (never an approximate
 * spelling).
 */

import { describe, expect, it } from "vitest";

import {
  canonicalizeAst,
  parseQueryLanguage,
  serializeQuery,
  SerializeError,
  type Condition,
  type Group,
  type QueryAst,
  type QueryLanguageResolvers,
  type QuerySerializeResolvers,
} from "../src/index.js";

const CLS = "0192f000-0000-7000-8000-0000000000a1";
const NODE = "0192f000-0000-7000-8000-0000000000b2";
const SCHEMA = "0192f000-0000-7000-8000-0000000000c3";

const parseResolvers: QueryLanguageResolvers = {
  resolveClass: (name) => (name === "Alpha" ? CLS : undefined),
  resolveNode: (name) => (name === "Home" ? NODE : undefined),
  resolvePropertySchema: (name) => (name === "year" ? SCHEMA : undefined),
};

const serializeResolvers: QuerySerializeResolvers = {
  resolveClassName: (id) => (id === CLS ? "Alpha" : undefined),
  resolveNodeName: (id) => (id === NODE ? "Home" : undefined),
  resolvePropertySchemaName: (id) => (id === SCHEMA ? "year" : undefined),
};

const group = (logic: "and" | "or", children: Group["children"]): Group => ({
  type: "group",
  logic,
  children,
});

const ast = (children: Group["children"]): QueryAst => ({
  version: 2,
  scope: { type: "entire_workspace" },
  root: group("and", children),
});

const roundTrip = (input: QueryAst): { text: string; parsed: QueryAst } => {
  const text = serializeQuery(input, { resolvers: serializeResolvers });
  const parsed = parseQueryLanguage(text, { resolvers: parseResolvers });
  return { text, parsed };
};

describe("canonical DSL round trips (modulo canonicalization)", () => {
  const cases: { name: string; ast: QueryAst; text: string }[] = [
    { name: "the empty query", ast: ast([]), text: "" },
    {
      name: "a bare content term",
      ast: ast([{ type: "content", op: "contains", value: "hello" }]),
      text: "hello",
    },
    {
      name: "a quoted phrase",
      ast: ast([{ type: "content", op: "contains", value: "hello world" }]),
      text: '"hello world"',
    },
    {
      name: "a value that looks like a field",
      ast: ast([{ type: "content", op: "contains", value: "class:foo" }]),
      text: '"class:foo"',
    },
    {
      name: "a reserved word",
      ast: ast([{ type: "content", op: "contains", value: "AND" }]),
      text: '"AND"',
    },
    {
      name: "a numeric-looking string stays a string",
      ast: ast([{ type: "property", schemaId: SCHEMA, op: "eq", value: "1950" }]),
      text: 'prop:year:="1950"',
    },
    {
      name: "a class membership",
      ast: ast([{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS] } }]),
      text: "class:Alpha",
    },
    {
      name: "a links membership",
      ast: ast([{ type: "member", family: "links", op: "in", target: { mode: "ids", ids: [NODE] } }]),
      text: "linked:Home",
    },
    {
      name: "the boolean wire fields",
      ast: ast([
        { type: "nodeField", field: "isClass", op: "eq", value: "true" },
        { type: "nodeField", field: "isEmbedded", op: "eq", value: "false" },
      ]),
      text: "isClass:true isEmbedded:false",
    },
    {
      name: "a wire-field set probe and equality",
      ast: ast([
        { type: "nodeField", field: "coverAsset", op: "exists" },
        { type: "nodeField", field: "aliasedNode", op: "eq", value: NODE },
      ]),
      text: `coverAsset: AND aliasedNode:=${NODE}`,
    },
    {
      name: "the name register",
      ast: ast([
        { type: "name", op: "contains", value: "draft" },
        { type: "name", op: "eq", value: "exact title" },
        { type: "name", op: "neq", value: "other" },
        { type: "name", op: "exists" },
      ]),
      text: 'name:draft name:="exact title" name!=other name:',
    },
    {
      name: "the property operator family",
      ast: ast([
        { type: "property", schemaId: SCHEMA, op: "exists" },
        { type: "property", schemaId: SCHEMA, op: "contains", value: "abc" },
        { type: "property", schemaId: SCHEMA, op: "eq", value: 1950 },
        { type: "property", schemaId: SCHEMA, op: "neq", value: "x" },
        { type: "property", schemaId: SCHEMA, op: "gt", value: 1900 },
        { type: "property", schemaId: SCHEMA, op: "gte", value: 1900 },
        { type: "property", schemaId: SCHEMA, op: "lt", value: "2000-01-01" },
        { type: "property", schemaId: SCHEMA, op: "lte", value: "{today}" },
      ]),
      text: 'prop:year AND prop:year:abc prop:year:=1950 prop:year!=x prop:year:>1900 prop:year:>=1900 prop:year:<2000-01-01 prop:year:<={today}',
    },
    {
      name: "implicit AND chains",
      ast: ast([
        { type: "content", op: "contains", value: "alpha" },
        { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS] } },
      ]),
      text: "alpha class:Alpha",
    },
    {
      name: "an OR group",
      ast: ast([group("or", [
        { type: "content", op: "contains", value: "alpha" },
        { type: "content", op: "contains", value: "beta" },
      ])]),
      text: "alpha OR beta",
    },
    {
      name: "a NOT over a condition",
      ast: ast([{ type: "not", child: { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS] } } }]),
      text: "NOT class:Alpha",
    },
    {
      name: "a NOT over a group",
      ast: ast([{ type: "not", child: group("or", [
        { type: "content", op: "contains", value: "alpha" },
        { type: "content", op: "contains", value: "beta" },
      ]) }]),
      text: "NOT (alpha OR beta)",
    },
  ];

  for (const entry of cases) {
    it(entry.name, () => {
      const { text, parsed } = roundTrip(entry.ast);
      expect(text).toBe(entry.text);
      expect(parsed).toEqual(canonicalizeAst(entry.ast));
      // The canonical text is a fixed point: re-serializing the re-parse is
      // byte-identical.
      expect(serializeQuery(parsed, { resolvers: serializeResolvers })).toBe(entry.text);
    });
  }

  it("canonicalization flattens same-logic chains and collapses unary groups", () => {
    const nested: QueryAst = ast([
      group("and", [
        { type: "content", op: "contains", value: "alpha" },
        group("and", [{ type: "content", op: "contains", value: "beta" }]),
      ]),
      group("or", [{ type: "content", op: "contains", value: "gamma" }]),
    ]);
    const { parsed } = roundTrip(nested);
    expect(parsed).toEqual({
      version: 2,
      scope: { type: "entire_workspace" },
      root: group("and", [
        { type: "content", op: "contains", value: "alpha" },
        { type: "content", op: "contains", value: "beta" },
        { type: "content", op: "contains", value: "gamma" },
      ]),
    });
  });
});

describe("outside the DSL subset: fail loud, never approximate", () => {
  const failures: { name: string; ast: QueryAst }[] = [
    { name: "a non-workspace scope", ast: { ...ast([]), scope: { type: "pages" } } },
    { name: "a sort", ast: { ...ast([]), sort: [{ field: "name", dir: "asc" }] } },
    {
      name: "an aggregation",
      ast: { ...ast([]), aggregation: { dimensions: [], measures: [{ function: "count" }] } },
    },
    {
      name: "a multi-id (ANY-of) class membership",
      ast: ast([{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS, NODE] } }]),
    },
    {
      name: "a not-in membership",
      ast: ast([{ type: "member", family: "class", op: "not-in", target: { mode: "ids", ids: [CLS] } }]),
    },
    {
      name: "a member exists",
      ast: ast([{ type: "member", family: "class", op: "exists" }]),
    },
    {
      name: "the tags family",
      ast: ast([{ type: "member", family: "tags", op: "in", target: { mode: "ids", ids: [NODE] } }]),
    },
    {
      name: "a self target",
      ast: ast([{ type: "member", family: "class", op: "in", target: { mode: "self" } }]),
    },
    {
      name: "content fts",
      ast: ast([{ type: "content", op: "fts", value: "hello" }]),
    },
    {
      name: "content starts",
      ast: ast([{ type: "content", op: "starts", value: "hello" }]),
    },
    {
      name: "a property between",
      ast: ast([{ type: "property", schemaId: SCHEMA, op: "between", from: 1, to: 2 }]),
    },
    {
      name: "includeDefaults false",
      ast: ast([{ type: "property", schemaId: SCHEMA, op: "eq", value: 1, includeDefaults: false }]),
    },
    {
      name: "a date condition",
      ast: ast([{ type: "date", field: "created", op: "after", timestamp: "2026-01-01" }]),
    },
    {
      name: "an unresolvable class id",
      ast: ast([{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [NODE] } }]),
    },
  ];
  for (const entry of failures) {
    it(entry.name, () => {
      expect(() => serializeQuery(entry.ast, { resolvers: serializeResolvers })).toThrow(SerializeError);
    });
  }
});
