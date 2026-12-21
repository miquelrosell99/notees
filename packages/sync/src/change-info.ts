/**
 * Batch change-info: the incremental-invalidation vocabulary shared by the
 * SyncEngine (which sees applied batches) and the embedding client (which
 * expands ancestors and notifies subscribers).
 *
 * The web client's read cache refetches cached reads on every
 * worker notification; carrying WHAT changed lets it refetch only impacted
 * keys instead of the whole cache. Two axes are enough:
 *
 *  - affectedNodeIds: the envelope-carried node ids a batch touched. A
 *    content-only edit of node X invalidates reads scoped to X or its
 *    ancestors (a page tree read of P contains X iff P is an ancestor of X);
 *    the client expands the ancestor chain before notifying.
 *  - structural: op types that can change listings/membership/placement
 *    (create/delete/move/class/tag/schema/feature ops). Ops without a provable
 *    full scope conservatively invalidate every cache key; ops classified by
 *    `hasCompleteStructuralScope` also set `scopeComplete` so node-scoped keys
 *    invalidate by id while row-level subscribers still read the affected set.
 */

/** Op types whose apply can change listings, membership, or placement. */
const LISTING_AFFECTING_OPS: ReadonlySet<string> = new Set([
  "object.create",
  "object.delete",
  "object.move",
  "object.restore",
  "tag.unassign",
  "class.create",
  "class.update",
  "class.setExtends",
  "class.property.set",
  "class.property.unset",
  "class.reorder",
  "class.unassign",
  "propertySchema.create",
  "propertySchema.update",
  "propertySchema.delete",
  "trash.empty",
  "workspace.feature.set",
]);

/** True when the op type can change what listing-style reads return. */
export function isListingAffectingOp(opType: string): boolean {
  return LISTING_AFFECTING_OPS.has(opType);
}

/**
 * Envelope-level classification: like isListingAffectingOp, but also catches
 * `object.update` carriers whose payload moves a node in/out of the page
 * listings or re-chains its alias family — the `isEmbedded` promotion/demotion
 * toggle (Revision 12), the `active` archival bit,
 * and `aliasedNodeId` (the reresolve of every alias-family edge's
 * `resolved_target_id` changes those terminals' scope-classed backlink/
 * reference reads, and the summaries cannot see it — reresolveEdgeTargets
 * reports nothing) — even though the op type is the content carrier.
 * `icon`/`color` join the carriers: the web
 * client's derived class-icon/color maps are structure-classed cached reads
 * feeding every row bullet, class pill, and gallery — a class icon/color
 * write must invalidate them, and the summaries cannot see the payload
 * change. (Store
 * ChangeSummaries do not carry the payload, so the remote path classifies off
 * the envelopes instead.)
 */
export function isListingAffectingEnvelope(envelope: {
  opType: string;
  payload?: unknown;
}): boolean {
  if (isListingAffectingOp(envelope.opType)) return true;
  return (
    envelope.opType === "object.update" &&
    typeof envelope.payload === "object" &&
    envelope.payload !== null &&
    ("isEmbedded" in envelope.payload ||
      "active" in envelope.payload ||
      "aliasedNodeId" in envelope.payload ||
      "icon" in envelope.payload ||
      "color" in envelope.payload)
  );
}

/**
 * Per-batch summary for incremental UI invalidation. `affectedNodeIds` is
 * flat and deduped but NOT ancestor-expanded (the embedding client owns the
 * store and does that at notify time).
 */
export interface BatchChangeInfo {
  affectedNodeIds: string[];
  structural: boolean;
  /**
   * True when every included envelope's scope is complete once the embedding
   * client unions its pre-apply ancestors and expands post-apply ancestors —
   * node-scoped cache keys then invalidate by id instead of all at once.
   */
  scopeComplete?: boolean;
}

/**
 * Structural envelopes whose touched scope is fully described by the store
 * ChangeSummary ids plus post-apply ancestor expansion: creates (fresh and
 * re-create OR-Set carriers), moves (applier summaries carry oldAncestors),
 * and object.update flips (parent chain never moves). Deletes/restores,
 * aliasedNodeId reresolution, and class/schema ops still dirty every cached
 * key conservatively while keeping their affected ids for row scoping.
 */
export function hasCompleteStructuralScope(envelope: {
  opType: string;
  payload?: unknown;
}): boolean {
  if (!isListingAffectingEnvelope(envelope)) return true;
  if (envelope.opType === "object.create" || envelope.opType === "object.move") return true;
  if (
    envelope.opType === "object.update" &&
    typeof envelope.payload === "object" &&
    envelope.payload !== null &&
    !("aliasedNodeId" in envelope.payload)
  ) {
    return true;
  }
  return false;
}

/**
 * Summarize raw envelopes. `affectedNodeIds` here is the ENVELOPE-carried
 * (authored) metadata — the store's per-apply ChangeSummary is authoritative
 * when available (summarizeAppliedChanges); use this only where summaries
 * do not exist (the client's remote-batch wrapper).
 */
export function summarizeEnvelopes(
  envelopes: ReadonlyArray<{ opType: string; affectedNodeIds: string[]; payload?: unknown }>,
): BatchChangeInfo {
  const affected = new Set<string>();
  let structural = false;
  for (const envelope of envelopes) {
    if (isListingAffectingEnvelope(envelope)) structural = true;
    for (const id of envelope.affectedNodeIds) affected.add(id);
  }
  return { affectedNodeIds: [...affected], structural };
}

/**
 * Summarize an applied batch from the store's ChangeSummaries (1:1 with the
 * applied envelopes) zipped with the envelopes themselves: the structural
 * check needs the envelope (op type + payload — presentAsMain rides
 * object.update), while the affected ids come from the summary the applier
 * computed (envelope-carried metadata can be incomplete).
 */
export function summarizeAppliedChanges(
  entries: ReadonlyArray<{
    envelope: { opType: string; payload?: unknown };
    summary: { affectedNodeIds: string[]; ignored: boolean; stateChanged?: boolean };
  }>,
): BatchChangeInfo {
  const affected = new Set<string>();
  let structural = false;
  let completeScope = true;
  let included = 0;
  for (const { envelope, summary } of entries) {
    if (summary.ignored === true && summary.stateChanged !== true) continue;
    included += 1;
    if (isListingAffectingEnvelope(envelope)) structural = true;
    for (const id of summary.affectedNodeIds) affected.add(id);
    if (!hasCompleteStructuralScope(envelope)) completeScope = false;
  }
  const affectedNodeIds = [...affected];
  return {
    affectedNodeIds,
    structural,
    ...(structural && completeScope && affectedNodeIds.length > 0 ? { scopeComplete: true } : {}),
  };
}

/** Merge change-infos from coalesced notifications: union of ids, OR of structural, AND of scopeComplete. */
export function mergeChangeInfo(
  a: BatchChangeInfo | undefined,
  b: BatchChangeInfo,
): BatchChangeInfo {
  if (a === undefined) {
    return {
      affectedNodeIds: [...b.affectedNodeIds],
      structural: b.structural,
      ...(b.scopeComplete === true ? { scopeComplete: true } : {}),
    };
  }
  const affected = new Set(a.affectedNodeIds);
  for (const id of b.affectedNodeIds) affected.add(id);
  return {
    affectedNodeIds: [...affected],
    structural: a.structural || b.structural,
    ...(a.scopeComplete === true && b.scopeComplete === true ? { scopeComplete: true } : {}),
  };
}
