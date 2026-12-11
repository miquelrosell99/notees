/**
 * The reference-key extraction for the log-repair scripts — the V4 arm's
 * detection core (scripts/repair-log-conformance.mts, the reference-ghost
 * deletion sweep).
 *
 * PARITY LAW (two homes, one judgment): the recursive `nodeId` walk below
 * mirrors `collectRefs` in apps/server/src/workspace-store.ts
 * `auditDanglingRefs` EXACTLY — the same `nodeId` key rule, the same
 * array/record recursion — and LOG_CREATE_ID_FIELDS mirrors its
 * AUDITED_CREATE_OPS table (object.create/class.create/propertySchema.create
 * and the payload field each authors; date-chain creates are object.create).
 * The server's audit latches `diverged` on exactly these references; the V4
 * arm deletes exactly that poison class. Drift between the two homes would
 * let the audit flag what the repair never plans (or the repair delete what
 * the audit never flagged) — change one, change both.
 *
 * The V4 key set is the audit's superset, deliberately: the audit judges
 * only property.set values + external_ref.set nodeIds (the quarantine-
 * tolerant carriers of the 2026-11-02 prune incident); the repair
 * additionally judges the direct address keys — object.update/object.delete/
 * class.unassign/collection.member.add|remove and every class.* classId —
 * because those poison every fresh replay through the fail-loud requireNode
 * path, and collection.member.add|remove / external_ref.set apply WITHOUT
 * an existence check (pure INSERT, no FK), so a structural scan is the only
 * thing that catches them at all. Ops outside this table that address
 * ghosts (object.move, property.* carrying nodes, …) stay the script's
 * UNKNOWN arm — reported and aborting before any write, never guessed.
 */

/** The create ops and the payload field each one authors. */
export const LOG_CREATE_ID_FIELDS: Record<string, string> = {
  "object.create": "objectId",
  "class.create": "classId",
  "propertySchema.create": "propertySchemaId",
};

/**
 * The direct address keys per op family (top-level payload fields naming
 * node ids). collection.member.* rides the wire's {collectionId, objectId}
 * pair (the op catalog's example `memberId` is stale — the applier reads
 * objectId); both ends name nodes.
 */
const DIRECT_REFERENCE_KEYS: Record<string, readonly string[]> = {
  "object.update": ["objectId"],
  "object.delete": ["objectId"],
  "class.unassign": ["objectId", "classId"],
  "collection.member.add": ["collectionId", "objectId"],
  "collection.member.remove": ["collectionId", "objectId"],
};

/** Ops whose payload carries nodeId references through a whole value tree. */
const RECURSIVE_REFERENCE_OPS = new Set(["property.set", "external_ref.set"]);

/**
 * The recursive nodeId collector — byte-for-byte the audit's walk: descend
 * arrays and records; every string value under a key named exactly `nodeId`
 * is a node reference (the canonical {nodeId} ref or a nested range slot,
 * start/end included by construction).
 */
export function collectNodeIdRefs(value: unknown, sink: (id: string) => void): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectNodeIdRefs(entry, sink);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "nodeId" && typeof entry === "string") {
        sink(entry);
      } else {
        collectNodeIdRefs(entry, sink);
      }
    }
  }
}

/**
 * Every node id an op's payload addresses — the V4 judgment's reference set.
 * property.set recurses ONLY the value tree (objectId is the carrying node
 * itself, propertySchemaId is schema space, never judged); external_ref.set
 * recurses its whole payload; every class.* op's classId is judged (classes
 * are nodes), the create itself excepted — it AUTHORS its id.
 */
export function referencedNodeIds(opType: string, payload: unknown): string[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return [];
  const record = payload as Record<string, unknown>;
  const refs = new Set<string>();
  if (opType.startsWith("class.") && opType !== "class.create" && typeof record.classId === "string") {
    refs.add(record.classId);
  }
  const keys = DIRECT_REFERENCE_KEYS[opType];
  if (keys !== undefined) {
    for (const key of keys) {
      const id = record[key];
      if (typeof id === "string") refs.add(id);
    }
  }
  if (RECURSIVE_REFERENCE_OPS.has(opType)) {
    collectNodeIdRefs(opType === "property.set" ? record.value : record, (id) => refs.add(id));
  }
  return [...refs];
}
