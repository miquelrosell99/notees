import { ChangeSummary, ancestorIds, compareLww, getNodeRow, nodeEligibleForSchema, propertySchemaRowOf, propertySchemaTypeOf, rowWinner, scopeClassIdsOfRow, subtreeIds, summary, winnerFromEnvelope } from "./shared.js";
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
// --- property.* -----------------------------------------------------------------

/**
 * Deterministic positional-element id (PG5): the property_value row id for
 * single-value slots and legacy positional writes. Element adds instead use
 * the writer-minted elementId AS the row id — the row id IS the element id.
 */
export function positionalPropertyValueId(nodeId: string, schemaId: string, idx: number): string {
  return `${nodeId}:${schemaId}:${idx}`;
}

export interface PropertySetValidationInput {
  objectId: string;
  propertySchemaId: string;
  value: unknown;
  idx: number;
  elementId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Pure read-only property.set validation — the exact schema/scope/shape/rule/
 * qualifier/cardinality checks `applyPropertySet` runs before touching any
 * row. Callers that preview a write (`--dry-run`, batch pre-validation) run
 * this so a preview and the real write can never disagree. Returns the
 * normalized value and metadata the applier would store.
 */
export function validatePropertySetInput(
  db: StoreDatabase,
  input: PropertySetValidationInput,
): { value: unknown; metadata: Record<string, unknown> | undefined } {
  const opType = "property.set";
  if (!Number.isSafeInteger(input.idx) || input.idx < 0) {
    throw new PropertyValueShapeError(
      `${opType}: idx must be a non-negative safe integer, got ${String(input.idx)}`,
      opType,
    );
  }
  const schema = propertySchemaRowOf(db, input.propertySchemaId);
  if (schema !== null) {
    const scope = scopeClassIdsOfRow(schema);
    if (scope !== null) {
      const nodeRow = db.prepare("SELECT class_ids FROM node WHERE id = ?").get(input.objectId) as
        | { class_ids: string | null }
        | undefined;
      const carried = nodeRow === undefined ? null : (nodeRow.class_ids ?? null);
      if (!nodeEligibleForSchema(db, carried, scope)) {
        throw new MoveGuardError(
          `${opType}: node ${input.objectId} is not eligible for schema ${input.propertySchemaId} ` +
            "(its classes — extends-aware — do not intersect the schema's scopeClassIds)",
          opType,
        );
      }
    }
  }
  const value =
    schema !== null
      ? assertValueForSchema(db, schema, input.value ?? null, opType)
      : (input.value ?? null);
  const metadata = normalizeQualifierMetadata(schema, input.metadata);
  if (schema !== null && schema.multi === 0 && input.idx > 0) {
    throw new PropertyValueShapeError(
      `${opType}: schema ${input.propertySchemaId} is single-value — idx must be 0, got ${input.idx}`,
      opType,
    );
  }
  return { value, metadata };
}

export interface PropertySlotReadback {
  present: boolean;
  value: unknown;
  hlc: { physical: number; logical: number } | null;
  actorId: string | null;
  elementId: string | null;
}

/**
 * Read the exact slot a `property.set` write addresses (by `elementId`, or the
 * deterministic positional row id at `idx`), respecting visible-set tombstone
 * suppression. A slot blocked by a tombstone (or absent) reports
 * `present: false` with `hlc` pointing at the blocking stamp so a caller can
 * distinguish an LWW drop from an applied write.
 */
export function readPropertySlotForVerification(
  db: StoreDatabase,
  input: { objectId: string; propertySchemaId: string; idx: number; elementId?: string },
): PropertySlotReadback {
  const targetRowId =
    input.elementId !== undefined
      ? input.elementId
      : positionalPropertyValueId(input.objectId, input.propertySchemaId, input.idx);
  const visible = visiblePropertyValueRows(db, input.objectId).find(
    (row) => row.property_schema_id === input.propertySchemaId && row.id === targetRowId,
  );
  if (visible !== undefined) {
    return {
      present: true,
      value: JSON.parse(visible.value) as unknown,
      hlc: { physical: visible.hlc_physical, logical: visible.hlc_logical },
      actorId: visible.actor_id,
      elementId: visible.id,
    };
  }
  const tomb = input.elementId !== undefined
    ? (db
        .prepare("SELECT hlc_physical, hlc_logical FROM property_value_element_tombstone WHERE element_id = ?")
        .get(input.elementId) as { hlc_physical: number; hlc_logical: number } | undefined)
    : (db
        .prepare(
          "SELECT hlc_physical, hlc_logical FROM property_value_tombstone WHERE node_id = ? AND property_schema_id = ? AND idx = ?",
        )
        .get(input.objectId, input.propertySchemaId, input.idx) as { hlc_physical: number; hlc_logical: number } | undefined);
  if (tomb !== undefined) {
    return {
      present: false,
      value: null,
      hlc: { physical: tomb.hlc_physical, logical: tomb.hlc_logical },
      actorId: null,
      elementId: null,
    };
  }
  const raw = db
    .prepare("SELECT hlc_physical, hlc_logical, actor_id FROM property_value WHERE id = ?")
    .get(targetRowId) as { hlc_physical: number; hlc_logical: number; actor_id: string | null } | undefined;
  return {
    present: false,
    value: null,
    hlc: raw !== undefined ? { physical: raw.hlc_physical, logical: raw.hlc_logical } : null,
    actorId: raw?.actor_id ?? null,
    elementId: null,
  };
}

export function applyPropertySet(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "property.set";
  const p = env.payload as OpPayload<"property.set">;

  const { value, metadata } = validatePropertySetInput(db, {
    objectId: p.objectId,
    propertySchemaId: p.propertySchemaId,
    value: p.value ?? null,
    idx: p.idx,
    ...(p.elementId !== undefined ? { elementId: p.elementId } : {}),
    ...(p.metadata !== undefined ? { metadata: p.metadata } : {}),
  });

  let dropped = false;
  if (p.elementId !== undefined) {
    dropped = applyElementAdd(db, env, p, value, metadata);
  } else {
    dropped = applyPositionalSet(db, env, p, value, metadata);
  }

  // The FTS row carries the node's text-ish property values too, so
  // property writes reindex the owner exactly like content writes. The
  // edge rebuild's affected set (typed-link values reference other nodes)
  // rides the summary for the same scope-invalidation reason as content.
  reindexNode(db, p.objectId);
  const setEdges = rebuildEdges(db, p.objectId, env.timestamp);
  return summary(opType, [p.objectId, ...setEdges.affectedNodeIds], dropped);
}

/**
 * PG5 OR-Set element ADD (a payload `elementId`): the property_value row id
 * IS the element id, so adds of distinct elements never conflict and a
 * re-issued add revives the element unless a strictly-newer (HLC) tombstone
 * stands — add-wins: on equal HLC the add proceeds regardless of actor (the
 * classIds `>=` convention generalized to the two-table projection; the
 * stored tombstone's full (hlc, actor) tuple is otherwise only used for its
 * own LWW upsert). The value/metadata/idx overwrite per element uses the
 * full (hlc, actor) tuple, exactly like the pre-PG5 slot LWW.
 */
export function applyElementAdd(
  db: StoreDatabase,
  env: Envelope,
  p: OpPayload<"property.set">,
  value: unknown,
  metadata: Record<string, unknown> | undefined,
): boolean {
  const incoming = winnerFromEnvelope(env);
  const tombstone = db
    .prepare(
      "SELECT hlc_physical, hlc_logical FROM property_value_element_tombstone WHERE element_id = ?",
    )
    .get(p.elementId!) as { hlc_physical: number; hlc_logical: number } | undefined;
  if (
    tombstone !== undefined &&
    (tombstone.hlc_physical > incoming.physical ||
      (tombstone.hlc_physical === incoming.physical && tombstone.hlc_logical > incoming.logical))
  ) {
    return true; // a strictly-newer remove wins — the add is dropped.
  }

  const existing = db
    .prepare("SELECT hlc_physical, hlc_logical, actor_id FROM property_value WHERE id = ?")
    .get(p.elementId!) as
    | { hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;
  const encoded = JSON.stringify(value ?? null);
  const encodedMetadata = metadata !== undefined ? JSON.stringify(metadata) : null;
  if (!existing) {
    db.prepare(
      `INSERT INTO property_value
         (id, node_id, property_schema_id, value, idx, metadata, hlc_physical, hlc_logical, actor_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.elementId!,
      p.objectId,
      p.propertySchemaId,
      encoded,
      p.idx,
      encodedMetadata,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
    );
    return false;
  }
  if (compareLww(incoming, rowWinner(existing)) > 0) {
    db.prepare(
      `UPDATE property_value SET value = ?, metadata = ?, idx = ?, hlc_physical = ?, hlc_logical = ?, actor_id = ?
       WHERE id = ?`,
    ).run(
      encoded,
      encodedMetadata,
      p.idx,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
      p.elementId!,
    );
    return false;
  }
  // A stale re-add (full tuple <= the live row) leaves the row untouched.
  return true;
}

/**
 * The pre-PG5 positional path (payload WITHOUT elementId): unchanged slot
 * LWW, keyed by the deterministic positional row id — concurrent element adds
 * may share the idx, but a positional write addresses ONLY its own
 * deterministic element, so the address is unambiguous without the retired
 * UNIQUE(node, schema, idx).
 */
export function applyPositionalSet(
  db: StoreDatabase,
  env: Envelope,
  p: OpPayload<"property.set">,
  value: unknown,
  metadata: Record<string, unknown> | undefined,
): boolean {
  const incoming = winnerFromEnvelope(env);
  const rowId = positionalPropertyValueId(p.objectId, p.propertySchemaId, p.idx);

  // A tombstone with a winning (>=) (hlc, actor) blocks the write.
  const tombstone = db
    .prepare(
      "SELECT hlc_physical, hlc_logical, actor_id FROM property_value_tombstone WHERE node_id = ? AND property_schema_id = ? AND idx = ?",
    )
    .get(p.objectId, p.propertySchemaId, p.idx) as
    | { hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;
  if (tombstone && compareLww(incoming, rowWinner(tombstone)) <= 0) {
    return true;
  }

  const existing = db
    .prepare("SELECT hlc_physical, hlc_logical, actor_id FROM property_value WHERE id = ?")
    .get(rowId) as
    | { hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;

  const encoded = JSON.stringify(value ?? null);
  const encodedMetadata = metadata !== undefined ? JSON.stringify(metadata) : null;
  if (!existing) {
    db.prepare(
      `INSERT INTO property_value
         (id, node_id, property_schema_id, value, idx, metadata, hlc_physical, hlc_logical, actor_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rowId,
      p.objectId,
      p.propertySchemaId,
      encoded,
      p.idx,
      encodedMetadata,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
    );
    return false;
  }
  if (compareLww(incoming, rowWinner(existing)) > 0) {
    db.prepare(
      `UPDATE property_value SET value = ?, metadata = ?, hlc_physical = ?, hlc_logical = ?, actor_id = ?
       WHERE id = ?`,
    ).run(
      encoded,
      encodedMetadata,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
      rowId,
    );
    return false;
  }
  // A stale write (full tuple <= the live row) leaves the row untouched.
  return true;
}

export function applyPropertyUnset(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "property.unset";
  const p = env.payload as OpPayload<"property.unset">;
  const incoming = winnerFromEnvelope(env);

  if (p.elementId !== undefined) {
    applyElementRemove(db, env, p);
  } else {
    applyPositionalUnset(db, env, p);
  }

  // The owner's indexed text includes its property values — reindex. The
  // edge rebuild's affected set rides the summary (the property.set
  // precedent above).
  reindexNode(db, p.objectId);
  const unsetEdges = rebuildEdges(db, p.objectId, env.timestamp);
  return summary(opType, [p.objectId, ...unsetEdges.affectedNodeIds]);
}

/**
 * PG5 OR-Set element REMOVE (a payload `elementId`): records the remove's
 * causality on the element tombstone (strictly-greater full (hlc, actor)
 * upsert — on an exact tie the earlier add sticks, add-wins) and deletes the
 * live row when the remove's HLC is strictly newer than the row's (equal HLC
 * keeps the row — the add wins ties). An unset addressed at an element that
 * exists under a DIFFERENT (node, schema) is malformed: ignored, like a
 * stale write (deterministic on every replica).
 */
export function applyElementRemove(
  db: StoreDatabase,
  env: Envelope,
  p: OpPayload<"property.unset">,
): void {
  const incoming = winnerFromEnvelope(env);
  const existing = db
    .prepare(
      "SELECT node_id, property_schema_id, value, hlc_physical, hlc_logical, actor_id FROM property_value WHERE id = ?",
    )
    .get(p.elementId!) as
    | {
        node_id: string;
        property_schema_id: string;
        value: string;
        hlc_physical: number;
        hlc_logical: number;
        actor_id: string | null;
      }
    | undefined;
  if (
    existing !== undefined &&
    (existing.node_id !== p.objectId || existing.property_schema_id !== p.propertySchemaId)
  ) {
    return; // malformed addressing — deterministic no-op.
  }

  db.prepare(
    `INSERT INTO property_value_element_tombstone
       (element_id, node_id, property_schema_id, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(element_id) DO UPDATE SET
       node_id = excluded.node_id, property_schema_id = excluded.property_schema_id,
       hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`,
  ).run(
    p.elementId!,
    p.objectId,
    p.propertySchemaId,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
  );

  if (existing === undefined) return;
  const removeWinsByHlc =
    incoming.physical > existing.hlc_physical ||
    (incoming.physical === existing.hlc_physical && incoming.logical > existing.hlc_logical);
  if (!removeWinsByHlc) return; // add-wins ties: the live row stays.
  db.prepare("DELETE FROM property_value WHERE id = ?").run(p.elementId!);
  // PB2 (SCHEMA.md "Node-backed text properties"): unsetting a node-backed
  // text value deletes the carrier block under the same guards as the
  // positional path (child-of-owner, active, non-class, unreferenced).
  trashTextCarrierIfOrphaned(db, p.objectId, p.propertySchemaId, existing.value, env.timestamp);
}

/** The pre-PG5 positional remove (payload WITHOUT elementId) — unchanged. */
export function applyPositionalUnset(
  db: StoreDatabase,
  env: Envelope,
  p: OpPayload<"property.unset">,
): void {
  const incoming = winnerFromEnvelope(env);

  // Upsert the tombstone only when the incoming write wins the slot.
  db.prepare(
    `INSERT INTO property_value_tombstone (node_id, property_schema_id, idx, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id, property_schema_id, idx) DO UPDATE SET
       hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`,
  ).run(p.objectId, p.propertySchemaId, p.idx, env.hlc.physical, env.hlc.logical, env.actorId);

  const rowId = positionalPropertyValueId(p.objectId, p.propertySchemaId, p.idx);
  const existing = db
    .prepare(
      "SELECT value, hlc_physical, hlc_logical, actor_id FROM property_value WHERE id = ?",
    )
    .get(rowId) as
    | { value: string; hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;
  if (existing && compareLww(incoming, rowWinner(existing)) > 0) {
    db.prepare("DELETE FROM property_value WHERE id = ?").run(rowId);
    // PB2 (SCHEMA.md "Node-backed text properties"): unsetting a node-backed
    // text value deletes the carrier block — trash + retention, consistent
    // with node deletion. Guards: the removed value references a node, the
    // target is an active non-class CHILD of the owner, and no other
    // property_value row (any owner/slot, both stored shapes) still
    // references it. Scalar text values (citekey-style) carry no carrier.
    trashTextCarrierIfOrphaned(db, p.objectId, p.propertySchemaId, existing.value, env.timestamp);
  }
}

/**
 * The carrier-deletion half of property.unset (PB2). The value row is
 * already deleted; `removedValueRaw` is its stored JSON. Trashes the
 * now-unreferenced carrier inside the same transaction.
 */
function trashTextCarrierIfOrphaned(
  db: StoreDatabase,
  objectId: string,
  propertySchemaId: string,
  removedValueRaw: string,
  timestamp: string,
): void {
  if (propertySchemaTypeOf(db, propertySchemaId) !== "text") return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(removedValueRaw);
  } catch {
    return;
  }
  const target = nodeRefOfValue(parsed);
  if (target === null) return;
  // Exclusive reference: no other live property_value row (any owner or
  // slot) points at the carrier — both the {nodeId} and the legacy
  // bare-uuid stored shapes.
  const stillReferenced =
    db
      .prepare(
        `SELECT 1 FROM property_value
          WHERE value = ? OR value = ? LIMIT 1`,
      )
      .get(JSON.stringify({ nodeId: target }), JSON.stringify(target)) !== undefined;
  if (stillReferenced) return;
  const carrier = getNodeRow(db, target) as
    | { parent_id: string | null; is_class: number; is_active: number }
    | undefined;
  if (
    !carrier ||
    carrier.parent_id !== objectId ||
    carrier.is_class !== 0 ||
    carrier.is_active !== 1
  ) {
    return;
  }
  const ids = subtreeIds(db, target);
  for (const chunk of inListChunks(ids)) {
    const ph = chunk.map(() => "?").join(",");
    db.prepare(`UPDATE node SET is_active = 0 WHERE id IN (${ph})`).run(...chunk);
  }
  db.prepare(
    "INSERT OR REPLACE INTO trash (node_id, deleted_at, is_permanent) VALUES (?, ?, 0)",
  ).run(target, timestamp);
  // Liveness flip — the trashed carrier never resolves through an alias
  // chain while inactive; re-materialize the touching edge rows.
  reresolveEdgeTargets(db, ids);
  rebuildNodeStats(db, [target, ...ancestorIds(db, target)]);
}

// --- property.assign / property.unassign ----------------------------------------

/**
 * Node-level property ASSIGNMENT (the v1
 * `node_property` lineage): the (node, property) pair declaration WITHOUT a
 * value. Presence row, LWW by the full (hlc, actor) tuple (the
 * class_property row precedent — an older or equal causal stamp is dropped,
 * so concurrent assigns converge on one row). Assignment carries zero
 * availability semantics, but scope stays the sole locality authority: the
 * R3 eligibility check from applyPropertySet runs here too — a scoped schema
 * rejects a node whose class closure misses the list, fail loud. Schema-less
 * writes (unknown schema id) stay unchecked, exactly like property.set.
 */
export function applyPropertyAssign(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "property.assign";
  const p = env.payload as OpPayload<"property.assign">;
  const incoming = winnerFromEnvelope(env);

  const existing = db
    .prepare(
      "SELECT hlc_physical, hlc_logical, actor_id FROM node_property WHERE node_id = ? AND property_schema_id = ?",
    )
    .get(p.objectId, p.propertySchemaId) as
    | { hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;

  if (existing && compareLww(incoming, rowWinner(existing)) <= 0) {
    return summary(opType, [p.objectId], true);
  }

  const schema = propertySchemaRowOf(db, p.propertySchemaId);
  if (schema !== null) {
    const scope = scopeClassIdsOfRow(schema);
    if (scope !== null) {
      const nodeRow = db.prepare("SELECT class_ids FROM node WHERE id = ?").get(p.objectId) as
        | { class_ids: string | null }
        | undefined;
      const carried = nodeRow === undefined ? null : (nodeRow.class_ids ?? null);
      if (!nodeEligibleForSchema(db, carried, scope)) {
        throw new MoveGuardError(
          `${opType}: node ${p.objectId} is not eligible for schema ${p.propertySchemaId} ` +
            "(its classes — extends-aware — do not intersect the schema's scopeClassIds)",
          opType,
        );
      }
    }
  }

  if (!existing) {
    db.prepare(
      `INSERT INTO node_property
         (node_id, property_schema_id, hlc_physical, hlc_logical, actor_id)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(p.objectId, p.propertySchemaId, env.hlc.physical, env.hlc.logical, env.actorId);
  } else {
    db.prepare(
      `UPDATE node_property SET
         hlc_physical = ?, hlc_logical = ?, actor_id = ?
       WHERE node_id = ? AND property_schema_id = ?`,
    ).run(env.hlc.physical, env.hlc.logical, env.actorId, p.objectId, p.propertySchemaId);
  }
  return summary(opType, [p.objectId]);
}

/**
 * Assignment removal: plain DELETE — a presence declaration, last write wins,
 * no tombstone (the class.property.unset precedent). Authored property_value
 * rows are untouched by design: enforcement is never retroactive, an
 * unassigned node's values render as ordinary unbound authored rows.
 */
export function applyPropertyUnassign(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "property.unassign";
  const p = env.payload as OpPayload<"property.unassign">;
  db.prepare("DELETE FROM node_property WHERE node_id = ? AND property_schema_id = ?").run(
    p.objectId,
    p.propertySchemaId,
  );
  return summary(opType, [p.objectId]);
}

/**
 * CLEAR every authored value of one property on a node while KEEPING the
 * assignment (the property.assign companion; the
 * context menu's "Empty property" gesture). Addressed at (node, schema) —
 * ALL values, every idx and every PG5 element.
 *
 * Causality mirrors the per-value removes, applied to each live row: BOTH
 * tombstone families upsert at the empty's (hlc, actor) — the PG5 element
 * tombstone (element-addressed adds stay dead) and the legacy slot
 * tombstone (positional adds stay dead) — and the live row is deleted only
 * when the empty is the strictly newer writer (a concurrent newer set
 * survives). Add-wins on exact HLC ties, exactly like property.unset.
 * Orphaned exclusive text carriers ride the unset's trash contract.
 */
export function applyPropertyEmpty(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "property.empty";
  const p = env.payload as OpPayload<"property.empty">;
  const incoming = winnerFromEnvelope(env);

  const rows = visiblePropertyValueRows(db, p.objectId).filter(
    (row) => row.property_schema_id === p.propertySchemaId,
  );

  const elementTombstone = db.prepare(
    `INSERT INTO property_value_element_tombstone
       (element_id, node_id, property_schema_id, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(element_id) DO UPDATE SET
       node_id = excluded.node_id, property_schema_id = excluded.property_schema_id,
       hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`,
  );
  const slotTombstone = db.prepare(
    `INSERT INTO property_value_tombstone (node_id, property_schema_id, idx, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id, property_schema_id, idx) DO UPDATE SET
       hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`,
  );

  for (const row of rows) {
    elementTombstone.run(
      row.id,
      p.objectId,
      p.propertySchemaId,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
    );
    slotTombstone.run(
      p.objectId,
      p.propertySchemaId,
      row.idx,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
    );
    if (compareLww(incoming, rowWinner(row)) > 0) {
      db.prepare("DELETE FROM property_value WHERE id = ?").run(row.id);
      trashTextCarrierIfOrphaned(
        db,
        p.objectId,
        p.propertySchemaId,
        row.value,
        env.timestamp,
      );
    }
  }

  // The owner's indexed text includes its property values — reindex. Edge
  // rebuild rides along for node-typed values (the property.unset precedent).
  reindexNode(db, p.objectId);
  const emptyEdges = rebuildEdges(db, p.objectId, env.timestamp);
  return summary(opType, [p.objectId, ...emptyEdges.affectedNodeIds]);
}
