import { ChangeSummary, classClosureIntersectsScope, compareLww, contentClassLinkIds, mentionNameResolverIn, propertySchemaRowOf, requireNode, rowWinner, scopeClassIdsOfRow, summary, winnerFromEnvelope } from "./shared.js";
import { recomputeClassIds, recomputeTagIds } from "./object.js";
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
// --- class.* ----------------------------------------------------------------

function upsertClassNode(
  db: StoreDatabase,
  env: Envelope,
  classId: string,
  fields: {
    contentAst?: unknown;
    icon?: string | undefined;
    color?: string | null | undefined;
    parentlessRole?: string | null | undefined;
  },
): void {
  // The class node (is_class = 1) is the structural authority for the
  // class_list read model; the registry row carries class-only config (its
  // `name` column is a denormalized cache of the node's title text — the
  // authority is node.content). Classes are nodes: their title IS their
  // (text-only) content. Node fields update only when the envelope wins the
  // row-level LWW.
  const hasContent = fields.contentAst !== undefined;
  const content = hasContent
    ? JSON.stringify(stringifyContentAst(fields.contentAst as never, undefined, mentionNameResolverIn(db)))
    : null;
  // The INSERT carries the create-time content directly (the LWW-gated
  // UPDATE below can never beat this envelope's own HLC — equal on every
  // clause — so routing create fields through it would silently drop them).
  // Create-time icon/color ride along for the same reason: without them the
  // class node row stays iconless while the registry row carries the glyph,
  // and every effective-icon read (which reads node rows) misses it.
  db.prepare(
    `INSERT OR IGNORE INTO node (
       id, workspace_id, is_class, is_embedded, parent_id, class_ids, name, content,
       icon, color, parentless_role,
       is_active, created_at, updated_at, created_by, updated_by,
       hlc_physical, hlc_logical, actor_id
     ) VALUES (?, ?, 1, 0, NULL, '[]', NULL, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    classId,
    env.workspaceId,
    content ?? "[]",
    fields.icon ?? null,
    fields.color ?? null,
    fields.parentlessRole ?? null,
    env.timestamp,
    env.timestamp,
    env.actorId,
    env.actorId,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
  );
  const sets: string[] = [];
  const values: unknown[] = [];
  if (content !== null) {
    sets.push("content = ?");
    values.push(content);
  }
  if (fields.icon !== undefined) {
    sets.push("icon = ?");
    values.push(fields.icon);
  }
  if (fields.color !== undefined) {
    sets.push("color = ?");
    values.push(fields.color);
  }
  if (fields.parentlessRole !== undefined) {
    sets.push("parentless_role = ?");
    values.push(fields.parentlessRole);
  }
  if (sets.length === 0) return;
  sets.push("updated_at = ?", "updated_by = ?", "hlc_physical = ?", "hlc_logical = ?", "actor_id = ?");
  // Only overwrite node fields when this envelope wins the row LWW.
  db.prepare(
    `UPDATE node SET ${sets.join(", ")}
     WHERE id = ? AND (
       ? > hlc_physical
       OR (? = hlc_physical AND ? > hlc_logical)
       OR (? = hlc_physical AND ? = hlc_logical AND ? > COALESCE(actor_id, ''))
     )`,
  ).run(
    ...values,
    env.timestamp,
    env.actorId,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
    classId,
    env.hlc.physical,
    env.hlc.physical,
    env.hlc.logical,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
  );
}

export function applyClassCreate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.create";
  const p = env.payload as OpPayload<"class.create">;
  // Date-chain class lock (SCHEMA.md "Datetime"): a date node is a journal
  // entry, never a class — declaring it one (fresh or the conversion flip)
  // would sever its identity.
  if (parseDateNodeId(p.classId) !== null) {
    throw new MoveGuardError(
      `${opType}: node ${p.classId} is a date-chain node; it can never be declared a class`,
      opType,
    );
  }
  // Registry `name` is a denormalized cache of the class node's title text
  // (NOT NULL — the empty string is the absent sentinel). A conversion
  // (class.create on an existing node) carries no contentAst: absent fields
  // PRESERVE the stored registry values on re-declaration (COALESCE around a
  // NULLIF sentinel), they never wipe. The fresh INSERT's empty-name case is
  // backfilled from the node's existing title below (title-is-content: the
  // node row is the authority). The conflict arm never touches `active`:
  // archival is log state of its own (object.update / the feature
  // derivation / restore are the revival paths), so a re-issued class.create
  // — the seed/ensure idempotent re-run — must NOT revive an archived class
  // (the source-library archived-by-default seed).
  const titleText = p.contentAst !== undefined ? (plainTextExcerpt(p.contentAst as never) ?? "") : null;
  db.prepare(
    `INSERT INTO class (id, workspace_id, name, icon, color, description, parentless_role, display_template, active, created_at, updated_at)
     VALUES (?, ?, COALESCE(?, ''), ?, ?, NULL, ?, ?, 1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = COALESCE(NULLIF(excluded.name, ''), class.name),
       icon = COALESCE(excluded.icon, class.icon),
       color = COALESCE(excluded.color, class.color),
       description = class.description,
       parentless_role = COALESCE(excluded.parentless_role, class.parentless_role),
       display_template = COALESCE(excluded.display_template, class.display_template),
       updated_at = excluded.updated_at`,
  ).run(
    p.classId,
    env.workspaceId,
    titleText,
    p.icon ?? null,
    p.color ?? null,
    p.parentlessRole ?? null,
    p.displayTemplate ?? null,
    env.timestamp,
    env.timestamp,
  );
  if (titleText === null) {
    // Title-less declaration (the conversion path — a bare classId payload):
    // adopt the node's current title into the fresh registry cache.
    const nodeRow = db.prepare("SELECT content FROM node WHERE id = ?").get(p.classId) as
      | { content: string }
      | undefined;
    let derived = "";
    try {
      derived = plainTextExcerpt(JSON.parse(nodeRow?.content ?? "[]") as never) ?? "";
    } catch {
      derived = "";
    }
    db.prepare("UPDATE class SET name = ? WHERE id = ? AND name = ''").run(derived, p.classId);
  }
  upsertClassNode(db, env, p.classId, {
    contentAst: p.contentAst,
    icon: p.icon,
    color: p.color,
    parentlessRole: p.parentlessRole,
  });
  // Conversion:
  // class.create on an EXISTING node DECLARES that node a class — the node
  // row was INSERT OR IGNOREed above, which never flips the identity bit.
  // The flip is the whole capability: is_class = 1, classes-are-roots (the
  // parent edge + its child-order row drop), the embedding flag cleared. The
  // node's title/icon/color stay LWW-gated above (an absent payload field
  // preserves them — conversion carries no content unless sent). Membership
  // and the node's own children are untouched (classes are containers).
  // Applied unconditionally: declaration is structural, not a row-field race
  // (the extends-DAG precedent, object.delete's bit flips).
  const converted = db
    .prepare(
      "UPDATE node SET is_class = 1, is_embedded = 0, parent_id = NULL, updated_at = ?, updated_by = ? " +
        "WHERE id = ? AND is_class = 0",
    )
    .run(env.timestamp, env.actorId, p.classId);
  if (converted.changes > 0) {
    // Incremental descendant_count: the converted class (and its intact
    // subtree) detaches from its parent chain — pre-adjusted BEFORE the
    // child_order delete (the stats.ts maintenance model).
    const priorParents = db
      .prepare("SELECT parent_id FROM node_child_order WHERE child_id = ?")
      .all(p.classId) as { parent_id: string }[];
    const weight = subtreeWeight(db, p.classId);
    for (const { parent_id } of priorParents) {
      adjustAncestorStats(db, getAncestorClosure(db, [parent_id]), -weight);
    }
    db.prepare("DELETE FROM node_child_order WHERE child_id = ?").run(p.classId);
  }
  // Hierarchy self-row: the `class` query condition matches via the closure,
  // so every class needs (id, id) even before any setExtends runs.
  db.prepare(`INSERT OR IGNORE INTO class_hierarchy (class_id, ancestor_id) VALUES (?, ?)`).run(
    p.classId,
    p.classId,
  );
  // Classes are nodes: index the new class so full-text search finds it by
  // title (the picker and global search both rely on this).
  reindexNode(db, p.classId);
  return summary(opType, [p.classId]);
}

export function applyClassUpdate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.update";
  const p = env.payload as OpPayload<"class.update">;
  const sets: string[] = [];
  const values: unknown[] = [];
  if (p.contentAst !== undefined) {
    sets.push("name = ?");
    values.push(plainTextExcerpt(p.contentAst as never) ?? "");
  }
  if (p.icon !== undefined) {
    sets.push("icon = ?");
    values.push(p.icon);
  }
  if (p.color !== undefined) {
    sets.push("color = ?");
    values.push(p.color);
  }
  if (p.description !== undefined) {
    sets.push("description = ?");
    values.push(p.description);
  }
  if (p.parentlessRole !== undefined) {
    sets.push("parentless_role = ?");
    values.push(p.parentlessRole);
  }
  if (p.displayTemplate !== undefined) {
    sets.push("display_template = ?");
    values.push(p.displayTemplate);
  }
  if (sets.length === 0) return summary(opType, [p.classId], true);
  sets.push("updated_at = ?");
  values.push(env.timestamp, p.classId);
  db.prepare(`UPDATE class SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  upsertClassNode(db, env, p.classId, {
    contentAst: p.contentAst,
    icon: p.icon,
    color: p.color,
    parentlessRole: p.parentlessRole,
  });
  // A title change re-renders the class unfindable under its old text —
  // reindex whenever the indexed fields may have changed.
  if (p.contentAst !== undefined) reindexNode(db, p.classId);
  return summary(opType, [p.classId]);
}

/**
 * Class membership removal (class.unassign — SCHEMA.md "Class properties"):
 * the OR-Set remove complement of the re-issued object.create add carrier.
 * The pair is tombstoned (present = 0) with the op's HLC under add-wins
 * gating (the remove's comparator is strictly-greater, the add carrier's
 * greater-or-equal, per the collection_member convention), and
 * `node.class_ids` is recomputed from the surviving present rows. Derived
 * defaults and node_stats need no applier attention: defaults live entirely
 * in the effective read model, and membership touches no stats row. A remove
 * that loses the HLC race to a newer add is written as nothing (the gated
 * upsert no-ops) and membership stands.
 */
export function applyClassUnassign(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.unassign";
  const p = env.payload as OpPayload<"class.unassign">;
  requireNode(db, p.objectId, opType);
  // Date-chain class lock (SCHEMA.md "Datetime"): the precision's system
  // class IS the date node's identity — removing it is illegal. Unassigning
  // a FOREIGN class stays legal: it cleans up a legacy violation rather
  // than freezing one.
  const lockedDateClass = dateChainClassId(p.objectId);
  if (lockedDateClass !== null && p.classId === lockedDateClass) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} is a date-chain node; its ${lockedDateClass} system class cannot be removed`,
      opType,
    );
  }
  // Content-reference lock (the no-divergence law):
  // the stored content still carries an inline class_link to this class —
  // unassigning would strand a live reference. The removal gesture strips
  // the links FIRST (strip-then-unassign, envelope order); a raw
  // class.unassign refuses rather than silently diverging — loud failure,
  // never applied, the write-time-impossible law.
  const contentRow = db.prepare("SELECT content FROM node WHERE id = ?").get(p.objectId) as
    | { content: string }
    | undefined;
  if (contentRow !== undefined && contentClassLinkIds(JSON.parse(contentRow.content)).includes(p.classId)) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} content references class ${p.classId} inline — remove the inline links first`,
      opType,
    );
  }
  db.prepare(
    `INSERT INTO class_member_set (node_id, class_id, present, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, 0, ?, ?, ?)
     ON CONFLICT(node_id, class_id) DO UPDATE SET
       present = 0, hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`,
  ).run(p.objectId, p.classId, env.hlc.physical, env.hlc.logical, env.actorId);
  recomputeClassIds(db, p.objectId);
  return summary(opType, [p.objectId]);
}

