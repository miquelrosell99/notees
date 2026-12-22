import { CLASS_MEMBER_UPSERT_SQL, ChangeSummary, RenderRow, allocateChildPosition, ancestorIds, compareLww, contentClassLinkIds, getNodeRow, isPageRow, mentionNameResolverIn, requireNode, rowIsParentlessBlock, rowWinner, subtreeIds, subtreeIdsDepthDesc, summary, winnerFromEnvelope } from "./shared.js";
import { deriveFamilyClassBits, lwwWriteFeatureRow } from "./workspace.js";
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
export function applyObjectCreate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "object.create";
  const p = env.payload as OpPayload<"object.create">;
  const parentId = p.parentId ?? null;
  // Embedding flag (Revision 12): the payload may carry isEmbedded; the
  // applier defaults it by context — embedded is the default for a parented
  // node (its content belongs to the parent's body, block chrome), a
  // parentless one is standalone (document chrome by the second cascade
  // branch; the flag is stored but unread). Demotion/promotion is the
  // 1→0 / 0→1 toggle.
  const isEmbedded = p.isEmbedded === undefined ? (parentId === null ? 0 : 1) : p.isEmbedded ? 1 : 0;
  // Date-chain journal role (SCHEMA.md "Datetime"): the isEmbedded bit is
  // platform-fixed on a date node — it renders with document chrome — so the
  // bit is BORN 0 regardless of the payload or the parented default. A
  // flag-omitting writer therefore cannot nest the journal page as an inline
  // block (the exact corruption class the store v42 migration scrubs from
  // pre-guard rows); the payload's demote/promote claim is not user-reachable
  // state on the chain, at birth exactly as on update.
  const effectiveEmbedded = parseDateNodeId(p.objectId) !== null ? 0 : isEmbedded;
  // Content-asserted membership (the no-divergence law): an embedded block keeps the rich stream, so its class_link
  // tokens class the node; a document-chrome node's content flattens to
  // text-only below (by construction — nothing to assert there).
  const linkClassIds = effectiveEmbedded === 0 ? [] : contentClassLinkIds(p.contentAst);
  // Date-chain class lock (SCHEMA.md "Datetime"): a date node's class set is
  // FIXED to its precision's system class. The re-issued object.create is
  // the OR-Set add carrier (class.assign rides it, also on an existing id),
  // so the guard runs BEFORE the membership seeding and the re-create early
  // return below — and over the content-asserted ids too.
  const lockedDateClass = dateChainClassId(p.objectId);
  if (lockedDateClass !== null) {
    for (const classId of [...p.classIds, ...linkClassIds]) {
      if (classId !== lockedDateClass) {
        throw new MoveGuardError(
          `${opType}: node ${p.objectId} is a date-chain node; it can only carry the ${lockedDateClass} system class`,
          opType,
        );
      }
    }
  }
  const ts = env.timestamp;
  // Content flatten invariant (SCHEMA.md): document-chrome nodes (is_class
  // or is_embedded = 0) carry text-only content; an embedded block keeps the
  // full rich token stream.
  const content = JSON.stringify(
    effectiveEmbedded === 0 ? stringifyContentAst(p.contentAst as never, undefined, mentionNameResolverIn(db)) : (p.contentAst ?? []),
  );

  // Seed OR-Set membership from the payload's classIds (add-wins per pair,
  // HLC-gated; concurrent creates on the same id are the designed carrier
  // for class membership — see conflicts.ts class_conflict). The add's
  // comparator is >= on the actor tiebreak so an exact-HLC add beats a
  // class.unassign remove in either delivery order (the remove's is > — the
  // collection_member convention).
  const memberUpsert = db.prepare(
    `INSERT INTO class_member_set (node_id, class_id, present, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, 1, ?, ?, ?)
     ON CONFLICT(node_id, class_id) DO UPDATE SET
       present = 1, hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
       actor_id = excluded.actor_id
     WHERE excluded.hlc_physical > hlc_physical
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
        OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
            AND excluded.actor_id >= COALESCE(actor_id, ''))`,
  );
