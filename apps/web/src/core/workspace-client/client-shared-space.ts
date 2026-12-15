import { deserializeWorkspaceKeyring, isListingAffectingEnvelope, keyringCryptoProvider } from "@notees/sync";
import type {
  SharedSpaceMirrorBootstrapProjection,
  SharedSpaceMirrorCursor,
  SharedSpaceMirrorPersistedState,
  SharedSpaceMirrorBootstrapClass,
  SharedSpaceMirrorBootstrapNodeOperation,
  SharedSpaceMirrorMode,
  SharedSpaceMirrorScope,
} from "@notees/sync";
import type { SharedSpacePropertyValueType } from "@notees/domain";
import type { Envelope, OpPayload } from "@notees/protocol";
import type { NodeRow } from "@notees/store";

import type { ClientContext } from "./client-context.js";
import { mapNode } from "./mappers.js";
import type { AssetInfo, AssetUploadResult, ClientNode } from "./types.js";

export interface SharedSpaceAuthoredProjection extends SharedSpaceMirrorBootstrapProjection {
  sourceNodeIds: string[];
  assets: Record<string, AssetInfo>;
  propertyValueTypes: Record<string, SharedSpacePropertyValueType>;
}

export interface SharedSpaceAssetUploadPlan extends AssetUploadResult {
  uploaded: boolean;
}

export interface SharedSpaceCreationRecord {
  projection: SharedSpaceAuthoredProjection;
  scope: SharedSpaceMirrorScope;
  sourceCursor: SharedSpaceMirrorCursor;
  projectedAt: number;
  targetWorkspaceId?: string;
  targetCreated?: boolean;
  wrappedKey: string;
  ownerUserId: string;
  mode: SharedSpaceMirrorMode;
  assetUploads: Record<string, SharedSpaceAssetUploadPlan>;
}

export interface SharedSpaceCatchUpPage {
  envelopes: Envelope[];
  nextCursor: SharedSpaceMirrorCursor;
}

function storageKey(workspaceId: string, sharedSpaceId: string): string {
  return `notees.shared-space-mirror.${workspaceId}.${sharedSpaceId}`;
}

function creationStorageKey(workspaceId: string, creationId: string): string {
  return `notees.shared-space-creation.${workspaceId}.${creationId}`;
}

export class WorkspaceClientSharedSpaces {
  constructor(private readonly ctx: ClientContext) {}

  async latestSeq(): Promise<number> {
    if (this.ctx.restServerUrl === null || this.ctx.restApiKey === null) {
      throw new Error("shared-space latestSeq requires relay coordinates");
    }
    const response = await fetch(`${this.ctx.restServerUrl.replace(/\/$/, "")}/api/workspaces`, {
      headers: { "X-API-Key": this.ctx.restApiKey },
    });
    if (!response.ok) throw new Error(`shared-space latestSeq failed: HTTP ${response.status}`);
    const body = await response.json() as { workspaces?: Array<{ id?: unknown; latestSeq?: unknown }> };
    const latestSeq = body.workspaces?.find((workspace) => workspace.id === this.ctx.workspaceId)?.latestSeq;
    if (typeof latestSeq !== "number" || !Number.isSafeInteger(latestSeq) || latestSeq < 0) {
      throw new Error("shared-space latestSeq returned no valid watermark");
    }
    return latestSeq;
  }

  async catchUp(afterCursor: SharedSpaceMirrorCursor): Promise<SharedSpaceCatchUpPage> {
    if (this.ctx.keyring === null) throw new Error("shared-space catch-up requires the workspace keyring");
    const after = afterCursor === null ? 0 : Number(afterCursor);
    if (!Number.isSafeInteger(after) || after < 0) throw new Error(`invalid shared-space cursor ${String(afterCursor)}`);
    const page = await this.ctx.transport.catchUp(after, 1000);
    const crypto = keyringCryptoProvider(await deserializeWorkspaceKeyring(this.ctx.keyring));
    const envelopes = await Promise.all(page.envelopes.map((envelope) => crypto.decryptEnvelope(envelope)));
    return {
      envelopes,
      nextCursor: page.nextAfterSeq ?? (page.envelopes.length > 0 ? await this.latestSeq() : after),
    };
  }

