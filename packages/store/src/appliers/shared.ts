import { getSubtreeCapability, isNodeInSubtree } from "./workspace.js";
/**
 * Envelope appliers: derive semantic state from the op registry
 * (`@notees/protocol` op-types.ts). Semantics ported from
 * `app/core/derived/{node,edge,property,class,class_hierarchy,child_order,asset}.py`,
 * adapted to the current model: the Revision-12 embedding model (is_class /
 * is_embedded) instead of kind/node_type, no relation.* ops (associations
 * are typed-link marks and node-typed property values projecting into the
 * edge index), OR-Set class membership, m2m class extends (replace
 * semantics).
 *
 * Convergence rules (SCHEMA.md):
 *  - row-level LWW by (hlc_physical, hlc_logical, actor_id) — higher HLC
 *    wins; equal HLC breaks the tie on actor_id (deterministic);
 *  - property values: single-value slots stay LWW per (node, schema, idx);
 *    multi-value slots are an OR-Set of elements (PG5 — per-element id,
 *    add-wins removes with tombstones; the membership comparator is HLC-only
 *    so on equal HLC the add wins regardless of actor);
 *  - OR-Sets (class membership, collection membership): add-wins per pair;
 *  - class extends closure is applier-maintained; cycles fail loud.
 *
 * Every applier writes deterministic derived rows: all timestamps come from
 * the applying envelope, all generated ids are content-addressed, so
 * wipe -> replay -> byte-identical state.
 */

import {
  envelopeSchema,
  payloadSchemaFor,
  type ContentAst,
  type Envelope,
  type OpPayload,
  type OpType,
  type WorkspaceFeature,
} from "@notees/protocol";
import {
  familyClassNames,
  featureForManagedClass,
  gatingFeaturesForClass,
  dateChainClassId,
  dateChainParentId,
  deriveDisplayName,
  isFamilyFeature,
  isLockedSystemClassId,
  managedClassIds,
  parseDateNodeId,
  plainTextExcerpt,
  stringifyContentAst,
  systemClassNameForId,
  SYSTEM_CLASS_EXTENDS_IDS,
  SYSTEM_CLASS_ICONS,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PAGE_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  TASK_FAMILY_SEED,
  type FamilyFeature,
} from "@notees/domain";

import { parseContentAst } from "../content.js";
import {
  applyTextMergeToStore,
  seedTextCrdtIfMissing,
  spliceTextUpdateToStore,
} from "../text-crdt-store.js";

import { reindexNode, removeSearchIndexEntry } from "../search.js";
import { rebuildEdges, reresolveEdgeTargets } from "../edges.js";
import { adjustAncestorStats, getAncestorClosure, rebuildNodeStats, subtreeWeight } from "../stats.js";
import {
  assertValueForSchema,
  isValidDefaultForType,
  nodeRefOfValue,
  normalizeQualifierMetadata,
  type PropertySchemaValidationRow,
  visiblePropertyValueRows,
} from "../property-values.js";
import {
  CycleError,
  EnvelopeValidationError,
  isSqliteError,
  LockedSystemClassError,
  MoveGuardError,
  NotFoundError,
  PropertyValueShapeError,
  StoreError,
  SubtreeScopeError,
  SystemExtendsLockError,
  translateSqliteError,
  UnsupportedCarrierError,
} from "../errors.js";
import { inListChunks } from "../db.js";
import type { StoreDatabase } from "../types.js";

/**
 * The promotion/stringify boundary's mention-label source: the target's
 * CURRENT display name read from the derived node row (the no-stored-link-
 * text ruling, the wire carries no captured text to fold,
 * so the flattened title resolves the live name; a broken target folds to
 * nothing rather than a raw id).
 */
export function mentionNameResolverIn(db: StoreDatabase): (targetNodeId: string) => string | null {
  const stmt = db.prepare("SELECT content FROM node WHERE id = ?");
  return (targetId) => {
    const row = stmt.get(targetId) as { content: string | null } | undefined;
    if (row === undefined) return null;
    const name = deriveDisplayName({ id: targetId, contentAst: parseContentAst(row.content) });
    return name === "" ? null : name;
  };
}

// --- LWW comparison ----------------------------------------------------------

/** Compare (hlc, actor) tuples; positive when ``a`` wins over ``b``. */
export function compareLww(
  a: { physical: number; logical: number; actor: string },
  b: { physical: number; logical: number; actor: string },
): number {
  if (a.physical !== b.physical) return a.physical - b.physical;
  if (a.logical !== b.logical) return a.logical - b.logical;
  if (a.actor !== b.actor) return a.actor < b.actor ? -1 : 1;
  return 0;
}

