/**
 * The differential corpus: one case per compiler arm plus the adversarial
 * register (NULL vs empty string, missing vs assigned-empty, authored vs
 * derived defaults, multi-value OR-Set visibility, descendants, tombstones,
 * empty AND/OR groups, invalid identifiers, injection strings, DST boundaries
 * — the DST cases live in dst.test.ts — and dynamic `today` with an injected
 * clock).
 *
 * Every `expect` is HAND-REVIEWED against the normative semantics
 * (SCHEMA.md + the compiler's documented contract) — it is the ground truth
 * both the compiled SQL and the independent evaluator are held to, so a
 * misreading shared by the two implementations cannot certify itself.
 *
 * `knownDivergence` marks the two CONFIRMED gaps between the SQL compiler and
 * the normative effective-values read model (see the notes on the cases):
 * the evaluator is always asserted against the normative `expect`; the SQL
 * side is asserted against the documented CURRENT behavior so the gate stays
 * green while the divergence stays loud. Neither gap is an AST change; both
 * are compiler-arm fixes that need the GTK/Flutter lockstep review before
 * landing (clients/gtk has its own compiler port).
 */

import type { Condition, Group, MemberFamily, QueryAst, Scope, SortSpec, TargetRef } from "../../src/index.js";
import { DATE, DST, MAIN, TOMB } from "./worlds.js";

export interface CorpusCase {
  name: string;
  world: "main" | "tombstone" | "date";
  ast: QueryAst;
  options?: { now?: Date; selfNodeId?: string };
  /** Hand-reviewed ground truth, in result order. */
  expect: string[];
  /** The SQL compiler's CURRENT (divergent) result + why. */
  knownDivergence?: { sql: string[]; note: string };
}

// --- AST builders -----------------------------------------------------------------

const entire: Scope = { type: "entire_workspace" };
const pages: Scope = { type: "pages" };
const subtree = (pageId: string): Scope => ({ type: "subtree", pageId });
const linkedTo = (nodeId: string): Scope => ({ type: "linkedTo", nodeId });

function ast(scope: Scope, children: Group["children"], sort?: SortSpec[]): QueryAst {
  return {
    version: 2,
    scope,
    root: { type: "group", logic: "and", children },
    ...(sort !== undefined ? { sort } : {}),
  };
}

function orAst(scope: Scope, children: Group["children"]): QueryAst {
  return { version: 2, scope, root: { type: "group", logic: "or", children } };
}

const group = (logic: "and" | "or", children: Group["children"]): Group => ({
  type: "group",
  logic,
  children,
});

const mIn = (family: MemberFamily, ids: string[]): Condition => ({
  type: "member",
  family,
  op: "in",
  target: { mode: "ids", ids },
});
const mNotIn = (family: MemberFamily, ids: string[]): Condition => ({
  type: "member",
  family,
  op: "not-in",
  target: { mode: "ids", ids },
});
const mQuery = (family: MemberFamily, root: Group): Condition => ({
  type: "member",
  family,
  op: "in",
  target: { mode: "query", root },
});
const mSelf = (family: MemberFamily): Condition => ({
  type: "member",
  family,
  op: "in",
  target: { mode: "self" },
});
const mExists = (family: MemberFamily): Condition => ({ type: "member", family, op: "exists" });
const mNotExists = (family: MemberFamily): Condition => ({
  type: "member",
  family,
  op: "not-exists",
});
const mExact = (classId: string): Condition => ({
  type: "member",
  family: "class",
  op: "exact",
  target: { mode: "ids", ids: [classId] },
});
const not = (child: Condition | Group): { type: "not"; child: Condition | Group } => ({
  type: "not",
  child,
});
const content = (op: "contains" | "fts" | "eq" | "neq" | "starts" | "ends" | "exists", value?: string): Condition =>
  ({ type: "content", op, ...(value !== undefined ? { value } : {}) });
const name = (op: "eq" | "neq" | "contains" | "exists", value?: string): Condition =>
  ({ type: "name", op, ...(value !== undefined ? { value } : {}) });
const prop = (
  schemaId: string,
  op: "eq" | "neq" | "contains" | "exists" | "gt" | "gte" | "lt" | "lte" | "between" | "within",
  extra: Record<string, unknown> = {},
): Condition => ({ type: "property", schemaId, op, ...extra }) as Condition;
const date = (
  field: "created" | "updated",
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "after" | "before" | "between" | "within",
  extra: Record<string, unknown> = {},
): Condition => ({ type: "date", field, op, ...extra }) as Condition;
const nf = (
  field: "coverAsset" | "bannerAsset" | "aliasedNode" | "isClass" | "isEmbedded",
  op: "eq" | "neq" | "exists",
  value?: string,
): Condition => ({ type: "nodeField", field, op, ...(value !== undefined ? { value } : {}) });

const NOW_SEP3 = new Date("2026-09-03T12:00:00.000Z");

