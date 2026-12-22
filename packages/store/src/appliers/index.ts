/**
 * appliers/ — the operation appliers, one module per op family, behind a
 * single dispatcher. THIS MODULE OWNS THE DISPATCHER CONTRACT; the family
 * modules own only their op semantics.
 *
 * Dispatcher contract (the invariants every applier relies on — established
 * before the family split, unchanged by it):
 *  - Transaction boundary: callers wrap application in one transaction
 *    (Store.applyMany); an applier never commits or rolls back itself.
 *  - Idempotency: the applied_envelope record is the caller's concern
 *    (Store, before dispatch); appliers assume each envelope is new.
 *  - Ordering: envelopes arrive in log order; LWW gates inside the family
 *    modules (compareLww) decide what wins, never delivery order alone.
 *  - Conflict handling: LWW by HLC for scalars/property values, OR-Set for
 *    membership, RGA rows for text merges — each family's section of
 *    SCHEMA.md is the law.
 *  - Projection updates: every applier keeps the derived projections
 *    (search, edges, stats, tag/class recompute) consistent inside the same
 *    transaction and reports what it touched via ChangeSummary.
 *  - Error recovery: StoreError subclasses fail loud as-is; raw sqlite
 *    errors are translated here, at the dispatch seam, never inside a
 *    family.
 *  - Scope: subtree-capability enforcement (assertSubtreeScope) runs here
 *    for EVERY op before the family applier, including creates/moves with
 *    a destination parent.
 *
 * The family split is layout, not semantics: the store suite (1,266 specs
 * through applyEnvelope) is the contract test.
 */
import type { Envelope, OpType } from "@notees/protocol";
import type { StoreDatabase } from "../types.js";
import type { ChangeSummary } from "./shared.js";
import { assertSubtreeScope } from "./shared.js";
import {
  applyObjectCreate,
  applyObjectDelete,
  applyObjectMove,
  applyObjectRestore,
  applyObjectTextMerge,
  applyObjectUpdate,
  applyTrashEmpty,
} from "./object.js";
import {
  applyClassCreate,
  applyClassPropertySet,
  applyClassPropertyUnset,
  applyClassReorder,
  applyClassSetExtends,
  applyClassUnassign,
  applyClassUpdate,
  applyTagUnassign,
} from "./class.js";
import {
  applyPropertySchemaCreate,
  applyPropertySchemaDelete,
  applyPropertySchemaUpdate,
} from "./property-schema.js";
import {
  applyPropertyAssign,
  applyPropertyEmpty,
  applyPropertySet,
  applyPropertyUnassign,
  applyPropertyUnset,
} from "./property.js";
import { applyAssetAttach, applyAssetDetach } from "./asset.js";
import { applyCollectionMember } from "./collection.js";
import {
  applyWorkspaceCapabilitySet,
  applyWorkspaceFeatureSet,
  applyWorkspaceKeyRotate,
} from "./workspace.js";
import { applyExternalRefDelete, applyExternalRefSet } from "./external-ref.js";
import { applyCardReview } from "./card.js";
import { EnvelopeValidationError, StoreError, isSqliteError, translateSqliteError } from "../errors.js";


// The public surface of the former appliers.ts module — curated, NOT
// export *: family internals (summary, getNodeRow, the winner helpers, …)
// stay package-internal.
export {
  compareLww,
  validateEnvelope,
  isPageRow,
  midpointBetween,
  type ChangeSummary,
  type RenderRow,
} from "./shared.js";
export { scrubTrashTombstones } from "./object.js";
export {
  positionalPropertyValueId,
  validatePropertySetInput,
  readPropertySlotForVerification,
  type PropertySetValidationInput,
  type PropertySlotReadback,
} from "./property.js";
export {
  workspaceActiveKeyEpochMetaKey,
  getWorkspaceActiveKeyEpoch,
  getSubtreeCapability,
  isNodeInSubtree,
  resolveSubtreeKeyId,
  type SubtreeCapabilityRow,
} from "./workspace.js";

const APPLIERS: Record<
  OpType,
  (db: StoreDatabase, env: Envelope) => ChangeSummary
> = {
  "object.create": applyObjectCreate,
  "object.update": applyObjectUpdate,
  "object.text.merge": applyObjectTextMerge,
  "object.delete": applyObjectDelete,
  "object.restore": applyObjectRestore,
  "object.move": applyObjectMove,
  "trash.empty": applyTrashEmpty,
  "class.create": applyClassCreate,
  "class.update": applyClassUpdate,
  "class.unassign": applyClassUnassign,
  "class.reorder": applyClassReorder,
  "tag.unassign": applyTagUnassign,
  "class.setExtends": applyClassSetExtends,
  "class.property.set": applyClassPropertySet,
  "class.property.unset": applyClassPropertyUnset,
  "propertySchema.create": applyPropertySchemaCreate,
  "propertySchema.update": applyPropertySchemaUpdate,
  "propertySchema.delete": applyPropertySchemaDelete,
  "property.set": applyPropertySet,
  "property.unset": applyPropertyUnset,
  "property.assign": applyPropertyAssign,
  "property.unassign": applyPropertyUnassign,
  "property.empty": applyPropertyEmpty,
  "asset.attach": applyAssetAttach,
  "asset.detach": applyAssetDetach,
  "collection.member.add": (db, env) => applyCollectionMember(db, env, 1),
  "collection.member.remove": (db, env) => applyCollectionMember(db, env, 0),
  "workspace.feature.set": applyWorkspaceFeatureSet,
  "workspace.key.rotate": applyWorkspaceKeyRotate,
  "workspace.capability.set": applyWorkspaceCapabilitySet,
  "external_ref.set": applyExternalRefSet,
  "external_ref.delete": applyExternalRefDelete,
  "card.review": applyCardReview,
};

/**
 * Apply one validated envelope to the derived state. Callers are
 * responsible for idempotency (applied_envelope) and transaction wrapping;
 * this function assumes both.
 */
export function applyEnvelope(db: StoreDatabase, envelope: Envelope): ChangeSummary {
  const applier = APPLIERS[envelope.opType as OpType];
  if (!applier) {
    // Unreachable when validateEnvelope ran, but fail loud regardless.
    throw new EnvelopeValidationError(`unknown opType: ${envelope.opType}`, envelope.opType);
  }
  try {
    assertSubtreeScope(db, envelope);
    return applier(db, envelope);
  } catch (error) {
    if (error instanceof StoreError) throw error;
    if (isSqliteError(error)) throw translateSqliteError(error, envelope.opType);
    throw error;
  }
}
