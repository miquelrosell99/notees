/**
 * Human-facing op catalog — the discovery layer over `OP_PAYLOAD_SCHEMAS`.
 * Each entry carries a one-line description and an example payload, mirroring
 * the doc comments in op-types.ts (that file stays the normative wire spec;
 * this file is its ergonomic index). Maintained per the owner doc rule: a new
 * op type lands here in the same pass as op-types.ts.
 */

export interface OpCatalogEntry {
  opType: string;
  /** One line — what the op does, in migration-script vocabulary. */
  description: string;
  /** Copy-adaptable payload (ids are placeholders). */
  example: Record<string, unknown>;
  /** Default affectedNodeIds when the caller passes none. */
  affected: "objectId" | "classId" | "none";
}

export const OP_CATALOG: OpCatalogEntry[] = [
  {
    opType: "object.create",
    description:
      "Create a node — or, re-issued on an EXISTING id, seed class/tag OR-Set membership without touching the tree (the add-wins carrier).",
    example: { objectId: "<uuid>", isEmbedded: false, classIds: ["<class-uuid>"], contentAst: [{ type: "text", text: "Title" }] },
    affected: "objectId",
  },
  {
    opType: "object.update",
    description: "LWW field writes: embedding flag (promote/demote), icon, color, the wire node fields (coverAssetId, bannerAssetId, aliasedNodeId, description — description is the page subtitle, uncapped plain text), the archival bit (active — presence writes: false archives, true unarchives; default reads filter archived nodes out), content (contentAst readable carrier or contentDeltaB64 wire carrier — exactly one per update). color: preset token or #RRGGBB hex (colors.ts grammar), null clears.",
    example: { objectId: "<uuid>", color: "sky" },
    affected: "objectId",
  },
  {
    opType: "object.text.merge",
    description:
      "Concurrent rich-text merge (RGA sequence CRDT over Unicode code points + atomic rich tokens): inserts chain after an origin element id [lamport, replica, index]; deletes tombstone target ids. Order-independent convergence across replicas; mentions/class links/embeds stay atomic.",
    example: {
      objectId: "<uuid>",
      lamport: 1,
      edits: [{ type: "insert", after: null, atoms: [{ kind: "text", char: "!" }] }],
    },
    affected: "objectId",
  },
  {
    opType: "object.delete",
    description: "Soft-delete (trash, subtree rides along); permanent: true hard-deletes. On a CLASS node the applier routes: a LOCKED system class (date chain, table, asset, query, code, template, comment) fails loud; a family base (task, event, meeting, source, person) applies as the family's feature toggle off; any other system class archives (active = false) instead of trashing; a user class takes the plain trash row. Membership rides in every arm.",
    example: { objectId: "<uuid>", permanent: false },
    affected: "objectId",
  },
  {
    opType: "object.restore",
    description:
      "Restore from the trash — whole-tree: the subtree trashed with the node reactivates, a descendant with its own trash row (trashed independently) stays trashed. LWW against object.delete by log order.",
    example: { objectId: "<uuid>" },
    affected: "objectId",
  },
  {
    opType: "trash.empty",
    description:
      "Empty the trash: permanently delete every soft-trashed subtree root (the subtree rides, like object.delete permanent). Apply-time set, no payload; restore-before-empty survives, restore-after-empty is log-order LWW.",
    example: {},
    affected: "none",
  },
  {
    opType: "object.move",
    description: "Reparent + fractional sibling order (afterId/beforeId anchors; null parent = workspace root).",
    example: { objectId: "<uuid>", parentId: "<parent-uuid>", afterId: "<sibling-uuid>" },
    affected: "objectId",
  },
  {
    opType: "class.create",
    description: "Declare a class node (always a root); title rides contentAst (title-is-content — there is no name field).",
    example: { classId: "<uuid>", contentAst: [{ type: "text", text: "Genre" }] },
    affected: "classId",
  },
  {
    opType: "class.update",
    description: "Class title/icon/color/description (partial patch semantics, null clears).",
    example: { classId: "<uuid>", contentAst: [{ type: "text", text: "Renamed" }] },
    affected: "classId",
  },
  {
    opType: "class.unassign",
    description: "OR-Set remove for class membership (idempotent tombstone; authored property values survive). The sole per-node strip — class archival/trash never touches memberships (membership rides).",
    example: { objectId: "<uuid>", classId: "<class-uuid>" },
    affected: "objectId",
  },
  {
    opType: "class.reorder",
    description: "Display order of an object's classes (LWW array; unlisted members sort by id after).",
    example: { objectId: "<uuid>", classIds: ["<class-uuid>", "<class-uuid>"] },
    affected: "objectId",
  },
  {
    opType: "tag.unassign",
    description: "OR-Set remove for tag membership (mirrors the class pair with the strictly-greater add tiebreak).",
    example: { objectId: "<uuid>", tagId: "<class-node-uuid>" },
    affected: "objectId",
  },
  {
    opType: "class.setExtends",
    description: "Replace a class's full parent set (m2m; cycles fail loud; the closure is applier-maintained).",
    example: { classId: "<uuid>", parentClassIds: ["<parent-class-uuid>"] },
    affected: "classId",
  },
  {
    opType: "class.property.set",
    description: "Upsert a class→property-schema binding (active + pinned + showInNodeRows flags only; omitted fields keep).",
    example: { classId: "<uuid>", propertySchemaId: "<schema-uuid>", active: true, pinned: true, showInNodeRows: true },
    affected: "classId",
  },
  {
    opType: "class.property.unset",
    description: "Delete a class→schema binding row (authored values on nodes survive).",
    example: { classId: "<uuid>", propertySchemaId: "<schema-uuid>" },
    affected: "classId",
  },
  {
    opType: "propertySchema.create",
    description: "Register a property schema (fixed id, type/multi/icon/scopeClassIds/options/targetClassFilter).",
    example: { propertySchemaId: "<uuid>", name: "rating", type: "number", scopeClassIds: ["<class-uuid>"] },
    affected: "none",
  },
  {
    opType: "propertySchema.update",
    description: "Patch a schema's registry fields (name/icon/options/scopeClassIds/targetClassFilter/multi/validationRules/formats/display — partial, null clears).",
    example: { propertySchemaId: "<uuid>", name: "score", display: "bullet" },
    affected: "none",
  },
  {
    opType: "propertySchema.delete",
    description: "Deactivate a property schema.",
    example: { propertySchemaId: "<uuid>" },
    affected: "none",
  },
  {
    opType: "property.set",
    description: "Write an authored property value at an idx (multi-value slots carry a per-element elementId; object-typed values are {nodeId} refs).",
    example: { objectId: "<uuid>", propertySchemaId: "<schema-uuid>", value: "…", idx: 0, elementId: "<element-uuid>" },
    affected: "objectId",
  },
  {
    opType: "property.unset",
    description: "Remove an authored property value — by elementId (multi-value OR-Set remove) or by idx (legacy positional slot).",
    example: { objectId: "<uuid>", propertySchemaId: "<schema-uuid>", elementId: "<element-uuid>" },
    affected: "objectId",
  },
  {
    opType: "property.assign",
    description: "Declare a node→property assignment WITHOUT a value (the v1 node_property lineage) — the panel row renders empty and the row's editor authors the first value later. Presence LWW per (object, schema); scope stays the sole locality authority (R3 rejects ineligible nodes).",
    example: { objectId: "<uuid>", propertySchemaId: "<schema-uuid>" },
    affected: "objectId",
  },
  {
    opType: "property.unassign",
    description: "Remove a node→property assignment (authored values survive — never retroactive).",
    example: { objectId: "<uuid>", propertySchemaId: "<schema-uuid>" },
    affected: "objectId",
  },
  {
    opType: "property.empty",
    description: "Clear EVERY authored value of one property on a node while KEEPING the assignment (the empty-row renders again; a bound default resurfaces) — tombstones both addressing families at the empty's HLC, so older concurrent adds stay dead.",
    example: { objectId: "<uuid>", propertySchemaId: "<schema-uuid>" },
    affected: "objectId",
  },
  {
    opType: "asset.attach",
    description: "Attach a CAS asset to a node (inline embed vs attachment rides metadata).",
    example: { objectId: "<uuid>", assetId: "<asset-uuid>" },
    affected: "objectId",
  },
  {
    opType: "asset.detach",
    description: "Detach an asset from a node (the CAS blob survives until GC).",
    example: { objectId: "<uuid>", assetId: "<asset-uuid>" },
    affected: "objectId",
  },
  {
    opType: "collection.member.add",
    description: "Add a member to a collection node.",
    example: { collectionId: "<uuid>", memberId: "<uuid>" },
    affected: "none",
  },
  {
    opType: "collection.member.remove",
    description: "Remove a collection member.",
    example: { collectionId: "<uuid>", memberId: "<uuid>" },
    affected: "none",
  },
  {
    opType: "workspace.feature.set",
    description:
      "Per-workspace feature toggle, LWW by HLC on (workspace, feature); absent row = enabled. The five family toggles derive the membership-preserving archival of the feature's managed system classes — toggle-off hides surfaces and keeps data; object.delete on a family base class routes here (the delete-as-disable path). The journal toggle gates the journal surfaces (nav view, Today-page management) — the date classes stay always-on. An optional `settings` record carries per-feature configuration (feature-scoped vocabulary, e.g. the Sources citekey pattern); it is LWW with the row — a winning payload without `settings` stores NULL and reads back undefined.",
    example: {
      feature: "sources",
      enabled: true,
      settings: { citekeyPattern: "[auth:lower][year]", autoCitekey: true },
    },
    affected: "none",
  },
  {
    opType: "workspace.key.rotate",
    description:
      "Key-free workspace keyring rotation marker: advances the active key epoch monotonically (stale/replayed markers are no-ops). Carries NO key material — epoch wraps are sealed to each member's X25519 public key (or master key) and travel only through GET /api/workspaces/:id/keys and POST …/keys/rotate.",
    example: { newEpoch: 1, reason: "manual" },
    affected: "none",
  },
  {
    opType: "workspace.capability.set",
    description:
      "Sealed subtree capability binding (envelope v4): binds an opaque keyId (b64u SHA-256 prefix of a subtree key) to rootNodeId with role read|edit|revoked (LWW by hlc+actor). Envelopes stamped with keyId must be sealed under that subtree key, carry an active edit binding, and touch only rootNodeId's descendant closure.",
    example: { keyId: "<b64u-sha256-32>", rootNodeId: "<uuid>", role: "edit" },
    affected: "none",
  },
  {
    opType: "external_ref.set",
    description:
      "External-id mapping for importer/sync plugins, LWW by envelope (hlc, actor) on the ref key. ref is the caller-namespaced key <provider>:<kind>:<externalId> (opaque to the protocol, ≤ 512 chars); a re-set moves the mapping to another nodeId; a node may carry many refs; no FK — a hard delete of the node purges its rows, soft-trash keeps them.",
    example: { ref: "gcal:event:abc123@google.com", nodeId: "<uuid>" },
    affected: "objectId",
  },
  {
    opType: "external_ref.delete",
    description:
      "Remove an external-id mapping (the ref key's LWW delete; a stale concurrent set loses to the tombstone). The rows of a hard-deleted node are purged by the object.delete applier, not by this op.",
    example: { ref: "gcal:event:abc123@google.com" },
    affected: "none",
  },
  {
    opType: "card.review",
    description:
      "Memorization-card review record: one op per graded review, carrying the full SRS state transition (stateBefore/stateAfter — due/reps/interval/ease/difficulty/stability; null ease/difficulty/stability = uninitialized) so every replica derives the same scheduling outcome. grade is again/hard/good/easy; algorithm names the scheduler (sm2/fsrs); sessionId groups one study session's reviews. The store keeps the latest review's stateAfter as the card's derived SRS state.",
    example: {
      cardId: "<uuid>",
      grade: "good",
      algorithm: "sm2",
      stateBefore: { due: null, reps: 0, interval: 0, ease: null, difficulty: null, stability: null },
      stateAfter: { due: "2026-10-29", reps: 1, interval: 1, ease: 2.5, difficulty: null, stability: null },
      reviewedAt: "2026-10-28T10:00:00.000Z",
      sessionId: "<uuid>",
    },
    affected: "objectId",
  },
];

const BY_TYPE = new Map(OP_CATALOG.map((entry) => [entry.opType, entry]));

/** One catalog entry, or null for an op type with no catalog row (fail soft for discovery UIs). */
export function describeOp(opType: string): OpCatalogEntry | null {
  return BY_TYPE.get(opType) ?? null;
}