export function winnerFromEnvelope(env: Envelope) {
  return { physical: env.hlc.physical, logical: env.hlc.logical, actor: env.actorId };
}

export function rowWinner(row: { hlc_physical: number; hlc_logical: number; actor_id: string | null }) {
  return {
    physical: row.hlc_physical,
    logical: row.hlc_logical,
    actor: row.actor_id ?? "",
  };
}

// --- summaries ---------------------------------------------------------------

export interface ChangeSummary {
  opType: string;
  affectedNodeIds: string[];
  /** True when a lower-HLC write was dropped by LWW or a re-issued object.create left the node row alone. */
  ignored: boolean;
  /** Set when `ignored` is true yet the apply still changed derived OR-Set membership/tag state (re-issued object.create carrier). */
  stateChanged?: boolean;
  /**
   * Replay-only: the envelope failed to apply inside a remote batch and was
   * quarantined (recorded in `quarantined_envelope`) so the batch keeps
   * converging. Local authoring (Store.apply) never produces this — it
   * throws instead.
   */
  quarantined?: boolean;
  /** The apply error, set for quarantined summaries. */
  error?: string;
  /** Deterministic remote apply parked this envelope in `pending_dependency` (not applied, ignored: true). */
  parked?: boolean;
  /** Terminal remote disposition kind (snake_case `errorClass` or `not_found_unresolved`). */
  dispositionKind?: string;
  /** Canonical snake_case error class for a remote disposition. */
  errorClass?: string;
}

export function summary(opType: string, affectedNodeIds: string[] = [], ignored = false): ChangeSummary {
  return { opType, affectedNodeIds: [...new Set(affectedNodeIds)], ignored };
}

// --- validation ----------------------------------------------------------------

/** Validate an envelope and its payload against the protocol schemas. */
export function validateEnvelope(input: unknown): Envelope {
  const parsed = envelopeSchema.safeParse(input);
  if (!parsed.success) {
    throw new EnvelopeValidationError(`invalid envelope: ${parsed.error.message}`);
  }
  const env = parsed.data;
  if (typeof env.payload === "object" && env.payload !== null && "$e" in env.payload) {
    throw new EnvelopeValidationError(
      "encrypted payload slot ($e) is reserved for E2EE and cannot be applied yet",
      env.opType,
    );
  }
  const schema = payloadSchemaFor(env.opType);
  if (!schema) {
    throw new EnvelopeValidationError(`unknown opType: ${env.opType}`, env.opType);
  }
  const payload = schema.safeParse(env.payload);
  if (!payload.success) {
    throw new EnvelopeValidationError(
      `invalid ${env.opType} payload: ${payload.error.message}`,
      env.opType,
    );
  }
  return { ...env, payload: payload.data as Envelope["payload"] };
}

// --- object.* -------------------------------------------------------------------

export function getNodeRow(db: StoreDatabase, nodeId: string) {  return db.prepare("SELECT * FROM node WHERE id = ?").get(nodeId) as
    | Record<string, unknown>
    | undefined;
}

export function requireNode(db: StoreDatabase, nodeId: string, opType: string) {
  const row = getNodeRow(db, nodeId);
  if (!row) throw new NotFoundError(`${opType}: node ${nodeId} does not exist`, opType);
  return row;
}

/** The render facts isPageRow needs off a node row. */
export type RenderRow = {
  is_class: unknown;
  parent_id: unknown;
  is_embedded: unknown;
  /** The row's class_ids JSON (only the parentless branch reads it — the
   * parentlessRole demote). */
  class_ids?: unknown;
};

/** True when ANY of the row's classes effectively carries parentlessRole
 *  "block" — its own flag OR an extends-ancestor's via the class_hierarchy
 *  closure (the one-way demote, the same EXISTS the query
 *  compiler flattens). No/empty class context = false. */
