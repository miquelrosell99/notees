/**
 * chipQuery — the chip ↔ QueryAST lowering (the filters/queries proposal's
 * chip-unification slice). QueryAST is the ONLY executable query
 * representation; the `/`-mode filter chips (filterModel.ts) are a
 * presentation model over it. This module is the single, total, lossless
 * lowering for the DECLARED chip subset:
 *
 *   chip            AST shape
 *   --------------  ------------------------------------------------------------
 *   daily           member class in [context.dayClassId]
 *   pages           scope { type: "pages" }
 *   classes         nodeField isClass eq "true"
 *   blocks          (isClass=false ∧ isEmbedded=true) ∨ (isClass=false ∧
 *                   parent not-exists ∧ class in context.blockRoleClassIds) —
 *                   the Block role exactly (the second disjunct is dropped
 *                   when no class effectively carries parentlessRole "block")
 *   memberOf(c…)    member class in [c…] (one condition, ANY-of; the day
 *                   class is NOT a legal memberOf target — that IS `daily`)
 *
 * Chip sets compose as AND. `commands` is a palette concern, not a graph
 * filter — it is outside the subset and fails loud.
 *
 * Losslessness contract:
 *  - chipsToQuery is TOTAL on canonical chip sets and FAILS CLOSED
 *    (ChipLoweringError) on anything else — never a silently weaker query;
 *  - queryToChips recognizes exactly the lowered shapes (modulo ids order)
 *    and returns null for EVERY other valid AST — an unsupported AST is never
 *    represented as a superficially valid but weaker chip set (the caller
 *    falls back to the read-only structured view / DSL editor);
 *  - chips → AST → chips is the identity on canonical chip sets;
 *    AST → chips → AST is the identity on canonical lowered ASTs.
 *
 * The `blocks` lowering needs the workspace's effectively-block-role class
 * set injected (ChipQueryContext): the AST has no parentlessRole predicate
 * (adding one is an AST change — the proposal's stop line), so the role test
 * expands to explicit class membership. A context that cannot enumerate the
 * class universe must not lower `blocks` — pass the set, always computable
 * from the class registry.
 */

import type { Condition, Group, QueryAst } from "@notees/query";

import type { SearchFilter } from "./filterModel.js";

/** The workspace facts the lowering needs (injected — never fetched here). */
export interface ChipQueryContext {
  /** The day system class id — the `daily` chip's membership target. */
  dayClassId: string;
  /**
   * Every class that EFFECTIVELY carries parentlessRole "block" (its own flag
   * or an extends-ancestor's — the one-way demote). Empty when the workspace
   * has none; the blocks lowering then needs no role disjunct.
   */
  blockRoleClassIds: string[];
}

/** A chip set that cannot lower without changing its meaning. */
export class ChipLoweringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChipLoweringError";
  }
}

const isClassCondition = (value: string): Condition => ({
  type: "nodeField",
  field: "isClass",
  op: "eq",
  value,
});

const isEmbeddedCondition = (value: string): Condition => ({
  type: "nodeField",
  field: "isEmbedded",
  op: "eq",
  value,
});

const classInCondition = (ids: string[]): Condition => ({
  type: "member",
  family: "class",
  op: "in",
  target: { mode: "ids", ids },
});

const andGroup = (children: Group["children"]): Group => ({ type: "group", logic: "and", children });

/** The canonical condition order: daily, classes, blocks, memberOf. */
export function chipsToQuery(filters: SearchFilter[], context: ChipQueryContext): QueryAst {
  const seen = new Set<string>();
  let daily = false;
  let pages = false;
  let blocks = false;
  let classes = false;
  const memberOfIds: string[] = [];
  for (const filter of filters) {
    switch (filter.kind) {
      case "daily":
        daily = true;
        break;
      case "pages":
        pages = true;
        break;
      case "blocks":
        blocks = true;
        break;
      case "classes":
        classes = true;
        break;
      case "memberOf": {
        if (filter.classId === undefined || filter.classId === "") {
          throw new ChipLoweringError(
            "the bare 'With class…' family row is a browse gesture, not a filter — pick a class first",
          );
        }
        if (filter.classId === context.dayClassId) {
          throw new ChipLoweringError(
            "the day class is the 'daily' chip — memberOf(day) is not a canonical chip state",
          );
        }
        if (!seen.has(filter.classId)) {
          seen.add(filter.classId);
          memberOfIds.push(filter.classId);
        }
        break;
      }
      case "commands":
        throw new ChipLoweringError(
          "the 'commands' chip filters palette entries, not graph nodes — it has no QueryAST lowering",
        );
    }
  }

  const children: Group["children"] = [];
  if (daily) children.push(classInCondition([context.dayClassId]));
  if (classes) children.push(isClassCondition("true"));
  if (blocks) {
    const embeddedArm = andGroup([isClassCondition("false"), isEmbeddedCondition("true")]);
    if (context.blockRoleClassIds.length === 0) {
      children.push(isClassCondition("false"), isEmbeddedCondition("true"));
    } else {
      const roleArm = andGroup([
        isClassCondition("false"),
        { type: "member", family: "parent", op: "not-exists" },
        classInCondition([...context.blockRoleClassIds].sort()),
      ]);
      children.push({ type: "group", logic: "or", children: [embeddedArm, roleArm] });
    }
  }
  if (memberOfIds.length > 0) children.push(classInCondition([...memberOfIds].sort()));

  return {
    version: 2,
    scope: pages ? { type: "pages" } : { type: "entire_workspace" },
    root: andGroup(children),
  };
}

