/**
 * The independent in-memory QueryAST evaluator — the differential oracle.
 *
 * This module is a SECOND, deliberately independent implementation of the
 * QueryAST v2 semantics over the plain fixture graph (graph.ts). It exists to
 * catch a misreading baked into the SQL compiler: it MUST NOT call the query
 * compiler, the store's read helpers, the effective-values SQL, or any shared
 * predicate helper under test. Everything here is re-derived from the
 * normative spec (packages/protocol/SCHEMA.md and the semantics the compiler
 * documents in its own comments), including:
 *
 *  - three-valued (Kleene) logic for the nullable predicates — a NULL title
 *    or an unset wire field makes eq/neq/contains UNKNOWN, and NOT UNKNOWN
 *    stays UNKNOWN (the row is excluded either way);
 *  - empty groups are DROPPED from their parent (an empty AND/OR group is no
 *    constraint at all); a NOT around an empty group is the constant false;
 *  - PG5 OR-Set visibility for authored property values (slot tombstones win
 *    ties, element tombstones need a strictly newer HLC — add-wins);
 *  - effective values = visible authored rows ∪ the schema-level derived
 *    default when an ACTIVE binding exists anywhere in the node's extends
 *    closure (SCHEMA.md's extends-aware diamond rule) and no visible
 *    authored row shadows idx 0 — assigned/bound EMPTY rows are panel-only
 *    and invisible to queries (SCHEMA.md "Class properties");
 *  - the search plaintext: content excerpt (mentions resolve to the target's
 *    CURRENT title) + text-ish property values, diacritic-folded (NFD strip),
 *    with the query-side LIKE/MATCH terms NOT folded — the index folds, the
 *    needle does not;
 *  - SQLite typed comparison: JSON numbers compare numerically, text
 *    lexicographically, and a number never equals/orders against text except
 *    by SQLite's type rank (numbers sort before text);
 *  - the ISO-date arms over deterministic date-node refs (the frozen id
 *    layout: chars 22..23 the precision marker, chars 25.. the payload);
 *  - placeholder resolution ({today}/{this_week}/{this_month}/{this_year})
 *    against the injected clock, local-day boundaries expressed in UTC.
 *
 * Where the SQL compiler is KNOWN to diverge from the normative reading, the
 * corpus case says so (`knownDivergence` in corpus.ts) — this evaluator
 * always implements the normative reading. The register is empty today: the
 * two confirmed gaps it carried (extends-inherited binding defaults and the
 * R4 scope gate in the derived arm) were fixed in the compiler 2026-12-02.
 */

import type {
  Child,
  Condition,
  DatePeriod,
  Group,
  MemberCondition,
  MemberFamily,
  QueryAst,
  Scope,
  SortSpec,
  TargetRef,
} from "../../src/index.js";
import type { EvalGraph, EvalNode, TokenSpec } from "./graph.js";

export interface EvalOptions {
  /** The placeholder clock (defaults to the current instant). */
  now?: Date | undefined;
  /** The hosting page for the `self` target mode. */
  selfNodeId?: string | undefined;
}

/** Kleene three-valued logic: null = UNKNOWN (SQL NULL predicate result). */
type TV = boolean | null;

function andTV(left: TV, right: TV): TV {
  if (left === false || right === false) return false;
  if (left === null || right === null) return null;
  return true;
}

function orTV(left: TV, right: TV): TV {
  if (left === true || right === true) return true;
  if (left === null || right === null) return null;
  return false;
}

function notTV(value: TV): TV {
  return value === null ? null : !value;
}

export function evaluateQuery(
  graph: EvalGraph,
  ast: QueryAst,
  options: EvalOptions = {},
): string[] {
  if (ast.aggregation !== undefined) {
    throw new Error("evaluator: aggregation ASTs are outside the id-set differential");
  }
  const evaluator = new Evaluator(graph, options);
  const matched = [...graph.nodes.values()].filter(
    (node) => node.active && evaluator.inScope(node, ast.scope),
  );
  const survivors = matched.filter((node) => {
    const tv = evaluator.groupTV(ast.root, node);
    return tv === true;
  });
  return sortNodes(survivors, ast.sort).map((node) => node.id);
}

class Evaluator {
  /** source id → target ids (mention edges; rows survive a soft delete). */
  private readonly edges: Map<string, string[]>;
  private readonly visibleCache = new Map<string, { value: unknown; idx: number }[]>();

  constructor(
    private readonly graph: EvalGraph,
    private readonly options: EvalOptions,
  ) {
    this.edges = new Map();
    for (const node of graph.nodes.values()) {
      const targets: string[] = [];
      const walk = (tokens: readonly TokenSpec[]): void => {
        for (const token of tokens) {
          if (token.type === "mention") targets.push(token.targetNodeId);
        }
      };
      walk(node.content);
      // The edge index carries tag edges too (node → its tags) — the links
      // family's probes read the whole edge table, tag edges included.
      targets.push(...node.tagIds);
      if (targets.length > 0) this.edges.set(node.id, targets);
    }
  }

  // --- graph primitives --------------------------------------------------------

  private node(id: string): EvalNode | undefined {
    return this.graph.nodes.get(id);
  }

  private childrenOf(id: string): EvalNode[] {
    const out: EvalNode[] = [];
    for (const node of this.graph.nodes.values()) {
      if (node.parentId === id) out.push(node);
    }
    return out;
  }

  /** Self + strict ancestors, nearest first (the SQL ancestor CTEs cap at 64). */
  private selfAndAncestors(id: string): EvalNode[] {
    const out: EvalNode[] = [];
    let current = this.node(id);
    let depth = 0;
    while (current !== undefined && depth < 64) {
      out.push(current);
      current = current.parentId === null ? undefined : this.node(current.parentId);
      depth += 1;
    }
    return out;
  }

  /** Strict ancestors only. */
  private ancestorsOf(id: string): EvalNode[] {
    return this.selfAndAncestors(id).slice(1);
  }

  /** The subtree walk (any depth below, self excluded); liveness-agnostic. */
  private descendantsOf(id: string): EvalNode[] {
    const out: EvalNode[] = [];
    const queue = [...this.childrenOf(id)];
    while (queue.length > 0) {
      const node = queue.shift()!;
      out.push(node);
      queue.push(...this.childrenOf(node.id));
    }
    return out;
  }

