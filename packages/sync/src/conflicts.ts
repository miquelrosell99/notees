/**
 * Semantic conflict detection — port of `frontend/src/core/syncConflicts.ts`
 * to the current envelopes and the op registry.
 *
 * Op mapping (the registry has no class.assign op):
 *  - move_move: two `object.move` ops on the same objectId targeting
 *    different parents concurrently — parent/position converge by row-level
 *    LWW (envelope HLC), but the user's intent is ambiguous (two
 *    concurrent re-parents). object.move landed 2026-09-26; the detector
 *    below still keys move_move off `object.create` envelopes carrying an
 *    explicit parentId (the legacy reparent carrier for in-flight logs — a
 *    create re-issued on an existing id is now a strict no-op in the store).
 *  - node_deleted: `object.delete` on one side vs a node mutation on the other.
 *    Mutations: `object.update`, `property.set`, `property.unset`, and a create
 *    carrying parentId (a reparent).
 *  - class_conflict: concurrent `object.create` on the same node seeding
 *    different classIds — the OR-Set unions them, but the user's intent is
 *    ambiguous (assign vs unassign of the same class concurrently).
 *  - property_conflict: `property.set` vs `property.unset` on the same
 *    (objectId, propertySchemaId, idx) — LWW picks a winner, intent is ambiguous.
 *
 *  - content_conflict: concurrent `object.update` ops carrying contentAst on
 *    the same node — content is LWW (there is no text merge), so one side's
 *    text silently loses. The edit LEASES cover the online window (both
 *    devices see the notice); this detector covers the offline window the
 *    leases cannot see. The record captures the LOSING version's content so
 *    the UI can offer a one-click restore — the log is immutable, so the
 *    loss was always recoverable; this makes it visible and cheap.
 *
 * Set-vs-set LWW stays deliberately unreported (the merge is authoritative
 * and the losing scalar is rarely a user-authored paragraph). Reporting
 * never blocks apply.
 */

import { compareHlc, type ContentAst, type Envelope } from "@notees/protocol";

export type ConflictType =
  | "move_move"
  | "node_deleted"
  | "class_conflict"
  | "property_conflict"
  | "content_conflict";

export interface SyncConflict {
  /** The node both sides mutated. */
  nodeId: string;
  conflictType: ConflictType;
  localEnvelopeIds: string[];
  remoteEnvelopeIds: string[];
  /**
   * content_conflict only: the losing side's content write (lower HLC of
   * each side's latest contentAst-carrying update), captured so the UI can
   * offer a restore without a log read. The winner re-applies as a plain
   * object.update with a fresh HLC.
   */
  losingContent?: { envelopeId: string; deviceId: string; contentAst: ContentAst };
}

function payloadOf(envelope: Envelope): Record<string, unknown> {
  return envelope.payload as Record<string, unknown>;
}

/** Payloads key the node as objectId (nodeId kept as fallback). */
function getNodeId(envelope: Envelope): string | undefined {
  const payload = payloadOf(envelope);
  if (typeof payload.objectId === "string") return payload.objectId;
  return typeof payload.nodeId === "string" ? payload.nodeId : undefined;
}

function getParentId(envelope: Envelope): string | null | undefined {
  return payloadOf(envelope).parentId as string | null | undefined;
}

