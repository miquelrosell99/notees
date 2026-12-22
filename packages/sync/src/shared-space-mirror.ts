import {
  contentAstSchema,
  envelopeSchema,
  isEncryptedPayload,
  payloadSchemaFor,
  queryAstSchema,
  type Condition,
  type Envelope,
  type Group,
  type QueryAst,
  type TargetRef,
  type TextElementId,
} from "@notees/protocol";

import { SEED_REPLICA_ID } from "@notees/domain";

export type SharedSpaceMirrorDirection = "source-to-shared" | "shared-to-source";
export type SharedSpaceReferenceKind = "node" | "class" | "propertySchema" | "collection" | "asset";
export type SharedSpacePropertyValueType = "scalar" | "node" | "asset";

export interface SharedSpaceMirrorSupportIds {
  classIds: readonly string[];
  propertySchemaIds: readonly string[];
  collectionIds: readonly string[];
}

export interface SharedSpaceMirrorConfig {
  sourceWorkspaceId: string;
  sharedWorkspaceId: string;
  rootNodeId: string;
  /** The root and every initially mirrored descendant. Node ids are preserved. */
  sharedNodeIds: readonly string[];
  /** Authoritative source-side id set used to reject reverse-create capture of private nodes. */
  sourceNodeIds: readonly string[] | (() => readonly string[]);
  supportIds: SharedSpaceMirrorSupportIds;
  /** Source asset node id -> copied shared asset node id. */
  assetIds?: Readonly<Record<string, string>>;
  /** Destination asset node id -> CAS metadata after encryption in the destination workspace. */
  assetMetadata?: Readonly<Record<string, { hash: string; size: number }>>;
  /** Node/asset schemas whose references need remapping. Unlisted schemas are scalar and pass through verbatim. */
  propertyValueTypes?: Readonly<Record<string, SharedSpacePropertyValueType>>;
  allocateEnvelopeId: (input: Envelope, direction: SharedSpaceMirrorDirection) => string;
  /** Must return the same neutral, globally unique UUID for the same kind and source id. */
  placeholderId: (kind: SharedSpaceReferenceKind, sourceId: string) => string;
}

export interface SharedSpaceMirrorOperationRecord {
  direction: SharedSpaceMirrorDirection;
  envelope: Envelope;
}

export interface SharedSpaceMirrorOriginRecord {
  direction: SharedSpaceMirrorDirection;
  inputId: string;
}

export interface SharedSpacePlaceholderRecord {
  kind: SharedSpaceReferenceKind;
  sourceId: string;
}

/** JSON-serializable durable state. Callers persist it atomically with the planned envelope. */
export interface SharedSpaceMirrorState {
  version: 1;
  operations: Record<string, SharedSpaceMirrorOperationRecord>;
  origins: Record<string, SharedSpaceMirrorOriginRecord>;
  references: {
    bySource: Record<string, string>;
    byPlaceholder: Record<string, SharedSpacePlaceholderRecord>;
  };
  createdNodeIds: string[];
}

export type SharedSpaceMirrorPlan =
  | {
      kind: "converted";
      direction: SharedSpaceMirrorDirection;
      envelope: Envelope;
      state: SharedSpaceMirrorState;
    }
  | {
      kind: "duplicate";
      direction: SharedSpaceMirrorDirection;
      envelope: Envelope;
      state: SharedSpaceMirrorState;
    }
  | {
      kind: "suppressed";
      direction: SharedSpaceMirrorDirection;
      inputId: string;
      originalInputId: string;
      state: SharedSpaceMirrorState;
    };

export type SharedSpaceMirrorErrorCode =
  | "INVALID_ENVELOPE"
  | "INVALID_STATE"
  | "UNSUPPORTED_OP"
  | "TRASH_EMPTY_UNSUPPORTED"
  | "SOURCE_AUTHORITATIVE_DELETE"
  | "SUPPORT_DEFINITION_WRITE"
  | "OUT_OF_SCOPE"
  | "ROOT_ESCAPE"
  | "UNKNOWN_SHARED_REFERENCE"
  | "ASSET_NOT_COPIED"
  | "INVALID_PLACEHOLDER"
  | "PLACEHOLDER_COLLISION"
  | "INVALID_ALLOCATED_ID"
  | "OP_ID_COLLISION";

export class SharedSpaceMirrorError extends Error {
  readonly opId: string;
  readonly opType: string;
  readonly path: string | undefined;

  constructor(
    readonly code: SharedSpaceMirrorErrorCode,
    opId: string,
    opType: string,
    message: string,
    path?: string,
  ) {
    super(`${opType} (${opId})${path === undefined ? "" : ` at ${path}`}: ${message}`);
    this.name = "SharedSpaceMirrorError";
    this.opId = opId;
    this.opType = opType;
    this.path = path;
  }
}

export const SHARED_SPACE_MIRROR_SUPPORTED_OP_TYPES = [
  "object.create",
  "object.update",
  "object.text.merge",
  "object.delete",
  "object.restore",
  "object.move",
  "class.create",
  "class.update",
  "class.unassign",
  "class.reorder",
  "tag.unassign",
  "class.setExtends",
  "class.property.set",
  "class.property.unset",
  "propertySchema.create",
  "propertySchema.update",
  "propertySchema.delete",
  "property.set",
  "property.unset",
  "property.assign",
  "property.unassign",
  "property.empty",
  "asset.attach",
  "asset.detach",
  "collection.member.add",
  "collection.member.remove",
] as const;