/**
 * Class ORDER (class.reorder): display-only user ordering, LWW-by-arrival —
 * the applier is deterministic per op order, so convergent replicas agree.
 * The class_ids projection merges: ordered members first, then unlisted
 * members sorted by id (recomputeClassIds).
 */
export function applyClassReorder(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.reorder";
  const p = env.payload as OpPayload<"class.reorder">;
  requireNode(db, p.objectId, opType);
  db.prepare("UPDATE node SET class_order = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(
    JSON.stringify(p.classIds),
    env.timestamp,
    env.actorId,
    p.objectId,
  );
  recomputeClassIds(db, p.objectId);
  return summary(opType, [p.objectId]);
}

/**
 * Tag removal (tag.unassign): the OR-Set remove complement of the re-issued
 * object.create add carrier — identical gating to class.unassign, own table.
 */
export function applyTagUnassign(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "tag.unassign";
  const p = env.payload as OpPayload<"tag.unassign">;
  requireNode(db, p.objectId, opType);
  db.prepare(
    `INSERT INTO tag_member_set (node_id, tag_id, present, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, 0, ?, ?, ?)
     ON CONFLICT(node_id, tag_id) DO UPDATE SET
       present = 0, hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id > COALESCE(actor_id, ''))`,
  ).run(p.objectId, p.tagId, env.hlc.physical, env.hlc.logical, env.actorId);
  recomputeTagIds(db, p.objectId);
  // Tags project into the edge index (the "tags are links" ruling): the
  // untag re-derives the node's edges; the affected targets ride the summary
  // for the scope-classed invalidation, exactly like property writes.
  const unsetEdges = rebuildEdges(db, p.objectId, env.timestamp);
  return summary(opType, [p.objectId, ...unsetEdges.affectedNodeIds]);
}