const tagMemberUpsert = db.prepare(
  `INSERT INTO tag_member_set (node_id, tag_id, present, hlc_physical, hlc_logical, actor_id)
   VALUES (?, ?, 1, ?, ?, ?)
   ON CONFLICT(node_id, tag_id) DO UPDATE SET
     present = 1, hlc_physical = excluded.hlc_physical, hlc_logical = excluded.hlc_logical,
     actor_id = excluded.actor_id
   WHERE excluded.hlc_physical > hlc_physical
      OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical > hlc_logical)
      OR (excluded.hlc_physical = hlc_physical AND excluded.hlc_logical = hlc_logical
          AND excluded.actor_id > COALESCE(actor_id, ''))`,
);

  // First create wins for duplicate node ids (INSERT OR IGNORE): re-issuing
  // object.create on an existing id must not touch the TREE — the earlier
  // half-apply added a second node_child_order row under the new parent while
  // node.parent_id stayed stale, rendering the node under TWO parents. The
  // re-create returns before every tree side effect (child_order, search,
  // edges, stats); the one exception is the classIds OR-Set seed above, the
  // convergence carrier for concurrent creates (it cannot move the node).
  // A fresh insert must be a plain INSERT: OR IGNORE would also swallow the
  // placement CHECKs, and SCHEMA.md demands those surface as typed errors.
  const existingRow = db
    .prepare("SELECT class_ids, tag_ids FROM node WHERE id = ?")
    .get(p.objectId) as { class_ids: string | null; tag_ids: string | null } | undefined;
  const alreadyExists = existingRow !== undefined;
  if (alreadyExists) {
    const memberClassIds = [...p.classIds, ...linkClassIds];
    for (const classId of memberClassIds) {
      memberUpsert.run(p.objectId, classId, env.hlc.physical, env.hlc.logical, env.actorId);
    }
    if (memberClassIds.length > 0) recomputeClassIds(db, p.objectId);
    for (const tagId of p.tagIds) {
      tagMemberUpsert.run(p.objectId, tagId, env.hlc.physical, env.hlc.logical, env.actorId);
    }
    let edgeAffected: string[] = [];
    if (p.tagIds.length > 0) {
      recomputeTagIds(db, p.objectId);
      // Tags project into the edge index (the "tags are links" ruling): a
      // tag add on the convergence carrier re-derives the node's edges even
      // though every other tree side effect stays skipped on the re-create.
      edgeAffected = rebuildEdges(db, p.objectId, env.timestamp).affectedNodeIds;
    }
    const afterRow = db
      .prepare("SELECT class_ids, tag_ids FROM node WHERE id = ?")
      .get(p.objectId) as { class_ids: string | null; tag_ids: string | null };
    const stateChanged =
      existingRow.class_ids !== afterRow.class_ids || existingRow.tag_ids !== afterRow.tag_ids;
    return {
      ...summary(opType, [p.objectId, ...memberClassIds, ...p.tagIds, ...edgeAffected], true),
      ...(stateChanged ? { stateChanged: true } : {}),
    };
  }

  if (parentId !== null) {
    const parent = getNodeRow(db, parentId);
    if (!parent) {
      throw new NotFoundError(`${opType}: parent ${parentId} does not exist`, opType);
    }
    // Classes are containers (spec I4): a class parent is legal for
    // non-class children — which is all object.create can make (is_class
    // stays 0; class declaration remains the class.create op).
    // Parent-page condition: the standalone role
    // is only effective under a page parent — claiming it under a class or
    // a block parent establishes an illegal parented state and fails loud.
    // (A parented default is embedded = 1, so isEmbedded === 0 here is
    // always an explicit claim.)
    if (effectiveEmbedded === 0 && !isPageRow(db, parent as unknown as RenderRow)) {
      throw new MoveGuardError(
        `${opType}: is_embedded = 0 (standalone) requires the parent to render with document chrome ` +
          `(parent ${parentId} is a class or an embedded block)`,
        opType,
      );
    }
  }
  // Date-chain parenting lock (SCHEMA.md "Datetime", same rule as
  // object.move, with one birth-time exception): a date id may only be
  // created AT its deterministic chain parent (year → root, month → year,
  // day → month). Claiming any other parent is establishing an illegal
  // parented state and fails loud; a parentless create is the standalone
  // shape the client chain self-heal adopts, so it stays legal.
  if (
    parentId !== null &&
    parseDateNodeId(p.objectId) !== null &&
    parentId !== dateChainParentId(p.objectId)
  ) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} is a date-chain node; it can only be created at its deterministic chain parent`,
      opType,
    );
  }

  try {
    db.prepare(
      `INSERT INTO node (
         id, workspace_id, is_class, is_embedded, parent_id, class_ids, name, content, icon, color,
         list_style, is_active, created_at, updated_at, created_by, updated_by,
         hlc_physical, hlc_logical, actor_id
       ) VALUES (?, ?, 0, ?, ?, '[]', NULL, ?, NULL, NULL, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.objectId,
      env.workspaceId,
      effectiveEmbedded,
      parentId,
      content,
      p.listStyle ?? null,
      ts,
      ts,
      env.actorId,
      env.actorId,
      env.hlc.physical,
      env.hlc.logical,
      env.actorId,
    );
  } catch (error) {
    if (isSqliteError(error)) throw translateSqliteError(error, opType);
    throw error;
  }

  for (const classId of [...p.classIds, ...linkClassIds]) {
    memberUpsert.run(p.objectId, classId, env.hlc.physical, env.hlc.logical, env.actorId);
  }
  recomputeClassIds(db, p.objectId);
  for (const tagId of p.tagIds) {
    tagMemberUpsert.run(p.objectId, tagId, env.hlc.physical, env.hlc.logical, env.actorId);
  }
  recomputeTagIds(db, p.objectId);

  if (parentId !== null) {
    // Incremental descendant_count (the stats.ts maintenance model): the new
    // leaf adds weight 1 to every ancestor's count — applied BEFORE the
    // child_order insert so a first-touch inside the adjustment still reads
    // the pre-mutation state.
    adjustAncestorStats(db, getAncestorClosure(db, [parentId]), 1);
    db.prepare(
      "INSERT OR REPLACE INTO node_child_order (parent_id, child_id, position) VALUES (?, ?, ?)",
    ).run(
      parentId,
      p.objectId,
      allocateChildPosition(db, parentId, p.objectId, p.afterId, p.beforeId),
    );
  }

  seedTextCrdtIfMissing(db, p.objectId, JSON.parse(content) as ContentAst);
  reindexNode(db, p.objectId);
  const createdEdges = rebuildEdges(db, p.objectId, ts);
  rebuildNodeStats(db, [p.objectId]);
  // The summary carries the edge targets too: a mention/link/class chip on
  // the new content changes those nodes' backlink/reference reads (the
  // scope-classed invalidation depends on target inclusion).
  return summary(opType, [p.objectId, ...p.classIds, ...linkClassIds, ...p.tagIds, ...createdEdges.affectedNodeIds]);
}

/** Recompute node.tag_ids from the tag OR-Set's present rows (sorted JSON). */
export function recomputeTagIds(db: StoreDatabase, nodeId: string): void {
  const rows = db
    .prepare("SELECT tag_id FROM tag_member_set WHERE node_id = ? AND present = 1 ORDER BY tag_id")
    .all(nodeId) as { tag_id: string }[];
  db.prepare("UPDATE node SET tag_ids = ? WHERE id = ?").run(
    JSON.stringify(rows.map((r) => r.tag_id)),
    nodeId,
  );
}

/** Recompute node.class_ids from the OR-Set's present rows (sorted JSON).
 *  User order (node.class_order, written by class.reorder) wins: ordered
 *  members first, then any unlisted members sorted by id. */