export function createSharedSpaceMirrorState(): SharedSpaceMirrorState {
  return {
    version: 1,
    operations: {},
    origins: {},
    references: { bySource: {}, byPlaceholder: {} },
    createdNodeIds: [],
  };
}

interface ConversionContext {
  input: Envelope;
  config: SharedSpaceMirrorConfig;
  direction: SharedSpaceMirrorDirection;
  forward: boolean;
  state: SharedSpaceMirrorState;
  draft: SharedSpaceMirrorState;
  sharedNodeIds: Set<string>;
  sourceNodeIds: ReadonlySet<string>;
  classIds: Set<string>;
  propertySchemaIds: Set<string>;
  collectionIds: Set<string>;
  sourceAssetIds: Map<string, string>;
  sharedAssetIds: Map<string, string>;
}

function fail(
  ctx: ConversionContext,
  code: SharedSpaceMirrorErrorCode,
  message: string,
  path?: string,
): never {
  throw new SharedSpaceMirrorError(code, ctx.input.id, ctx.input.opType, message, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

function cloneState(state: SharedSpaceMirrorState): SharedSpaceMirrorState {
  return {
    version: 1,
    operations: { ...state.operations },
    origins: { ...state.origins },
    references: {
      bySource: { ...state.references.bySource },
      byPlaceholder: { ...state.references.byPlaceholder },
    },
    createdNodeIds: [...state.createdNodeIds],
  };
}

function sourceReferenceKey(kind: SharedSpaceReferenceKind, sourceId: string): string {
  return `${kind}:${sourceId}`;
}

function assetMaps(ctx: ConversionContext): void {
  for (const [sourceId, sharedId] of ctx.sourceAssetIds) {
    if (!isUuid(sourceId) || !isUuid(sharedId)) {
      fail(ctx, "INVALID_STATE", "asset mappings must contain UUIDs", "config.assetIds");
    }
    const existing = ctx.sharedAssetIds.get(sharedId);
    if (existing !== undefined && existing !== sourceId) {
      fail(ctx, "INVALID_STATE", "two source assets map to the same shared asset", "config.assetIds");
    }
    ctx.sharedAssetIds.set(sharedId, sourceId);
  }
}

function isInitiallyShared(ctx: ConversionContext, kind: SharedSpaceReferenceKind, id: string): boolean {
  switch (kind) {
    case "node":
      return ctx.sharedNodeIds.has(id) || ctx.classIds.has(id) || ctx.collectionIds.has(id);
    case "class":
      return ctx.classIds.has(id);
    case "propertySchema":
      return ctx.propertySchemaIds.has(id);
    case "collection":
      return ctx.collectionIds.has(id);
    case "asset":
      return ctx.sharedNodeIds.has(id);
  }
}

function placeholderCollidesWithSharedId(ctx: ConversionContext, placeholder: string): boolean {
  return (
    ctx.sharedNodeIds.has(placeholder) ||
    ctx.classIds.has(placeholder) ||
    ctx.propertySchemaIds.has(placeholder) ||
    ctx.collectionIds.has(placeholder) ||
    ctx.sharedAssetIds.has(placeholder)
  );
}

function placeholderFor(ctx: ConversionContext, kind: SharedSpaceReferenceKind, sourceId: string): string {
  const key = sourceReferenceKey(kind, sourceId);
  const existing = ctx.draft.references.bySource[key];
  if (existing !== undefined) return existing;
  const placeholder = ctx.config.placeholderId(kind, sourceId);
  if (!isUuid(placeholder) || placeholder === sourceId || placeholderCollidesWithSharedId(ctx, placeholder)) {
    fail(ctx, "INVALID_PLACEHOLDER", "placeholder must be a neutral UUID outside the shared id set");
  }
  const owner = ctx.draft.references.byPlaceholder[placeholder];
  if (owner !== undefined && (owner.kind !== kind || owner.sourceId !== sourceId)) {
    fail(ctx, "PLACEHOLDER_COLLISION", "placeholder already belongs to another source reference");
  }
  ctx.draft.references.bySource[key] = placeholder;
  ctx.draft.references.byPlaceholder[placeholder] = { kind, sourceId };
  return placeholder;
}

function mapReference(ctx: ConversionContext, kind: SharedSpaceReferenceKind, id: unknown): string {
  if (!isUuid(id)) fail(ctx, "OUT_OF_SCOPE", `${kind} reference must be a UUID, got ${String(id)}`);
  if (kind === "node" || kind === "asset") {
    const mapped = ctx.forward ? ctx.sourceAssetIds.get(id) : ctx.sharedAssetIds.get(id);
    if (mapped !== undefined) return mapped;
  }
  if (isInitiallyShared(ctx, kind, id)) return id;
  if (ctx.forward) return placeholderFor(ctx, kind, id);
  const owner = ctx.draft.references.byPlaceholder[id];
  if (owner === undefined || owner.kind !== kind) {
    fail(ctx, "UNKNOWN_SHARED_REFERENCE", "shadow reference is neither shared nor a known placeholder");
  }
  return owner.sourceId;
}

function requireSharedSubject(ctx: ConversionContext, id: string, includeSupport = false): string {
  if (
    ctx.sharedNodeIds.has(id) ||
    (includeSupport && (ctx.classIds.has(id) || ctx.collectionIds.has(id)))
  ) {
    return id;
  }
  fail(ctx, "OUT_OF_SCOPE", "operation subject is outside the shared space", "payload");
}

function requireSharedParent(ctx: ConversionContext, id: unknown, path: string): string {
  if (typeof id !== "string" || !ctx.sharedNodeIds.has(id)) {
    fail(ctx, "ROOT_ESCAPE", "parent must be a node inside the shared root", path);
  }
  return id;
}

function requireSharedSibling(ctx: ConversionContext, id: unknown, path: string): string {
  if (typeof id !== "string" || !ctx.sharedNodeIds.has(id)) {
    fail(ctx, "OUT_OF_SCOPE", "sibling anchor must be inside the shared root", path);
  }
  return id;
}

function rejectSupportWrite(ctx: ConversionContext, id: string): void {
  if (!ctx.forward && (ctx.classIds.has(id) || ctx.collectionIds.has(id))) {
    fail(ctx, "SUPPORT_DEFINITION_WRITE", "support definitions are source-authoritative");
  }
}

function mapReferenceArray(
  ctx: ConversionContext,
  value: unknown,
  kind: SharedSpaceReferenceKind,
): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((id) => mapReference(ctx, kind, id as string));
}

/**
 * Map an RGA element id `[lamport, replicaEnvelopeId, index]` across the
 * mirror. Converted envelopes keep their HLC, so both `object.text.merge`
 * (`[lamport, outputId, index]`) and `object.update.textSplice`
 * (`[SPLICE_LAMPORT_BASE + hlc, outputId, index]`) land on the exact mapped
 * replica id; seed elements (`SEED_REPLICA_ID`) are workspace-invariant.
 */
function mapTextElementId(ctx: ConversionContext, value: unknown, path: string): TextElementId {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    typeof value[0] !== "number" ||
    !Number.isSafeInteger(value[0]) ||
    value[0] < 0 ||
    typeof value[1] !== "string" ||
    typeof value[2] !== "number" ||
    !Number.isInteger(value[2]) ||
    value[2] < 0
  ) {
    fail(ctx, "INVALID_ENVELOPE", "invalid RGA element id", path);
  }
  const [lamport, replicaId, index] = value as [number, string, number];
  if (replicaId === SEED_REPLICA_ID) return [lamport, replicaId, index];
  const converted = ctx.state.operations[replicaId];
  if (converted !== undefined) return [lamport, converted.envelope.id, index];
  const origin = ctx.state.origins[replicaId];
  if (origin !== undefined) return [lamport, origin.inputId, index];
  return fail(ctx, "OUT_OF_SCOPE", "RGA element anchor is outside the mirrored history", path);
}