  /** The extends closure of one class: itself + every ancestor (the self-row-inclusive class_hierarchy). */
  private classClosure(classId: string): Set<string> {
    const out = new Set<string>([classId]);
    const queue = [...(this.graph.extendsEdges.get(classId) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (out.has(next)) continue;
      out.add(next);
      queue.push(...(this.graph.extendsEdges.get(next) ?? []));
    }
    return out;
  }

  /** The class effectively carries parentlessRole "block" (own flag OR an extends-ancestor's). */
  private effectivelyBlockRole(classId: string): boolean {
    for (const ancestor of this.classClosure(classId)) {
      if (this.node(ancestor)?.parentlessRole === "block") return true;
    }
    return false;
  }

  private hasParentlessBlockClass(node: EvalNode): boolean {
    return node.classIds.some((classId) => this.effectivelyBlockRole(classId));
  }

  /** The Revision-12 document-chrome predicate (the "pages" scope arm). */
  private rendersWithDocumentChrome(node: EvalNode): boolean {
    if (node.isClass) return false;
    if (node.parentId === null) return !this.hasParentlessBlockClass(node);
    return !node.isEmbedded;
  }

  /**
   * The containing page: the nearest self-or-ancestor rendering with document
   * chrome (a class always qualifies; a parentless or standalone node does
   * unless its classes demote it to Block role). NULL when none — a
   * block-role standalone node has no containing page.
   */
  private containingPageId(node: EvalNode): string | null {
    for (const candidate of this.selfAndAncestors(node.id)) {
      const pageLike =
        candidate.isClass || candidate.parentId === null || !candidate.isEmbedded;
      if (!pageLike) continue;
      if (candidate.parentId === null && this.hasParentlessBlockClass(candidate)) continue;
      return candidate.id;
    }
    return null;
  }

  /** The workspace-root ancestor (a parentless row is its own root). */
  private rootId(node: EvalNode): string {
    let current = node;
    const seen = new Set<string>();
    while (current.parentId !== null && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = this.node(current.parentId);
      if (parent === undefined) break;
      current = parent;
    }
    return current.id;
  }

  // --- scope -------------------------------------------------------------------

  inScope(node: EvalNode, scope: Scope): boolean {
    switch (scope.type) {
      case "entire_workspace":
        return true;
      case "pages":
        return this.rendersWithDocumentChrome(node);
      case "subtree":
        return node.id === scope.pageId || this.descendantsOf(scope.pageId).some((d) => d.id === node.id);
      case "linkedTo":
        return this.backlinksWithRollup(new Set([scope.nodeId])).has(node.id);
    }
  }

  /**
   * backlinksWithRollup over an anchor set: direct edges to any anchor,
   * UNION sources strictly inside an anchor's subtree linking OUTSIDE the
   * whole anchors∪subtrees union.
   */
  private backlinksWithRollup(anchors: Set<string>): Set<string> {
    const sub = new Set<string>(anchors);
    for (const anchor of anchors) {
      for (const descendant of this.descendantsOf(anchor)) sub.add(descendant.id);
    }
    const hits = new Set<string>();
    for (const [source, targets] of this.edges) {
      for (const target of targets) {
        if (anchors.has(target)) hits.add(source);
        else if (sub.has(source) && !sub.has(target)) {
          // Containment roll-up: the source sits strictly inside the union
          // (distance > 0 — the anchor rows themselves are covered by the
          // direct arm) and links out of it.
          if (!anchors.has(source)) hits.add(source);
        }
      }
    }
    return hits;
  }

  // --- groups / conditions -------------------------------------------------------

  /**
   * The group's truth value for one node, or null-as-"no constraint" when no
   * clause survives (empty groups are DROPPED by the compiler, so an empty
   * nested group never contributes a vacuous true to an OR). The outer null
   * is distinct from the UNKNOWN TV null: use groupConstraint for parents.
   */
  private groupClauses(group: Group, node: EvalNode): TV[] {
    const clauses: TV[] = [];
    for (const child of group.children) {
      if (child.type === "group") {
        const nested = this.groupClauses(child, node);
        if (nested.length === 0) continue; // dropped, not vacuously true
        clauses.push(this.combine(child.logic, nested));
      } else if (child.type === "not") {
        clauses.push(this.notTV(child, node));
      } else {
        clauses.push(this.conditionTV(child, node));
      }
    }
    return clauses;
  }

  private combine(logic: "and" | "or", clauses: TV[]): TV {
    return clauses.reduce((acc, clause) => (logic === "or" ? orTV(acc, clause) : andTV(acc, clause)));
  }

  /** The root-group read: no surviving clauses = no constraint (matches). */
  groupTV(group: Group, node: EvalNode): TV {
    const clauses = this.groupClauses(group, node);
    if (clauses.length === 0) return true;
    return this.combine(group.logic, clauses);
  }

  private notTV(node: { child: Condition | Group }, row: EvalNode): TV {
    if (node.child.type === "group") {
      const clauses = this.groupClauses(node.child, row);
      // NOT around an empty group is the constant false (NOT (1=1)).
      if (clauses.length === 0) return false;
      return notTV(this.combine(node.child.logic, clauses));
    }
    return notTV(this.conditionTV(node.child, row));
  }

  private conditionTV(condition: Condition, node: EvalNode): TV {
    switch (condition.type) {
      case "member":
        return this.memberTV(condition, node);
      case "content":
        return this.contentTV(condition, node);
      case "name":
        return this.nameTV(condition, node);
      case "property":
        return this.propertyTV(condition, node);
      case "date":
        return this.dateTV(condition, node);
      case "nodeField":
        return this.nodeFieldTV(condition, node);
    }
  }

  // --- member family ---------------------------------------------------------------

  private selfId(): string {
    if (this.options.selfNodeId === undefined || this.options.selfNodeId === "") {
      throw new Error(
        "evaluator: a self-target member condition requires EvalOptions.selfNodeId (the query's hosting page)",
      );
    }
    return this.options.selfNodeId;
  }

  /**
   * Structural emptiness: a group with no surviving clauses (nested empty
   * groups drop out recursively; conditions and not-wraps always survive).
   */
  private static hasSurvivingClauses(group: Group): boolean {
    return group.children.some((child) =>
      child.type === "group" ? Evaluator.hasSurvivingClauses(child) : true,
    );
  }

  /**
   * Evaluate a nested query target to its matching ACTIVE node ids, or null
   * for the empty nested group (no surviving clauses) — the per-family
   * degrade differs, so callers decide.
   */
  private queryTargetIds(root: Group): Set<string> | null {
    if (!Evaluator.hasSurvivingClauses(root)) return null;
    const out = new Set<string>();
    for (const node of this.graph.nodes.values()) {
      if (!node.active) continue;
      if (this.groupTV(root, node) === true) out.add(node.id);
    }
    return out;
  }

  private memberTV(condition: MemberCondition, node: EvalNode): TV {
    switch (condition.op) {
      case "in":
      case "not-in": {
        const tv = this.memberInTV(condition.family, condition.target, node);
        return condition.op === "not-in" ? notTV(tv) : tv;
      }
      case "exists":
      case "not-exists": {
        const tv = this.memberExistsTV(condition.family, node);
        return condition.op === "not-exists" ? notTV(tv) : tv;
      }
      case "exact": {
        const picked = condition.target.ids[0];
        return node.classIds.length === 1 && node.classIds[0] === picked;
      }
    }
  }

  private memberInTV(family: MemberFamily, target: TargetRef, node: EvalNode): TV {
    if (target.mode === "query") {
      const ids = this.queryTargetIds(target.root);
      if (ids === null) {
        // The empty nested group: class/tags/links/childPath/referencePath
        // degrade to the never-matching empty set; parent/child/page/
        // parentPath/root drop the inner constraint (the bare existence arm).
        switch (family) {
          case "parent":
            return node.parentId !== null && this.node(node.parentId)?.active === true;
          case "child":
            return this.childrenOf(node.id).some((child) => child.active);
          case "page": {
            const page = this.containingPageId(node);
            return page !== null && this.node(page)?.active === true;
          }
          case "parentPath":
            return this.ancestorsOf(node.id).some((a) => a.active);
          case "root":
            return this.node(this.rootId(node))?.active === true;
          default:
            return false;
        }
      }
      return this.memberInSet(family, ids, node);
    }
    const ids = target.mode === "ids" ? new Set<string>(target.ids) : new Set<string>([this.selfId()]);
    return this.memberInSet(family, ids, node);
  }

  private memberInSet(family: MemberFamily, targets: Set<string>, node: EvalNode): TV {
    switch (family) {
      case "class":
        // Closure-aware membership: some class of the node has a target as
        // itself or an extends-ancestor.
        return node.classIds.some((classId) => {
          for (const ancestor of this.classClosure(classId)) {
            if (targets.has(ancestor)) return true;
          }
          return false;
        });
      case "tags":
        return node.tagIds.some((tagId) => targets.has(tagId));
      case "links":
        return this.backlinksWithRollup(targets).has(node.id);
      case "referencePath": {
        // Some target is a strict ancestor of the row, or some target is
        // linked from the row or one of its ancestors.
        const chain = this.selfAndAncestors(node.id);
        for (const target of targets) {
          if (chain.some((ancestor) => ancestor.id === target && ancestor.id !== node.id)) {
            return true;
          }
          for (const ancestor of chain) {
            if ((this.edges.get(ancestor.id) ?? []).includes(target)) return true;
          }
        }
        return false;
      }
      case "parent":
        // The COALESCE keeps the parentless NULL two-valued: it matches neither.
        return node.parentId !== null && targets.has(node.parentId);
      case "child":
        return this.childrenOf(node.id).some((child) => child.active && targets.has(child.id));
      case "childPath": {
        // Strict subtree membership of any target (targets excluded).
        if (targets.has(node.id)) return false;
        for (const target of targets) {
          if (this.descendantsOf(target).some((d) => d.id === node.id)) return true;
        }
        return false;
      }
      case "page": {
        const page = this.containingPageId(node);
        // Two-valued: no containing page matches nothing (and its negation).
        return page !== null && targets.has(page);
      }
      case "parentPath":
        return this.ancestorsOf(node.id).some((ancestor) => targets.has(ancestor.id));
      case "root":
        return targets.has(this.rootId(node));
    }
  }

  private memberExistsTV(family: MemberFamily, node: EvalNode): TV {
    switch (family) {
      case "class":
        return node.classIds.length > 0;
      case "tags":
        return node.tagIds.length > 0;
      case "links":
        for (const targets of this.edges.values()) {
          if (targets.includes(node.id)) return true;
        }
        return false;
      case "parent":
      case "parentPath":
        return node.parentId !== null;
      case "child":
        return this.childrenOf(node.id).some((child) => child.active);
      case "childPath":
        // Any descendant at any depth (the subtree walk is liveness-agnostic).
        return this.descendantsOf(node.id).length > 0;
      case "page": {
        // UNKNOWN when the row has no containing page (the scalar subquery is
        // NULL and `NULL != n.id` is UNKNOWN) — excluded either way.
        const page = this.containingPageId(node);
        return page === null ? null : page !== node.id;
      }
      case "referencePath":
      case "root":
        throw new Error(
          `evaluator: the '${family}' family has no emptiness (exists) semantics`,
        );
    }
  }

  // --- content / name ----------------------------------------------------------------

  /** The title: the raw ' '-join of the text runs (NULL when no text run). */
  private titleOf(node: EvalNode): string | null {
    const runs = node.content.filter((token) => token.type === "text");
    if (runs.length === 0) return null;
    return runs.map((token) => (token.type === "text" ? token.text : "")).join(" ");
  }

  /** A mention's rendered label: its customLabel, else the target's CURRENT title. */
  private mentionLabel(token: { targetNodeId: string; customLabel?: string }): string | null {
    if (token.customLabel !== undefined) return token.customLabel;
    const target = this.node(token.targetNodeId);
    if (target === undefined) return null;
    const title = this.titleOf(target);
    return title === null || title === "" ? null : title;
  }

  /** The content excerpt (text runs, mention labels, nested quote/heading children). */
  private contentPlaintext(node: EvalNode): string {
    const parts: string[] = [];
    const walk = (tokens: readonly TokenSpec[]): void => {
      for (const token of tokens) {
        if (token.type === "text") parts.push(token.text);
        else if (token.type === "mention") {
          const label = this.mentionLabel(token);
          if (label !== null && label !== "") parts.push(label);
        }
      }
    };
    walk(node.content);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  /** Text-ish visible property values (text/email/number/select labels). */
  private propertyValuesPlaintext(node: EvalNode): string {
    const parts: string[] = [];
    const schemaIds = new Set(this.graph.valueEvents.map((event) => event.schemaId));
    for (const schemaId of schemaIds) {
      const schema = this.graph.schemas.get(schemaId);
      if (schema === undefined) continue;
      if (!["text", "email", "select", "multi_select", "number"].includes(schema.type)) continue;
      for (const row of this.visibleValues(node.id, schemaId)) {
        const value = row.value;
        if (schema.type === "number") {
          if (typeof value === "number" && Number.isFinite(value)) parts.push(String(value));
        } else if (schema.type === "select" || schema.type === "multi_select") {
          const ids = Array.isArray(value) ? value : [value];
          for (const id of ids) {
            if (typeof id !== "string") continue;
            const option = schema.options?.find((entry) => entry.id === id);
            parts.push(option !== undefined && option.label !== "" ? option.label : id);
          }
        } else if (typeof value === "string" && value.length > 0) {
          parts.push(value);
        }
      }
    }
    return parts.join(" ");
  }

  private static fold(text: string): string {
    return text.normalize("NFD").replace(/\p{M}/gu, "");
  }

  /** The indexed search plaintext: content excerpt + property values, folded. */
  private searchPlaintext(node: EvalNode): string {
    const combined = [this.contentPlaintext(node), this.propertyValuesPlaintext(node)]
      .filter((part) => part.length > 0)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return Evaluator.fold(combined);
  }

  private contentTV(
    condition: { op: string; value?: string | undefined },
    node: EvalNode,
  ): TV {
    const plaintext = this.searchPlaintext(node);
    // No search_index row exists for an empty plaintext — every content
    // predicate (exists included) probes the row and reads false.
    if (plaintext.length === 0) return false;
    switch (condition.op) {
      case "exists":
        return true;
      case "eq":
        return plaintext === condition.value;
      case "neq":
        return plaintext !== condition.value;
      case "contains":
        return likeMatch(plaintext, condition.value ?? "", "contains");
      case "starts":
        return likeMatch(plaintext, condition.value ?? "", "prefix");
      case "ends":
        return likeMatch(plaintext, condition.value ?? "", "suffix");
      case "fts":
        return this.ftsMatch(plaintext, condition.value ?? "");
      default:
        throw new Error(`evaluator: unknown content op ${condition.op}`);
    }
  }

  /**
   * The prefix-AND FTS match over the folded plaintext: unicode61-style
   * tokens (maximal letter/digit runs, case-folded), every bare query term a
   * token PREFIX, every quoted segment an exact consecutive-token phrase.
   */
  private ftsMatch(plaintext: string, value: string): TV {
    const tokens = asciiLower(plaintext)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length > 0);
    const clauses: { kind: "prefix" | "phrase"; terms: string[] }[] = [];
    const pattern = /"([^"]*)"/g;
    let last = 0;
    let match: RegExpExecArray | null;
    const bare: string[] = [];
    while ((match = pattern.exec(value)) !== null) {
      bare.push(value.slice(last, match.index));
      last = match.index + match[0].length;
      const terms = splitTerms(match[1]!);
      if (terms.length > 0) clauses.push({ kind: "phrase", terms });
    }
    bare.push(value.slice(last));
    for (const term of splitTerms(bare.join(" "))) clauses.push({ kind: "prefix", terms: [term] });
    if (clauses.length === 0) {
      throw new Error(
        `evaluator: content fts value produced no search terms ${JSON.stringify(value)}`,
      );
    }
    return clauses.every((clause) => {
      if (clause.kind === "prefix") {
        return tokens.some((token) => token.startsWith(clause.terms[0]!));
      }
      outer: for (let start = 0; start + clause.terms.length <= tokens.length; start += 1) {
        for (let offset = 0; offset < clause.terms.length; offset += 1) {
          if (tokens[start + offset] !== clause.terms[offset]) continue outer;
        }
        return true;
      }
      return false;
    });
  }

  private nameTV(
    condition: { op: string; value?: string | undefined },
    node: EvalNode,
  ): TV {
    const title = this.titleOf(node);
    switch (condition.op) {
      case "exists":
        return title !== null && title.length > 0;
      case "eq":
        return title === null ? null : title === condition.value;
      case "neq":
        return title === null ? null : title !== condition.value;
      case "contains":
        return title === null ? null : likeMatch(title, condition.value ?? "", "contains");
      default:
        throw new Error(`evaluator: unknown name op ${condition.op}`);
    }
  }

  // --- property values -----------------------------------------------------------------

  /**
   * The PG5 visible set for one (node, schema): live element rows minus
   * slot-tombstone suppression (the tombstone's full (hlc, actor) tuple >=
   * the row's — ties kill) and element-tombstone suppression (strictly newer
   * (hlc) only — add-wins ties). Positional (elementId-less) sets ride the
   * synthetic `pos:<idx>` element key, the deterministic positional element.
   */
  private visibleValues(nodeId: string, schemaId: string): { value: unknown; idx: number }[] {
    const cacheKey = `${nodeId}${schemaId}`;
    const cached = this.visibleCache.get(cacheKey);
    if (cached !== undefined) return cached;

    interface Row {
      elementId: string;
      value: unknown;
      idx: number;
      physical: number;
      logical: number;
      actor: string;
    }
    const rows = new Map<string, Row>();
    const slotTombstones: { idx: number; physical: number; logical: number; actor: string }[] = [];
    const elementTombstones = new Map<string, { physical: number; logical: number }>();

    const events = this.graph.valueEvents
      .filter((event) => event.nodeId === nodeId && event.schemaId === schemaId)
      .sort((a, b) => a.physical - b.physical || a.logical - b.logical);

    for (const event of events) {
      if (event.op === "set") {
        const elementId = event.elementId ?? `pos:${event.idx}`;
        const existing = rows.get(elementId);
        // Row LWW by the full (hlc, actor) tuple.
        if (
          existing !== undefined &&
          compareHlc(
            { physical: event.physical, logical: event.logical, actor: event.actor },
            existing,
          ) <= 0
        ) {
          continue;
        }
        rows.set(elementId, {
          elementId,
          value: event.value,
          idx: event.idx,
          physical: event.physical,
          logical: event.logical,
          actor: event.actor,
        });
      } else if (event.op === "unset") {
        if (event.elementId !== undefined) {
          const current = elementTombstones.get(event.elementId);
          if (
            current === undefined ||
            event.physical > current.physical ||
            (event.physical === current.physical && event.logical > current.logical)
          ) {
            elementTombstones.set(event.elementId, {
              physical: event.physical,
              logical: event.logical,
            });
          }
        } else {
          slotTombstones.push({
            idx: event.idx,
            physical: event.physical,
            logical: event.logical,
            actor: event.actor,
          });
        }
      } else {
        // property.empty: BOTH tombstone families at the empty's (hlc, actor)
        // for every live row, and the live row dies when strictly older.
        for (const row of rows.values()) {
          const current = elementTombstones.get(row.elementId);
          if (
            current === undefined ||
            event.physical > current.physical ||
            (event.physical === current.physical && event.logical > current.logical)
          ) {
            elementTombstones.set(row.elementId, {
              physical: event.physical,
              logical: event.logical,
            });
          }
          slotTombstones.push({
            idx: row.idx,
            physical: event.physical,
            logical: event.logical,
            actor: event.actor,
          });
        }
        for (const [elementId, row] of rows) {
          if (
            compareHlc(
              { physical: event.physical, logical: event.logical, actor: event.actor },
              row,
            ) > 0
          ) {
            rows.delete(elementId);
          }
        }
      }
    }

    const visible: { value: unknown; idx: number }[] = [];
    for (const row of rows.values()) {
      const slotKilled = slotTombstones.some(
        (tombstone) =>
          tombstone.idx === row.idx &&
          compareHlc(tombstone, row) >= 0,
      );
      if (slotKilled) continue;
      const elementTombstone = elementTombstones.get(row.elementId);
      if (
        elementTombstone !== undefined &&
        (elementTombstone.physical > row.physical ||
          (elementTombstone.physical === row.physical && elementTombstone.logical > row.logical))
      ) {
        continue;
      }
      visible.push({ value: row.value, idx: row.idx });
    }
    this.visibleCache.set(cacheKey, visible);
    return visible;
  }

  /**
   * The schema-level derived default for a node (the NORMATIVE extends-aware
   * reading): an ACTIVE binding anywhere in the node's class closure brings
   * the schema's default in, unless a visible authored row shadows idx 0.
   * Select-typed defaults must still be among the schema's options.
   */
  private derivedDefault(node: EvalNode, schemaId: string): { value: unknown } | null {
    const schema = this.graph.schemas.get(schemaId);
    if (schema === undefined || schema.defaultValue === null || schema.defaultValue === undefined) {
      return null;
    }
    // R4: derived defaults never materialize for out-of-scope nodes.
    if (schema.scopeClassIds !== null) {
      const eligible = node.classIds.some((classId) => {
        for (const ancestor of this.classClosure(classId)) {
          if (schema.scopeClassIds!.includes(ancestor)) return true;
        }
        return false;
      });
      if (!eligible) return null;
    }
    const bound = node.classIds.some((classId) =>
      this.graph.bindings.some(
        (binding) =>
          binding.schemaId === schemaId && binding.active && this.classClosure(classId).has(binding.classId),
      ),
    );
    if (!bound) return null;
    if (
      (schema.type === "select" || schema.type === "multi_select") &&
      !(schema.options ?? []).some((option) => option.id === schema.defaultValue)
    ) {
      return null;
    }
    return { value: schema.defaultValue };
  }

  /** The effective rows a property condition tests: visible authored ∪ derived default. */
  private effectiveValues(
    node: EvalNode,
    schemaId: string,
    includeDefaults: boolean,
  ): { value: unknown; idx: number }[] {
    const rows = this.visibleValues(node.id, schemaId);
    if (!includeDefaults) return rows;
    if (rows.some((row) => row.idx === 0)) return rows;
    const derived = this.derivedDefault(node, schemaId);
    return derived === null ? rows : [...rows, { value: derived.value, idx: 0 }];
  }

  private propertyTV(
    condition: {
      schemaId: string;
      op: string;
      value?: unknown;
      from?: unknown;
      to?: unknown;
      period?: DatePeriod | undefined;
      includeDefaults?: boolean | undefined;
    },
    node: EvalNode,
  ): TV {
    if (condition.op === "between") {
      if (condition.from === undefined || condition.to === undefined) {
        throw new Error("evaluator: property op 'between' requires both bounds");
      }
      return this.effectiveValues(node, condition.schemaId, true).some((row) =>
        betweenMatch(row.value, condition.from, condition.to),
      );
    }
    if (condition.op === "within") {
      if (condition.period === undefined) {
        throw new Error("evaluator: property op 'within' requires a period");
      }
      const bounds = periodBoundsIso(condition.period, this.options);
      return this.effectiveValues(node, condition.schemaId, true).some((row) =>
        withinMatch(row.value, bounds.from, bounds.to),
      );
    }
    const rows = this.effectiveValues(node, condition.schemaId, condition.includeDefaults ?? true);
    switch (condition.op) {
      case "exists":
        return rows.length > 0;
      case "eq": {
        const bound = resolveValuePlaceholderLocal(condition.value, this.options);
        requireValue(bound, "eq");
        return rows.some((row) => eqMatch(row.value, bound));
      }
      case "neq": {
        const bound = resolveValuePlaceholderLocal(condition.value, this.options);
        requireValue(bound, "neq");
        const iso = isoDateOrNull(bound);
        return rows.some((row) => {
          const scalarEq = sqliteEq(extractScalar(row.value), bound);
          if (iso !== null) {
            const ref = dateRefMatch(row.value, "=", iso);
            const either = scalarEq === null ? (ref ? true : null) : scalarEq || ref;
            // NOT(either) must hold — NULL excludes the row.
            return either === false;
          }
          // SQL `extract != bound`: a NULL extraction excludes the row.
          return scalarEq === false;
        });
      }
      case "contains": {
        requireValue(condition.value, "contains");
        const bound = condition.value;
        const iso = isoDateOrNull(bound);
        return rows.some((row) => {
          const scalar = likeMatch(castText(extractScalar(row.value)), String(bound), "contains");
          return iso !== null ? scalar || dateRefMatch(row.value, "=", iso) : scalar;
        });
      }
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const bound = resolveValuePlaceholderLocal(condition.value, this.options);
        requireValue(bound, condition.op);
        const iso = isoDateOrNull(bound);
        return rows.some((row) => relationalMatch(row.value, condition.op as "gt" | "gte" | "lt" | "lte", bound, iso));
      }
      default:
        throw new Error(`evaluator: unknown property op ${condition.op}`);
    }
  }

  // --- date -------------------------------------------------------------------------

  private dateTV(
    condition: {
      field: "created" | "updated";
      op: string;
      timestamp?: string | undefined;
      from?: string | undefined;
      to?: string | undefined;
      period?: DatePeriod | undefined;
    },
    node: EvalNode,
  ): TV {
    const column = condition.field === "created" ? node.createdAt : node.updatedAt;
    if (column === null) return null; // a missing stamp compares UNKNOWN
    switch (condition.op) {
      case "eq":
      case "neq": {
        if (condition.timestamp === undefined) {
          throw new Error(`evaluator: date op '${condition.op}' requires a timestamp`);
        }
        const day = dayBounds(condition.timestamp, this.options);
        const match = column >= day.from && column <= day.to;
        return condition.op === "eq" ? match : !match;
      }
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        if (condition.timestamp === undefined) {
          throw new Error(`evaluator: date op '${condition.op}' requires a timestamp`);
        }
        const direction = condition.op === "gt" || condition.op === "gte" ? "after" : "before";
        const bound = timestampPlaceholder(condition.timestamp, direction, this.options);
        switch (condition.op) {
          case "gt":
            return column > bound;
          case "gte":
            return column >= bound;
          case "lt":
            return column < bound;
          default:
            return column <= bound;
        }
      }
      case "after": {
        if (condition.timestamp === undefined) {
          throw new Error("evaluator: date op 'after' requires a timestamp");
        }
        return column >= timestampPlaceholder(condition.timestamp, "after", this.options);
      }
      case "before": {
        if (condition.timestamp === undefined) {
          throw new Error("evaluator: date op 'before' requires a timestamp");
        }
        return column <= timestampPlaceholder(condition.timestamp, "before", this.options);
      }
      case "between": {
        if (condition.from === undefined || condition.to === undefined) {
          throw new Error("evaluator: date op 'between' requires both bounds");
        }
        return (
          column >= timestampPlaceholder(condition.from, "after", this.options) &&
          column <= timestampPlaceholder(condition.to, "before", this.options)
        );
      }
      case "within": {
        if (condition.period === undefined) {
          throw new Error("evaluator: date op 'within' requires a period");
        }
        const bounds = periodBoundsUtc(condition.period, this.options);
        return column >= bounds.from && column <= bounds.to;
      }
      default:
        throw new Error(`evaluator: unknown date op ${condition.op}`);
    }
  }

  // --- nodeField ----------------------------------------------------------------------

  private nodeFieldTV(
    condition: {
      field: "coverAsset" | "bannerAsset" | "aliasedNode" | "isClass" | "isEmbedded";
      op: string;
      value?: string | undefined;
    },
    node: EvalNode,
  ): TV {
    if (condition.field === "isClass" || condition.field === "isEmbedded") {
      if (condition.op !== "eq") {
        throw new Error(`evaluator: nodeField '${condition.field}' supports only op 'eq'`);
      }
      if (condition.value !== "true" && condition.value !== "false") {
        throw new Error(
          `evaluator: nodeField '${condition.field}' requires value "true" or "false"`,
        );
      }
      const bit = condition.field === "isClass" ? node.isClass : node.isEmbedded;
      return bit === (condition.value === "true");
    }
    const field =
      condition.field === "coverAsset"
        ? node.coverAssetId
        : condition.field === "bannerAsset"
          ? node.bannerAssetId
          : node.aliasedNodeId;
    if (condition.op === "exists") return field !== null;
    if (condition.value === undefined || condition.value === null) {
      throw new Error(`evaluator: ${condition.field} op '${condition.op}' requires a non-null value`);
    }
    // SQL NULL semantics: an unset field matches neither eq nor neq.
    if (field === null) return null;
    return condition.op === "eq" ? field === condition.value : field !== condition.value;
  }
}