  async submit(envelope: Envelope): Promise<void> {
    if (envelope.workspaceId !== this.ctx.workspaceId) {
      throw new Error(`mirrored envelope targets ${envelope.workspaceId}, expected ${this.ctx.workspaceId}`);
    }
    let acknowledged = false;
    const onAcknowledged = (ids: string[]): void => {
      if (ids.includes(envelope.id)) acknowledged = true;
    };
    this.ctx.sharedSpaceAcknowledgementListeners.add(onAcknowledged);
    try {
      const summary = this.ctx.requireEngine().enqueue(envelope);
      this.ctx.revisions.bumpLocal(envelope, summary, []);
      this.ctx.notify({
        affectedNodeIds: summary.affectedNodeIds,
        structural: isListingAffectingEnvelope(envelope),
      });
      await this.ctx.requireEngine().push();
      if (!acknowledged) throw new Error(`mirrored envelope ${envelope.id} was not relay-acknowledged`);
    } finally {
      this.ctx.sharedSpaceAcknowledgementListeners.delete(onAcknowledged);
    }
  }

  setLocalEnvelopeListener(listener: ((envelope: Envelope) => void) | null): void {
    this.ctx.sharedSpaceEnvelopeListener = listener;
  }

  listNodeIds(): string[] {
    return (this.ctx.store.database.prepare("SELECT id FROM node ORDER BY id").all() as Array<{ id: string }>)
      .map((row) => row.id);
  }

  loadRunnerState(sharedSpaceId: string): SharedSpaceMirrorPersistedState | null {
    this.ensureRunnerTable();
    const row = this.ctx.store.database
      .prepare("SELECT state_json FROM shared_space_mirror_state WHERE shared_space_id = ?")
      .get(sharedSpaceId) as { state_json?: string } | undefined;
    if (typeof row?.state_json === "string") {
      return JSON.parse(row.state_json) as SharedSpaceMirrorPersistedState;
    }
    if (typeof localStorage === "undefined") return null;
    const stored = localStorage.getItem(storageKey(this.ctx.workspaceId, sharedSpaceId));
    return stored === null ? null : JSON.parse(stored) as SharedSpaceMirrorPersistedState;
  }