function mapTextElementIds(ctx: ConversionContext, value: unknown, path: string): TextElementId[] {
  if (!Array.isArray(value)) fail(ctx, "INVALID_ENVELOPE", "expected an RGA element id list", path);
  return value.map((id, index) => mapTextElementId(ctx, id, `${path}[${index}]`));
}

function mapTextAtom(ctx: ConversionContext, value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value) || (value.kind !== "text" && value.kind !== "token")) {
    fail(ctx, "INVALID_ENVELOPE", "invalid RGA text atom", path);
  }
  if (value.kind === "text") return { ...value };
  return { ...value, token: mapContentToken(ctx, value.token) };
}

function mapTextSplice(ctx: ConversionContext, value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail(ctx, "INVALID_ENVELOPE", "invalid object.update textSplice", "payload.textSplice");
  const after = value.after;
  const atoms = value.atoms;
  if (!Array.isArray(atoms)) fail(ctx, "INVALID_ENVELOPE", "textSplice atoms must be a list", "payload.textSplice.atoms");
  return {
    prefixAnchors: mapTextElementIds(ctx, value.prefixAnchors, "payload.textSplice.prefixAnchors"),
    delete: mapTextElementIds(ctx, value.delete, "payload.textSplice.delete"),
    after: after === null ? null : mapTextElementId(ctx, after, "payload.textSplice.after"),
    atoms: atoms.map((atom, index) => mapTextAtom(ctx, atom, `payload.textSplice.atoms[${index}]`)),
    suffixAnchors: mapTextElementIds(ctx, value.suffixAnchors, "payload.textSplice.suffixAnchors"),
  };
}

function mapObjectTextMerge(ctx: ConversionContext, payload: Record<string, unknown>): Record<string, unknown> {
  const objectId = requireSharedSubject(ctx, payload.objectId as string, true);
  rejectSupportWrite(ctx, objectId);
  if (!Array.isArray(payload.edits)) fail(ctx, "INVALID_ENVELOPE", "edits must be a list", "payload.edits");
  return {
    objectId,
    lamport: payload.lamport,
    edits: payload.edits.map((rawEdit, index) => {
      if (!isRecord(rawEdit)) fail(ctx, "INVALID_ENVELOPE", "edit must be an object", `payload.edits[${index}]`);
      if (rawEdit.type === "insert") {
        const atoms = rawEdit.atoms;
        if (!Array.isArray(atoms)) fail(ctx, "INVALID_ENVELOPE", "insert atoms must be a list", `payload.edits[${index}].atoms`);
        return {
          type: "insert",
          after: rawEdit.after === null ? null : mapTextElementId(ctx, rawEdit.after, `payload.edits[${index}].after`),
          atoms: atoms.map((atom, atomIndex) => mapTextAtom(ctx, atom, `payload.edits[${index}].atoms[${atomIndex}]`)),
        };
      }
      if (rawEdit.type === "delete") {
        return {
          type: "delete",
          targets: mapTextElementIds(ctx, rawEdit.targets, `payload.edits[${index}].targets`),
        };
      }
      return fail(ctx, "INVALID_ENVELOPE", "unknown object.text.merge edit type", `payload.edits[${index}]`);
    }),
  };
}

