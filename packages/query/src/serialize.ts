/**
 * The canonical DSL serializer — QueryAST → Notees query-language text, the
 * inverse of dsl.ts's parseQueryLanguage over the DSL's expressible subset.
 *
 * The subset (everything else fails loud with SerializeError — a partial or
 * approximate serialization would lie about the query):
 *  - scopes: `entire_workspace` only (the DSL has no scope syntax);
 *  - groups and NOT-wraps (parens; NOT binds one primary);
 *  - member conditions: family class/links, op in over an `ids` target
 *    (names ride the injected resolvers);
 *  - content contains (bare word / quoted phrase);
 *  - name contains/eq/neq/exists;
 *  - property eq/neq/contains/gt/gte/lt/lte/exists (includeDefaults absent or
 *    true — the DSL has no includeDefaults syntax);
 *  - nodeField isClass/isEmbedded eq "true"/"false", and
 *    coverAsset/bannerAsset/aliasedNode eq/neq/exists.
 *
 * Canonical text rules (the round-trip contract is `parse(serialize(ast))`
 * ≡ ast MODULO canonicalization — never the user's original spacing):
 *  - same-logic group chains print flat (the parser flattens them on the way
 *    back — canonicalizeAst applies the same flattening plus unary-group
 *    collapse, so both sides meet at the canonical form);
 *  - operands print in AST child order (the parser preserves it);
 *  - values print bare when they are a single safe token (no whitespace,
 *    parens, operator characters, or reserved words), double-quoted
 *    otherwise (with `\` escaping); numbers print bare;
 *  - class/link/property references print by NAME through the injected
 *    resolvers — an unresolvable id fails loud (emitting a uuid the parser's
 *    name resolvers would reject would break the round trip).
 */

import type { Child, Condition, Group, QueryAst } from "./ast.js";

/** Raised when an AST (or a reference inside it) has no DSL spelling. */
export class SerializeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SerializeError";
  }
}

/** Id → display-name lookups the caller injects (all required on use). */
export interface QuerySerializeResolvers {
  resolveClassName?(classId: string): string | undefined;
  resolvePropertySchemaName?(schemaId: string): string | undefined;
  resolveNodeName?(nodeId: string): string | undefined;
}

export interface SerializeQueryOptions {
  resolvers?: QuerySerializeResolvers | undefined;
}

/** Words the tokenizer reserves — a value equal to one must quote. */
const RESERVED = new Set(["AND", "OR", "NOT"]);

