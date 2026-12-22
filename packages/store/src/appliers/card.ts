import { ChangeSummary, getNodeRow, summary } from "./shared.js";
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
// --- card.review ---------------------------------------------------------------------
//
// Memorization-card review history (SCHEMA.md "Memorization cards"): one
// append-only derived row per graded review. HISTORY-ONLY — no LWW gate, no
// superseded path, and the op never writes property values (the seeded
// card-family property schemas stay the current schedule surface; the op is
// the review journal, the card_review rows its derived read). Validation is
// membership-only: the target must resolve to a node row carrying the card
// system class (fail loud otherwise — the write-time-impossible law).

export function applyCardReview(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "card.review";
  const p = env.payload as OpPayload<"card.review">;

  const node = getNodeRow(db, p.cardId);
  if (!node) {
    throw new NotFoundError(`${opType}: card ${p.cardId} does not exist`, opType);
  }
  const member = db
    .prepare(
      "SELECT 1 FROM class_member_set WHERE node_id = ? AND class_id = ? AND present = 1 LIMIT 1",
    )
    .get(p.cardId, SYSTEM_CLASS_UUIDS.card);
  if (member === undefined) {
    throw new MoveGuardError(`${opType}: ${p.cardId} is not classed memorization card`, opType);
  }

  db.prepare(
    `INSERT INTO card_review
       (card_id, session_id, grade, algorithm, state_before, state_after,
        reviewed_at, hlc_physical, hlc_logical, actor_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    p.cardId,
    p.sessionId,
    p.grade,
    p.algorithm,
    JSON.stringify(p.stateBefore),
    JSON.stringify(p.stateAfter),
    p.reviewedAt,
    env.hlc.physical,
    env.hlc.logical,
    env.actorId,
  );
  return summary(opType, [p.cardId], false);
}