function propertyValueType(ctx: ConversionContext, schemaId: string): SharedSpacePropertyValueType {
  const declared = ctx.config.propertyValueTypes?.[schemaId];
  if (declared !== undefined) return declared;
  if (!ctx.forward) {
    const owner = ctx.draft.references.byPlaceholder[schemaId];
    if (owner?.kind === "propertySchema") {
      return ctx.config.propertyValueTypes?.[owner.sourceId] ?? "scalar";
    }
  }
  return "scalar";
}

function mapPropertyValue(
  ctx: ConversionContext,
  value: unknown,
  kind: SharedSpacePropertyValueType,
  legacyBareUuid: boolean,
): unknown {
  if (kind === "scalar") return value;
  if (typeof value === "string") {
    return legacyBareUuid && isUuid(value) ? mapReference(ctx, kind, value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => mapPropertyValue(ctx, entry, kind, legacyBareUuid));
  }
  if (!isRecord(value)) return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "nodeId" && typeof entry === "string") {
      output[key] = mapReference(ctx, kind, entry);
    } else {
      const nestedLegacy = key === "start" || key === "end" || key === "startDate" || key === "endDate";
      output[key] = mapPropertyValue(ctx, entry, kind, nestedLegacy);
    }
  }
  return output;
}

function mapPropertyMetadata(ctx: ConversionContext, value: unknown): unknown {
  return mapPropertyValue(ctx, value, "node", false);
}

function mapTarget(ctx: ConversionContext, target: TargetRef, family: string): TargetRef {
  if (target.mode === "self") return target;
  if (target.mode === "query") return { mode: "query", root: mapGroup(ctx, target.root) };
  const kind = family === "class" || family === "tags" ? "class" : "node";
  return { mode: "ids", ids: target.ids.map((id) => mapReference(ctx, kind, id)) };
}

function mapCondition(ctx: ConversionContext, condition: Condition): Condition {
  switch (condition.type) {
    case "member":
      if (!("target" in condition)) return { ...condition };
      return { ...condition, target: mapTarget(ctx, condition.target, condition.family) } as Condition;
    case "property": {
      const schemaId = mapReference(ctx, "propertySchema", condition.schemaId);
      const kind = propertyValueType(ctx, condition.schemaId);
      return {
        ...condition,
        schemaId,
        ...(condition.value !== undefined
          ? { value: mapPropertyValue(ctx, condition.value, kind, true) }
          : {}),
        ...(condition.from !== undefined ? { from: mapPropertyValue(ctx, condition.from, kind, true) } : {}),
        ...(condition.to !== undefined ? { to: mapPropertyValue(ctx, condition.to, kind, true) } : {}),
      };
    }
    case "nodeField": {
      if (condition.value === undefined || condition.op === "exists") return { ...condition };
      const kind =
        condition.field === "coverAsset" || condition.field === "bannerAsset"
          ? "asset"
          : condition.field === "aliasedNode"
            ? "node"
            : null;
      return kind === null
        ? { ...condition }
        : { ...condition, value: mapReference(ctx, kind, condition.value) };
    }
    default:
      return { ...condition };
  }
}

function mapGroup(ctx: ConversionContext, group: Group): Group {
  return {
    ...group,
    children: group.children.map((child) => {
      if (child.type === "group") return mapGroup(ctx, child);
      if (child.type === "not") {
        return {
          ...child,
          child: child.child.type === "group" ? mapGroup(ctx, child.child) : mapCondition(ctx, child.child),
        };
      }
      return mapCondition(ctx, child);
    }),
  };
}

function mapQueryAst(ctx: ConversionContext, value: unknown): QueryAst {
  const parsed = queryAstSchema.safeParse(value);
  if (!parsed.success) fail(ctx, "UNSUPPORTED_OP", "only QueryAST v2 can be mirrored safely", "payload.contentAst");
  const ast = parsed.data;
  const scope =
    ast.scope.type === "subtree"
      ? { ...ast.scope, pageId: mapReference(ctx, "node", ast.scope.pageId) }
      : ast.scope.type === "linkedTo"
        ? { ...ast.scope, nodeId: mapReference(ctx, "node", ast.scope.nodeId) }
        : ast.scope;
  return {
    ...ast,
    scope,
    root: mapGroup(ctx, ast.root),
    ...(ast.aggregation === undefined
      ? {}
      : {
          aggregation: {
            dimensions: ast.aggregation.dimensions.map((dimension) => {
              if (dimension.kind === "class") {
                return { ...dimension, id: mapReference(ctx, "class", dimension.id) };
              }
              if (dimension.kind === "property") {
                return { ...dimension, id: mapReference(ctx, "propertySchema", dimension.id) };
              }
              return dimension;
            }),
            measures: ast.aggregation.measures.map((measure) =>
              measure.kind === "property"
                ? { ...measure, id: mapReference(ctx, "propertySchema", measure.id) }
                : { ...measure },
            ),
          },
        }),
  };
}