// --- standalone helpers (no graph access) ---------------------------------------------

function splitTerms(text: string): string[] {
  return text
    .trim()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 0);
}

/** SQLite LIKE case-insensitivity is ASCII-only. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

/**
 * SQLite LIKE with the compiler's anchoring (`%needle%` / `needle%` /
 * `%needle`): the needle's own `%`/`_` are LIVE WILDCARDS (the compiler
 * binds values as parameters but never escapes LIKE metacharacters) —
 * case-insensitive for ASCII only.
 */
function likeMatch(haystack: string, needle: string, anchor: "contains" | "prefix" | "suffix"): boolean {
  const pattern =
    anchor === "contains" ? `%${needle}%` : anchor === "prefix" ? `${needle}%` : `%${needle}`;
  const body = [...asciiLower(pattern)]
    .map((char) => (char === "%" ? "[\\s\\S]*" : char === "_" ? "[\\s\\S]" : escapeRegExp(char)))
    .join("");
  return new RegExp(`^${body}$`).test(asciiLower(haystack));
}

function escapeRegExp(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function asciiIncludes(haystack: string, needle: string): boolean {
  return asciiLower(haystack).includes(asciiLower(needle));
}

function compareHlc(
  left: { physical: number; logical: number; actor: string },
  right: { physical: number; logical: number; actor: string },
): number {
  if (left.physical !== right.physical) return left.physical - right.physical;
  if (left.logical !== right.logical) return left.logical - right.logical;
  return left.actor < right.actor ? -1 : left.actor > right.actor ? 1 : 0;
}

function requireValue(value: unknown, op: string): void {
  if (value === undefined || value === null) {
    throw new Error(`evaluator: property op '${op}' requires a non-null value`);
  }
}

function isoDateOrNull(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/**
 * json_extract(value, '$') as a comparable scalar: JSON numbers stay numeric,
 * strings stay text, booleans become 1/0, null becomes SQL NULL, objects and
 * arrays become their JSON text (SQLite's extraction of a composite).
 */
function extractScalar(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return JSON.stringify(value);
}

/** CAST(x AS TEXT) for the contains arm. */
function castText(scalar: string | number | null): string {
  if (scalar === null) return "";
  return String(scalar);
}

/** SQLite typed equality: same storage class and equal value; NULL is UNKNOWN. */
function sqliteEq(scalar: string | number | null, bound: unknown): TV {
  if (scalar === null || bound === null || bound === undefined) return null;
  if (typeof bound === "number") return typeof scalar === "number" && scalar === bound;
  if (typeof bound === "string") return typeof scalar === "string" && scalar === bound;
  if (typeof bound === "boolean") return typeof scalar === "number" && scalar === (bound ? 1 : 0);
  // An object bound compares as its JSON text.
  return typeof scalar === "string" && scalar === JSON.stringify(bound);
}

/** SQLite type rank: numbers sort before text. */
function sqliteCompare(scalar: string | number | null, bound: unknown): number | null {
  if (scalar === null || bound === null || bound === undefined) return null;
  const boundScalar: string | number =
    typeof bound === "boolean"
      ? bound
        ? 1
        : 0
      : typeof bound === "object"
        ? JSON.stringify(bound)
        : (bound as string | number);
  const leftRank = typeof scalar === "number" ? 0 : 1;
  const rightRank = typeof boundScalar === "number" ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (scalar < boundScalar) return -1;
  if (scalar > boundScalar) return 1;
  return 0;
}

function eqMatch(value: unknown, bound: unknown): TV {
  const scalar = extractScalar(value);
  const plain = sqliteEq(scalar, bound);
  const iso = isoDateOrNull(bound);
  if (iso !== null) {
    const ref = dateRefMatch(value, "=", iso);
    return plain === null ? (ref ? true : null) : plain || ref;
  }
  return plain;
}

function relationalMatch(
  value: unknown,
  op: "gt" | "gte" | "lt" | "lte",
  bound: unknown,
  iso: string | null,
): TV {
  const scalar = extractScalar(value);
  // The ISO arm gates the scalar comparison to non-object values (a {nodeId}
  // ref would otherwise compare as raw JSON text): the gate is an AND, so an
  // object value reads strictly false, never UNKNOWN.
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  const gatedScalar = iso !== null && isObject ? null : scalar;
  const plain: TV =
    iso !== null && isObject
      ? false
      : compareTV(sqliteCompare(gatedScalar, bound), op);
  if (iso === null) return plain;
  const ref = dateRefMatch(value, op, iso);
  return plain || ref;
}

function compareTV(comparison: number | null, op: "gt" | "gte" | "lt" | "lte"): TV {
  if (comparison === null) return null;
  switch (op) {
    case "gt":
      return comparison > 0;
    case "gte":
      return comparison >= 0;
    case "lt":
      return comparison < 0;
    case "lte":
      return comparison <= 0;
  }
}

function betweenMatch(value: unknown, from: unknown, to: unknown): TV {
  const scalar = extractScalar(value);
  const fromIso = isoDateOrNull(from);
  const toIso = isoDateOrNull(to);
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  const gate = fromIso !== null && toIso !== null && isObject;
  const lower = sqliteCompare(gate ? null : scalar, from);
  const upper = sqliteCompare(gate ? null : scalar, to);
  const scalarMatch: TV =
    gate
      ? false
      : lower === null || upper === null
        ? null
        : lower >= 0 && upper <= 0;
  if (fromIso === null || toIso === null) return scalarMatch;
  const ref = dateRefMatch(value, ">=", fromIso) && dateRefMatch(value, "<=", toIso);
  return scalarMatch || ref;
}

function withinMatch(value: unknown, fromIso: string, toIso: string): TV {
  const scalar = extractScalar(value);
  // The scalar arm is always gated to non-object values (ISO bounds always).
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  const lower = sqliteCompare(isObject ? null : scalar, fromIso);
  const upper = sqliteCompare(isObject ? null : scalar, toIso);
  const scalarMatch: TV = isObject
    ? false
    : lower === null || upper === null
      ? null
      : lower >= 0 && upper <= 0;
  const ref = dateRefMatch(value, ">=", fromIso) && dateRefMatch(value, "<=", toIso);
  return scalarMatch || ref;
}

// --- the deterministic date-node ref arms (SCHEMA.md "Datetime") -----------------------

function dateNodeParts(nodeId: unknown): { marker: string; payload: string } | null {
  if (typeof nodeId !== "string" || nodeId.length < 33) return null;
  return { marker: nodeId.slice(21, 23), payload: nodeId.slice(24) };
}

function isDateMarker(marker: string): boolean {
  return marker === "dd" || marker === "aa" || marker === "bb";
}

/**
 * The date-ref match over a datetime value: a POINT `{nodeId}` matches when
 * the bound date falls within the referenced period (a year answers any date
 * of that year); a RANGE `{start, end}` matches "=" when the bound lies
 * within [start's period start, end's period end] with null sides unbounded,
 * and compares relationally at its START payload (a null start never matches
 * a relational op).
 */
function dateRefMatch(value: unknown, op: string, iso: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const compact = iso.replace(/-/g, "");
  const point = dateNodeParts(record["nodeId"]);
  const hasRangeKeys = "start" in record || "end" in record;
  const start = dateNodeParts(
    typeof record["start"] === "object" && record["start"] !== null
      ? (record["start"] as Record<string, unknown>)["nodeId"]
      : undefined,
  );
  const end = dateNodeParts(
    typeof record["end"] === "object" && record["end"] !== null
      ? (record["end"] as Record<string, unknown>)["nodeId"]
      : undefined,
  );

  if (op === "=") {
    const pointMatch =
      point !== null &&
      ((point.marker === "dd" && point.payload.slice(0, 8) === compact) ||
        (point.marker === "aa" && point.payload.slice(0, 6) === compact.slice(0, 6)) ||
        (point.marker === "bb" && point.payload.slice(0, 4) === compact.slice(0, 4)));
    const rangeMatch =
      hasRangeKeys &&
      (start === null || (isDateMarker(start.marker) && start.payload <= `${compact}0000`)) &&
      (end === null ||
        (end.marker === "dd" && end.payload.slice(0, 8) >= compact) ||
        (end.marker === "aa" && end.payload.slice(0, 6) >= compact.slice(0, 6)) ||
        (end.marker === "bb" && end.payload.slice(0, 4) >= compact.slice(0, 4)));
    return pointMatch || rangeMatch;
  }

  const compare = (payload: string): boolean => {
    const bound = `${compact}0000`;
    switch (op) {
      case "gt":
        return payload > bound;
      case "gte":
        return payload >= bound;
      case "lt":
        return payload < bound;
      case "lte":
        return payload <= bound;
      default:
        return false;
    }
  };
  const pointMatch = point !== null && isDateMarker(point.marker) && compare(point.payload);
  const rangeMatch =
    hasRangeKeys && start !== null && isDateMarker(start.marker) && compare(start.payload);
  return pointMatch || rangeMatch;
}

// --- placeholder resolution (independent re-derivation) ---------------------------------

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function isoLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function placeholderStart(token: string, now: Date): string | null {
  switch (token) {
    case "{today}":
      return isoLocalDate(now);
    case "{this_week}": {
      const monday = new Date(now);
      monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
      return isoLocalDate(monday);
    }
    case "{this_month}":
      return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`;
    case "{this_year}":
      return `${now.getFullYear()}-01-01`;
    default:
      return null;
  }
}

function placeholderEnd(token: string, now: Date): string | null {
  switch (token) {
    case "{today}":
      return isoLocalDate(now);
    case "{this_week}": {
      const sunday = new Date(now);
      sunday.setDate(now.getDate() - ((now.getDay() + 6) % 7) + 6);
      return isoLocalDate(sunday);
    }
    case "{this_month}":
      return isoLocalDate(new Date(now.getFullYear(), now.getMonth() + 1, 0));
    case "{this_year}":
      return `${now.getFullYear()}-12-31`;
    default:
      return null;
  }
}

/** The UTC instant of a local day's start/end, as a comparable ISO string. */
function localDayBoundary(iso: string, end: boolean): string {
  const [year, month, day] = iso.split("-").map((part) => Number(part));
  const boundary = new Date(year!, month! - 1, day!, 0, 0, 0, 0);
  if (end) boundary.setHours(23, 59, 59, 999);
  return boundary.toISOString();
}

const PERIOD_TOKENS: Record<string, string> = {
  today: "{today}",
  this_week: "{this_week}",
  this_month: "{this_month}",
  this_year: "{this_year}",
};

function timestampPlaceholder(value: string, direction: "after" | "before", options: EvalOptions): string {
  const now = options.now ?? new Date();
  const resolved =
    direction === "after" ? placeholderStart(value, now) : placeholderEnd(value, now);
  if (resolved === null) return value;
  return localDayBoundary(resolved, direction === "before");
}

function resolveValuePlaceholderLocal(value: unknown, options: EvalOptions): unknown {
  if (typeof value !== "string") return value;
  const now = options.now ?? new Date();
  return placeholderStart(value, now) ?? value;
}

function dayBounds(value: string, options: EvalOptions): { from: string; to: string } {
  const now = options.now ?? new Date();
  const start = placeholderStart(value, now);
  if (start !== null) {
    const end = placeholderEnd(value, now);
    return { from: localDayBoundary(start, false), to: localDayBoundary(end!, true) };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return { from: localDayBoundary(value, false), to: localDayBoundary(value, true) };
  }
  return { from: value, to: value };
}

function periodBoundsUtc(period: string, options: EvalOptions): { from: string; to: string } {
  const now = options.now ?? new Date();
  const token = PERIOD_TOKENS[period] ?? period;
  const start = placeholderStart(token, now);
  const end = placeholderEnd(token, now);
  if (start === null || end === null) {
    throw new Error(`evaluator: unknown date period ${JSON.stringify(period)}`);
  }
  return { from: localDayBoundary(start, false), to: localDayBoundary(end, true) };
}

function periodBoundsIso(period: string, options: EvalOptions): { from: string; to: string } {
  const now = options.now ?? new Date();
  const token = PERIOD_TOKENS[period] ?? period;
  const start = placeholderStart(token, now);
  const end = placeholderEnd(token, now);
  if (start === null || end === null) {
    throw new Error(`evaluator: unknown property period ${JSON.stringify(period)}`);
  }
  return { from: start, to: end };
}

// --- sort -------------------------------------------------------------------------------

function sortNodes(nodes: EvalNode[], sort: SortSpec[] | undefined): EvalNode[] {
  const specs = sort ?? [];
  const sorted = [...nodes];
  sorted.sort((left, right) => {
    for (const spec of specs) {
      const comparison = compareBySpec(left, right, spec);
      if (comparison !== 0) return comparison;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return sorted;
}

function compareBySpec(left: EvalNode, right: EvalNode, spec: SortSpec): number {
  const dir = spec.dir === "desc" ? -1 : 1;
  switch (spec.field) {
    case "name": {
      const leftTitle = titleSortKey(left);
      const rightTitle = titleSortKey(right);
      // NULLs last on both directions (the `IS NULL` term is undirected).
      if (leftTitle === null && rightTitle === null) return 0;
      if (leftTitle === null) return 1;
      if (rightTitle === null) return -1;
      return dir * asciiCompare(leftTitle, rightTitle);
    }
    case "createdAt": {
      if (left.createdAt === null && right.createdAt === null) return 0;
      if (left.createdAt === null) return 1;
      if (right.createdAt === null) return -1;
      return dir * (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0);
    }
    case "isClass":
      return dir * (Number(left.isClass) - Number(right.isClass));
    case "isEmbedded":
      return dir * (Number(left.isEmbedded) - Number(right.isEmbedded));
  }
}

function titleSortKey(node: EvalNode): string | null {
  const runs = node.content.filter((token) => token.type === "text");
  if (runs.length === 0) return null;
  return runs.map((token) => (token.type === "text" ? token.text : "")).join(" ");
}

/** NOCASE collation: ASCII-only case folding, then binary. */
function asciiCompare(left: string, right: string): number {
  const a = asciiLower(left);
  const b = asciiLower(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}
