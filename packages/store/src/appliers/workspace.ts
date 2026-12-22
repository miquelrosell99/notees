import { ChangeSummary, compareLww, rowWinner, summary, winnerFromEnvelope } from "./shared.js";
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
// --- workspace.feature.* ---------------------------------------------------------
//
// Per-workspace feature toggles: LWW by (workspaceId, feature) on
// the envelope (hlc, actor) — the winning row lands in `workspace_feature`
// and the applier derives the membership-preserving archival of the
// feature's managed system classes from it. Toggle-off is hide-surfaces-
// keep-data (F3): `class.active` + the class node's `is_active` flip,
// `class_member_set` rows NEVER touched (membership rides).
// An absent row means ENABLED (F2): the empty table is the all-ON default,
// so pre-toggle workspaces converge with zero migration. An object.delete
// addressed at a family base class is ROUTED here (the retired class.delete
// op's F4 rule, moved into the object.delete applier): applied as a
// feature-disable so the Features setting is the single archive path for
// the families. The `journal` toggle gates SURFACES only (the journal nav
// view, Today-page management) — the date classes stay always-on and it
// derives no class bits (isFamilyFeature is the guard).

/**
 * LWW-write one feature row. Returns true when the incoming envelope won
 * (the row was written); false when a newer (hlc, actor) row already stood
 * (the toggle is dropped, exactly like a stale property.set). `settings`
 * rides the same comparator: the winning payload's record is stored as
 * JSON text, and a winning payload WITHOUT settings stores NULL (absent —
 * distinct from '{}'), which the read paths surface as undefined.
 */
export function lwwWriteFeatureRow(
  db: StoreDatabase,
  env: Envelope,
  feature: WorkspaceFeature,
  enabled: boolean,
  settings: Record<string, unknown> | undefined,
): boolean {
  const existing = db
    .prepare(
      "SELECT hlc_physical, hlc_logical, actor_id FROM workspace_feature WHERE workspace_id = ? AND feature = ?",
    )
    .get(env.workspaceId, feature) as
    | { hlc_physical: number; hlc_logical: number; actor_id: string | null }
    | undefined;
  if (existing && compareLww(winnerFromEnvelope(env), rowWinner(existing)) <= 0) {
    return false;
  }
  db.prepare(
    `INSERT INTO workspace_feature (workspace_id, feature, enabled, settings, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, feature) DO UPDATE SET
       enabled = excluded.enabled, settings = excluded.settings,
       hlc_physical = excluded.hlc_physical,
       hlc_logical = excluded.hlc_logical, actor_id = excluded.actor_id`,
  ).run(
    env.workspaceId,
    feature,
    enabled ? 1 : 0,
    settings === undefined ? null : JSON.stringify(settings),
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
  );
  return true;
}

/**
 * Re-derive the archival bits for one family's full class set (base +
 * extends-children) from the CURRENT feature rows. Each class's bit is the
 * AND of its gating features (own feature when it is a family base, plus
 * every managed ancestor's — gatingFeaturesForClass): re-enabling EVENTS
 * must not un-archive a MEETINGS-off meeting, so a blind family-wide flip
 * is wrong under the cascade; per-class re-derivation is idempotent,
 * membership-preserving, and convergent (pure active-bit projection —
 * updated_at is deliberately NOT bumped: the toggles' HLCs live on the
 * workspace_feature rows, and a wall-of-envelope timestamp here would
 * diverge under reversed delivery of racing toggles).
 */
export function deriveFamilyClassBits(db: StoreDatabase, workspaceId: string, feature: FamilyFeature): void {
  for (const name of familyClassNames(feature)) {
    const enabled = gatingFeaturesForClass(name).every((f) =>
      featureEnabledNow(db, workspaceId, f),
    );
    const classId = SYSTEM_CLASS_UUIDS[name];
    db.prepare("UPDATE class SET active = ? WHERE id = ?").run(enabled ? 1 : 0, classId);
    // The class NODE flip is what pickers/search/class hubs filter on
    // (node.is_active = 1). Node-row HLC columns stay untouched — the flip
    // is a derived projection of the toggles, not a content write.
    db.prepare("UPDATE node SET is_active = ? WHERE id = ? AND is_class = 1").run(
      enabled ? 1 : 0,
      classId,
    );
    // The flip gates alias-chain resolution (the walk is live-aware) —
    // re-materialize the edge rows whose chains touch the class node.
    reresolveEdgeTargets(db, [classId]);
  }
}