export function recomputeClassIds(db: StoreDatabase, nodeId: string): void {
  const rows = db
    .prepare("SELECT class_id FROM class_member_set WHERE node_id = ? AND present = 1 ORDER BY class_id")
    .all(nodeId) as { class_id: string }[];
  const present = rows.map((r) => r.class_id);
  const orderRow = db.prepare("SELECT class_order FROM node WHERE id = ?").get(nodeId) as
    | { class_order: string | null }
    | undefined;
  let ordered: string[] = [];
  try {
    const parsed: unknown = JSON.parse(orderRow?.class_order ?? "[]");
    if (Array.isArray(parsed)) {
      ordered = parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    ordered = [];
  }
  const presentSet = new Set(present);
  const effective = [
    ...ordered.filter((id) => presentSet.has(id)),
    ...present.filter((id) => !ordered.includes(id)),
  ];
  db.prepare("UPDATE node SET class_ids = ? WHERE id = ?").run(
    JSON.stringify(effective),
    nodeId,
  );
}

/**
 * M12 write-time alias-cycle validation (the extends-DAG precedent):
 * `object.update {aliasedNodeId: T}` on node N must not close an alias
 * cycle. The would-be chain is N → T → T's target → … — walk it from T; a
 * revisit of any visited node (including N itself — the 1-edge self-alias)
 * means the write would create a cycle, so it fails loud and is NEVER
 * applied. Clearing (null) cannot create a cycle and skips the check.
 * Chains without a cycle terminate (finite graph); the visited set makes
 * the walk exact.
 */
function assertAliasAcyclic(
  db: StoreDatabase,
  nodeId: string,
  targetId: string,
  opType: string,
): void {
  const visited = new Set<string>([nodeId]);
  let current = targetId;
  for (;;) {
    if (visited.has(current)) {
      throw new CycleError(
        `${opType}: aliasing ${nodeId} → ${targetId} would close an alias cycle at ${current}`,
        opType,
      );
    }
    visited.add(current);
    const row = db
      .prepare("SELECT aliased_node_id FROM node WHERE id = ?")
      .get(current) as { aliased_node_id: string | null } | undefined;
    if (row === undefined || row.aliased_node_id === null) return;
    current = row.aliased_node_id;
  }
}

function setsContentValue(sets: readonly string[], values: readonly unknown[]): unknown {
  for (let i = sets.length - 1; i >= 0; i -= 1) {
    if (sets[i] === "content = ?") return values[i];
  }
  return undefined;
}

export function applyObjectTextMerge(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "object.text.merge";
  const p = env.payload as OpPayload<"object.text.merge">;
  const row = requireNode(db, p.objectId, opType) as unknown as {
    is_class: number;
    content: string;
    hlc_physical: number;
    hlc_logical: number;
    actor_id: string | null;
  };
  if (row.is_class === 1) {
    throw new StoreError(`${opType}: class content is text-only; use object.update`, opType);
  }
  const currentAst = JSON.parse(row.content) as ContentAst;
  const nextAst = applyTextMergeToStore(db, p.objectId, currentAst, p, env.id, env.hlc);

  // Keep the node's structural LWW stamp (hlc/actor_id) untouched: concurrent
  // merges commute via RGA and must never mask a concurrent object.update.
  db.prepare(
    `UPDATE node SET content = ?, updated_at = ?, updated_by = ? WHERE id = ?`,
  ).run(JSON.stringify(nextAst), env.timestamp, env.actorId, p.objectId);
  reindexNode(db, p.objectId);
  const edgeAffected = rebuildEdges(db, p.objectId, env.timestamp).affectedNodeIds;
  const assertedClassIds = contentClassLinkIds(nextAst);
  if (assertedClassIds.length > 0) {
    const memberUpsert = db.prepare(CLASS_MEMBER_UPSERT_SQL);
    for (const classId of assertedClassIds) {
      memberUpsert.run(p.objectId, classId, 1, env.hlc.physical, env.hlc.logical, env.actorId);
    }
    recomputeClassIds(db, p.objectId);
  }
  return summary(opType, [p.objectId, ...assertedClassIds, ...edgeAffected]);
}

export function applyObjectUpdate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "object.update";
  const p = env.payload as OpPayload<"object.update">;
  const row = requireNode(db, p.objectId, opType) as unknown as Parameters<typeof rowWinner>[0] & {
    is_class: number;
    is_embedded: number;
    parent_id: string | null;
    content: string;
  };

  if (p.contentDeltaB64 !== undefined && p.contentAst === undefined) {
    throw new UnsupportedCarrierError(
      `${opType}: contentDeltaB64 is a retired carrier; ` +
        "reapply with contentAst (or object.text.merge for concurrent inline edits)",
      opType,
    );
  }

  // Row-level last-write-wins: lower or equal (hlc, actor) writes are dropped.
  if (compareLww(winnerFromEnvelope(env), rowWinner(row as never)) <= 0) {
    return summary(opType, [p.objectId], true);
  }

  const sets: string[] = [];
  const values: unknown[] = [];
  // Promotion/demotion (Revision 12) is the isEmbedded toggle: the flag
  // joins the row-level LWW set; a 1 -> 0 flip (promotion to standalone /
  // the Page role) stringifies the rich token stream to text-only in the
  // same op (the lossy boundary the UI warns about), while a 0 -> 1
  // demotion leaves the content untouched — demotion never un-flattens.
  // On a class row the flag is inert (classes render ClassView regardless);
  // applying it harmlessly keeps the op uniform.
  // Parent-page condition: the standalone role is
  // only effective under a page parent. Promotion (isEmbedded: false) fails
  // loud when the parent is a class or an embedded block; demotion of a
  // parented page fails loud while it still carries is_embedded = 0
  // children (they would dangle under a non-page parent — demote or move
  // them first).
  if (p.isEmbedded !== undefined) {
    // Date-chain embedding lock (SCHEMA.md "Datetime"): the journal chain's
    // role is platform-fixed — a date node renders with document chrome and
    // the render bit is not user-reachable state. BOTH directions fail loud:
    // a demote would nest the journal page as an inline block in its chain
    // parent's body (the journal surfaces break), a promotion is a standalone
    // claim the UI never makes. The parent lock lives in applyObjectMove,
    // the class lock in the object.create / class guards — this closes the
    // last carrier.
    if (parseDateNodeId(p.objectId) !== null) {
      throw new MoveGuardError(
        `${opType}: date-chain node ${p.objectId} has a platform-fixed journal role; isEmbedded is not writable on it`,
        opType,
      );
    }
    if (p.isEmbedded === false && row.parent_id !== null) {
      const parent = getNodeRow(db, row.parent_id);
      if (!parent || !isPageRow(db, parent as unknown as RenderRow)) {
        throw new MoveGuardError(
          `${opType}: is_embedded = 0 (standalone) requires the parent to render with document chrome ` +
            `(parent ${row.parent_id} is a class or an embedded block)`,
          opType,
        );
      }
    }
    if (p.isEmbedded === true && row.is_embedded === 0 && row.parent_id !== null) {
      const standaloneChild = db
        .prepare("SELECT 1 AS x FROM node WHERE parent_id = ? AND is_embedded = 0 LIMIT 1")
        .get(p.objectId);
      if (standaloneChild !== undefined) {
        throw new MoveGuardError(
          `${opType}: cannot demote node ${p.objectId} while it carries standalone (is_embedded = 0) children ` +
            "(demote or move them first)",
          opType,
        );
      }
    }
    sets.push("is_embedded = ?");
    values.push(p.isEmbedded ? 1 : 0);
    if (p.isEmbedded === false && row.is_embedded === 1) {
      const rowAst = JSON.parse(row.content) as unknown;
      sets.push("content = ?");
      values.push(JSON.stringify(stringifyContentAst(rowAst as never, undefined, mentionNameResolverIn(db))));
    }
  }
  if (p.icon !== undefined) {
    sets.push("icon = ?");
    values.push(p.icon);
  }
  if (p.color !== undefined) {
    sets.push("color = ?");
    values.push(p.color);
  }
  // Wire node fields (the icon/color precedent): presence writes, present-
  // null clears (SQL NULL) — the schema's nullish fields make absence and
  // clear distinguishable, exactly like `color`. They ride the row-level
  // LWW with the rest of the update. Cover/banner map without validating
  // (asset existence is a read/client-layer concern); the alias target DOES
  // validate — see assertAliasAcyclic below (M12, the extends-DAG
  // precedent: structural invariants are write-time impossible).
  if (p.coverAssetId !== undefined) {
    sets.push("cover_asset_id = ?");
    values.push(p.coverAssetId);
  }
  if (p.bannerAssetId !== undefined) {
    sets.push("banner_asset_id = ?");
    values.push(p.bannerAssetId);
  }
  if (p.aliasedNodeId !== undefined) {
    if (p.aliasedNodeId !== null) {
      assertAliasAcyclic(db, p.objectId, p.aliasedNodeId, opType);
    }
    sets.push("aliased_node_id = ?");
    values.push(p.aliasedNodeId);
  }
  if (p.description !== undefined) {
    sets.push("description = ?");
    values.push(p.description);
  }
  // Per-block list style (store schema v23): presence writes, present-null
  // clears back to the bullet default — the same keep/clear contract as
  // `color`.
  if (p.listStyle !== undefined) {
    sets.push("list_style = ?");
    values.push(p.listStyle);
  }
  // Archival bit:
  // presence writes — `false` archives, `true` unarchives. A reversible
  // STATE, distinct from the trash table (deletion). Archival REFUSALS:
  // the seeded Inbox page can never be archived (the system-page lock),
  // the locked system classes can never be archived, and family bases are
  // toggle-managed (the Features setting is their single archive path) —
  // all fail loud below; unarchiving is harmless and stays legal. Class
  // rows mirror the bit to the registry projection below (the
  // feature-derivation pattern).
  if (p.active !== undefined) {
    // The seeded Inbox page can never be archived (SCHEMA.md "System seed
    // manifest" — the system-page lock's archival arm): it is the
    // platform's canonical capture destination and stays live so the
    // capture surfaces never lose their target. Unarchiving stays legal —
    // it heals a legacy archived state, never diverges harmfully.
    if (p.active === false && p.objectId === SYSTEM_PAGE_UUIDS.inbox) {
      throw new MoveGuardError(
        `${opType}: ${p.objectId} is the seeded Inbox page — it is permanent platform scaffolding and can never be archived`,
        opType,
      );
    }
    if (p.active === false && row.is_class === 1) {
      // Locked system classes can never be archived (the delete routing's
      // locked arm applies to the archival write path too).
      if (isLockedSystemClassId(p.objectId)) {
        throw new LockedSystemClassError(
          `${opType}: ${systemClassNameForId(p.objectId)} is a locked system class — it can never be archived ` +
            "(archival is gallery-toggleable for every OTHER system class)",
          opType,
        );
      }
      // Family bases are toggle-managed: the Features setting is the single
      // archive path for the families (the delete routing's arm 2). A direct
      // archival write would diverge the class bit from the toggle until the
      // next re-derivation — refused, fail loud. (Unarchiving stays legal:
      // it heals, never diverges harmfully.)
      const managedFeature = featureForManagedClass(p.objectId);
      if (managedFeature !== null) {
        throw new MoveGuardError(
          `${opType}: ${systemClassNameForId(p.objectId)} is a family base class — archival is toggle-managed ` +
            `(workspace.feature.set {feature: "${managedFeature}", enabled: false}); direct archival writes are refused`,
          opType,
        );
      }
    }
    sets.push("is_active = ?");
    values.push(p.active ? 1 : 0);
  }
  let assertedClassIds: string[] = [];
  if (p.contentAst !== undefined) {
    // Class content stays text-only; every other node keeps the rich token
    // stream it was sent. A page's own content may carry inline tokens
    // (mentions, external links) — the header title edits it with the full
    // block editor — while display-name derivation still flattens to text
    // for labels (SCHEMA.md title-is-content). Create-as-main and the
    // promotion stringify above remain the lossy boundaries.
    const flatten = row.is_class === 1;
    sets.push("content = ?");
    values.push(
      JSON.stringify(flatten ? stringifyContentAst(p.contentAst as never, undefined, mentionNameResolverIn(db)) : p.contentAst),
    );
    // Content-asserted membership (the no-divergence law): the class_link
    // tokens about to be stored class the node. Class rows flatten (never
    // carry links); date-chain nodes' class set is fixed — a foreign link
    // there is the same illegal state as a foreign classId on create.
    assertedClassIds = flatten ? [] : contentClassLinkIds(p.contentAst);
    const lockedDateClass = dateChainClassId(p.objectId);
    if (lockedDateClass !== null && assertedClassIds.some((id) => id !== lockedDateClass)) {
      throw new MoveGuardError(
        `${opType}: node ${p.objectId} is a date-chain node; it can only carry the ${lockedDateClass} system class`,
        opType,
      );
    }
  }
  sets.push(
    "updated_at = ?",
    "updated_by = ?",
    "hlc_physical = ?",
    "hlc_logical = ?",
    "actor_id = ?",
  );
  values.push(env.timestamp, env.actorId, env.hlc.physical, env.hlc.logical, env.actorId, p.objectId);

  if (row.is_class === 0 && (p.contentAst !== undefined || (p.isEmbedded === false && row.is_embedded === 1))) {
    const requestedAst = JSON.parse(String(setsContentValue(sets, values) ?? row.content)) as ContentAst;
    const materializedAst = spliceTextUpdateToStore(
      db,
      p.objectId,
      JSON.parse(row.content) as ContentAst,
      requestedAst,
      env.id,
      env.hlc,
      p.textSplice,
    );
    for (let i = sets.length - 1; i >= 0; i -= 1) {
      if (sets[i] === "content = ?") values[i] = JSON.stringify(materializedAst);
    }
    assertedClassIds = contentClassLinkIds(materializedAst);
  }

  try {
    db.prepare(`UPDATE node SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  } catch (error) {
    if (isSqliteError(error)) throw translateSqliteError(error, opType);
    throw error;
  }

  // Content writes reindex FTS (title search lives in the content now — a
  // page's title IS its content) and rebuild edges (derived from content).
  // The rebuild's affected set (previous + desired edge targets) rides the
  // summary: scope-classed invalidation keys on those nodes' backlink and
  // reference reads changing.
  let contentEdgeAffected: string[] = [];
  if (p.contentAst !== undefined || (p.isEmbedded === false && row.is_embedded === 1)) {
    reindexNode(db, p.objectId);
    contentEdgeAffected = rebuildEdges(db, p.objectId, env.timestamp).affectedNodeIds;
  }
  // The content assertion lands with the write: every stored class_link
  // token is an OR-set membership add, so any writer converges (the inline
  // reference can never outlive the membership).
  if (assertedClassIds.length > 0) {
    const memberUpsert = db.prepare(CLASS_MEMBER_UPSERT_SQL);
    for (const classId of assertedClassIds) {
      memberUpsert.run(p.objectId, classId, 1, env.hlc.physical, env.hlc.logical, env.actorId);
    }
    recomputeClassIds(db, p.objectId);
  }
  // An alias write re-points every alias chain through this node: re-resolve
  // the resolved_target_id of all edge rows whose target chain touches it
  // (this node's own edges re-derive on the next content rebuild; the
  // closure covers every OTHER source's rows). Liveness-neutral: the
  // reverse closure is pointer-based, invariant under this write.
  if (p.aliasedNodeId !== undefined) {
    reresolveEdgeTargets(db, [p.objectId]);
  }
  // An archival flip changes node liveness, which gates alias-chain
  // resolution (the walk is live-aware) — re-materialize the edge rows whose
  // chains touch the node. On a class row the bit ALSO mirrors to the
  // registry projection (`class.active`, the pickers/class-hubs read — the
  // feature-derivation pattern): the class node's bit is the authority, the
  // registry column its direct projection. No HLC/timestamp writes on the
  // registry row — the op's HLC already landed on the node row above.
  if (p.active !== undefined) {
    if (row.is_class === 1) {
      db.prepare("UPDATE class SET active = ? WHERE id = ?").run(p.active ? 1 : 0, p.objectId);
    }
    reresolveEdgeTargets(db, [p.objectId]);
  }
  return summary(opType, [p.objectId, ...assertedClassIds, ...contentEdgeAffected]);
}

export function applyObjectDelete(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "object.delete";
  const p = env.payload as OpPayload<"object.delete">;
  requireNode(db, p.objectId, opType);
  const ts = env.timestamp;
  const affected = new Set<string>([p.objectId, ...ancestorIds(db, p.objectId)]);
  // Date-chain delete lock (SCHEMA.md "Datetime" — the fourth lock, beside
  // the parent/class/embedding locks): a date node is permanent journal
  // scaffolding under the permanent-address model — it realizes on first
  // write and can never leave the graph. Deleting one fails loud REGARDLESS
  // of `permanent` (the trash-bypass arm must throw before any purge);
  // clearing a day means deleting its CONTENT, never the day node. The
  // guard sits above the class routing: it matches node ids, never class
  // ids (parseDateNodeId is prefix-strict), so the locked-system-class arm
  // below is untouched.
  if (parseDateNodeId(p.objectId) !== null) {
    throw new MoveGuardError(
      `${opType}: ${p.objectId} is a date-chain node — the journal chain is permanent platform scaffolding and can never be deleted (clear the day's content instead)`,
      opType,
    );
  }
  // System-page delete lock (SCHEMA.md "System seed manifest" — the Inbox
  // lock, the date-chain lock's mold): the seeded Inbox page is the
  // platform's canonical capture destination — quick capture, the mobile
  // widgets, and the Quick Add surface all write INTO it, so it is permanent
  // scaffolding and can never leave the graph. Deleting it fails loud in
  // BOTH arms (the trash arm and the permanent-purge arm, exactly like the
  // date-chain guard above); clearing the Inbox means deleting its CONTENT,
  // never the page. The guard matches the one fixed seed id, so every
  // replica takes the same branch; the class routing below is untouched
  // (a system page is not a class).
  if (p.objectId === SYSTEM_PAGE_UUIDS.inbox) {
    throw new MoveGuardError(
      `${opType}: ${p.objectId} is the seeded Inbox page — it is permanent platform scaffolding and can never be deleted (clear its content instead)`,
      opType,
    );
  }
  // Class-node delete routing (the retired
  // class.delete op's routing, moved here; SCHEMA.md "Workspace features").
  // Classes are nodes: one delete op, four applier-decided outcomes, all a
  // pure function of the class id so every replica takes the same branch.
  // MEMBERSHIP RIDES in every arm — `class_member_set` rows are never
  // touched by class removal (archive or trash); stripping a class from
  // nodes stays the explicit per-node `class.unassign`.
  const nodeRow = db
    .prepare("SELECT is_class FROM node WHERE id = ?")
    .get(p.objectId) as { is_class: number } | undefined;
  const deletedIsClass = nodeRow?.is_class === 1;

  if (deletedIsClass) {
    // Arm 1 — LOCKED system classes (the date chain + table, asset, query,
    // code, template, comment): platform structure, never archivable or
    // deletable. Fails loud, never applied — regardless of `permanent`.
    if (isLockedSystemClassId(p.objectId)) {
      throw new LockedSystemClassError(
        `${opType}: ${systemClassNameForId(p.objectId)} is a locked system class — it can never be deleted`,
        opType,
      );
    }
    // Arm 2 — a family BASE class (task, event, meeting, source, person):
    // routed to the toggle, applied as a feature-disable (the LWW row + the
    // family re-derivation — the Features setting stays the single archive
    // path for the families, and the whole extends family archives with the
    // base). The route decision rides the envelope's HLC, so a racing
    // toggle converges under either delivery order (the row gate).
    const managedFeature = featureForManagedClass(p.objectId);
    if (managedFeature !== null) {
      // The routed disable is an old-shape payload: no settings, so the
      // winning row stores NULL (the same rule as a plain toggle without
      // the key).
      const wrote = lwwWriteFeatureRow(db, env, managedFeature, false, undefined);
      if (wrote) {
        deriveFamilyClassBits(db, env.workspaceId, managedFeature);
      }
      return summary(
        opType,
        wrote ? managedClassIds(managedFeature) : [p.objectId],
        !wrote,
      );
    }
    // Arm 3 — any OTHER non-locked system class: re-wired to ARCHIVAL
    // (`active = false`), NOT trash (the gallery's disable gesture; the
    // system picks the most reversible interpretation — disable = delete).
    // No trash row: the node is restorable with `object.update
    // {active: true}`, not `object.restore` (archive is not deletion).
    // `permanent` is ignored on this arm — archival is the only delete a
    // system class admits.
    if (systemClassNameForId(p.objectId) !== null) {
      db.prepare("UPDATE node SET is_active = 0, updated_at = ?, updated_by = ? WHERE id = ?").run(
        ts,
        env.actorId,
        p.objectId,
      );
      db.prepare("UPDATE class SET active = 0, updated_at = ? WHERE id = ?").run(ts, p.objectId);
      // The archival flip gates alias-chain resolution (the walk is
      // live-aware) — re-materialize the edge rows touching the class node.
      reresolveEdgeTargets(db, [p.objectId]);
      rebuildNodeStats(db, [...affected]);
      return summary(opType, [...affected]);
    }
    // Arm 4 — a USER class: falls through to the plain trash path below
    // (soft delete with a trash row, restorable from the Trash hub — the
    // whole subtree rides, exactly like any node). The registry projection
    // mirrors the node's liveness in BOTH directions on this arm (trash →
    // active = 0, restore → active = 1, purge → row gone) — the class node's
    // bit is the authority on every arm, never only the archival ones.
  }

  if (!p.permanent) {
    // Soft delete: trash the subtree (SCHEMA.md deletion
    // semantics — restore is whole-tree), keep the tree for restore.
    const ids = subtreeIds(db, p.objectId);
    for (const chunk of inListChunks(ids)) {
      const ph = chunk.map(() => "?").join(",");
      // updated_* rides the trash write: "last edit" means last mutation,
      // and the row's liveness flipped (the restore arm stamps the same way).
      db.prepare(`UPDATE node SET is_active = 0, updated_at = ?, updated_by = ? WHERE id IN (${ph})`).run(
        ts,
        env.actorId,
        ...chunk,
      );
    }
    if (deletedIsClass) {
      // The registry projection follows the node into the trash (the picker
      // read filters on it — an active registry row under a trashed node is
      // the ghost-row state the withdrawn-system-class cleanup hit).
      db.prepare("UPDATE class SET active = 0, updated_at = ? WHERE id = ?").run(ts, p.objectId);
    }
    db.prepare(
      "INSERT OR REPLACE INTO trash (node_id, deleted_at, is_permanent) VALUES (?, ?, 0)",
    ).run(p.objectId, ts);
    // Trashed nodes never resolve through (the edge resolution walk is
    // live-aware): re-materialize the rows whose alias chains touch the
    // subtree — a trashed alias's edges stay on the alias (inert), chains
    // THROUGH a trashed node collapse to their last live link.
    reresolveEdgeTargets(db, ids);
    rebuildNodeStats(db, [...affected]);
    for (const id of ids) affected.add(id);
    return summary(opType, [...affected]);
  }

  const permanentIds = subtreeIds(db, p.objectId);
  permanentlyDeleteSubtree(db, p.objectId, ts);
  for (const id of permanentIds) affected.add(id);
  return summary(opType, [...affected]);
}

/**
 * Hard-delete a subtree — the shared body of `object.delete {permanent:
 * true}` and `trash.empty` (SCHEMA.md deletion semantics). Every descendant
 * table owned by the subtree is purged; incoming references from SURVIVING
 * nodes keep their rows (PB1 — see the object.delete applier's comment) and
 * the alias/edge projections are re-materialized for the deleted id set. The
 * purge also rebuilds node_stats for everything that lost a count: the
 * subtree's edge targets (backlinks) and its ancestors (descendant counts).
 * A hard delete records NO trash row: nothing reads the historical
 * `is_permanent = 1` retention rows (the trash listing filters them out,
 * restore fails on the missing node row, and Flutter never wrote them), so
 * the retention artifact is retired — the log carries the deletion, the
 * projection records nothing (see scrubTrashTombstones for the legacy-row
 * sweep).
 */
function permanentlyDeleteSubtree(db: StoreDatabase, objectId: string, ts: string): void {
  const ids = subtreeIdsDepthDesc(db, objectId);
  // Everything that loses a materialized count in this purge, collected
  // BEFORE the rows die: the subtree's edge targets lose backlinks and the
  // subtree's ancestors lose descendants — without the rebuild their
  // node_stats rows keep counting the dead rows (the badge reads a stored
  // number, so the divergence never heals on its own).
  const lostBacklinkTargets: string[] = [];
  const ancestors = ancestorIds(db, objectId);
  // Incremental descendant_count: every surviving parent of a deleted
  // subtree-root loses that root's whole weight. Captured and applied BEFORE
  // the child_order deletes (the stats.ts maintenance model's pre-adjustment).
  {
    const deletedIds = new Set(ids);
    for (const chunk of inListChunks(ids)) {
      const ph = chunk.map(() => "?").join(",");
      const boundary = db
        .prepare(`SELECT parent_id, child_id FROM node_child_order WHERE child_id IN (${ph})`)
        .all(...chunk) as { parent_id: string; child_id: string }[];
      for (const edge of boundary) {
        if (deletedIds.has(edge.parent_id)) continue;
        adjustAncestorStats(
          db,
          getAncestorClosure(db, [edge.parent_id]),
          -subtreeWeight(db, edge.child_id),
        );
      }
    }
  }
  // Chunked + padded to canonical ladder shapes (inListChunks): one cache
  // key per rung instead of one per subtree size, and "" pads never match a
  // stored id, so IN-membership semantics are unchanged.
  for (const chunk of inListChunks(ids)) {
    const ph = chunk.map(() => "?").join(",");
    lostBacklinkTargets.push(
      ...(
        db
          .prepare(
            `SELECT DISTINCT target_id FROM edge WHERE source_id IN (${ph}) AND target_id IS NOT NULL`,
          )
          .all(...chunk) as { target_id: string }[]
      ).map((r) => r.target_id),
    );
    db.prepare(`DELETE FROM node WHERE id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM node_text_crdt WHERE node_id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM node_text_crdt_state WHERE node_id IN (${ph})`).run(...chunk);
    // The registry row is a projection of the class node's liveness: a
    // permanently purged class takes it along (otherwise the row ghosts in
    // registry reads forever — the withdrawn-system-class lesson: node gone,
    // `class.active = 1` left behind by the pre-mirror purge).
    db.prepare(`DELETE FROM class WHERE id IN (${ph})`).run(...chunk);
    db.prepare(
      `DELETE FROM node_child_order WHERE parent_id IN (${ph}) OR child_id IN (${ph})`,
    ).run(...chunk, ...chunk);
    db.prepare(`DELETE FROM property_value WHERE node_id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM property_value_tombstone WHERE node_id IN (${ph})`).run(...chunk);
    // PG5: the subtree's element tombstones die with it (owned rows only —
    // tombstones of elements on SURVIVING nodes are keyed by globally-unique
    // element ids and never reference these rows).
    db.prepare(`DELETE FROM property_value_element_tombstone WHERE node_id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM class_member_set WHERE node_id IN (${ph})`).run(...chunk);
    // External-id mappings are OWNED rows (a hard-deleted node leaves no
    // mapping behind — soft-trash keeps them); the ref tombstones survive,
    // keyed by ref, bounding garbage to the ref name (SCHEMA.md
    // "External-id mappings").
    db.prepare(`DELETE FROM external_ref WHERE node_id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM node_asset WHERE node_id IN (${ph})`).run(...chunk);
    // PB1 (keep-value + render-broken, SCHEMA.md "Broken references"): rows
    // OWNED by the subtree die with it (sources, memberships, attachments).
    // Incoming references from SURVIVING nodes keep their rows — the other's
    // property_value / mention content survives deletion by design, so its
    // edge projection must survive too; deleting here only to have the
    // source's next rebuildEdges re-derive the identical row (shape-based,
    // target-existence-blind) was a transient resurrection.
    // Ghost-target edge rows are inert: every backlink/reference query is
    // keyed by a live node id, and a target restored from trash heals the
    // set only when its rows survived.
    db.prepare(`DELETE FROM node_link WHERE source_id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM edge WHERE source_id IN (${ph})`).run(...chunk);
    db.prepare(`DELETE FROM node_stats WHERE node_id IN (${ph})`).run(...chunk);
    // The root's own trash row dies with it — a hard delete records nothing
    // (the retired retention tombstone; the soft-delete row must not survive
    // the purge either).
    db.prepare(`DELETE FROM trash WHERE node_id IN (${ph})`).run(...chunk);
  }
  for (const id of ids) removeSearchIndexEntry(db, id);
  // Deleted rows are ghosts that never resolve through: re-materialize the
  // rows whose alias chains touched the subtree (incoming edges keep their
  // rows by design — PB1 — with the resolution their chain now yields).
  reresolveEdgeTargets(db, ids);
  rebuildNodeStats(db, [...ancestors, ...lostBacklinkTargets]);
}

/**
 * Retention scrub for the trash table's legacy `is_permanent = 1` rows — the
 * permanent-retention tombstone is retired (permanentlyDeleteSubtree no
 * longer writes it; nothing ever read it), and this sweep disposes of the
 * rows earlier builds recorded. Idempotent and cheap on a healthy store (one
 * indexed scan of a permanently empty set), so it runs at every store open:
 *
 * - ORPHAN rows (no node row behind them): the node is gone, the row is pure
 *   garbage — delete. This is the 11k+ accumulation class.
 * - STUCK rows with the node still present (is_active = 0): pre-purge-mirror
 *   legacy state — the row was recorded before the applier learned to purge
 *   the subtree, so the log says permanently deleted while the projection
 *   kept the rows. Complete the purge with the same subtree purge the op
 *   carries (a fresh log replay with today's applier produces exactly that),
 *   then drop the row.
 * - STUCK rows with a LIVE node (is_active = 1): unreachable by construction
 *   (a restore consumes the row, and no modern writer pairs a live node with
 *   a permanent row) — drop the row, keep the node.
 *
 * Pure derived-state repair: no envelope, no HLC/actor stamps move, and every
 * replica that opens converges to the same state because the authority (the
 * log) already carries the permanent deletes.
 */
export function scrubTrashTombstones(db: StoreDatabase): {
  orphanRowsRemoved: number;
  stuckPurgesCompleted: number;
} {
  const orphanRowsRemoved = db
    .prepare(
      `DELETE FROM trash
       WHERE is_permanent = 1
         AND NOT EXISTS (SELECT 1 FROM node WHERE node.id = trash.node_id)`,
    )
    .run().changes;
  const stuck = db
    .prepare(
      `SELECT t.node_id AS id, t.deleted_at AS ts, n.is_active AS active
       FROM trash t JOIN node n ON n.id = t.node_id
       WHERE t.is_permanent = 1
       ORDER BY t.node_id`,
    )
    .all() as { id: string; ts: string; active: number }[];
  let stuckPurgesCompleted = 0;
  for (const row of stuck) {
    if (row.active === 0) {
      permanentlyDeleteSubtree(db, row.id, row.ts);
      stuckPurgesCompleted += 1;
    }
    db.prepare("DELETE FROM trash WHERE node_id = ?").run(row.id);
  }
  return { orphanRowsRemoved, stuckPurgesCompleted };
}

/**
 * Empty the trash (the trash.empty op): permanently delete every node
 * carrying a non-permanent trash row. The root set is snapshotted at apply
 * time and each root goes through the same subtree purge as `object.delete
 * {permanent: true}` — a root consumed by an earlier iteration (its own
 * subtree contained another independently-trashed root) has no node row
 * left and is skipped. A stale non-permanent trash row with no node row
 * (legacy dangling state) is swept as cleanup instead of failing replay.
 * Replay is idempotent: an empty trash table no-ops.
 */
export function applyTrashEmpty(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "trash.empty";
  const ts = env.timestamp;
  const roots = db
    .prepare("SELECT node_id FROM trash WHERE is_permanent = 0 ORDER BY node_id")
    .all() as { node_id: string }[];
  const affected = new Set<string>();
  for (const { node_id } of roots) {
    const row = getNodeRow(db, node_id);
    if (row === undefined) {
      db.prepare("DELETE FROM trash WHERE node_id = ?").run(node_id);
      continue;
    }
    affected.add(node_id);
    for (const id of ancestorIds(db, node_id)) affected.add(id);
    permanentlyDeleteSubtree(db, node_id, ts);
    // A class emptied from the trash keeps its memberships: the surviving pairs become the
    // dangling-reference render state (SCHEMA.md "Content grammar", Fork 3).
  }
  rebuildNodeStats(db, [...affected]);
  return summary(opType, [...affected]);
}

/**
 * Restore from the trash (the object.restore op). Whole-tree, per SCHEMA.md's
 * deletion/restore semantics: every descendant trashed WITH the root
 * reactivates; a descendant carrying its OWN trash row was trashed
 * independently (its subtree rode with that delete, not with this restore)
 * and stays trashed — so the reactivation set is "subtree minus the
 * independently-trashed branches", computed by walking up from each id to
 * the root and bailing at the first own-trash-row ancestor. The root's own
 * trash row is consumed. With NO trash row on the root there is nothing to
 * restore: a safe no-op (archive is not trash — an archived node's
 * unarchive path is `object.update {active: true}`, never object.restore;
 * restoring a live node stays the promote-gesture no-op). Corner: parent
 * row missing (permanently deleted —
 * the chain above is unknowable from the derived store) → reparent to the
 * workspace root; a present-but-inactive parent is left alone (transient
 * state that restoring the parent heals — never data loss). LWW against
 * object.delete is plain log order: the single global relay log applies
 * each op to every replica once, so the pair converges.
 */
export function applyObjectRestore(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "object.restore";
  const p = env.payload as OpPayload<"object.restore">;
  const root = requireNode(db, p.objectId, opType);

  // Corner: dangling parent_id (parent permanently deleted, legacy rows) —
  // reparent to the workspace root; the child_order rows of a hard-deleted
  // parent were purged with it, so no order row needs repair.
  if (typeof root.parent_id === "string") {
    const parent = getNodeRow(db, root.parent_id);
    if (parent === undefined) {
      db.prepare("UPDATE node SET parent_id = NULL WHERE id = ?").run(p.objectId);
      root.parent_id = null;
    }
  }

  // Archive is not trash: without a trash row on
  // the root there is no trash event to restore from — the op is a safe
  // no-op (the promote-gesture precedent: restoring a live carrier no-ops).
  // An ARCHIVED node (is_active = 0, no trash row) is therefore NOT
  // reactivated here: unarchive rides `object.update {active: true}`.
  if (db.prepare("SELECT 1 FROM trash WHERE node_id = ?").get(p.objectId) === undefined) {
    return summary(opType, [p.objectId]);
  }

  const ids = subtreeIds(db, p.objectId);
  const hasOwnTrashRow = (id: string) =>
    db.prepare("SELECT 1 FROM trash WHERE node_id = ?").get(id) !== undefined;
  const parentOf = (id: string): string | null =>
    (db.prepare("SELECT parent_id AS pid FROM node WHERE id = ?").get(id) as { pid: string | null } | undefined)
      ?.pid ?? null;

  const toReactivate: string[] = [];
  for (const id of ids) {
    if (id === p.objectId) {
      toReactivate.push(id);
      continue;
    }
    // The id itself carries a trash row → trashed independently, full stop.
    if (hasOwnTrashRow(id)) continue;
    // Otherwise walk up: an own-trash-row ancestor below the root means this
    // id rode THAT delete (the ancestor's subtree), not the root's.
    let cursor: string | null = parentOf(id);
    let ridesThisDelete = true;
    while (cursor !== null) {
      if (cursor === p.objectId) break;
      if (hasOwnTrashRow(cursor)) {
        ridesThisDelete = false;
        break;
      }
      cursor = parentOf(cursor);
    }
    if (ridesThisDelete) toReactivate.push(id);
  }

  for (const chunk of inListChunks(toReactivate)) {
    const ph = chunk.map(() => "?").join(",");
    db.prepare(`UPDATE node SET is_active = 1, updated_at = ?, updated_by = ? WHERE id IN (${ph})`).run(
      env.timestamp,
      env.actorId,
      ...chunk,
    );
    // The registry projection mirrors back with the node (the trash arm
    // mirrored it off — a restored class re-enters the pickers).
    db.prepare(`UPDATE class SET active = 1, updated_at = ? WHERE id IN (${ph})`).run(
      env.timestamp,
      ...chunk,
    );
  }
  db.prepare("DELETE FROM trash WHERE node_id = ?").run(p.objectId);
  // Restored rows re-enter alias chains (the resolution walk is live-aware):
  // re-materialize every edge row whose chain touches the reactivated set.
  reresolveEdgeTargets(db, toReactivate);

  const affected = new Set<string>([p.objectId, ...ancestorIds(db, p.objectId)]);
  rebuildNodeStats(db, [...affected]);
  for (const id of ids) affected.add(id);
  return summary(opType, [...affected]);
}

/**
 * Reparent + reorder (object.move): the outliner's indent/outdent/Enter
 * placement. Parent/position are row-level LWW by envelope (hlc, actor) — the
 * same rule as object.update — and the winning HLC is stored on the node row,
 * so re-applying an older move after a newer one is dropped. (The schema has
 * no per-field HLC columns; node_child_order rows carry none, so the move is
 * published or dropped as a whole — a position write never outlives a newer
 * parent write and vice versa.)
 *
 * Placement guards fail loud, mirroring object.create: the parent must exist,
 * a node may never move under itself or its own descendant (parent_id cycle),
 * a CLASS node may never move under any parent (classes are always roots
 * — spec I4 makes class nodes containers of non-class children, but the
 * class-under-class / class-with-parent shape stays illegal; the DB CHECK
 * would fire anyway, so the guard surfaces it friendly), and a DATE-CHAIN
 * node may only move under its deterministic chain parent (SCHEMA.md
 * "Datetime" — the parenting lock), and a STANDALONE (is_embedded = 0) node
 * may only move under a parent that renders with document chrome (the
 * parent-page condition).
 *
 * Treat-as-main on first parenting: a parentless non-class
 * node renders with document chrome by the second cascade branch REGARDLESS
 * of is_embedded, so a node left parentless with the bit still 1 — an
 * extracted-to-page block, a block whose parent was removed — reads as a
 * page until something parents it, and the untouched bit would then demote
 * it to an embedded block. The first parenting therefore ACQUIRES the
 * standalone claim (is_embedded = 0): the node stays a page. The acquisition
 * answers to the same parent-page condition as any standalone claim (a page
 * cannot be parented under a class or an embedded block — fail loud) and
 * stringifies content in the same op, mirroring the object.update promotion
 * (the lossy main-role boundary). Parentless members of a parentlessRole
 *"block" class are block-role citizens by the contract — the
 * claim stays inert for them, so they keep the bit and stay blocks.
 */
export function applyObjectMove(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "object.move";
  const p = env.payload as OpPayload<"object.move">;
  const row = requireNode(db, p.objectId, opType);
  const oldAncestors = ancestorIds(db, p.objectId);

  if (p.parentId !== null) {
    const parent = getNodeRow(db, p.parentId);
    if (!parent) {
      throw new NotFoundError(`${opType}: parent ${p.parentId} does not exist`, opType);
    }
    if (subtreeIds(db, p.objectId).includes(p.parentId)) {
      throw new MoveGuardError(
        `${opType}: cannot move node ${p.objectId} under ${p.parentId}, which is in its own subtree`,
        opType,
      );
    }
  }
  if (p.parentId !== null && (row as { is_class?: number }).is_class === 1) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} is a class; classes are always roots and cannot have a parent`,
      opType,
    );
  }
  // Parent-page condition: a standalone node
  // (is_embedded = 0) renders with document chrome only under a page parent,
  // so moving one under a class or an embedded block establishes an illegal
  // parented state and fails loud (moves never write the flag — the
  // alternative, silently clearing it, would rewrite render state behind
  // the user's back).
  if (
    p.parentId !== null &&
    (row as { is_embedded?: number }).is_embedded === 0 &&
    !isPageRow(db, getNodeRow(db, p.parentId) as unknown as RenderRow)
  ) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} is standalone (is_embedded = 0); it can only move under a parent that renders with document chrome`,
      opType,
    );
  }
  // Treat-as-main on first parenting: a parentless node
  // with the bit still 1 renders as a page by the second cascade branch; the
  // first parenting acquires the standalone claim so it stays one (see the
  // doc comment above). Block-role parentless-class members are excluded —
  // they keep the bit and stay blocks.
  const claimsMain =
    (row.parent_id === null || row.parent_id === undefined) &&
    p.parentId !== null &&
    (row as { is_class?: number }).is_class !== 1 &&
    (row as { is_embedded?: number }).is_embedded === 1 &&
    !rowIsParentlessBlock(db, row as unknown as RenderRow);
  if (claimsMain && !isPageRow(db, getNodeRow(db, p.parentId as string) as unknown as RenderRow)) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} renders as a main page while parentless; parenting it requires a parent that renders with document chrome ` +
        `(parent ${p.parentId} is a class or an embedded block)`,
      opType,
    );
  }
  // Date-chain parenting lock (SCHEMA.md "Datetime"): a date node may ONLY
  // live under its deterministic chain parent (year → root, month → year,
  // day → month). The chain self-heal re-issues exactly this move, so the
  // chain-correct parent stays legal; any other target is a reparenting
  // attempt and fails loud.
  if (parseDateNodeId(p.objectId) !== null && p.parentId !== dateChainParentId(p.objectId)) {
    throw new MoveGuardError(
      `${opType}: node ${p.objectId} is a date-chain node; its parent is locked to the deterministic chain parent`,
      opType,
    );
  }

  if (compareLww(winnerFromEnvelope(env), rowWinner(row as never)) <= 0) {
    return summary(opType, [p.objectId], true);
  }

  const sets: string[] = ["parent_id = ?"];
  const values: unknown[] = [p.parentId];
  if (claimsMain) {
    // The acquired standalone claim: 1 -> 0 plus the content stringify (the
    // same lossy main-role boundary as the object.update promotion).
    sets.push("is_embedded = 0");
    sets.push("content = ?");
    values.push(
      JSON.stringify(
        stringifyContentAst(JSON.parse(row.content as string) as never, undefined, mentionNameResolverIn(db)),
      ),
    );
  }
  db.prepare(
    `UPDATE node SET ${sets.join(", ")}, updated_at = ?, updated_by = ?,
       hlc_physical = ?, hlc_logical = ?, actor_id = ?
     WHERE id = ?`,
  ).run(
    ...values,
    env.timestamp,
    env.actorId,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
    p.objectId,
  );

  // Incremental descendant_count: the moved subtree's weight leaves the old
  // chain and joins the new one — applied BEFORE the child_order mutation
  // (the stats.ts maintenance model's pre-adjustment). Chains overlap when
  // both parents share ancestors; only the differing segments adjust.
  {
    const weight = subtreeWeight(db, p.objectId);
    const newChain = p.parentId !== null ? getAncestorClosure(db, [p.parentId]) : [];
    const newChainSet = new Set(newChain);
    const oldChainSet = new Set(oldAncestors);
    adjustAncestorStats(db, oldAncestors.filter((id) => !newChainSet.has(id)), -weight);
    adjustAncestorStats(db, newChain.filter((id) => !oldChainSet.has(id)), weight);
  }
  // Carry the child_order row with the parent: delete the old one first —
  // without this the node renders under BOTH parents (the re-create
  // corruption class this op replaces) — then insert at the allocated slot.
  db.prepare("DELETE FROM node_child_order WHERE child_id = ?").run(p.objectId);
  if (p.parentId !== null) {
    db.prepare(
      "INSERT OR REPLACE INTO node_child_order (parent_id, child_id, position) VALUES (?, ?, ?)",
    ).run(
      p.parentId,
      p.objectId,
      allocateChildPosition(db, p.parentId, p.objectId, p.afterId, p.beforeId),
    );
  }

  // Old ancestors lose the subtree, new ancestors gain it — descendant_count
  // via the pre-adjusted deltas above; the cheap counts recompute exactly
  // here. The NEW parent joins the rebuild set for its child_count (the
  // retired ancestor closure used to reach it through the moved node).
  const affected = [
    ...new Set([p.objectId, ...oldAncestors, ...(p.parentId !== null ? [p.parentId] : [])]),
  ];
  rebuildNodeStats(db, affected);
  return summary(opType, affected);
}