function mapWhiteboardLayout(ctx: ConversionContext, value: unknown): unknown {
  if (!isRecord(value) || value.cards === undefined) return value;
  if (!isRecord(value.cards)) {
    fail(ctx, "UNSUPPORTED_OP", "whiteboard cards must be an object keyed by node id");
  }
  const cards: Record<string, unknown> = {};
  for (const [nodeId, geometry] of Object.entries(value.cards)) {
    cards[mapReference(ctx, "node", nodeId)] = geometry;
  }
  return { ...value, cards };
}

function mapContentToken(ctx: ConversionContext, token: unknown): unknown {
  if (!isRecord(token) || typeof token.type !== "string") {
    fail(ctx, "INVALID_ENVELOPE", "content token must be an object", "payload.contentAst");
  }
  switch (token.type) {
    case "text": {
      const marks = token.marks;
      if (!Array.isArray(marks)) return token;
      const mappedMarks = marks.map((mark) => {
        if (!isRecord(mark) || mark.type !== "verb" || !isRecord(mark.verb) || typeof mark.verb.propertySchemaId !== "string") {
          return mark;
        }
        return {
          ...mark,
          verb: {
            ...mark.verb,
            propertySchemaId: mapReference(ctx, "propertySchema", mark.verb.propertySchemaId),
          },
        };
      });
      return { ...token, marks: mappedMarks };
    }
    case "mention":
      return { ...token, targetNodeId: mapReference(ctx, "node", token.targetNodeId) };
    case "embed_ref":
      return { ...token, nodeId: mapReference(ctx, "node", token.nodeId) };
    case "class_link":
      return { ...token, classId: mapReference(ctx, "class", token.classId) };
    case "typed_link":
      return {
        ...token,
        ...(isRecord(token.verb) && typeof token.verb.propertySchemaId === "string"
          ? {
              verb: {
                ...token.verb,
                propertySchemaId: mapReference(ctx, "propertySchema", token.verb.propertySchemaId),
              },
            }
          : {}),
      };
    case "asset_ref":
      return { ...token, assetId: mapReference(ctx, "asset", token.assetId) };
    case "query":
      return { ...token, queryAst: mapQueryAst(ctx, token.queryAst) };
    case "whiteboard":
      return { ...token, layout: mapWhiteboardLayout(ctx, token.layout) };
    case "quote":
    case "heading":
      return {
        ...token,
        children: Array.isArray(token.children)
          ? token.children.map((child) => mapContentToken(ctx, child))
          : token.children,
      };
    case "math":
    case "hard_break":
    case "code_block":
    case "hr":
      return { ...token };
    default:
      return fail(ctx, "UNSUPPORTED_OP", `unsupported content token ${token.type}`, "payload.contentAst");
  }
}

function mapContentAst(ctx: ConversionContext, value: unknown): unknown {
  if (value === undefined) return value;
  const parsed = contentAstSchema.safeParse(value);
  if (!parsed.success) fail(ctx, "INVALID_ENVELOPE", "invalid contentAst", "payload.contentAst");
  return parsed.data.map((token) => mapContentToken(ctx, token));
}

function mapCopiedAsset(ctx: ConversionContext, id: unknown): string {
  if (typeof id !== "string" || !isUuid(id)) fail(ctx, "ASSET_NOT_COPIED", "asset id must be a UUID");
  const mapped = ctx.forward ? ctx.sourceAssetIds.get(id) : ctx.sharedAssetIds.get(id);
  if (mapped !== undefined) return mapped;
  if (ctx.sharedNodeIds.has(id)) return id;
  fail(ctx, "ASSET_NOT_COPIED", "asset attach/detach requires an injected copied-asset mapping");
}

function mapAssetAttach(ctx: ConversionContext, payload: Record<string, unknown>): Record<string, unknown> {
  const objectId = mapOrdinaryObjectSubject(ctx, payload);
  const inputAssetId = payload.assetId;
  const assetId = mapCopiedAsset(ctx, inputAssetId);
  const copied = ctx.forward
    ? ctx.sourceAssetIds.has(inputAssetId as string)
    : ctx.sharedAssetIds.has(inputAssetId as string);
  if (!copied) return { ...payload, objectId, assetId };

  const metadata = ctx.config.assetMetadata?.[assetId];
  if (metadata?.hash === undefined || metadata.size === undefined) {
    fail(
      ctx,
      "INVALID_STATE",
      "copied asset attach requires destination hash and size metadata",
      `config.assetMetadata.${assetId}`,
    );
  }
  return { ...payload, objectId, assetId, hash: metadata.hash, size: metadata.size };
}