export function rowIsParentlessBlock(db: StoreDatabase, row: RenderRow): boolean {
  const classIds = row.class_ids;
  if (typeof classIds !== "string" || classIds === "[]") return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM class_hierarchy ch
         JOIN node c ON c.id = ch.ancestor_id
         WHERE ch.class_id IN (SELECT value FROM json_each(?))
           AND c.parentless_role = 'block'
         LIMIT 1`,
      )
      .get(classIds) !== undefined
  );
}

/** True when the row renders with document chrome under the recursive
 *  parent-page rule: a class never does
 *  (ClassView), a parentless non-class row does — UNLESS one of its classes
 *  effectively carries parentlessRole "block", and a
 *  parented row does exactly when is_embedded = 0 (the standalone claim)
 *  AND its parent renders with document chrome. Walks the parent chain —
 *  cycles are impossible (subtree moves are guarded); a missing parent row
 *  is a defensive "not a page". */
export function isPageRow(db: StoreDatabase, row: RenderRow): boolean {
  if (row.is_class === 1) return false;
  if (row.parent_id === null || row.parent_id === undefined) return !rowIsParentlessBlock(db, row);
  if (row.is_embedded !== 0) return false;
  const parent = getNodeRow(db, row.parent_id as string);
  if (!parent) return false;
  return isPageRow(db, parent as unknown as RenderRow);
}

/** The property schema's type, null when the schema row is unknown
 *  (property.set has no schema FK — arbitrary ids store unchecked). */
export function propertySchemaTypeOf(db: StoreDatabase, propertySchemaId: string): string | null {
  const row = db.prepare("SELECT type FROM property_schema WHERE id = ?").get(propertySchemaId) as
    | { type: string }
    | undefined;
  return row?.type ?? null;
}

/** The full schema row for value validation (PG6), null when unknown. */
export function propertySchemaRowOf(
  db: StoreDatabase,
  propertySchemaId: string,
): PropertySchemaValidationRow | null {
  const row = db
    .prepare(
      `SELECT id, type, multi, options, target_class_filter AS targetClassFilter,
              date_precision AS datePrecision, date_qualified AS dateQualified,
              scope_class_ids AS scopeClassIds, validation_rules AS validationRules
       FROM property_schema WHERE id = ?`,
    )
    .get(propertySchemaId) as PropertySchemaValidationRow | undefined;
  return row ?? null;
}

/**
 * R3/R5 eligibility: the scope list vs a candidate
 * class set's EXTENDS-AWARE closure — carried classes plus their
 * class_hierarchy ancestors (the same closure walk assertRefTargetForSchema
 * uses for targetClassFilter, and effective.ts's reachOf for bindings).
 * An empty scope list never occurs (the wire rejects it); NULL means global.
 */
export function classClosureIntersectsScope(
  db: StoreDatabase,
  carriedClassIds: string[],
  scopeClassIds: string[] | null,
): boolean {
  if (scopeClassIds === null) return true; // global — anyone may carry it.
  if (scopeClassIds.length === 0) return true; // defensive: no stored empty list.
  const allowed = new Set<string>(carriedClassIds);
  if (carriedClassIds.length > 0) {
    const ancestors = db
      .prepare(
        "SELECT ancestor_id FROM class_hierarchy WHERE class_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(carriedClassIds)) as Array<{ ancestor_id: string }>;
    for (const row of ancestors) allowed.add(row.ancestor_id);
  }
  return scopeClassIds.some((id) => allowed.has(id));
}

/** The stored scope list of a schema row (NULL = global). */
export function scopeClassIdsOfRow(row: { scopeClassIds?: string | null } | null): string[] | null {
  if (row === null || row.scopeClassIds === null || row.scopeClassIds === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(row.scopeClassIds);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : null;
  } catch {
    return null;
  }
}

/**
 * R3: a node is eligible for a schema when the
 * schema is global or the node's class closure (its classes + extends
 * ancestors) intersects the scope list. The node's classes come from the
 * derived class_ids projection (already assignment-order; eligibility is a
 * pure set test).
 */
export function nodeEligibleForSchema(
  db: StoreDatabase,
  nodeClassIdsJson: string | null,
  scopeClassIds: string[] | null,
): boolean {
  if (scopeClassIds === null) return true;
  let carried: string[] = [];
  try {
    const parsed: unknown = JSON.parse(nodeClassIdsJson ?? "[]");
    if (Array.isArray(parsed)) carried = parsed.filter((v): v is string => typeof v === "string");
  } catch {
    carried = [];
  }
  return classClosureIntersectsScope(db, carried, scopeClassIds);
}

/** Subtree ids (inclusive) via a parent_id walk; deterministic order. */
export function subtreeIds(db: StoreDatabase, nodeId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM node WHERE id = ?
         UNION ALL
         SELECT n.id FROM subtree s JOIN node n ON n.parent_id = s.id
       )
       SELECT id FROM subtree ORDER BY id`,
    )
    .all(nodeId) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Subtree ids ordered DEEPEST-FIRST. The permanent-delete cascade chunks its
 * `DELETE FROM node` (canonical placeholder shapes, inListChunks), and the
 * node's self-referencing `parent_id` FK is enforced (migrate leaves
 * `foreign_keys` ON): a chunk must never delete a parent while a child
 * survives in an earlier chunk. Rows co-deleted by ONE statement are exempt
 * from immediate FK checks, so depth-descending chunks keep every child in
 * the same or an earlier chunk than its parent.
 */