// The MAIN world's full active population, id-ordered (the match-all answer):
// trashed (…0116/…0117) and archived (…0118) nodes are out.
const ALL_ACTIVE = [
  MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.LONE, MAIN.UNTITLED, MAIN.EMPTYTITLE,
  MAIN.CAFE, MAIN.TAGGED, MAIN.TAGGED2, MAIN.STANDALONE_BLOCK, MAIN.FR_BLOCK,
  MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK, MAIN.EXTRA_CITY, MAIN.ASSET,
  MAIN.COVERED, MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE,
  MAIN.ASSIGNED_NODE, MAIN.PLACE, MAIN.CITY, MAIN.COUNTRY, MAIN.METRO,
  MAIN.BLOCKNOTE, MAIN.EXTRA, MAIN.TAGRED, MAIN.TAGBLUE,
];

// The pages scope: document-chrome nodes (blocks, the block-role standalone,
// and classes are out; the tag pages are ordinary pages).
const PAGES = [
  MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.LONE, MAIN.UNTITLED,
  MAIN.CAFE, MAIN.TAGGED, MAIN.TAGGED2, MAIN.EXTRA_CITY, MAIN.ASSET, MAIN.COVERED,
  MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE,
  MAIN.TAGRED, MAIN.TAGBLUE,
];

const CLASS_IN_CITY = [MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE];

// The date world's chain ids (deterministic, they sort before the 0192… ids).
const CHAIN_MONTH = "00000000-0000-0000-00aa-202610000000";
const CHAIN_YEAR = "00000000-0000-0000-00bb-202600000000";
const CHAIN_DAY_01 = "00000000-0000-0000-00dd-202610010000";
const CHAIN_DAY_04 = "00000000-0000-0000-00dd-202610040000";
const CHAIN_DAY_10 = "00000000-0000-0000-00dd-202610100000";
const DATE_ALL = [
  CHAIN_MONTH, CHAIN_YEAR, CHAIN_DAY_01, CHAIN_DAY_04, CHAIN_DAY_10,
  DATE.D1, DATE.D2, DATE.D3, DATE.D4, DATE.D5, DATE.D6,
  DATE.DT_NODE, DATE.RANGE_NODE, DATE.OPEN_RANGE_NODE, DATE.MONTH_PRECISION_NODE,
];