function getClassIds(envelope: Envelope): string[] {
  const value = payloadOf(envelope).classIds;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function getPropertyKey(envelope: Envelope): string | undefined {
  const payload = payloadOf(envelope);
  const nodeId = getNodeId(envelope);
  if (!nodeId || typeof payload.propertySchemaId !== "string") return undefined;
  const idx = typeof payload.idx === "number" ? payload.idx : 0;
  return `${nodeId}:${payload.propertySchemaId}:${idx}`;
}

const DELETE_OPS = new Set(["object.delete"]);
const MUTATION_OPS = new Set(["object.update", "property.set", "property.unset"]);

/** A create carrying an explicit parentId on an existing node is a reparent. */
function isReparentCreate(envelope: Envelope): boolean {
  return envelope.opType === "object.create" && getParentId(envelope) != null;
}

function isNodeMutation(envelope: Envelope): boolean {
  return MUTATION_OPS.has(envelope.opType) || isReparentCreate(envelope);
}

/** An object.update carrying a content write (icon/color-only updates don't clash textually). */
function isContentUpdate(envelope: Envelope): boolean {
  return envelope.opType === "object.update" && payloadOf(envelope).contentAst !== undefined;
}

/** Each side's effective content write: its latest (max-HLC) contentAst update. */
function latestContentUpdate(envelopes: readonly Envelope[]): Envelope | undefined {
  let latest: Envelope | undefined;
  for (const envelope of envelopes) {
    if (!isContentUpdate(envelope)) continue;
    if (latest === undefined || compareHlc(envelope.hlc, latest.hlc) > 0) latest = envelope;
  }
  return latest;
}

export function detectConflicts(
  remoteEnvelopes: readonly Envelope[],
  localEnvelopes: readonly Envelope[],
): SyncConflict[] {
  const conflicts: SyncConflict[] = [];
  const byNode = new Map<string, { remote: Envelope[]; local: Envelope[] }>();

  const bucket = (envelope: Envelope, side: "remote" | "local") => {
    const nodeId = getNodeId(envelope);
    if (!nodeId) return;
    let entry = byNode.get(nodeId);
    if (!entry) {
      entry = { remote: [], local: [] };
      byNode.set(nodeId, entry);
    }
    entry[side].push(envelope);
  };

  for (const envelope of remoteEnvelopes) bucket(envelope, "remote");
  for (const envelope of localEnvelopes) bucket(envelope, "local");

  for (const [nodeId, { remote, local }] of byNode) {
    const remoteCreates = remote.filter((env) => env.opType === "object.create");
    const localCreates = local.filter((env) => env.opType === "object.create");
    const remoteDeletes = remote.filter((env) => DELETE_OPS.has(env.opType));
    const localDeletes = local.filter((env) => DELETE_OPS.has(env.opType));

    // Move/move: same node reparented to different parents concurrently.
    for (const r of remoteCreates) {
      for (const l of localCreates) {
        const rParent = getParentId(r);
        const lParent = getParentId(l);
        if (rParent != null && lParent != null && rParent !== lParent) {
          conflicts.push({
            nodeId,
            conflictType: "move_move",
            localEnvelopeIds: [l.id],
            remoteEnvelopeIds: [r.id],
          });
        }
      }
    }

    // Delete/edit: one side deleted the node while the other mutated it.
    if (remoteDeletes.length > 0 && local.some(isNodeMutation)) {
      conflicts.push({
        nodeId,
        conflictType: "node_deleted",
        localEnvelopeIds: local.filter(isNodeMutation).map((env) => env.id),
        remoteEnvelopeIds: remoteDeletes.map((env) => env.id),
      });
    }
    if (localDeletes.length > 0 && remote.some(isNodeMutation)) {
      conflicts.push({
        nodeId,
        conflictType: "node_deleted",
        localEnvelopeIds: localDeletes.map((env) => env.id),
        remoteEnvelopeIds: remote.filter(isNodeMutation).map((env) => env.id),
      });
    }

    // Content conflict: both sides wrote the node's content concurrently —
    // LWW silently discards one side's text (there is no text merge). The
    // losing side is the lower-HLC of the two latest content writes; its
    // content rides the record for one-click restore. Identical content on
    // both sides is convergence, not a clash.
    {
      const rLatest = latestContentUpdate(remote);
      const lLatest = latestContentUpdate(local);
      if (
        rLatest !== undefined &&
        lLatest !== undefined &&
        JSON.stringify(payloadOf(rLatest).contentAst) !== JSON.stringify(payloadOf(lLatest).contentAst)
      ) {
        const loser = compareHlc(rLatest.hlc, lLatest.hlc) > 0 ? lLatest : rLatest;
        conflicts.push({
          nodeId,
          conflictType: "content_conflict",
          localEnvelopeIds: [lLatest.id],
          remoteEnvelopeIds: [rLatest.id],
          losingContent: {
            envelopeId: loser.id,
            deviceId: loser.deviceId,
            contentAst: payloadOf(loser).contentAst as ContentAst,
          },
        });
      }
    }

    // Class conflict: concurrent creates seeding different class sets.
    for (const r of remoteCreates) {
      for (const l of localCreates) {
        const rClasses = new Set(getClassIds(r));
        const lClasses = new Set(getClassIds(l));
        const symmetricDiff =
          [...rClasses].some((c) => !lClasses.has(c)) || [...lClasses].some((c) => !rClasses.has(c));
        if (symmetricDiff) {
          conflicts.push({
            nodeId,
            conflictType: "class_conflict",
            localEnvelopeIds: [l.id],
            remoteEnvelopeIds: [r.id],
          });
        }
      }
    }
  }

  // Property set/unset conflict: same slot changed in opposite directions.
  const remoteProps = remoteEnvelopes.filter((env) =>
    ["property.set", "property.unset"].includes(env.opType),
  );
  const localProps = localEnvelopes.filter((env) =>
    ["property.set", "property.unset"].includes(env.opType),
  );
  for (const r of remoteProps) {
    for (const l of localProps) {
      const rKey = getPropertyKey(r);
      if (rKey === undefined || rKey !== getPropertyKey(l)) continue;
      if (r.opType === l.opType) continue;
      const nodeId = getNodeId(r);
      if (!nodeId) continue;
      conflicts.push({
        nodeId,
        conflictType: "property_conflict",
        localEnvelopeIds: [l.id],
        remoteEnvelopeIds: [r.id],
      });
    }
  }

  return conflicts;
}