/** Bare-token safety: no whitespace, parens, operator chars, or quotes. */
const BARE_VALUE = /^[^\s()"':=!<>]+$/;

const NUMBER_PATTERN = /^[+-]?\d+(\.\d+)?$/;

function quoteValue(value: string): string {
  // A numeric-looking STRING must quote: bare it would re-parse as a number.
  if (BARE_VALUE.test(value) && !RESERVED.has(value.toUpperCase()) && !NUMBER_PATTERN.test(value)) {
    return value;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function numberOrString(value: unknown, what: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") return quoteValue(value);
  throw new SerializeError(`${what} must be a string or a finite number (got ${JSON.stringify(value)})`);
}

/**
 * The canonical form both directions meet at: same-logic group chains
 * flatten (the parser's left-fold does this on re-parse), unary groups
 * collapse into their child, and an empty group stays empty (the match-all
 * root). Applied by the round-trip tests — serialize itself prints the AST
 * it is given, and its output re-parses to exactly this form.
 */
export function canonicalizeAst(ast: QueryAst): QueryAst {
  let root = canonicalGroup(ast.root);
  // A unary AND root collapses into its group child (the parser adopts a
  // lone group as the root verbatim).
  while (root.logic === "and" && root.children.length === 1 && root.children[0]!.type === "group") {
    root = root.children[0] as Group;
  }
  return { ...ast, root };
}

function canonicalGroup(group: Group): Group {
  const children: Child[] = [];
  for (const child of group.children) {
    if (child.type === "group") {
      const inner = canonicalGroup(child);
      if (inner.children.length === 0) continue; // an empty nested group is no constraint
      if (inner.logic === group.logic) {
        children.push(...inner.children);
        continue;
      }
      if (inner.children.length === 1) {
        children.push(inner.children[0]!);
        continue;
      }
      children.push(inner);
      continue;
    }
    if (child.type === "not" && child.child.type === "group") {
      children.push({ type: "not", child: canonicalGroup(child.child) });
      continue;
    }
    children.push(child);
  }
  return { type: "group", logic: group.logic, children };
}

export function serializeQuery(ast: QueryAst, options: SerializeQueryOptions = {}): string {
  if (ast.version !== 2) {
    throw new SerializeError(`only QueryAST v2 serializes to the DSL (got version ${String(ast.version)})`);
  }
  if (ast.scope.type !== "entire_workspace") {
    throw new SerializeError(
      `the DSL has no scope syntax — only the entire_workspace scope serializes (got ${ast.scope.type})`,
    );
  }
  if (ast.sort !== undefined) {
    throw new SerializeError("the DSL has no sort syntax — the AST carries a sort");
  }
  if (ast.aggregation !== undefined) {
    throw new SerializeError("the DSL has no aggregation syntax — the AST carries an aggregation");
  }
  const serializer = new Serializer(options.resolvers ?? {});
  // The canonical form prints, so the text is a fixed point: re-parsing and
  // re-serializing is byte-identical.
  return serializer.group(canonicalizeAst(ast).root, 0);
}

/** The conditions whose spelling reads a following operand as its VALUE. */
function isOpenExistsForm(child: Child): boolean {
  if (child.type === "group" || child.type === "not") return false;
  if (child.type === "name") return child.op === "exists";
  if (child.type === "property") return child.op === "exists";
  return child.type === "nodeField" && child.op === "exists";
}

class Serializer {
  constructor(private readonly resolvers: QuerySerializeResolvers) {}

  group(group: Group, depth: number): string {
    if (group.children.length === 0) {
      if (depth === 0) return "";
      throw new SerializeError("an empty nested group has no DSL spelling (it is no constraint)");
    }
    const parts = group.children.map((child) => this.child(child));
    // The exists spellings (prop:year, coverAsset:, name:) read a following
    // operand as their VALUE — the next operand must join with an explicit
    // AND, never bare juxtaposition.
    let text = parts[0]!;
    for (let index = 1; index < parts.length; index += 1) {
      const joiner =
        group.logic === "or" ? " OR " : isOpenExistsForm(group.children[index - 1]!) ? " AND " : " ";
      text += joiner + parts[index]!;
    }
    // Nested groups parenthesize; the root prints bare.
    return depth === 0 ? text : `(${text})`;
  }

  child(child: Child): string {
    if (child.type === "group") return this.group(child, 1);
    if (child.type === "not") {
      const inner =
        child.child.type === "group" ? this.group(child.child, 1) : this.condition(child.child);
      return `NOT ${inner}`;
    }
    return this.condition(child);
  }

  condition(condition: Condition): string {
    switch (condition.type) {
      case "member": {
        if (condition.op !== "in") {
          throw new SerializeError(
            `the DSL has no member '${condition.op}' spelling (family ${condition.family})`,
          );
        }
        if (condition.target.mode !== "ids") {
          throw new SerializeError(
            `the DSL has no '${condition.target.mode}' target spelling (family ${condition.family})`,
          );
        }
        if (condition.target.ids.length !== 1) {
          // A multi-id target is ANY-of; the DSL's `class:` binds ONE name
          // per condition and an AND-join would be the stricter ALL-of —
          // there is no honest spelling.
          throw new SerializeError(
            `the DSL has no ANY-of spelling for a ${condition.family} condition over ${condition.target.ids.length} ids`,
          );
        }
        if (condition.family === "class") {
          return `class:${this.className(condition.target.ids[0]!)}`;
        }
        if (condition.family === "links") {
          return `linked:${this.nodeName(condition.target.ids[0]!)}`;
        }
        throw new SerializeError(`the DSL has no '${condition.family}' field`);
      }
      case "content": {
        if (condition.op === "contains") {
          if (condition.value === undefined) {
            throw new SerializeError("content contains requires a value");
          }
          return quoteValue(condition.value);
        }
        throw new SerializeError(`the DSL has no content '${condition.op}' spelling`);
      }
      case "name": {
        if (condition.op === "exists") return "name:";
        if (condition.value === undefined) {
          throw new SerializeError(`name ${condition.op} requires a value`);
        }
        if (condition.op === "contains") return `name:${quoteValue(condition.value)}`;
        const op = condition.op === "eq" ? ":=" : "!=";
        return `name${op}${quoteValue(condition.value)}`;
      }
      case "property": {
        const name = this.schemaName(condition.schemaId);
        if (condition.includeDefaults === false) {
          throw new SerializeError("the DSL has no includeDefaults:false spelling");
        }
        if (condition.op === "exists") return `prop:${name}`;
        if (condition.op === "between" || condition.op === "within") {
          throw new SerializeError(`the DSL has no property '${condition.op}' spelling`);
        }
        const op =
          condition.op === "eq"
            ? ":="
            : condition.op === "neq"
              ? "!="
              : condition.op === "contains"
                ? ":"
                : condition.op === "gt"
                  ? ":>"
                  : condition.op === "gte"
                    ? ":>="
                    : condition.op === "lt"
                      ? ":<"
                      : ":<=";
        if (condition.value === undefined) {
          throw new SerializeError(`property ${condition.op} requires a value`);
        }
        return `prop:${name}${op}${numberOrString(condition.value, `property ${condition.op} value`)}`;
      }
      case "date":
        throw new SerializeError("the DSL has no date-condition spelling");
      case "nodeField": {
        if (condition.field === "isClass" || condition.field === "isEmbedded") {
          if (condition.op !== "eq" || (condition.value !== "true" && condition.value !== "false")) {
            throw new SerializeError(
              `nodeField ${condition.field} serializes only as ${condition.field}:true|false`,
            );
          }
          return `${condition.field}:${condition.value}`;
        }
        if (condition.op === "exists") return `${condition.field}:`;
        if (condition.value === undefined) {
          throw new SerializeError(`${condition.field} ${condition.op} requires a value`);
        }
        const op = condition.op === "eq" ? ":=" : "!=";
        return `${condition.field}${op}${quoteValue(condition.value)}`;
      }
    }
  }

  private className(id: string): string {
    const name = this.resolvers.resolveClassName?.(id);
    if (name === undefined) {
      throw new SerializeError(`no class name resolvable for ${id} — the DSL spells classes by name`);
    }
    return quoteValue(name);
  }

  private nodeName(id: string): string {
    const name = this.resolvers.resolveNodeName?.(id);
    if (name === undefined) {
      throw new SerializeError(`no node name resolvable for ${id} — the DSL spells linked: by name`);
    }
    return quoteValue(name);
  }

  private schemaName(id: string): string {
    const name = this.resolvers.resolvePropertySchemaName?.(id);
    if (name === undefined) {
      throw new SerializeError(`no property schema name resolvable for ${id} — the DSL spells prop: by name`);
    }
    return quoteValue(name);
  }
}