  saveRunnerState(sharedSpaceId: string, state: SharedSpaceMirrorPersistedState): void {
    this.ensureRunnerTable();
    const serialized = JSON.stringify(state);
    this.ctx.store.database.exec("BEGIN IMMEDIATE");
    try {
      this.ctx.store.database
        .prepare(
          `INSERT INTO shared_space_mirror_state (shared_space_id, state_json) VALUES (?, ?)
           ON CONFLICT(shared_space_id) DO UPDATE SET state_json = excluded.state_json`,
        )
        .run(sharedSpaceId, serialized);
      this.ctx.store.database.exec("COMMIT");
    } catch (error) {
      this.ctx.store.database.exec("ROLLBACK");
      throw error;
    }
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(storageKey(this.ctx.workspaceId, sharedSpaceId), serialized);
    }
  }

  loadCreation(creationId: string): SharedSpaceCreationRecord | null {
    this.ensureRunnerTable();
    const row = this.ctx.store.database
      .prepare("SELECT state_json FROM shared_space_mirror_creation WHERE creation_id = ?")
      .get(creationId) as { state_json?: string } | undefined;
    if (typeof row?.state_json === "string") {
      return JSON.parse(row.state_json) as SharedSpaceCreationRecord;
    }
    if (typeof localStorage === "undefined") return null;
    const stored = localStorage.getItem(creationStorageKey(this.ctx.workspaceId, creationId));
    return stored === null ? null : JSON.parse(stored) as SharedSpaceCreationRecord;
  }

  saveCreation(creationId: string, record: SharedSpaceCreationRecord): void {
    this.ensureRunnerTable();
    const serialized = JSON.stringify(record);
    this.ctx.store.database.exec("BEGIN IMMEDIATE");
    try {
      this.ctx.store.database
        .prepare(
          `INSERT INTO shared_space_mirror_creation (creation_id, state_json) VALUES (?, ?)
           ON CONFLICT(creation_id) DO UPDATE SET state_json = excluded.state_json`,
        )
        .run(creationId, serialized);
      this.ctx.store.database.exec("COMMIT");
    } catch (error) {
      this.ctx.store.database.exec("ROLLBACK");
      throw error;
    }
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(creationStorageKey(this.ctx.workspaceId, creationId), serialized);
    }
  }

  deleteCreation(creationId: string): void {
    this.ensureRunnerTable();
    this.ctx.store.database
      .prepare("DELETE FROM shared_space_mirror_creation WHERE creation_id = ?")
      .run(creationId);
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(creationStorageKey(this.ctx.workspaceId, creationId));
    }
  }

  getAssetInfo(id: string): AssetInfo | undefined {
    const row = this.ctx.store.database
      .prepare(
        `SELECT asset_id, hash, mime_type, size, original_name FROM node_asset
         WHERE node_id = ? OR asset_id = ? ORDER BY uploaded_at DESC LIMIT 1`,
      )
      .get(id, id);
    return row === undefined
      ? undefined
      : assetInfoFromRow(row as { hash: string; size: number; asset_id: string; mime_type: string; original_name: string });
  }

  authoredProjection(rootNodeId: string): SharedSpaceAuthoredProjection {
    const rows = this.ctx.store.database
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
           SELECT ?
           UNION
           SELECT n.id FROM node n JOIN subtree s ON n.parent_id = s.id
         ) SELECT n.* FROM node n WHERE n.id IN (SELECT id FROM subtree) AND n.is_active = 1`,
      )
      .all(rootNodeId) as NodeRow[];
    const root = rows.find((row) => row.id === rootNodeId);
    if (root === undefined) throw new Error("shared-space root is missing, deleted, or outside this workspace");
    const nodes = orderSubtree(this.ctx, rootNodeId, rows).map((row) => this.authoredNode(mapNode(row)));
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]!;
      if (node.create.parentId === null || node.create.objectId === rootNodeId) continue;
      const previous = nodes[index - 1];
      if (previous?.create.parentId === node.create.parentId) {
        node.create.afterId = previous!.create.objectId;
      }
    }
    const subtreeIds = nodes.map((node) => node.create.objectId);
    const subtreeIdSet = new Set(subtreeIds);
    const classIds = new Set<string>();
    const propertySchemaIds = new Set<string>();
    const assets: Record<string, AssetInfo> = {};
    for (const node of nodes) {
      for (const id of node.create.classIds ?? []) classIds.add(id);
      for (const id of node.create.tagIds ?? []) classIds.add(id);
      for (const operation of node.operations ?? []) {
        if (operation.opType === "property.set" || operation.opType === "property.assign") {
          propertySchemaIds.add(operation.payload.propertySchemaId);
        }
        if (operation.opType === "asset.attach") {
          assets[operation.payload.assetId] = assetInfoFromRow(operation.payload);
        }
      }
    }
    for (const classId of [...classIds]) this.addExtendsAncestors(classId, classIds);
    const classes = [...classIds].map((classId) => this.authoredClass(classId));
    for (const supportClass of classes) {
      for (const binding of supportClass.bindings ?? []) propertySchemaIds.add(binding.propertySchemaId);
    }
    const schemas = this.listPropertySchemas().filter((schema) => propertySchemaIds.has(schema.id));
    const propertyValueTypes = Object.fromEntries(schemas.map((schema) => [
      schema.id,
      schema.type === "node" || schema.type === "asset" ? schema.type : "scalar",
    ])) as Record<string, SharedSpacePropertyValueType>;
    for (const node of nodes) {
      collectReferencedAssets(node.create, assets, this);
      for (const operation of node.operations ?? []) collectReferencedAssets(operation.payload, assets, this);
    }
    for (const node of nodes) {
      for (const operation of node.operations ?? []) {
        if (operation.opType === "property.set") {
          const schema = schemas.find((candidate) => candidate.id === operation.payload.propertySchemaId);
          if (schema?.type === "asset") collectAssetNodeValues(operation.payload.value, assets, this);
        }
      }
    }
    const collectionRows = this.ctx.store.database
      .prepare(
        `SELECT DISTINCT collection_id FROM collection_member
         WHERE present = 1 AND object_id IN (SELECT value FROM json_each(?)) ORDER BY collection_id`,
      )
      .all(JSON.stringify(subtreeIds)) as Array<{ collection_id: string }>;
    const collections = collectionRows.map(({ collection_id }) => {
      const row = this.ctx.store.getNode(collection_id);
      if (row === undefined) throw new Error(`shared-space collection ${collection_id} is missing`);
      const node = this.authoredNode(mapNode(row));
      const memberRows = this.ctx.store.database
        .prepare("SELECT object_id FROM collection_member WHERE collection_id = ? AND present = 1 ORDER BY object_id")
        .all(collection_id) as Array<{ object_id: string }>;
      return {
        ...node,
        memberIds: memberRows.map((member) => member.object_id).filter((id) => subtreeIdSet.has(id)),
      };
    });
    const attached = new Set<string>();
    for (const node of [...nodes, ...collections]) {
      for (const operation of node.operations ?? []) {
        if (operation.opType === "asset.attach") attached.add(operation.payload.assetId);
      }
    }
    for (const [assetId, info] of Object.entries(assets)) {
      if (!attached.has(assetId)) {
        nodes[0]!.operations = [
          ...(nodes[0]!.operations ?? []),
          { opType: "asset.attach", payload: assetAttachPayload(info) },
        ];
      }
    }
    return {
      nodes,
      support: {
        propertySchemas: schemas.map(propertySchemaPayload),
        classes,
        collections,
      },
      sourceNodeIds: this.listNodeIds(),
      assets,
      propertyValueTypes,
    };
  }

  private authoredNode(node: ClientNode): SharedSpaceAuthoredProjection["nodes"][number] {
    const operations: SharedSpaceMirrorBootstrapNodeOperation[] = [];
    const update: Record<string, unknown> = {};
    for (const field of [
      "icon",
      "color",
      "coverAssetId",
      "bannerAssetId",
      "aliasedNodeId",
      "description",
      "listStyle",
    ] as const) {
      const value = node[field];
      if (value !== null) update[field] = value;
    }
    if (Object.keys(update).length > 0) {
      operations.push({ opType: "object.update", payload: update as Omit<OpPayload<"object.update">, "objectId"> });
    }
    const assignments = this.ctx.store.database
      .prepare("SELECT property_schema_id FROM node_property WHERE node_id = ? ORDER BY property_schema_id")
      .all(node.id) as Array<{ property_schema_id: string }>;
    for (const row of assignments) {
      operations.push({
        opType: "property.assign",
        payload: { propertySchemaId: row.property_schema_id },
      });
    }
    const values = this.ctx.store.database
      .prepare(
        `SELECT id, property_schema_id, value, idx, metadata FROM property_value
         WHERE node_id = ? ORDER BY idx, id`,
      )
      .all(node.id) as Array<{ id: string; property_schema_id: string; value: string; idx: number; metadata: string | null }>;
    for (const row of values) {
      operations.push({
        opType: "property.set",
        payload: {
          propertySchemaId: row.property_schema_id,
          ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.id)
            ? { elementId: row.id }
            : {}),
          value: JSON.parse(row.value) as unknown,
          idx: row.idx,
          ...(row.metadata !== null ? { metadata: JSON.parse(row.metadata) as Record<string, unknown> } : {}),
        },
      });
    }
    const attached = this.ctx.store.database
      .prepare(
        `SELECT asset_id, hash, mime_type, size, original_name FROM node_asset
         WHERE node_id = ? ORDER BY uploaded_at, asset_id`,
      )
      .all(node.id) as Array<{
        asset_id: string;
        hash: string;
        mime_type: string;
        size: number;
        original_name: string;
      }>;
    for (const row of attached) {
      operations.push({ opType: "asset.attach", payload: assetAttachPayload(assetInfoFromRow(row)) });
    }
    return {
      create: {
        objectId: node.id,
        parentId: node.parentId,
        isEmbedded: node.isEmbedded,
        classIds: node.classIds,
        tagIds: node.tagIds,
        contentAst: node.contentAst,
        ...(node.name !== null ? { name: node.name } : {}),
      },
      operations,
    };
  }

  private authoredClass(classId: string): SharedSpaceMirrorBootstrapClass {
    const row = this.ctx.store.getNode(classId);
    if (row === undefined) throw new Error(`shared-space support class ${classId} is missing`);
    const registry = this.ctx.store.database
      .prepare("SELECT display_template FROM class WHERE id = ?")
      .get(classId) as { display_template?: string | null } | undefined;
    const bindings = this.ctx.store.database
      .prepare(
        `SELECT property_schema_id, active, pinned, show_in_node_rows
         FROM class_property WHERE class_id = ? ORDER BY property_schema_id`,
      )
      .all(classId) as Array<{
        property_schema_id: string;
        active: number;
        pinned: number;
        show_in_node_rows: number;
      }>;
    return {
      create: {
        classId,
        contentAst: mapNode(row).contentAst,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        ...(row.color !== null ? { color: row.color } : {}),
        ...(row.description !== null ? { description: row.description } : {}),
        ...(row.parentless_role !== null
          ? { parentlessRole: row.parentless_role as "page" | "block" }
          : {}),
        ...(registry?.display_template != null ? { displayTemplate: registry.display_template } : {}),
      },
      parentClassIds: (
        this.ctx.store.database
          .prepare("SELECT parent_class_id FROM class_extends WHERE class_id = ? ORDER BY parent_class_id")
          .all(classId) as Array<{ parent_class_id: string }>
      ).map((parent) => parent.parent_class_id),
      bindings: bindings.map((binding) => ({
        propertySchemaId: binding.property_schema_id,
        active: binding.active === 1,
        pinned: binding.pinned === 1,
        showInNodeRows: binding.show_in_node_rows === 1,
      })),
    };
  }

  private addExtendsAncestors(classId: string, into: Set<string>): void {
    const parents = this.ctx.store.database
      .prepare("SELECT parent_class_id FROM class_extends WHERE class_id = ?")
      .all(classId) as Array<{ parent_class_id: string }>;
    for (const parent of parents) {
      if (into.has(parent.parent_class_id)) continue;
      into.add(parent.parent_class_id);
      this.addExtendsAncestors(parent.parent_class_id, into);
    }
  }

  private listPropertySchemas() {
    const rows = this.ctx.store.database
      .prepare("SELECT * FROM property_schema WHERE workspace_id = ? ORDER BY id")
      .all(this.ctx.workspaceId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      type: String(row.type),
      multi: row.multi === 1,
      icon: row.icon == null ? null : String(row.icon),
      scopeClassIds: parseJsonArray(row.scope_class_ids),
      options: parseJson(row.options),
      targetClassFilter: parseJsonArray(row.target_class_filter),
      datePrecision: row.date_precision,
      dateQualified: row.date_qualified == null ? null : row.date_qualified === 1,
      numberPad: row.number_pad,
      numberDecimals: row.number_decimals,
      numberRounding: row.number_rounding,
      display: row.display,
      hideWhenEmpty: row.hide_when_empty == null ? null : row.hide_when_empty === 1,
      defaultValue: parseJson(row.default_value),
      validationRules: parseJson(row.validation_rules),
    }));
  }

  private ensureRunnerTable(): void {
    this.ctx.store.database.exec(
      `CREATE TABLE IF NOT EXISTS shared_space_mirror_state (
        shared_space_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shared_space_mirror_creation (
        creation_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL
      )`,
    );
  }
}


function orderSubtree(ctx: ClientContext, rootNodeId: string, rows: NodeRow[]): NodeRow[] {
  const byParent = new Map<string | null, NodeRow[]>();
  for (const row of rows) {
    const siblings = byParent.get(row.parent_id) ?? [];
    siblings.push(row);
    byParent.set(row.parent_id, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((left, right) => {
      const leftPosition = childPosition(ctx, left.id);
      const rightPosition = childPosition(ctx, right.id);
      return leftPosition.localeCompare(rightPosition) || left.id.localeCompare(right.id);
    });
  }
  const ordered: NodeRow[] = [];
  const visit = (nodeId: string): void => {
    const row = rows.find((candidate) => candidate.id === nodeId);
    if (row === undefined) return;
    ordered.push(row);
    for (const child of byParent.get(nodeId) ?? []) visit(child.id);
  };
  visit(rootNodeId);
  return ordered;
}

function childPosition(ctx: ClientContext, nodeId: string): string {
  const row = ctx.store.database
    .prepare("SELECT position FROM node_child_order WHERE child_id = ?")
    .get(nodeId) as { position?: string } | undefined;
  return row?.position ?? "";
}

function parseJson(value: unknown): any {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseJsonArray(value: unknown): string[] | null {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : null;
}

function propertySchemaPayload(schema: ReturnType<WorkspaceClientSharedSpaces["listPropertySchemas"]>[number]): OpPayload<"propertySchema.create"> {
  return {
    propertySchemaId: schema.id,
    name: schema.name,
    type: schema.type,
    multi: schema.multi,
    ...(schema.icon !== null ? { icon: schema.icon } : {}),
    ...(schema.scopeClassIds !== null ? { scopeClassIds: schema.scopeClassIds } : {}),
    ...(schema.options !== null ? { options: schema.options } : {}),
    ...(schema.targetClassFilter !== null ? { targetClassFilter: schema.targetClassFilter } : {}),
    ...(schema.datePrecision != null ? { datePrecision: schema.datePrecision } : {}),
    ...(schema.dateQualified !== null ? { dateQualified: schema.dateQualified } : {}),
    ...(schema.numberPad != null ? { numberPad: schema.numberPad } : {}),
    ...(schema.numberDecimals != null ? { numberDecimals: schema.numberDecimals } : {}),
    ...(schema.numberRounding != null ? { numberRounding: schema.numberRounding } : {}),
    ...(schema.display != null ? { display: schema.display } : {}),
    ...(schema.hideWhenEmpty !== null ? { hideWhenEmpty: schema.hideWhenEmpty } : {}),
    ...(schema.defaultValue !== null ? { defaultValue: schema.defaultValue } : {}),
    ...(schema.validationRules !== null ? { validationRules: schema.validationRules } : {}),
  } as OpPayload<"propertySchema.create">;
}

function assetInfoFromRow(row: {
  assetId?: string;
  asset_id?: string;
  hash: string;
  mimeType?: string;
  mime_type?: string;
  size: number;
  originalName?: string;
  original_name?: string;
}): AssetInfo {
  return {
    assetId: row.assetId ?? row.asset_id!,
    hash: row.hash,
    mimeType: row.mimeType ?? row.mime_type ?? "application/octet-stream",
    size: row.size,
    originalName: row.originalName ?? row.original_name ?? "asset",
    uploadedAt: null,
  };
}

function assetAttachPayload(info: AssetInfo): Omit<OpPayload<"asset.attach">, "objectId"> {
  return {
    assetId: info.assetId,
    hash: info.hash,
    mimeType: info.mimeType,
    size: info.size,
    originalName: info.originalName,
  };
}

function collectReferencedAssets(
  value: unknown,
  assets: Record<string, AssetInfo>,
  client: WorkspaceClientSharedSpaces,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectReferencedAssets(entry, assets, client);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "assetId" || key === "coverAssetId" || key === "bannerAssetId") && typeof entry === "string") {
      const info = client.getAssetInfo(entry);
      if (info === undefined) throw new Error(`shared-space referenced asset ${entry} is missing metadata`);
      assets[entry] = info;
    } else {
      collectReferencedAssets(entry, assets, client);
    }
  }
}

function collectAssetNodeValues(
  value: unknown,
  assets: Record<string, AssetInfo>,
  client: WorkspaceClientSharedSpaces,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectAssetNodeValues(entry, assets, client);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const nodeId = (value as { nodeId?: unknown }).nodeId;
  if (typeof nodeId === "string") {
    const info = client.getAssetInfo(nodeId);
    if (info === undefined) throw new Error(`shared-space asset property references missing asset ${nodeId}`);
    assets[nodeId] = info;
  }
}