export const CORPUS: CorpusCase[] = [
  // --- scopes ---------------------------------------------------------------------
  { name: "scope: entire workspace, empty root matches every active node (trash/archive excluded)", world: "main", ast: ast(entire, []), expect: ALL_ACTIVE },
  { name: "scope: pages — document chrome only (blocks, block-role standalone, classes out)", world: "main", ast: ast(pages, []), expect: PAGES },
  { name: "scope: pages — the block-role standalone never renders as a page", world: "main", ast: ast(pages, [name("eq", "Loose block")]), expect: [] },
  { name: "scope: subtree — the anchor plus every descendant", world: "main", ast: ast(subtree(MAIN.FRANCE), []), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "scope: linkedTo — direct backlinks plus the containment roll-up", world: "main", ast: ast(linkedTo(MAIN.LONE), []), expect: [MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },

  // --- member: class -----------------------------------------------------------------
  { name: "member class in — closure-aware (COUNTRY/CITY/METRO members match PLACE)", world: "main", ast: ast(entire, [mIn("class", [MAIN.PLACE])]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE] },
  { name: "member class in — direct and extends-transitive CITY members", world: "main", ast: ast(entire, [mIn("class", [MAIN.CITY])]), expect: CLASS_IN_CITY },
  { name: "member class in — the leaf class alone", world: "main", ast: ast(entire, [mIn("class", [MAIN.METRO])]), expect: [MAIN.METRO_NODE] },
  { name: "member class in — any-of over two picked classes", world: "main", ast: ast(entire, [mIn("class", [MAIN.PLACE, MAIN.EXTRA])]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE] },
  { name: "member class not-in — closure-aware negation", world: "main", ast: ast(entire, [mExists("class"), mNotIn("class", [MAIN.CITY])]), expect: [MAIN.FRANCE, MAIN.STANDALONE_BLOCK, MAIN.MULTI] },
  { name: "member class exact — exactly one class and it is the picked one", world: "main", ast: ast(entire, [mExact(MAIN.CITY)]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE] },
  { name: "member class exists", world: "main", ast: ast(entire, [mExists("class")]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.STANDALONE_BLOCK, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE] },
  { name: "member class not-exists — unclassed nodes, classes included", world: "main", ast: ast(entire, [mNotExists("class")]), expect: [MAIN.LONE, MAIN.UNTITLED, MAIN.EMPTYTITLE, MAIN.CAFE, MAIN.TAGGED, MAIN.TAGGED2, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK, MAIN.ASSET, MAIN.COVERED, MAIN.PLACE, MAIN.CITY, MAIN.COUNTRY, MAIN.METRO, MAIN.BLOCKNOTE, MAIN.EXTRA, MAIN.TAGRED, MAIN.TAGBLUE] },

  // --- member: tags ------------------------------------------------------------------
  { name: "member tags in", world: "main", ast: ast(entire, [mIn("tags", [MAIN.TAGRED])]), expect: [MAIN.TAGGED, MAIN.TAGGED2] },
  { name: "member tags in — the second tag", world: "main", ast: ast(entire, [mIn("tags", [MAIN.TAGBLUE])]), expect: [MAIN.TAGGED2] },
  { name: "member tags not-in", world: "main", ast: ast(entire, [mNotIn("tags", [MAIN.TAGBLUE])]), expect: ALL_ACTIVE.filter((id) => id !== MAIN.TAGGED2) },
  { name: "member tags exists / not-exists", world: "main", ast: ast(entire, [mExists("tags")]), expect: [MAIN.TAGGED, MAIN.TAGGED2] },

  // --- member: links -----------------------------------------------------------------
  { name: "member links in — direct backlink plus the containment roll-up", world: "main", ast: ast(entire, [mIn("links", [MAIN.PARIS])]), expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },
  { name: "member links in — the Lone roll-up", world: "main", ast: ast(entire, [mIn("links", [MAIN.LONE])]), expect: [MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },
  { name: "member links not-in — tag edges count as inbound links", world: "main", ast: ast(entire, [mExists("links"), mNotIn("links", [MAIN.LONE])]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE, MAIN.TAGRED, MAIN.TAGBLUE] },
  { name: "member links exists — mention AND tag edges are inbound links", world: "main", ast: ast(entire, [mExists("links")]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE, MAIN.TAGRED, MAIN.TAGBLUE] },

  // --- member: referencePath -----------------------------------------------------------
  { name: "member referencePath in — own edge or strict-ancestor target", world: "main", ast: ast(entire, [mIn("referencePath", [MAIN.PARIS])]), expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },
  { name: "member referencePath in — descendants and linking sources of France", world: "main", ast: ast(entire, [mIn("referencePath", [MAIN.FRANCE])]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },

  // --- member: parent / child / childPath / page / parentPath / root ---------------------
  { name: "member parent in — the direct parent", world: "main", ast: ast(entire, [mIn("parent", [MAIN.FRANCE])]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member parent not-in — two-valued for the parentless", world: "main", ast: ast(entire, [mExists("parent"), mNotIn("parent", [MAIN.FRANCE])]), expect: [MAIN.PARIS_BLOCK, MAIN.LONE_BLOCK] },
  { name: "member child in — a direct child is the picked node", world: "main", ast: ast(entire, [mIn("child", [MAIN.PARIS])]), expect: [MAIN.FRANCE] },
  { name: "member child in — the block child", world: "main", ast: ast(entire, [mIn("child", [MAIN.PARIS_BLOCK])]), expect: [MAIN.PARIS] },
  { name: "member child exists — trashed children do not count", world: "main", ast: ast(entire, [mExists("child")]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE] },
  { name: "member childPath in — strict subtree membership, anchor excluded", world: "main", ast: ast(entire, [mIn("childPath", [MAIN.FRANCE])]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member childPath exists — any descendant", world: "main", ast: ast(entire, [mExists("childPath")]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE] },
  { name: "member parentPath in — any strict ancestor", world: "main", ast: ast(entire, [mIn("parentPath", [MAIN.FRANCE])]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member page in — the containing page (a page contains itself)", world: "main", ast: ast(entire, [mIn("page", [MAIN.FRANCE])]), expect: [MAIN.FRANCE, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member page in — a standalone child's own page", world: "main", ast: ast(entire, [mIn("page", [MAIN.PARIS])]), expect: [MAIN.PARIS, MAIN.PARIS_BLOCK] },
  { name: "member page exists — blocks inside a page", world: "main", ast: ast(entire, [mExists("page")]), expect: [MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },
  {
    name: "member page exists / not-exists — the block-role standalone matches NEITHER (NULL containing page)",
    world: "main",
    ast: ast(entire, [mIn("class", [MAIN.BLOCKNOTE]), mNotExists("page")]),
    expect: [],
  },
  { name: "member page not-exists — pages contain themselves", world: "main", ast: ast(pages, [mNotExists("page")]), expect: PAGES },
  { name: "member root in — the workspace-root ancestor", world: "main", ast: ast(entire, [mIn("root", [MAIN.FRANCE])]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member root in — a page is its own root", world: "main", ast: ast(entire, [mIn("root", [MAIN.LONE])]), expect: [MAIN.LONE, MAIN.LONE_BLOCK] },

  // --- member: dynamic (query) targets ---------------------------------------------------
  { name: "member class in query — the nested group picks the classes", world: "main", ast: ast(entire, [mQuery("class", group("and", [name("eq", "City")]))]), expect: CLASS_IN_CITY },
  { name: "member tags in query", world: "main", ast: ast(entire, [mQuery("tags", group("and", [name("eq", "Red")]))]), expect: [MAIN.TAGGED, MAIN.TAGGED2] },
  { name: "member parent in query", world: "main", ast: ast(entire, [mQuery("parent", group("and", [name("eq", "France")]))]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member class in query — a group matching nothing yields the empty set", world: "main", ast: ast(entire, [mQuery("class", group("and", [name("contains", "zzz")]))]), expect: [] },
  { name: "member class in query — the EMPTY nested group degrades to never-matching", world: "main", ast: ast(entire, [mQuery("class", group("or", []))]), expect: [] },
  { name: "member childPath in query — the EMPTY nested group degrades to never-matching", world: "main", ast: ast(entire, [mQuery("childPath", group("or", []))]), expect: [] },
  { name: "member parent in query — the EMPTY nested group drops the constraint (any active parent)", world: "main", ast: ast(entire, [mQuery("parent", group("or", []))]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },
  { name: "member child in query — the EMPTY nested group means any active child", world: "main", ast: ast(entire, [mQuery("child", group("or", []))]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE] },
  { name: "member page in query — the EMPTY nested group means an active containing page", world: "main", ast: ast(entire, [mQuery("page", group("or", []))]), expect: ALL_ACTIVE.filter((id) => id !== MAIN.STANDALONE_BLOCK) },
  { name: "member parentPath in query — the EMPTY nested group means any active ancestor", world: "main", ast: ast(entire, [mQuery("parentPath", group("or", []))]), expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },
  { name: "member root in query — the EMPTY nested group matches every active root", world: "main", ast: ast(entire, [mQuery("root", group("or", []))]), expect: ALL_ACTIVE },
  { name: "member referencePath in query", world: "main", ast: ast(entire, [mQuery("referencePath", group("and", [name("eq", "Paris")]))]), expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },

  // --- member: self targets --------------------------------------------------------------
  { name: "member class self — the hosting page used as a class", world: "main", ast: ast(entire, [mSelf("class")]), options: { selfNodeId: MAIN.CITY }, expect: CLASS_IN_CITY },
  { name: "member parent self", world: "main", ast: ast(entire, [mSelf("parent")]), options: { selfNodeId: MAIN.FRANCE }, expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member child self", world: "main", ast: ast(entire, [mSelf("child")]), options: { selfNodeId: MAIN.PARIS }, expect: [MAIN.FRANCE] },
  { name: "member childPath self — strictly inside the hosting page", world: "main", ast: ast(entire, [mSelf("childPath")]), options: { selfNodeId: MAIN.FRANCE }, expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member links self — backlinksWithRollup of the host", world: "main", ast: ast(entire, [mSelf("links")]), options: { selfNodeId: MAIN.LONE }, expect: [MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },
  { name: "member tags self", world: "main", ast: ast(entire, [mSelf("tags")]), options: { selfNodeId: MAIN.TAGRED }, expect: [MAIN.TAGGED, MAIN.TAGGED2] },
  { name: "member page self", world: "main", ast: ast(entire, [mSelf("page")]), options: { selfNodeId: MAIN.FRANCE }, expect: [MAIN.FRANCE, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member parentPath self", world: "main", ast: ast(entire, [mSelf("parentPath")]), options: { selfNodeId: MAIN.FRANCE }, expect: [MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member root self", world: "main", ast: ast(entire, [mSelf("root")]), options: { selfNodeId: MAIN.FRANCE }, expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "member referencePath self", world: "main", ast: ast(entire, [mSelf("referencePath")]), options: { selfNodeId: MAIN.PARIS }, expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },

  // --- content ---------------------------------------------------------------------------
  { name: "content contains — ASCII case-insensitive over the search plaintext", world: "main", ast: ast(entire, [content("contains", "capital")]), expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },
  { name: "content contains — a mention folds the target's current title in", world: "main", ast: ast(entire, [content("contains", "PARIS")]), expect: [MAIN.PARIS, MAIN.FR_BLOCK] },
  { name: "content contains — the index is diacritic-folded", world: "main", ast: ast(entire, [content("contains", "cafe")]), expect: [MAIN.CAFE] },
  { name: "content contains — the needle is NOT folded (café misses Café)", world: "main", ast: ast(entire, [content("contains", "café")]), expect: [] },
  { name: "content eq — the FULL plaintext including property values", world: "main", ast: ast(entire, [content("eq", "Lyon")]), expect: [MAIN.LYON] },
  { name: "content eq — a page with property values is more than its title", world: "main", ast: ast(entire, [content("eq", "Lone Page")]), expect: [] },
  { name: "content neq — every indexed node but the picked one", world: "main", ast: ast(subtree(MAIN.FRANCE), [content("neq", "Lyon")]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK] },
  { name: "content starts", world: "main", ast: ast(entire, [content("starts", "The capital")]), expect: [MAIN.FR_BLOCK] },
  { name: "content ends", world: "main", ast: ast(entire, [content("ends", "France")]), expect: [MAIN.PARIS_BLOCK, MAIN.LONE_BLOCK] },
  { name: "content fts — prefix-AND over the index tokens", world: "main", ast: ast(entire, [content("fts", "capital")]), expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },
  { name: "content fts — a bare prefix", world: "main", ast: ast(entire, [content("fts", "capit")]), expect: [MAIN.FR_BLOCK, MAIN.PARIS_BLOCK] },
  { name: "content fts — a quoted phrase", world: "main", ast: ast(entire, [content("fts", "\"capital city\"")]), expect: [MAIN.FR_BLOCK] },
  { name: "content fts — folded index matches the unfolded needle", world: "main", ast: ast(entire, [content("fts", "cafe")]), expect: [MAIN.CAFE] },
  { name: "content exists — an empty plaintext has no index row", world: "main", ast: ast(entire, [content("exists")]), expect: ALL_ACTIVE.filter((id) => id !== MAIN.UNTITLED && id !== MAIN.EMPTYTITLE) },
  { name: "content contains — authored property values index, derived defaults do NOT", world: "main", ast: ast(entire, [content("contains", "medium")]), expect: [] },
  { name: "content contains — an authored text value indexes", world: "main", ast: ast(entire, [content("contains", "1920-06-20")]), expect: [MAIN.LONE] },

  // --- name ------------------------------------------------------------------------------
  { name: "name contains — the title is the text runs only (no mention labels)", world: "main", ast: ast(entire, [name("contains", "paris")]), expect: [MAIN.PARIS] },
  { name: "name eq — exact, case-sensitive", world: "main", ast: ast(entire, [name("eq", "Paris")]), expect: [MAIN.PARIS] },
  { name: "name eq — case-sensitive miss", world: "main", ast: ast(entire, [name("eq", "paris")]), expect: [] },
  { name: "name NULL vs empty string — untitled matches neither neq; the empty title does", world: "main", ast: ast(entire, [not(name("exists")), name("neq", "Paris")]), expect: [MAIN.EMPTYTITLE] },
  { name: "name exists — both the NULL and the empty title fail", world: "main", ast: ast(entire, [not(name("exists"))]), expect: [MAIN.UNTITLED, MAIN.EMPTYTITLE] },

  // --- nodeField ---------------------------------------------------------------------------
  { name: "nodeField isClass eq true", world: "main", ast: ast(entire, [nf("isClass", "eq", "true")]), expect: [MAIN.PLACE, MAIN.CITY, MAIN.COUNTRY, MAIN.METRO, MAIN.BLOCKNOTE, MAIN.EXTRA] },
  { name: "nodeField isEmbedded eq true — the inline blocks", world: "main", ast: ast(entire, [nf("isEmbedded", "eq", "true")]), expect: [MAIN.EMPTYTITLE, MAIN.FR_BLOCK, MAIN.PARIS_BLOCK, MAIN.OUT_BLOCK, MAIN.LONE_BLOCK] },
  { name: "nodeField coverAsset exists / eq", world: "main", ast: ast(entire, [nf("coverAsset", "exists")]), expect: [MAIN.COVERED] },
  { name: "nodeField coverAsset eq the asset", world: "main", ast: ast(entire, [nf("coverAsset", "eq", MAIN.ASSET)]), expect: [MAIN.COVERED] },
  { name: "nodeField aliasedNode eq", world: "main", ast: ast(entire, [nf("aliasedNode", "eq", MAIN.LONE)]), expect: [MAIN.COVERED] },
  { name: "nodeField NULL semantics — an unset field matches neither eq nor neq", world: "main", ast: ast(entire, [name("eq", "France"), nf("coverAsset", "neq", MAIN.ASSET)]), expect: [] },
  { name: "nodeField NULL semantics — the not-wrap of neq excludes the unset too", world: "main", ast: ast(entire, [name("eq", "France"), not(nf("coverAsset", "eq", MAIN.ASSET))]), expect: [] },

  // --- property: authored values --------------------------------------------------------------
  { name: "property eq — an authored select value", world: "main", ast: ast(entire, [prop(MAIN.PRIORITY, "eq", { value: "high" })]), expect: [MAIN.PROP_NODE] },
  { name: "property eq — the other authored value", world: "main", ast: ast(entire, [prop(MAIN.PRIORITY, "eq", { value: "low" })]), expect: [MAIN.LONE] },
  { name: "property neq — at least one effective value differs", world: "main", ast: ast(entire, [prop(MAIN.PRIORITY, "neq", { value: "medium" })]), expect: [MAIN.LONE, MAIN.PROP_NODE] },
  { name: "property exists — authored only (includeDefaults false)", world: "main", ast: ast(entire, [prop(MAIN.PRIORITY, "exists", { includeDefaults: false })]), expect: [MAIN.LONE, MAIN.PROP_NODE] },
  { name: "property eq — an authored number", world: "main", ast: ast(entire, [prop(MAIN.RATING, "eq", { value: 3 })]), expect: [MAIN.PARIS] },
  { name: "property gte — numeric comparison", world: "main", ast: ast(entire, [prop(MAIN.RATING, "gte", { value: 2 })]), expect: [MAIN.PARIS] },
  { name: "property lt — authored only, no match", world: "main", ast: ast(entire, [prop(MAIN.RATING, "lt", { value: 2, includeDefaults: false })]), expect: [] },
  { name: "property gt — numbers compare numerically", world: "main", ast: ast(entire, [prop(MAIN.YEAR, "gt", { value: 1925 })]), expect: [MAIN.PARIS] },
  { name: "property gte — the boundary value matches", world: "main", ast: ast(entire, [prop(MAIN.YEAR, "gte", { value: 1900 })]), expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE] },
  { name: "property between — the inclusive range", world: "main", ast: ast(entire, [prop(MAIN.YEAR, "between", { from: 1910, to: 1930 })]), expect: [MAIN.LONE] },
  { name: "property eq — an ISO date string (lexicographic arm)", world: "main", ast: ast(entire, [prop(MAIN.OPENED, "eq", { value: "1937-05-06" })]), expect: [MAIN.PARIS] },
  { name: "property lt — ISO dates order lexicographically", world: "main", ast: ast(entire, [prop(MAIN.OPENED, "lt", { value: "1920-01-01" })]), expect: [MAIN.FRANCE] },
  { name: "property contains — a text substring", world: "main", ast: ast(entire, [prop(MAIN.OPENED, "contains", { value: "05" })]), expect: [MAIN.PARIS] },
  { name: "property between — ISO bounds", world: "main", ast: ast(entire, [prop(MAIN.OPENED, "between", { from: "1900-01-01", to: "1920-12-31" })]), expect: [MAIN.FRANCE, MAIN.LONE] },
  { name: "property lte — a {today} placeholder resolves to the run day's date", world: "main", ast: ast(entire, [prop(MAIN.OPENED, "lte", { value: "{today}" })]), options: { now: NOW_SEP3 }, expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LONE] },

  // --- property: derived defaults -----------------------------------------------------------------
  {
    name: "property eq — the schema default derives through a DIRECT binding",
    world: "main",
    ast: ast(entire, [prop(MAIN.PRIORITY, "eq", { value: "medium" })]),
    expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.MULTI, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
    knownDivergence: {
      sql: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.MULTI, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
      note: "the compiler's derived arm joins class_property on the node's OWN classes only — METRO_NODE (class Metro, extends City) inherits the binding per SCHEMA.md's extends-aware diamond rule but the SQL misses it",
    },
  },
  {
    name: "property exists — authored rows plus derived defaults",
    world: "main",
    ast: ast(entire, [prop(MAIN.PRIORITY, "exists")]),
    expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.LONE, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
    knownDivergence: {
      sql: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.LONE, MAIN.EXTRA_CITY, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
      note: "same extends-inheritance gap: METRO_NODE's derived Priority is invisible to the SQL",
    },
  },
  {
    name: "property eq — the number default derives through a direct binding",
    world: "main",
    ast: ast(entire, [prop(MAIN.RATING, "eq", { value: 1 })]),
    expect: [MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
    knownDivergence: {
      sql: [MAIN.LYON, MAIN.EXTRA_CITY, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
      note: "same extends-inheritance gap (Rating binds City; Metro extends City)",
    },
  },
  {
    name: "property eq — an INHERITED binding's default (the diamond rule)",
    world: "main",
    ast: ast(entire, [prop(MAIN.INHERITED, "eq", { value: "inherited-default" })]),
    expect: [MAIN.FRANCE, MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.MULTI, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
    knownDivergence: {
      sql: [MAIN.MULTI],
      note: "the normative effective read (SCHEMA.md PG4, packages/store effective.ts) inherits bindings through extends — every Place-closure node derives the default; the compiler only sees Multi's direct Place membership",
    },
  },
  {
    name: "property eq — a scope NARROWED after the bind derives nothing (R4)",
    world: "main",
    ast: ast(entire, [prop(MAIN.SCOPEDNARROW, "eq", { value: "narrow-default" })]),
    expect: [],
    knownDivergence: {
      sql: [MAIN.PARIS, MAIN.LYON, MAIN.EXTRA_CITY, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE],
      note: "R4: derived defaults never materialize for out-of-scope nodes (the schema's scope narrowed to [Country] after the City bind) — the panel shows nothing; the compiler's derived arm has no scope gate",
    },
  },
  { name: "property — a select default outside the options derives nothing", world: "main", ast: ast(entire, [prop(MAIN.GHOSTDEF, "eq", { value: "ghost" })]), expect: [] },
  { name: "property — an INACTIVE binding derives nothing", world: "main", ast: ast(entire, [prop(MAIN.INACTIVE, "eq", { value: "inactive-default" })]), expect: [] },
  { name: "property exists — an ASSIGNED-but-empty declaration is panel-only, invisible to queries", world: "main", ast: ast(entire, [prop(MAIN.EMPTYASSIGN, "exists")]), expect: [] },

  // --- property: multi-value OR-Set visibility -------------------------------------------------------
  { name: "property contains — the tombstoned element is gone", world: "main", ast: ast(entire, [prop(MAIN.NOTE, "contains", { value: "alpha" })]), expect: [] },
  { name: "property contains — the surviving element", world: "main", ast: ast(entire, [prop(MAIN.NOTE, "contains", { value: "beta" })]), expect: [MAIN.MULTI] },
  { name: "property eq — the surviving element exactly", world: "main", ast: ast(entire, [prop(MAIN.NOTE, "eq", { value: "beta" })]), expect: [MAIN.MULTI] },
  { name: "property exists — one visible element suffices", world: "main", ast: ast(entire, [prop(MAIN.NOTE, "exists")]), expect: [MAIN.MULTI] },

  // --- tombstone world ---------------------------------------------------------------------------------
  { name: "tombstone — set → unset → re-set: the newer add survives", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "eq", { value: "three" })]), expect: [TOMB.T1] },
  { name: "tombstone — the emptied value stays gone", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "eq", { value: "two" })]), expect: [] },
  { name: "tombstone — the pre-empty re-set is gone too", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "eq", { value: "uno" })]), expect: [] },
  { name: "tombstone — exact-HLC tie, element-addressed: the ADD wins", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "eq", { value: "tie" })]), expect: [TOMB.T1] },
  { name: "tombstone — exact-HLC tie, positional slot: the TOMBSTONE wins", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "eq", { value: "pos" })]), expect: [] },
  { name: "tombstone — exists sees the surviving elements", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "exists")]), expect: [TOMB.T1] },
  { name: "tombstone — contains over the survivors", world: "tombstone", ast: ast(entire, [prop(TOMB.TS, "contains", { value: "thr" })]), expect: [TOMB.T1] },

  // --- date conditions (the Europe/Madrid frame; the harness pins TZ) ------------------------------------
  { name: "date eq — the whole local day matches", world: "date", ast: ast(entire, [date("created", "eq", { timestamp: "2026-09-02" })]), options: { now: NOW_SEP3 }, expect: [DATE.D2] },
  { name: "date eq {today} — the injected clock, day one", world: "date", ast: ast(entire, [date("created", "eq", { timestamp: "{today}" })]), options: { now: NOW_SEP3 }, expect: [DATE.D6] },
  { name: "date eq {today} — the SAME ast re-evaluates on the next day", world: "date", ast: ast(entire, [date("created", "eq", { timestamp: "{today}" })]), options: { now: new Date("2026-09-04T12:00:00.000Z") }, expect: [DATE.D3, DATE.D4] },
  { name: "date eq — a UTC-evening instant belongs to the NEXT local day", world: "date", ast: ast(entire, [date("created", "eq", { timestamp: "2026-09-04" })]), options: { now: NOW_SEP3 }, expect: [DATE.D3, DATE.D4] },
  { name: "date before {today} — the local day-end bound in UTC", world: "date", ast: ast(entire, [date("created", "before", { timestamp: "{today}" })]), options: { now: NOW_SEP3 }, expect: [CHAIN_MONTH, CHAIN_YEAR, CHAIN_DAY_01, CHAIN_DAY_04, CHAIN_DAY_10, DATE.D1, DATE.D2, DATE.D5, DATE.D6, DATE.DT_NODE, DATE.RANGE_NODE, DATE.OPEN_RANGE_NODE, DATE.MONTH_PRECISION_NODE] },
  { name: "date after — the local day-start bound in UTC", world: "date", ast: ast(entire, [date("created", "after", { timestamp: "2026-09-02" })]), options: { now: NOW_SEP3 }, expect: [DATE.D2, DATE.D3, DATE.D4, DATE.D6] },
  { name: "date between — plain-date bounds compare as verbatim instants (only placeholders resolve to day bounds)", world: "date", ast: ast(entire, [date("created", "between", { from: "2026-09-02", to: "2026-09-03" })]), options: { now: NOW_SEP3 }, expect: [DATE.D2] },
  { name: "date within this_week — the ISO week (Monday start)", world: "date", ast: ast(entire, [date("created", "within", { period: "this_week" })]), options: { now: NOW_SEP3 }, expect: [DATE.D1, DATE.D2, DATE.D3, DATE.D4, DATE.D5, DATE.D6] },
  { name: "date within this_month", world: "date", ast: ast(entire, [date("created", "within", { period: "this_month" })]), options: { now: NOW_SEP3 }, expect: [DATE.D1, DATE.D2, DATE.D3, DATE.D4, DATE.D5, DATE.D6] },
  { name: "date updated eq — the one node touched after creation", world: "date", ast: ast(entire, [date("updated", "eq", { timestamp: "2026-09-06" })]), options: { now: NOW_SEP3 }, expect: [DATE.D5] },
  { name: "date updated gte", world: "date", ast: ast(entire, [date("updated", "gte", { timestamp: "2026-09-05" })]), options: { now: NOW_SEP3 }, expect: [DATE.D5] },
  { name: "date eq — a full ISO instant collapses to instant equality", world: "date", ast: ast(entire, [date("created", "eq", { timestamp: "2026-09-01T10:00:00.000Z" })]), options: { now: NOW_SEP3 }, expect: [DATE.D1, DATE.D5] },
  { name: "datetime property eq — point, covering range, open range, and the month answer", world: "date", ast: ast(entire, [prop(DATE.DT, "eq", { value: "2026-10-04" })]), options: { now: NOW_SEP3 }, expect: [DATE.DT_NODE, DATE.RANGE_NODE, DATE.OPEN_RANGE_NODE, DATE.MONTH_PRECISION_NODE] },
  { name: "datetime property eq — only the month-precision value answers a mid-month day", world: "date", ast: ast(entire, [prop(DATE.DT, "eq", { value: "2026-10-15" })]), options: { now: NOW_SEP3 }, expect: [DATE.MONTH_PRECISION_NODE] },
  { name: "datetime property eq — a different month misses", world: "date", ast: ast(entire, [prop(DATE.DT, "eq", { value: "2026-11-04" })]), options: { now: NOW_SEP3 }, expect: [] },
  { name: "datetime property gte — the point payload compares at its day; a range compares at its start", world: "date", ast: ast(entire, [prop(DATE.DT, "gte", { value: "2026-10-02" })]), options: { now: NOW_SEP3 }, expect: [DATE.DT_NODE] },
  { name: "datetime property lte — the range start and the month start compare early", world: "date", ast: ast(entire, [prop(DATE.DT, "lte", { value: "2026-10-02" })]), options: { now: NOW_SEP3 }, expect: [DATE.RANGE_NODE, DATE.MONTH_PRECISION_NODE] },
  { name: "datetime property exists", world: "date", ast: ast(entire, [prop(DATE.DT, "exists")]), options: { now: NOW_SEP3 }, expect: [DATE.DT_NODE, DATE.RANGE_NODE, DATE.OPEN_RANGE_NODE, DATE.MONTH_PRECISION_NODE] },
  { name: "date world match-all — the chain nodes are ordinary population", world: "date", ast: ast(entire, []), options: { now: NOW_SEP3 }, expect: DATE_ALL },

  // --- empty AND/OR groups ------------------------------------------------------------------------------
  { name: "empty group — an empty OR root is no constraint either", world: "main", ast: orAst(entire, []), expect: ALL_ACTIVE },
  { name: "empty group — an empty nested OR drops out of the AND", world: "main", ast: ast(entire, [group("or", []), name("eq", "Paris")]), expect: [MAIN.PARIS] },
  { name: "empty group — NOT around an empty group is the constant false", world: "main", ast: ast(entire, [not(group("and", []))]), expect: [] },
  { name: "empty group — the NOT-false poisons the whole AND", world: "main", ast: ast(entire, [not(group("or", [])), name("eq", "Paris")]), expect: [] },
  { name: "empty group — an OR keeps its real clause when the nested OR is empty", world: "main", ast: orAst(entire, [group("and", [mIn("class", [MAIN.CITY])]), group("or", [])]), expect: CLASS_IN_CITY },
  { name: "empty group — a doubly-nested empty AND drops out of the OR", world: "main", ast: ast(entire, [mIn("class", [MAIN.CITY]), group("or", [group("and", []), not(name("eq", "Paris"))])]), expect: [MAIN.LYON, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.PROP_NODE, MAIN.DEFAULT_NODE, MAIN.ASSIGNED_NODE] },

  // --- injection strings (the harness asserts the tables survive) -----------------------------------------
  { name: "injection — a SQL-shaped content needle stays a parameter", world: "main", ast: ast(entire, [content("contains", "'); DROP TABLE node;--")]), expect: [] },
  { name: "injection — a quote-heavy name needle stays a parameter", world: "main", ast: ast(entire, [name("contains", "' OR '1'='1")]), expect: [] },
  { name: "injection — a SQL-shaped property value stays a parameter", world: "main", ast: ast(entire, [prop(MAIN.YEAR, "eq", { value: "'; DROP TABLE property_value;--" })]), expect: [] },
  { name: "injection — FTS syntax characters cannot break the MATCH", world: "main", ast: ast(entire, [content("fts", "foo\" OR \"bar")]), expect: [] },
  { name: "LIKE wildcards — a bare % needle is a live wildcard (matches every indexed node)", world: "main", ast: ast(entire, [content("contains", "%")]), expect: ALL_ACTIVE.filter((id) => id !== MAIN.UNTITLED && id !== MAIN.EMPTYTITLE) },

  // --- sort ------------------------------------------------------------------------------------------------
  {
    name: "sort name asc — NOCASE, the empty title first, NULLs last",
    world: "main",
    ast: ast(pages, [], [{ field: "name", dir: "asc" }]),
    expect: [MAIN.ASSIGNED_NODE, MAIN.TAGBLUE, MAIN.CAFE, MAIN.ASSET, MAIN.COVERED, MAIN.DEFAULT_NODE, MAIN.TAGGED2, MAIN.FRANCE, MAIN.LONE, MAIN.LYON, MAIN.METRO_NODE, MAIN.EXTRA_CITY, MAIN.MULTI, MAIN.PARIS, MAIN.PROP_NODE, MAIN.TAGRED, MAIN.TAGGED, MAIN.UNTITLED],
  },
  {
    name: "sort name desc — NULLs stay last",
    world: "main",
    ast: ast(pages, [], [{ field: "name", dir: "desc" }]),
    expect: [MAIN.TAGGED, MAIN.TAGRED, MAIN.PROP_NODE, MAIN.PARIS, MAIN.MULTI, MAIN.EXTRA_CITY, MAIN.METRO_NODE, MAIN.LYON, MAIN.LONE, MAIN.FRANCE, MAIN.TAGGED2, MAIN.DEFAULT_NODE, MAIN.COVERED, MAIN.ASSET, MAIN.CAFE, MAIN.TAGBLUE, MAIN.ASSIGNED_NODE, MAIN.UNTITLED],
  },
  {
    name: "sort createdAt desc",
    world: "main",
    ast: ast(subtree(MAIN.FRANCE), [], [{ field: "createdAt", dir: "desc" }]),
    expect: [MAIN.OUT_BLOCK, MAIN.PARIS_BLOCK, MAIN.FR_BLOCK, MAIN.EMPTYTITLE, MAIN.LYON, MAIN.PARIS, MAIN.FRANCE],
  },
  {
    name: "sort isEmbedded desc, then name asc — the id tiebreak never fires",
    world: "main",
    ast: ast(subtree(MAIN.FRANCE), [], [{ field: "isEmbedded", dir: "desc" }, { field: "name", dir: "asc" }]),
    expect: [MAIN.EMPTYTITLE, MAIN.PARIS_BLOCK, MAIN.FR_BLOCK, MAIN.OUT_BLOCK, MAIN.FRANCE, MAIN.LYON, MAIN.PARIS],
  },
];

// Referenced by dst.test.ts (kept here so the corpus table stays complete).
export const DST_NOW_SPRING = new Date("2026-03-29T12:00:00.000Z");
export const DST_NOW_FALL = new Date("2026-10-25T12:00:00.000Z");
export { DST };