function mapObjectCreate(ctx: ConversionContext, payload: Record<string, unknown>): Record<string, unknown> {
  const objectId = payload.objectId as string;
  const isRoot = objectId === ctx.config.rootNodeId;
  const isSupport = ctx.classIds.has(objectId) || ctx.collectionIds.has(objectId);
  const known = ctx.sharedNodeIds.has(objectId) || isSupport;
  if (!ctx.forward && !known && ctx.sourceNodeIds.has(objectId)) {
    fail(ctx, "OP_ID_COLLISION", "reverse create would capture an existing private source node", "payload.objectId");
  }
  rejectSupportWrite(ctx, objectId);
  if (!known && !isRoot) {
    requireSharedParent(ctx, payload.parentId, "payload.parentId");
  }
  const output: Record<string, unknown> = {
    ...payload,
    objectId,
    ...(payload.classIds !== undefined ? { classIds: mapReferenceArray(ctx, payload.classIds, "class") } : {}),
    ...(payload.tagIds !== undefined ? { tagIds: mapReferenceArray(ctx, payload.tagIds, "class") } : {}),
    ...(payload.contentAst !== undefined ? { contentAst: mapContentAst(ctx, payload.contentAst) } : {}),
  };
  if (isRoot) {
    delete output.parentId;
    delete output.afterId;
    delete output.beforeId;
  } else {
    if (payload.parentId !== undefined && payload.parentId !== null) {
      output.parentId = requireSharedParent(ctx, payload.parentId, "payload.parentId");
    } else if (payload.parentId === null && !isSupport) {
      fail(ctx, "ROOT_ESCAPE", "only the detached root may be parentless", "payload.parentId");
    }
    if (payload.afterId !== undefined) {
      output.afterId = requireSharedSibling(ctx, payload.afterId, "payload.afterId");
    }
    if (payload.beforeId !== undefined) {
      output.beforeId = requireSharedSibling(ctx, payload.beforeId, "payload.beforeId");
    }
  }
  if (!known) {
    ctx.sharedNodeIds.add(objectId);
    if (!ctx.draft.createdNodeIds.includes(objectId)) ctx.draft.createdNodeIds.push(objectId);
  }
  return output;
}

function mapObjectUpdate(ctx: ConversionContext, payload: Record<string, unknown>): Record<string, unknown> {
  const objectId = requireSharedSubject(ctx, payload.objectId as string, true);
  rejectSupportWrite(ctx, objectId);
  if (payload.contentDeltaB64 !== undefined) {
    fail(ctx, "UNSUPPORTED_OP", "opaque contentDeltaB64 cannot be reference-remapped", "payload.contentDeltaB64");
  }
  return {
    ...payload,
    objectId,
    ...(payload.contentAst !== undefined ? { contentAst: mapContentAst(ctx, payload.contentAst) } : {}),
    ...(payload.textSplice !== undefined ? { textSplice: mapTextSplice(ctx, payload.textSplice) } : {}),
    ...(payload.coverAssetId !== undefined && payload.coverAssetId !== null
      ? { coverAssetId: mapReference(ctx, "asset", payload.coverAssetId) }
      : {}),
    ...(payload.bannerAssetId !== undefined && payload.bannerAssetId !== null
      ? { bannerAssetId: mapReference(ctx, "asset", payload.bannerAssetId) }
      : {}),
    ...(payload.aliasedNodeId !== undefined && payload.aliasedNodeId !== null
      ? { aliasedNodeId: mapReference(ctx, "node", payload.aliasedNodeId) }
      : {}),
  };
}

function mapObjectMove(ctx: ConversionContext, payload: Record<string, unknown>): Record<string, unknown> {
  const objectId = requireSharedSubject(ctx, payload.objectId as string, true);
  rejectSupportWrite(ctx, objectId);
  if (objectId === ctx.config.rootNodeId) {
    fail(ctx, "ROOT_ESCAPE", "the shared root cannot be moved", "payload.objectId");
  }
  return {
    ...payload,
    objectId,
    parentId: requireSharedParent(ctx, payload.parentId, "payload.parentId"),
    ...(payload.afterId !== undefined
      ? { afterId: requireSharedSibling(ctx, payload.afterId, "payload.afterId") }
      : {}),
    ...(payload.beforeId !== undefined
      ? { beforeId: requireSharedSibling(ctx, payload.beforeId, "payload.beforeId") }
      : {}),
  };
}

function mapOrdinaryObjectSubject(ctx: ConversionContext, payload: Record<string, unknown>): string {
  const objectId = requireSharedSubject(ctx, payload.objectId as string, true);
  rejectSupportWrite(ctx, objectId);
  return objectId;
}

function mapSupportClass(ctx: ConversionContext, payload: Record<string, unknown>): string {
  const classId = payload.classId as string;
  if (!ctx.classIds.has(classId)) fail(ctx, "OUT_OF_SCOPE", "class is not an explicit support id", "payload.classId");
  return classId;
}

function mapSupportSchema(ctx: ConversionContext, payload: Record<string, unknown>): string {
  const schemaId = payload.propertySchemaId as string;
  if (!ctx.propertySchemaIds.has(schemaId)) {
    fail(ctx, "OUT_OF_SCOPE", "schema is not an explicit support id", "payload.propertySchemaId");
  }
  return schemaId;
}

function mapExtendsParents(ctx: ConversionContext, value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  for (const id of value) {
    if (typeof id !== "string" || !ctx.classIds.has(id)) {
      fail(ctx, "OUT_OF_SCOPE", "extends parents must be included as support class definitions", "payload.parentClassIds");
    }
  }
  return [...value];
}

