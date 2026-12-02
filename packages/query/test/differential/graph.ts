/**
 * The differential corpus's fixture-graph model (the independent-oracle
 * contract): ONE declarative world spec materializes TWO ways —
 *
 *  1. `worldEnvelopes` turns it into protocol envelopes applied through the
 *     REAL store appliers (the SQL side of the differential), and
 *  2. `buildEvalGraph` turns it into a plain in-memory graph (the input of
 *     the independent evaluator in evaluator.ts).
 *
 * Both sides derive from the same spec, so fixture authoring cannot drift;
 * the hand-reviewed per-case expectations (corpus.ts) are the ground truth
 * that catches a misinterpretation shared by both materializations.
 *
 * The graph deliberately carries RAW authored facts only (nodes, extends
 * edges, schemas, bindings, value events with their HLCs) — every derived
 * semantic (class closure, OR-Set visibility, effective defaults, search
 * plaintext, edges) is computed by the evaluator itself, never read back
 * from the store. The ONE exception is created_at/updated_at bookkeeping,
 * which the harness reads back from a reference store build (the date
 * conditions' comparison semantics are what is under test, not the
 * bookkeeping of which envelope stamped the row — a wrong stamp still fails
 * the hand-reviewed expectation).
 */

import { newEnvelope, type Envelope } from "@notees/protocol";

export const WS = "0192b000-0000-7000-8000-000000000001";
export const ACTOR = "0192b000-0000-7000-8000-000000000002";
const DEVICE = "differential-corpus";

/** Every tick is a millisecond offset from 2026-09-01T00:00:00Z. */
export const BASE_MS = Date.UTC(2026, 8, 1);

export function tickIso(tick: number): string {
  return new Date(BASE_MS + tick).toISOString();
}

// --- the declarative spec ------------------------------------------------------

export type TokenSpec =
  | { type: "text"; text: string }
  | { type: "mention"; targetNodeId: string; customLabel?: string };

export interface NodeUpdateSpec {
  tick: number;
  icon?: string;
  coverAssetId?: string | null;
  bannerAssetId?: string | null;
  aliasedNodeId?: string | null;
  /** object.update {active:false} — the reversible archive bit. */
  archived?: boolean;
}

export interface NodeSpec {
  id: string;
  /** Stored content tokens. Pages/classes must be text-only (the promotion
   *  boundary flattens); blocks may carry mentions. */
  content?: TokenSpec[];
  parentId?: string | null;
  isClass?: boolean;
  /** Explicit embedding flag; default: parentless → false, parented → true. */
  isEmbedded?: boolean;
  classIds?: string[];
  tagIds?: string[];
  /** Classes only: the parentless render role (default "page"). */
  parentlessRole?: "page" | "block";
  /** Later object.update envelopes (wire fields, archive), in tick order. */
  updates?: NodeUpdateSpec[];
  /** Soft-delete tick (the subtree trashes with it). */
  trashTick?: number;
  /** Create tick. */
  tick: number;
}

export interface SchemaSpec {
  id: string;
  name: string;
  type:
    | "text"
    | "number"
    | "boolean"
    | "datetime"
    | "email"
    | "select"
    | "multi_select"
    | "object"
    | "image"
    | "asset";
  multi?: boolean;
  options?: { id: string; label: string }[];
  defaultValue?: unknown;
  scopeClassIds?: string[];
  /** A later propertySchema.update narrowing/widening the scope (R4 cases). */
  scopeUpdate?: { scopeClassIds: string[]; tick: number };
  tick: number;
}

export interface BindingSpec {
  classId: string;
  schemaId: string;
  active?: boolean;
  tick: number;
}

export interface ExtendsSpec {
  classId: string;
  parentClassIds: string[];
  tick: number;
}

export interface ValueEventSpec {
  nodeId: string;
  schemaId: string;
  op: "set" | "unset" | "empty" | "assign" | "unassign";
  value?: unknown;
  idx?: number;
  elementId?: string;
  tick: number;
}

