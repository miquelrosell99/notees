import { ChangeSummary, summary } from "./shared.js";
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
// --- asset.* ----------------------------------------------------------------------

export function applyAssetAttach(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "asset.attach";
  const p = env.payload as OpPayload<"asset.attach">;
  db.prepare(
    `INSERT INTO node_asset (node_id, asset_id, hash, mime_type, size, original_name, uploaded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id, asset_id) DO UPDATE SET
       hash = excluded.hash, mime_type = excluded.mime_type, size = excluded.size,
       original_name = excluded.original_name, uploaded_at = excluded.uploaded_at`,
  ).run(p.objectId, p.assetId, p.hash, p.mimeType, p.size, p.originalName, env.timestamp);
  return summary(opType, [p.objectId]);
}

export function applyAssetDetach(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "asset.detach";
  const p = env.payload as OpPayload<"asset.detach">;
  db.prepare("DELETE FROM node_asset WHERE node_id = ? AND asset_id = ?").run(p.objectId, p.assetId);
  return summary(opType, [p.objectId]);
}