function mapPayload(ctx: ConversionContext): Record<string, unknown> {
  const payload = ctx.input.payload as Record<string, unknown>;
  const reverseSupportWrite = () => {
    if (!ctx.forward) fail(ctx, "SUPPORT_DEFINITION_WRITE", "support definitions are source-authoritative");
  };
  switch (ctx.input.opType) {
    case "object.create":
      return mapObjectCreate(ctx, payload);
    case "object.update":
      return mapObjectUpdate(ctx, payload);
    case "object.text.merge":
      return mapObjectTextMerge(ctx, payload);
    case "object.delete":
    case "object.restore":
      if (!ctx.forward) {
        fail(
          ctx,
          "SOURCE_AUTHORITATIVE_DELETE",
          payload.permanent === true
            ? "permanent shadow deletion is forbidden; deletion and restore are source-authoritative"
            : "deletion and restore are source-authoritative",
        );
      }
      return { ...payload, objectId: requireSharedSubject(ctx, payload.objectId as string, true) };
    case "object.move":
      return mapObjectMove(ctx, payload);
    case "class.create":
    case "class.update":
      reverseSupportWrite();
      return {
        ...payload,
        classId: mapSupportClass(ctx, payload),
        ...(payload.contentAst !== undefined ? { contentAst: mapContentAst(ctx, payload.contentAst) } : {}),
      };
    case "class.unassign":
      return {
        ...payload,
        objectId: mapOrdinaryObjectSubject(ctx, payload),
        classId: mapReference(ctx, "class", payload.classId as string),
      };
    case "class.reorder":
      return {
        ...payload,
        objectId: mapOrdinaryObjectSubject(ctx, payload),
        classIds: mapReferenceArray(ctx, payload.classIds, "class"),
      };
    case "tag.unassign":
      return {
        ...payload,
        objectId: mapOrdinaryObjectSubject(ctx, payload),
        tagId: mapReference(ctx, "class", payload.tagId as string),
      };
    case "class.setExtends":
      reverseSupportWrite();
      return {
        ...payload,
        classId: mapSupportClass(ctx, payload),
        parentClassIds: mapExtendsParents(ctx, payload.parentClassIds),
      };
    case "class.property.set":
    case "class.property.unset":
      reverseSupportWrite();
      return {
        ...payload,
        classId: mapSupportClass(ctx, payload),
        propertySchemaId: mapReference(ctx, "propertySchema", payload.propertySchemaId as string),
      };
    case "propertySchema.create":
    case "propertySchema.update": {
      reverseSupportWrite();
      const schemaId = mapSupportSchema(ctx, payload);
      const declaredKind =
        payload.type === "asset" ? "asset" : payload.type === "object" || payload.type === "datetime" ? "node" : null;
      const kind = declaredKind ?? propertyValueType(ctx, schemaId);
      return {
        ...payload,
        propertySchemaId: schemaId,
        ...(payload.scopeClassIds !== undefined && payload.scopeClassIds !== null
          ? { scopeClassIds: mapReferenceArray(ctx, payload.scopeClassIds, "class") }
          : {}),
        ...(payload.targetClassFilter !== undefined && payload.targetClassFilter !== null
          ? { targetClassFilter: mapReferenceArray(ctx, payload.targetClassFilter, "class") }
          : {}),
        ...(payload.defaultValue !== undefined && payload.defaultValue !== null
          ? { defaultValue: mapPropertyValue(ctx, payload.defaultValue, kind, true) }
          : {}),
      };
    }
    case "propertySchema.delete":
      reverseSupportWrite();
      return { ...payload, propertySchemaId: mapSupportSchema(ctx, payload) };
    case "property.set": {
      const schemaId = mapReference(ctx, "propertySchema", payload.propertySchemaId as string);
      const kind = propertyValueType(ctx, payload.propertySchemaId as string);
      return {
        ...payload,
        objectId: mapOrdinaryObjectSubject(ctx, payload),
        propertySchemaId: schemaId,
        value: mapPropertyValue(ctx, payload.value, kind, true),
        ...(payload.metadata !== undefined ? { metadata: mapPropertyMetadata(ctx, payload.metadata) } : {}),
      };
    }
    case "property.unset":
    case "property.assign":
    case "property.unassign":
    case "property.empty":
      return {
        ...payload,
        objectId: mapOrdinaryObjectSubject(ctx, payload),
        propertySchemaId: mapReference(ctx, "propertySchema", payload.propertySchemaId as string),
      };
    case "asset.attach":
      return mapAssetAttach(ctx, payload);
    case "asset.detach":
      return {
        ...payload,
        objectId: mapOrdinaryObjectSubject(ctx, payload),
        assetId: mapCopiedAsset(ctx, payload.assetId),
      };
    case "collection.member.add":
    case "collection.member.remove": {
      const collectionId = payload.collectionId as string;
      if (!ctx.collectionIds.has(collectionId)) {
        fail(ctx, "OUT_OF_SCOPE", "collection is not an explicit support id", "payload.collectionId");
      }
      return {
        ...payload,
        collectionId,
        objectId: mapReference(ctx, "node", payload.objectId as string),
      };
    }
    case "trash.empty":
      return fail(ctx, "TRASH_EMPTY_UNSUPPORTED", "bulk trash emptying cannot be scoped safely");
    default:
      return fail(ctx, "UNSUPPORTED_OP", "operation type is not supported by shared-space mirroring");
  }
}