export interface WorldSpec {
  nodes: NodeSpec[];
  schemas?: SchemaSpec[];
  bindings?: BindingSpec[];
  extends?: ExtendsSpec[];
  values?: ValueEventSpec[];
}

// --- envelope materialization (the SQL side) -------------------------------------

function env(
  opType: string,
  payload: Record<string, unknown>,
  tick: number,
  logical = 0,
): Envelope {
  const physical = BASE_MS + tick;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: DEVICE,
    hlc: { physical, logical },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

/** The create payload's contentAst (undefined when the spec carries none). */
function contentAstOf(node: NodeSpec): unknown[] | undefined {
  return node.content?.map((token) => ({ ...token }));
}

/**
 * Every envelope the spec authors, in (tick, emission) order. Class creates
 * ride the class.update title workaround (the class.create LWW title-drop
 * regression the query suite also works around): the update lands at logical
 * 1 of the same tick, strictly newer, harmless once the create path is fixed.
 */
export function worldEnvelopes(spec: WorldSpec): Envelope[] {
  const out: { tick: number; seq: number; envelope: Envelope }[] = [];
  let seq = 0;
  const push = (tick: number, envelope: Envelope): void => {
    out.push({ tick, seq, envelope });
    seq += 1;
  };

  for (const node of spec.nodes) {
    if (node.isClass === true) {
      push(
        node.tick,
        env(
          "class.create",
          {
            classId: node.id,
            ...(node.content !== undefined ? { contentAst: contentAstOf(node) } : {}),
            ...(node.parentlessRole !== undefined ? { parentlessRole: node.parentlessRole } : {}),
          },
          node.tick,
        ),
      );
      if (node.content !== undefined) {
        push(
          node.tick,
          env("class.update", { classId: node.id, contentAst: contentAstOf(node) }, node.tick, 1),
        );
      }
    } else {
      push(
        node.tick,
        env("object.create", {
          objectId: node.id,
          ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
          ...(node.isEmbedded !== undefined ? { isEmbedded: node.isEmbedded } : {}),
          classIds: node.classIds ?? [],
          tagIds: node.tagIds ?? [],
          ...(node.content !== undefined ? { contentAst: contentAstOf(node) } : {}),
        }, node.tick),
      );
    }
    for (const update of node.updates ?? []) {
      push(
        update.tick,
        env("object.update", {
          objectId: node.id,
          ...(update.icon !== undefined ? { icon: update.icon } : {}),
          ...(update.coverAssetId !== undefined ? { coverAssetId: update.coverAssetId } : {}),
          ...(update.bannerAssetId !== undefined ? { bannerAssetId: update.bannerAssetId } : {}),
          ...(update.aliasedNodeId !== undefined ? { aliasedNodeId: update.aliasedNodeId } : {}),
          ...(update.archived !== undefined ? { active: !update.archived } : {}),
        }, update.tick),
      );
    }
    if (node.trashTick !== undefined) {
      push(node.trashTick, env("object.delete", { objectId: node.id }, node.trashTick));
    }
  }

  for (const schema of spec.schemas ?? []) {
    push(
      schema.tick,
      env("propertySchema.create", {
        propertySchemaId: schema.id,
        name: schema.name,
        type: schema.type,
        multi: schema.multi ?? false,
        ...(schema.options !== undefined ? { options: schema.options } : {}),
        ...(schema.defaultValue !== undefined ? { defaultValue: schema.defaultValue } : {}),
        ...(schema.scopeClassIds !== undefined ? { scopeClassIds: schema.scopeClassIds } : {}),
      }, schema.tick),
    );
    if (schema.scopeUpdate !== undefined) {
      push(
        schema.scopeUpdate.tick,
        env("propertySchema.update", {
          propertySchemaId: schema.id,
          scopeClassIds: schema.scopeUpdate.scopeClassIds,
        }, schema.scopeUpdate.tick),
      );
    }
  }
  for (const binding of spec.bindings ?? []) {
    push(
      binding.tick,
      env("class.property.set", {
        classId: binding.classId,
        propertySchemaId: binding.schemaId,
        ...(binding.active !== undefined ? { active: binding.active } : {}),
      }, binding.tick),
    );
  }
  for (const edge of spec.extends ?? []) {
    push(
      edge.tick,
      env("class.setExtends", { classId: edge.classId, parentClassIds: edge.parentClassIds }, edge.tick),
    );
  }
  for (const event of spec.values ?? []) {
    switch (event.op) {
      case "set":
        push(
          event.tick,
          env("property.set", {
            objectId: event.nodeId,
            propertySchemaId: event.schemaId,
            value: event.value,
            ...(event.idx !== undefined ? { idx: event.idx } : {}),
            ...(event.elementId !== undefined ? { elementId: event.elementId } : {}),
          }, event.tick),
        );
        break;
      case "unset":
        push(
          event.tick,
          env("property.unset", {
            objectId: event.nodeId,
            propertySchemaId: event.schemaId,
            ...(event.idx !== undefined ? { idx: event.idx } : {}),
            ...(event.elementId !== undefined ? { elementId: event.elementId } : {}),
          }, event.tick),
        );
        break;
      case "empty":
        push(
          event.tick,
          env("property.empty", { objectId: event.nodeId, propertySchemaId: event.schemaId }, event.tick),
        );
        break;
      case "assign":
        push(
          event.tick,
          env("property.assign", { objectId: event.nodeId, propertySchemaId: event.schemaId }, event.tick),
        );
        break;
      case "unassign":
        push(
          event.tick,
          env("property.unassign", { objectId: event.nodeId, propertySchemaId: event.schemaId }, event.tick),
        );
        break;
    }
  }

  out.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  return out.map((entry) => entry.envelope);
}

// --- the plain in-memory graph (the evaluator's input) ----------------------------

export interface EvalNode {
  id: string;
  parentId: string | null;
  isClass: boolean;
  isEmbedded: boolean;
  classIds: string[];
  tagIds: string[];
  /** Stored content tokens (pages/classes flattened text-only). */
  content: TokenSpec[];
  /** Not archived and not inside a trashed subtree. */
  active: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  coverAssetId: string | null;
  bannerAssetId: string | null;
  aliasedNodeId: string | null;
  /** Classes only ("page" default). */
  parentlessRole: "page" | "block";
}

export interface EvalSchema {
  id: string;
  name: string;
  type: string;
  multi: boolean;
  options: { id: string; label: string }[] | null;
  defaultValue: unknown;
  scopeClassIds: string[] | null;
}

export interface EvalBinding {
  classId: string;
  schemaId: string;
  active: boolean;
}

export interface EvalValueEvent {
  nodeId: string;
  schemaId: string;
  op: "set" | "unset" | "empty";
  value?: unknown;
  idx: number;
  elementId?: string;
  physical: number;
  logical: number;
  actor: string;
}

export interface EvalGraph {
  nodes: Map<string, EvalNode>;
  /** classId → its direct extends parents. */
  extendsEdges: Map<string, string[]>;
  schemas: Map<string, EvalSchema>;
  bindings: EvalBinding[];
  valueEvents: EvalValueEvent[];
}

/** Title-is-content flatten for the promotion boundary: text runs survive. */
function flattenTokens(tokens: TokenSpec[]): TokenSpec[] {
  return tokens.filter((token) => token.type === "text");
}

/**
 * Build the evaluator's plain graph from the spec. `readback` supplies the
 * store-stamped created_at/updated_at per node (the harness reads them from a
 * reference build; every other fact comes from the spec itself).
 */
export function buildEvalGraph(
  spec: WorldSpec,
  readback: Map<string, { createdAt: string | null; updatedAt: string | null }>,
): EvalGraph {
  const nodes = new Map<string, EvalNode>();
  for (const node of spec.nodes) {
    const isClass = node.isClass === true;
    const parentId = node.parentId ?? null;
    const stamps = readback.get(node.id) ?? { createdAt: null, updatedAt: null };
    const rawContent = node.content ?? [];
    // The applier default: parentless → 0, parented → 1; classes unread.
    const effectiveEmbedded = parentId === null ? false : (node.isEmbedded ?? true);
    nodes.set(node.id, {
      id: node.id,
      parentId,
      isClass,
      isEmbedded: isClass ? false : effectiveEmbedded,
      classIds: [...(node.classIds ?? [])],
      tagIds: [...(node.tagIds ?? [])],
      // The promotion boundary: classes and standalone (non-embedded) nodes
      // store text-only content; embedded blocks keep rich tokens.
      content: isClass || !effectiveEmbedded
        ? flattenTokens(rawContent)
        : rawContent.map((token) => ({ ...token })),
      active: true,
      createdAt: stamps.createdAt,
      updatedAt: stamps.updatedAt,
      coverAssetId: lastWireField(node, "coverAssetId"),
      bannerAssetId: lastWireField(node, "bannerAssetId"),
      aliasedNodeId: lastWireField(node, "aliasedNodeId"),
      parentlessRole: node.parentlessRole ?? "page",
    });
  }
  // Archive + trash liveness: archived nodes flip their own bit; a soft
  // delete trashes the whole subtree (the applier's subtree walk).
  const byParent = new Map<string | null, string[]>();
  for (const node of nodes.values()) {
    const siblings = byParent.get(node.parentId) ?? [];
    siblings.push(node.id);
    byParent.set(node.parentId, siblings);
  }
  const markSubtreeInactive = (id: string): void => {
    const node = nodes.get(id);
    if (node === undefined) return;
    node.active = false;
    for (const child of byParent.get(id) ?? []) markSubtreeInactive(child);
  };
  for (const node of spec.nodes) {
    if (node.updates?.some((update) => update.archived === true)) {
      const entry = nodes.get(node.id);
      if (entry !== undefined) entry.active = false;
    }
    if (node.trashTick !== undefined) markSubtreeInactive(node.id);
  }

  const extendsEdges = new Map<string, string[]>();
  for (const edge of spec.extends ?? []) {
    extendsEdges.set(edge.classId, [...edge.parentClassIds]);
  }
  const schemas = new Map<string, EvalSchema>();
  for (const schema of spec.schemas ?? []) {
    schemas.set(schema.id, {
      id: schema.id,
      name: schema.name,
      type: schema.type,
      multi: schema.multi ?? false,
      options: schema.options ?? null,
      defaultValue: schema.defaultValue ?? null,
      scopeClassIds: schema.scopeUpdate?.scopeClassIds ?? schema.scopeClassIds ?? null,
    });
  }
  const bindings: EvalBinding[] = (spec.bindings ?? []).map((binding) => ({
    classId: binding.classId,
    schemaId: binding.schemaId,
    active: binding.active ?? true,
  }));
  const valueEvents: EvalValueEvent[] = (spec.values ?? [])
    .filter((event) => event.op === "set" || event.op === "unset" || event.op === "empty")
    .map((event) => ({
      nodeId: event.nodeId,
      schemaId: event.schemaId,
      op: event.op as "set" | "unset" | "empty",
      ...(event.value !== undefined ? { value: event.value } : {}),
      idx: event.idx ?? 0,
      ...(event.elementId !== undefined ? { elementId: event.elementId } : {}),
      physical: BASE_MS + event.tick,
      logical: 0,
      actor: ACTOR,
    }));
  return { nodes, extendsEdges, schemas, bindings, valueEvents };
}

function lastWireField(
  node: NodeSpec,
  field: "coverAssetId" | "bannerAssetId" | "aliasedNodeId",
): string | null {
  let value: string | null = null;
  for (const update of node.updates ?? []) {
    if (update[field] !== undefined) value = update[field];
  }
  return value;
}