/**
 * The `tasks` enable path (constraint 5 — closes the "task property
 * schemas never authored" gap): author the task class + the six
 * property schemas + their bindings at the fixed seed ids. Purely additive
 * (INSERT OR IGNORE everywhere) so a client-authored family (the web
 * ensureTaskFamily, random option ids) or a server-seeded one is never
 * clobbered — first writer wins, convergent on the single global log. The
 * authored rows are a deterministic function of the enable op, so wipe ->
 * replay stays byte-identical. The rows are inserted ACTIVE; the caller
 * normalizes the archival bit afterwards (see applyWorkspaceFeatureSet).
 */
function ensureTaskFamilyRows(db: StoreDatabase, env: Envelope): void {
  const classId = SYSTEM_CLASS_UUIDS.task;
  const title = JSON.stringify([{ type: "text", text: "Task" }]);
  db.prepare(
    `INSERT OR IGNORE INTO node (
       id, workspace_id, is_class, is_embedded, parent_id, class_ids, name, content,
       icon, color, is_active, created_at, updated_at, created_by, updated_by,
       hlc_physical, hlc_logical, actor_id
     ) VALUES (?, ?, 1, 0, NULL, '[]', NULL, ?, ?, NULL, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    classId,
    env.workspaceId,
    title,
    SYSTEM_CLASS_ICONS.task,
    env.timestamp,
    env.timestamp,
    env.actorId,
    env.actorId,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
  );
  db.prepare(
    `INSERT OR IGNORE INTO class (id, workspace_id, name, icon, color, description, active, created_at, updated_at)
     VALUES (?, ?, 'Task', ?, NULL, NULL, 1, ?, ?)`,
  ).run(classId, env.workspaceId, SYSTEM_CLASS_ICONS.task, env.timestamp, env.timestamp);
  db.prepare("INSERT OR IGNORE INTO class_hierarchy (class_id, ancestor_id) VALUES (?, ?)").run(
    classId,
    classId,
  );
  for (const entry of TASK_FAMILY_SEED) {
    const schemaId = SYSTEM_PROPERTY_UUIDS[entry.property];
    db.prepare(
      `INSERT OR IGNORE INTO property_schema
         (id, workspace_id, name, type, multi, icon, scope_class_ids, options, target_class_filter,
          date_precision, date_qualified, display, active, created_at, updated_at, default_value)
       VALUES (?, ?, ?, ?, 0, NULL, ?, ?, NULL, NULL, NULL, ?, 1, ?, ?, ?)`,
    ).run(
      schemaId,
      env.workspaceId,
      entry.name,
      entry.type,
      // Global scope (the
      // whole task family is reusable, Status explicitly so): NULL
      // scope_class_ids; the family binds the task class below (bindings
      // are per-class config, zero availability semantics).
      null,
      JSON.stringify([...(entry.options ?? [])]),
      entry.display ?? null,
      env.timestamp,
      env.timestamp,
      // The column stores JSON (the propertySchema.create/update appliers
      // stringify) — the ensure must match or reads parse the raw string.
      entry.defaultValue !== undefined ? JSON.stringify(entry.defaultValue) : null,
    );
    db.prepare(
      `INSERT OR IGNORE INTO class_property
         (class_id, property_schema_id, pinned, show_in_node_rows,
          hlc_physical, hlc_logical, actor_id)
       VALUES (?, ?, ?, ?, 0, 0, NULL)`,
    ).run(classId, schemaId, entry.pinned === true ? 1 : 0, entry.showInNodeRows === true ? 1 : 0);
  }
  // The`repeat` recurrence binding: the repeat SCHEMA and
  // the EVENT-side binding ride the seed envelopes (new workspaces) and
  // the live-workspace migration — only the task side self-heals here, so
  // every tasks-enabled store binds repeat on task. Seeds UNPINNED + no
  // node-row preview (lands in no declared pin set or preview set); HLC
  // zeroed like the family rows above (a deterministic function of the
  // enable op).
  db.prepare(
    `INSERT OR IGNORE INTO class_property
       (class_id, property_schema_id, pinned, show_in_node_rows,
        hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, 0, 0, 0, 0, NULL)`,
  ).run(SYSTEM_CLASS_UUIDS.task, SYSTEM_PROPERTY_UUIDS.repeat);
  reindexNode(db, classId);
}

/** Read the current (winning) feature row's enabled bit — absent = enabled (F2). */
function featureEnabledNow(db: StoreDatabase, workspaceId: string, feature: WorkspaceFeature): boolean {
  const row = db
    .prepare("SELECT enabled FROM workspace_feature WHERE workspace_id = ? AND feature = ?")
    .get(workspaceId, feature) as { enabled: number } | undefined;
  return row === undefined || row.enabled === 1;
}

export function applyWorkspaceFeatureSet(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "workspace.feature.set";
  const p = env.payload as OpPayload<"workspace.feature.set">;
  // Family toggles derive class archival bits; the journal toggle gates
  // SURFACES only (the date classes stay always-on) — no family, no
  // derivation, just the LWW row.
  const family = isFamilyFeature(p.feature) ? p.feature : null;
  const wrote = lwwWriteFeatureRow(db, env, p.feature, p.enabled, p.settings);
  if (wrote && family !== null) {
    deriveFamilyClassBits(db, env.workspaceId, family);
  }
  // The ensure rides every enable PAYLOAD (not only the LWW winner): both
  // delivery orders of a racing toggle pair must author the identical row
  // set — the family re-derivation below normalizes the archival bits to
  // the CURRENT row state on every path.
  if (p.enabled && p.feature === "tasks") {
    ensureTaskFamilyRows(db, env);
    deriveFamilyClassBits(db, env.workspaceId, "tasks");
  }
  return summary(opType, wrote && family !== null ? managedClassIds(family) : [], !wrote);
}

// --- workspace.key.rotate -----------------------------------------------------

/** app_meta key holding the workspace's monotonic active key epoch. */
export function workspaceActiveKeyEpochMetaKey(workspaceId: string): string {
  return `workspace:${workspaceId}:activeKeyEpoch`;
}

/** The workspace's active key epoch projected from `workspace.key.rotate` (0 before any rotation). */
export function getWorkspaceActiveKeyEpoch(db: StoreDatabase, workspaceId: string): number {
  const row = db
    .prepare("SELECT value FROM app_meta WHERE key = ?")
    .get(workspaceActiveKeyEpochMetaKey(workspaceId)) as { value: string } | undefined;
  if (row === undefined) return 0;
  try {
    const parsed = JSON.parse(row.value) as { epoch?: unknown };
    return typeof parsed.epoch === "number" && Number.isInteger(parsed.epoch) ? parsed.epoch : 0;
  } catch {
    return 0;
  }
}

/**
 * Key-free rotation marker: advances the workspace's active epoch
 * monotonically (stale/duplicate markers are ignored). Wraps never ride the
 * log — clients fetch their new epoch wrap from the member key route.
 */
export function applyWorkspaceKeyRotate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "workspace.key.rotate";
  const p = env.payload as OpPayload<"workspace.key.rotate">;
  if (p.newEpoch <= getWorkspaceActiveKeyEpoch(db, env.workspaceId)) {
    return summary(opType, [], true);
  }
  db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)").run(
    workspaceActiveKeyEpochMetaKey(env.workspaceId),
    JSON.stringify({ epoch: p.newEpoch, reason: p.reason, actorId: env.actorId, hlc: env.hlc }),
  );
  return summary(opType, []);
}

// --- workspace.capability.set (subtree capability keys) -----------------------

export interface SubtreeCapabilityRow {
  workspaceId: string;
  keyId: string;
  rootNodeId: string;
  role: "read" | "edit" | "revoked";
  hlcPhysical: number;
  hlcLogical: number;
  actorId: string | null;
}

export function getSubtreeCapability(
  db: StoreDatabase,
  workspaceId: string,
  keyId: string,
): SubtreeCapabilityRow | undefined {
  const row = db
    .prepare(
      `SELECT workspace_id, key_id, root_node_id, role, hlc_physical, hlc_logical, actor_id
       FROM subtree_capability WHERE workspace_id = ? AND key_id = ?`,
    )
    .get(workspaceId, keyId) as
    | {
        workspace_id: string;
        key_id: string;
        root_node_id: string;
        role: "read" | "edit" | "revoked";
        hlc_physical: number;
        hlc_logical: number;
        actor_id: string | null;
      }
    | undefined;
  if (row === undefined) return undefined;
  return {
    workspaceId: row.workspace_id,
    keyId: row.key_id,
    rootNodeId: row.root_node_id,
    role: row.role,
    hlcPhysical: row.hlc_physical,
    hlcLogical: row.hlc_logical,
    actorId: row.actor_id,
  };
}

export function applyWorkspaceCapabilitySet(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "workspace.capability.set";
  const p = env.payload as OpPayload<"workspace.capability.set">;
  const existing = getSubtreeCapability(db, env.workspaceId, p.keyId);
  if (
    existing !== undefined &&
    compareLww(winnerFromEnvelope(env), {
      physical: existing.hlcPhysical,
      logical: existing.hlcLogical,
      actor: existing.actorId ?? "",
    }) <= 0
  ) {
    return summary(opType, [], true);
  }
  db.prepare(
    `INSERT INTO subtree_capability (workspace_id, key_id, root_node_id, role, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, key_id) DO UPDATE SET
       root_node_id = excluded.root_node_id,
       role = excluded.role,
       hlc_physical = excluded.hlc_physical,
       hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id`,
  ).run(env.workspaceId, p.keyId, p.rootNodeId, p.role, env.hlc.physical, env.hlc.logical, env.actorId);
  return summary(opType, [p.rootNodeId]);
}

/** True when `nodeId` IS `rootNodeId` or lies in its descendant closure (parent walk, ≤64 hops). */
export function isNodeInSubtree(db: StoreDatabase, rootNodeId: string, nodeId: string): boolean {
  let current: string | null = nodeId;
  for (let hops = 0; current !== null && hops < 64; hops += 1) {
    if (current === rootNodeId) return true;
    const row = db.prepare("SELECT parent_id FROM node WHERE id = ?").get(current) as
      | { parent_id: string | null }
      | undefined;
    current = row?.parent_id ?? null;
  }
  return false;
}

/**
 * Pick the subtree keyId an outgoing write should seal under: the deepest
 * active `"edit"` capability root covering EVERY candidate id (the op's
 * affected nodes plus any new/move destination parent). Returns undefined
 * when no single active edit subtree covers the whole write (the write then
 * seals under the workspace epoch key).
 */
export function resolveSubtreeKeyId(
  db: StoreDatabase,
  workspaceId: string,
  candidateNodeIds: readonly string[],
): string | undefined {
  if (candidateNodeIds.length === 0) return undefined;
  const rows = db
    .prepare(
      `SELECT key_id, root_node_id FROM subtree_capability
       WHERE workspace_id = ? AND role = 'edit' ORDER BY hlc_physical DESC, hlc_logical DESC`,
    )
    .all(workspaceId) as Array<{ key_id: string; root_node_id: string }>;
  let best: { keyId: string; depth: number } | undefined;
  for (const row of rows) {
    if (!candidateNodeIds.every((id) => isNodeInSubtree(db, row.root_node_id, id))) continue;
    const depthRow = db
      .prepare(
        `WITH RECURSIVE up(id, d) AS (
           SELECT id, 0 FROM node WHERE id = ?
           UNION ALL
           SELECT n.parent_id, up.d + 1 FROM node n JOIN up ON n.id = up.id WHERE n.parent_id IS NOT NULL
         ) SELECT MAX(d) AS depth FROM up`,
      )
      .get(row.root_node_id) as { depth: number | null };
    const depth = depthRow?.depth ?? 0;
    if (best === undefined || depth > best.depth) {
      best = { keyId: row.key_id, depth };
    }
  }
  return best?.keyId;
}