function opposite(direction: SharedSpaceMirrorDirection): SharedSpaceMirrorDirection {
  return direction === "source-to-shared" ? "shared-to-source" : "source-to-shared";
}

/** Pure, IO-free conversion. A thrown error always means no envelope or state transition was planned. */
export function planSharedSpaceMirror(
  direction: SharedSpaceMirrorDirection,
  inputEnvelope: Envelope,
  config: SharedSpaceMirrorConfig,
  state: SharedSpaceMirrorState,
): SharedSpaceMirrorPlan {
  const parsedEnvelope = envelopeSchema.safeParse(inputEnvelope);
  if (!parsedEnvelope.success) {
    throw new SharedSpaceMirrorError(
      "INVALID_ENVELOPE",
      inputEnvelope.id,
      inputEnvelope.opType,
      "input is not a valid envelope v3",
    );
  }
  const input = parsedEnvelope.data;
  if (state.version !== 1) {
    throw new SharedSpaceMirrorError("INVALID_STATE", input.id, input.opType, "unsupported mirror state version");
  }
  const forward = direction === "source-to-shared";
  const expectedWorkspace = forward ? config.sourceWorkspaceId : config.sharedWorkspaceId;
  if (input.workspaceId !== expectedWorkspace || isEncryptedPayload(input.payload)) {
    throw new SharedSpaceMirrorError(
      "INVALID_ENVELOPE",
      input.id,
      input.opType,
      isEncryptedPayload(input.payload)
        ? "converter requires decrypted payloads"
        : "input workspace does not match the conversion direction",
    );
  }

  const origin = state.origins[input.id];
  if (origin !== undefined) {
    if (origin.direction !== opposite(direction)) {
      throw new SharedSpaceMirrorError("OP_ID_COLLISION", input.id, input.opType, "origin direction is inconsistent");
    }
    return {
      kind: "suppressed",
      direction,
      inputId: input.id,
      originalInputId: origin.inputId,
      state,
    };
  }
  const previous = state.operations[input.id];
  if (previous !== undefined) {
    if (previous.direction !== direction) {
      throw new SharedSpaceMirrorError("OP_ID_COLLISION", input.id, input.opType, "input id was converted in the other direction");
    }
    return { kind: "duplicate", direction, envelope: previous.envelope, state };
  }

  const schema = payloadSchemaFor(input.opType);
  if (schema === undefined) {
    throw new SharedSpaceMirrorError("UNSUPPORTED_OP", input.id, input.opType, "unknown operation type");
  }
  if (!schema.safeParse(input.payload).success) {
    throw new SharedSpaceMirrorError("INVALID_ENVELOPE", input.id, input.opType, "invalid operation payload");
  }
  const sourceAssetIds = new Map(Object.entries(config.assetIds ?? {}));
  const ctx: ConversionContext = {
    input,
    config,
    direction,
    forward,
    state,
    draft: cloneState(state),
    sharedNodeIds: new Set([...config.sharedNodeIds, config.rootNodeId, ...state.createdNodeIds]),
    sourceNodeIds: new Set(typeof config.sourceNodeIds === "function" ? config.sourceNodeIds() : config.sourceNodeIds),
    classIds: new Set(config.supportIds.classIds),
    propertySchemaIds: new Set(config.supportIds.propertySchemaIds),
    collectionIds: new Set(config.supportIds.collectionIds),
    sourceAssetIds,
    sharedAssetIds: new Map(),
  };
  assetMaps(ctx);
  const payload = mapPayload(ctx);
  const affectedNodeIds = input.affectedNodeIds.map((id) => mapReference(ctx, "node", id));
  const outputId = config.allocateEnvelopeId(input, direction);
  if (!isUuid(outputId) || outputId === input.id) {
    fail(ctx, "INVALID_ALLOCATED_ID", "allocator must return a fresh UUID");
  }
  if (state.operations[outputId] !== undefined || state.origins[outputId] !== undefined) {
    fail(ctx, "OP_ID_COLLISION", "allocated envelope id already has a mirror mapping");
  }
  const output = envelopeSchema.parse({
    id: outputId,
    protocolVersion: input.protocolVersion,
    workspaceId: forward ? config.sharedWorkspaceId : config.sourceWorkspaceId,
    actorId: input.actorId,
    deviceId: input.deviceId,
    ...(input.client !== undefined ? { client: input.client } : {}),
    hlc: { ...input.hlc },
    affectedNodeIds,
    opType: input.opType,
    timestamp: input.timestamp,
    payload,
  });
  ctx.draft.operations[input.id] = { direction, envelope: output };
  ctx.draft.origins[output.id] = { direction, inputId: input.id };
  return { kind: "converted", direction, envelope: output, state: ctx.draft };
}

export function planSourceToSharedSpace(
  input: Envelope,
  config: SharedSpaceMirrorConfig,
  state: SharedSpaceMirrorState,
): SharedSpaceMirrorPlan {
  return planSharedSpaceMirror("source-to-shared", input, config, state);
}

export function planSharedSpaceToSource(
  input: Envelope,
  config: SharedSpaceMirrorConfig,
  state: SharedSpaceMirrorState,
): SharedSpaceMirrorPlan {
  return planSharedSpaceMirror("shared-to-source", input, config, state);
}