/**
 * Full, deterministic rebuild of the class_hierarchy closure from the
 * class_extends edge set (m2m: multiple parents per class, per the designed
 * model). Recompute-from-scratch for the whole
 * table on every setExtends — the class count is small (system seed ~30),
 * correctness and wipe -> replay -> byte-identity dominate any incremental
 * bookkeeping. Rows are inserted per class in sorted id order with sorted
 * ancestor order, so replay converges to identical bytes. The closure is a
 * pure set (no order, no depth) — diamond resolution happens at read time
 * in the bindings read model. Historical cycles terminate via the visited
 * set instead of looping.
 *
 * EVERY class row participates — archival (`class.active = 0`, the
 * gallery/picker visibility bit) is NOT an absence: an archived class must
 * still resolve through extends for class:/classAny queries, the
 * family-members read, scope eligibility, and the effective-properties
 * reach. The default reads filter the bit;
 * the closure never does.
 */
function rebuildClassHierarchy(db: StoreDatabase): void {
  const classes = db
    .prepare("SELECT id FROM class ORDER BY id")
    .all() as { id: string }[];
  const parentsById = new Map<string, string[]>();
  const edges = db
    .prepare("SELECT class_id, parent_class_id FROM class_extends ORDER BY class_id, parent_class_id")
    .all() as { class_id: string; parent_class_id: string }[];
  for (const edge of edges) {
    const list = parentsById.get(edge.class_id);
    if (list) list.push(edge.parent_class_id);
    else parentsById.set(edge.class_id, [edge.parent_class_id]);
  }
  const insert = db.prepare(
    "INSERT OR IGNORE INTO class_hierarchy (class_id, ancestor_id) VALUES (?, ?)",
  );
  db.exec("DELETE FROM class_hierarchy");
  for (const c of classes) {
    const ancestors = new Set<string>();
    const visited = new Set([c.id]);
    // BFS over the parent sets; the visited set terminates historical cycles.
    const queue = [...(parentsById.get(c.id) ?? [])];
    while (queue.length > 0) {
      const cursor = queue.shift()!;
      if (visited.has(cursor)) continue;
      visited.add(cursor);
      ancestors.add(cursor);
      queue.push(...(parentsById.get(cursor) ?? []));
    }
    insert.run(c.id, c.id);
    for (const ancestorId of [...ancestors].sort()) insert.run(c.id, ancestorId);
  }
}