/** Structural match helpers for the recognition direction. */
function idsOf(condition: Condition, family: "class"): string[] | null {
  if (condition.type !== "member" || condition.family !== family || condition.op !== "in") return null;
  return condition.target.mode === "ids" ? condition.target.ids : null;
}

function boolFieldOf(condition: Condition, field: "isClass" | "isEmbedded"): string | null {
  if (condition.type !== "nodeField" || condition.field !== field || condition.op !== "eq") return null;
  return condition.value ?? null;
}

function isParentNotExists(condition: Condition): boolean {
  return condition.type === "member" && condition.family === "parent" && condition.op === "not-exists";
}

function sameIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((id, index) => id === sortedRight[index]);
}

/**
 * The recognition direction: the chips an AST lowers from, or null when the
 * AST is outside the chip subset. NEVER weakens: any condition, group, scope,
 * sort, or aggregation the subset does not name returns null whole — and two
 * separate class-in conditions are NOT merged into memberOf chips (AND of
 * memberships is stricter than the memberOf ANY-of; merging would widen).
 */
export function queryToChips(ast: QueryAst, context: ChipQueryContext): SearchFilter[] | null {
  if (ast.version !== 2 || ast.sort !== undefined || ast.aggregation !== undefined) return null;
  const chips: SearchFilter[] = [];
  if (ast.scope.type === "pages") chips.push({ kind: "pages" });
  else if (ast.scope.type !== "entire_workspace") return null;
  if (ast.root.type !== "group" || ast.root.logic !== "and") return null;

  const blockRoleIds = [...context.blockRoleClassIds].sort();
  let sawDaily = false;
  let sawClasses = false;
  let sawBlocks = false;
  let sawIsClassFalse = false;
  let sawIsEmbeddedTrue = false;
  let sawMemberOf = false;
  const memberOfIds: string[] = [];

  for (const child of ast.root.children) {
    if (child.type === "not") return null;
    if (child.type === "group") {
      // Only the blocks or-form is a legal group child.
      if (sawBlocks || child.logic !== "or" || child.children.length !== 2) return null;
      const [embeddedArm, roleArm] = child.children;
      if (embeddedArm?.type !== "group" || embeddedArm.logic !== "and" || embeddedArm.children.length !== 2) return null;
      if (roleArm?.type !== "group" || roleArm.logic !== "and" || roleArm.children.length !== 3) return null;
      const [eClass, eEmbedded] = embeddedArm.children;
      const [rClass, rParent, rRole] = roleArm.children;
      if (eClass?.type !== "nodeField" || eEmbedded?.type !== "nodeField") return null;
      if (rClass?.type !== "nodeField" || rParent?.type !== "member" || rRole?.type !== "member") return null;
      if (boolFieldOf(eClass, "isClass") !== "false") return null;
      if (boolFieldOf(eEmbedded, "isEmbedded") !== "true") return null;
      if (boolFieldOf(rClass, "isClass") !== "false") return null;
      if (!isParentNotExists(rParent)) return null;
      const roleIds = idsOf(rRole, "class");
      if (roleIds === null || !sameIdSet(roleIds, blockRoleIds)) return null;
      sawBlocks = true;
      continue;
    }
    const classIds = idsOf(child, "class");
    if (classIds !== null) {
      if (sameIdSet(classIds, [context.dayClassId])) {
        if (sawDaily) return null;
        sawDaily = true;
        chips.push({ kind: "daily" });
        continue;
      }
      // A memberOf pick never targets the day class (that IS daily), and a
      // second bare class-in is never merged (the AND would widen to ANY-of).
      if (classIds.includes(context.dayClassId) || sawMemberOf) return null;
      sawMemberOf = true;
      memberOfIds.push(...classIds);
      continue;
    }
    const isClassValue = boolFieldOf(child, "isClass");
    if (isClassValue !== null) {
      if (isClassValue === "true") {
        if (sawClasses) return null;
        sawClasses = true;
        chips.push({ kind: "classes" });
        continue;
      }
      if (isClassValue === "false" && !sawIsClassFalse) {
        sawIsClassFalse = true;
        continue;
      }
      return null;
    }
    const isEmbeddedValue = boolFieldOf(child, "isEmbedded");
    if (isEmbeddedValue !== null) {
      if (isEmbeddedValue === "true" && !sawIsEmbeddedTrue) {
        sawIsEmbeddedTrue = true;
        continue;
      }
      return null;
    }
    return null;
  }

  // The simplified blocks pair (only legal when the workspace has no
  // block-role classes) needs BOTH halves; either half alone is not a chip.
  if (sawIsClassFalse || sawIsEmbeddedTrue) {
    if (!sawIsClassFalse || !sawIsEmbeddedTrue || blockRoleIds.length > 0) return null;
    sawBlocks = true;
  }
  if (sawBlocks) chips.push({ kind: "blocks" });
  memberOfIds.sort();
  for (const id of memberOfIds) chips.push({ kind: "memberOf", classId: id });
  return chips;
}