export function subtreeIdsDepthDesc(db: StoreDatabase, nodeId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE subtree(id, depth) AS (
         SELECT id, 0 FROM node WHERE id = ?
         UNION ALL
         SELECT n.id, s.depth + 1 FROM subtree s JOIN node n ON n.parent_id = s.id
       )
       SELECT id FROM subtree ORDER BY depth DESC, id`,
    )
    .all(nodeId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Ancestor ids (exclusive) via a parent_id walk; deterministic order. */
export function ancestorIds(db: StoreDatabase, nodeId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE ancestors(id) AS (
         SELECT parent_id FROM node WHERE id = ? AND parent_id IS NOT NULL
         UNION
         SELECT n.parent_id FROM ancestors a JOIN node n ON n.id = a.id
         WHERE n.parent_id IS NOT NULL
       )
       SELECT id FROM ancestors ORDER BY id`,
    )
    .all(nodeId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Append position: lexicographic fractional string after the current last. */
export function nextChildPosition(db: StoreDatabase, parentId: string): string {
  const last = db
    .prepare(
      "SELECT position FROM node_child_order WHERE parent_id = ? ORDER BY position DESC LIMIT 1",
    )
    .get(parentId) as { position: string } | undefined;
  return last ? `${last.position}a` : "a";
}

/**
 * Lexicographic midpoint of two fractional position strings: the shortest
 * string strictly greater than `lo` and strictly less than `hi` (precondition
 * lo < hi, ASCII). Boundary chars use '`' (one below 'a') as the floor and
 * '{' (one above 'z') as the ceil, so distinct positions always have room.
 * Deterministic — no random suffix — so wipe -> replay -> byte-identical.
 */
export function midpointBetween(lo: string, hi: string): string {
  let i = 0;
  while (i < lo.length && i < hi.length && lo.charCodeAt(i) === hi.charCodeAt(i)) i += 1;
  const prefix = lo.slice(0, i);
  const loRest = lo.slice(i);
  const hiRest = hi.slice(i);
  const loCode = loRest.length > 0 ? loRest.charCodeAt(0) : 0x60;
  const hiCode = hiRest.length > 0 ? hiRest.charCodeAt(0) : 0x7b;
  if (loCode + 1 < hiCode) {
    return prefix + String.fromCharCode(Math.floor((loCode + 1 + hiCode - 1) / 2));
  }
  if (loRest.length === 0) {
    // lo is a prefix of hi and hi continues at the lowest digit: squeeze one
    // char below hi's next digit.
    return prefix + String.fromCharCode(hiCode - 1);
  }
  // Adjacent boundary chars: keep lo's digit (which is < hi's) and descend.
  return prefix + loRest[0] + midpointBetween(loRest.slice(1), hiRest.slice(1));
}

/**
 * Fractional position for `childId` under `parentId`. Minimal deterministic
 * allocator (TreeCrdt remains designed, docs/ux.md "The outliner"), by anchor:
 * - `afterId`: sibling-midpoint between afterId's position and the next
 *   sibling's, append-at-end when afterId is the last sibling;
 * - `beforeId`: sibling-midpoint between the previous sibling's position and
 *   beforeId's — or, when beforeId is the first child, one slot below it
 *   (midpoint against the empty string: the only way to place BEFORE the
 *   current first sibling, which the afterId-only algebra cannot express);
 * - no usable anchor (absent, or not a current sibling): defensive plain
 *   append.
 * When both anchors are present `afterId` wins (the TS reference never sends
 * both).
 */
export function allocateChildPosition(
  db: StoreDatabase,
  parentId: string,
  childId: string,
  afterId: string | undefined,
  beforeId?: string | undefined,
): string {
  if (afterId !== undefined) {
    const after = db
      .prepare(
        "SELECT position FROM node_child_order WHERE parent_id = ? AND child_id = ?",
      )
      .get(parentId, afterId) as { position: string } | undefined;
    if (after !== undefined) {
      const next = db
        .prepare(
          `SELECT position FROM node_child_order
           WHERE parent_id = ? AND child_id != ? AND position > ?
           ORDER BY position ASC LIMIT 1`,
        )
        .get(parentId, childId, after.position) as { position: string } | undefined;
      return next !== undefined
        ? midpointBetween(after.position, next.position)
        : nextChildPosition(db, parentId);
    }
  }
  if (beforeId !== undefined) {
    const before = db
      .prepare(
        "SELECT position FROM node_child_order WHERE parent_id = ? AND child_id = ?",
      )
      .get(parentId, beforeId) as { position: string } | undefined;
    if (before !== undefined) {
      const prev = db
        .prepare(
          `SELECT position FROM node_child_order
           WHERE parent_id = ? AND child_id != ? AND position < ?
           ORDER BY position DESC LIMIT 1`,
        )
        .get(parentId, childId, before.position) as { position: string } | undefined;
      return prev !== undefined
        ? midpointBetween(prev.position, before.position)
        : midpointBetween("", before.position);
    }
  }
  return nextChildPosition(db, parentId);
}

/**
 * Content-asserted class membership (the no-divergence law): every `class_link` token in a stored content stream IS a
 * classing of its node. The object appliers apply the OR-set add for these
 * ids, so ANY writer (web gesture, CLI, Flutter, imports) converges —
 * a live reference can never outlive its membership. The inverse lock lives
 * in applyClassUnassign: it refuses while the content still references the
 * class (the removal gesture strips the links first, strip-then-unassign).
 */
export function contentClassLinkIds(ast: unknown): string[] {
  const found = new Set<string>();
  const walk = (tokens: unknown): void => {
    if (!Array.isArray(tokens)) return;
    for (const token of tokens) {
      if (typeof token !== "object" || token === null) continue;
      const t = token as Record<string, unknown>;
      if (t.type === "class_link" && typeof t.classId === "string") found.add(t.classId);
      if (Array.isArray(t.children)) walk(t.children);
    }
  };
  walk(ast);
  return [...found];
}

/** The class_member_set OR-set upsert shared by the membership carriers
 *  (object.create seed, the content assertion, class.unassign's remove). */
export const CLASS_MEMBER_UPSERT_SQL = `INSERT INTO class_member_set (node_id, class_id, present, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id, class_id) DO UPDATE SET
       present = excluded.present, hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`;

/**
 * Write-scope enforcement for subtree-sealed envelopes (envelope v4): an
 * envelope stamped with `keyId` must hold a live `"edit"` binding and touch
 * ONLY nodes inside that binding's root closure (including a create/move
 * destination parent — a restricted writer can neither create at the
 * workspace root nor move a node out of the granted subtree).
 */
export function assertSubtreeScope(db: StoreDatabase, env: Envelope): void {
  if (env.keyId === undefined || env.opType === "workspace.capability.set") return;
  const binding = getSubtreeCapability(db, env.workspaceId, env.keyId);
  if (binding === undefined || binding.role !== "edit") {
    throw new SubtreeScopeError(
      `${env.opType}: keyId ${env.keyId} has no active edit subtree capability in this workspace`,
      env.opType,
    );
  }
  const p = env.payload as Record<string, unknown>;
  // object.create's own objectId has no node row yet — its placement is
  // governed by parentId below (checked before the applier inserts the row).
  const targets = new Set<string>(
    env.opType === "object.create" ? env.affectedNodeIds.filter((id) => id !== p.objectId) : env.affectedNodeIds,
  );
  for (const key of ["objectId", "classId", "collectionId"] as const) {
    if (env.opType === "object.create" && key === "objectId") continue;
    if (typeof p[key] === "string") targets.add(p[key]);
  }
  for (const id of targets) {
    if (!isNodeInSubtree(db, binding.rootNodeId, id)) {
      throw new SubtreeScopeError(
        `${env.opType}: node ${id} lies outside subtree ${binding.rootNodeId} bound to ${env.keyId}`,
        env.opType,
      );
    }
  }
  if (env.opType === "object.create" || env.opType === "object.move") {
    if (typeof p.parentId !== "string" || !isNodeInSubtree(db, binding.rootNodeId, p.parentId)) {
      throw new SubtreeScopeError(
        `${env.opType}: destination parent ${String(p.parentId)} lies outside subtree ${binding.rootNodeId}`,
        env.opType,
      );
    }
  }
}