export function applyClassSetExtends(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.setExtends";
  const p = env.payload as OpPayload<"class.setExtends">;
  requireNode(db, p.classId, opType);

  // System-extends lock (SCHEMA.md "Class properties"): a system class's
  // extends mapping is seeded platform structure — the feature-toggle cascade
  // (systemClassAncestors) and binding inheritance (the class_extends walk)
  // both derive from it. The payload's parent set must EQUAL the seeded set
  // (compared as sets — the seed/ensure re-issue convergence path); any
  // deviation fails loud and is never applied. System classes without seeded
  // parents are frozen to the empty set. User classes stay freely extensible,
  // including onto system bases.
  const seededParents = SYSTEM_CLASS_EXTENDS_IDS[p.classId];
  if (seededParents !== undefined) {
    const next = new Set(p.parentClassIds);
    const seeded = new Set(seededParents);
    const same = next.size === seeded.size && [...next].every((id) => seeded.has(id));
    if (!same) {
      const fmt = (ids: Set<string>) => [...ids].sort().join(", ");
      throw new SystemExtendsLockError(
        `${opType}: system class ${p.classId} has a frozen extends mapping; ` +
          `payload parents [${fmt(next)}] deviate from the seeded set [${fmt(seeded)}]`,
        opType,
      );
    }
  }

  for (const parentClassId of p.parentClassIds) {
    requireNode(db, parentClassId, opType);
    if (parentClassId === p.classId) {
      throw new CycleError(`${opType}: class ${p.classId} cannot extend itself`, opType);
    }
    // A cycle forms when the class is already an ancestor of one of its new
    // parents. The check runs against the pre-write closure, so multi-hop
    // cycles across several parents are covered too.
    const cycle = db
      .prepare("SELECT 1 FROM class_hierarchy WHERE class_id = ? AND ancestor_id = ? LIMIT 1")
      .get(parentClassId, p.classId);
    if (cycle) {
      throw new CycleError(
        `${opType}: class ${p.classId} is already an ancestor of ${parentClassId}; extends would cycle`,
        opType,
      );
    }
  }

  // Replace semantics: the payload array IS the class's full parent set —
  // drop every previous edge, then insert the new ones (dedup via the PK).
  // An empty array detaches all parents.
  db.prepare("DELETE FROM class_extends WHERE class_id = ?").run(p.classId);
  const insertEdge = db.prepare(
    "INSERT OR IGNORE INTO class_extends (class_id, parent_class_id) VALUES (?, ?)",
  );
  for (const parentClassId of p.parentClassIds) {
    insertEdge.run(p.classId, parentClassId);
  }
  db.prepare("UPDATE class SET updated_at = ? WHERE id = ?").run(env.timestamp, p.classId);
  rebuildClassHierarchy(db);
  return summary(opType, [p.classId]);
}

// --- class.property.* ---------------------------------------------------------
//
// Binding rows on `class_property` (SCHEMA.md "Class properties"): the
// genuinely per-class mechanics ONLY — today `active`, the soft-unbind
// flag, `pinned`, the binary tier flag (pinned properties render
// first, alphabetical within each tier — a classification, never a stored
// order), and `showInNodeRows`, the binary node-row preview flag (a flagged
// binding's property value renders in the node's row, not only in the
// properties panel; absent = false): the render contracts
// (readonly/hideWhenEmpty/display) moved to the property schema
//, `required`/`defaultValue` left the binding
// entirely (`required` retired outright,`defaultValue` moved
// to the schema, one global default per property), and `sequence` retired
// outright (class panels render alphabetically by property
// name, a pure read-time derivation in effective.ts). Row-level LWW by
// envelope HLC; on update the payload PATCHES the row — omitted fields keep
// their existing values. Defaults are never materialized into
// property_value; the effective-values read model (effective.ts) derives the
// schema's default at query time — and skips INACTIVE rows entirely (PC4:
// soft-unbind, the row survives).

export function applyClassPropertySet(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.property.set";
  const p = env.payload as OpPayload<"class.property.set">;
  const incoming = winnerFromEnvelope(env);

  const existing = db
    .prepare(
      "SELECT hlc_physical, hlc_logical, actor_id FROM class_property WHERE class_id = ? AND property_schema_id = ?",
    )
    .get(p.classId, p.propertySchemaId) as
    | { hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;

  if (existing && compareLww(incoming, rowWinner(existing)) <= 0) {
    return summary(opType, [p.classId], true);
  }

  // R5: dead config is rejected — a binding on a
  // schema whose scope EXCLUDES the class is provably inert (the effective
  // read suppresses its default under R4), so the write fails loud. The
  // class's own extends closure counts: a class scoped to an ANCESTOR of the
  // binding class still binds (subclass instances are eligible via the
  // ancestor). Schema-less writes (unknown schema id) stay unchecked.
  {
    const schema = propertySchemaRowOf(db, p.propertySchemaId);
    if (schema !== null) {
      const scope = scopeClassIdsOfRow(schema);
      if (!classClosureIntersectsScope(db, [p.classId], scope)) {
        throw new MoveGuardError(
          `${opType}: schema ${p.propertySchemaId} is scoped to classes that exclude ${p.classId} — ` +
            "the binding would be inert (scope is the sole locality authority)",
          opType,
        );
      }
    }
  }

  const active = p.active === undefined ? null : p.active ? 1 : 0;
  const pinned = p.pinned === undefined ? null : p.pinned ? 1 : 0;
  const showInNodeRows = p.showInNodeRows === undefined ? null : p.showInNodeRows ? 1 : 0;

  if (!existing) {
    db.prepare(
      `INSERT INTO class_property
         (class_id, property_schema_id, active, pinned, show_in_node_rows,
          hlc_physical, hlc_logical, actor_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.classId,
      p.propertySchemaId,
      active ?? 1,
      pinned ?? 0,
      showInNodeRows ?? 0,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
    );
  } else {
    // Partial update: COALESCE keeps the stored value for omitted fields
    // (present fields update, including explicit false).
    db.prepare(
      `UPDATE class_property SET
         active = COALESCE(?, active),
         pinned = COALESCE(?, pinned),
         show_in_node_rows = COALESCE(?, show_in_node_rows),
         hlc_physical = ?, hlc_logical = ?, actor_id = ?
       WHERE class_id = ? AND property_schema_id = ?`,
    ).run(
      active,
      pinned,
      showInNodeRows,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
      p.classId,
      p.propertySchemaId,
    );
  }
  return summary(opType, [p.classId]);
}

/**
 * Binding removal: plain DELETE — a config row, last write wins, no tombstone
 * (SCHEMA.md). The read model stops deriving the schema's default for the
 * class's nodes; authored property_value rows are untouched by design.
 */
export function applyClassPropertyUnset(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "class.property.unset";
  const p = env.payload as OpPayload<"class.property.unset">;
  db.prepare("DELETE FROM class_property WHERE class_id = ? AND property_schema_id = ?").run(
    p.classId,
    p.propertySchemaId,
  );
  return summary(opType, [p.classId]);
}
