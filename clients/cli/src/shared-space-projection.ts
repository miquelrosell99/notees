import type { SharedSpaceMirrorSupportIds, SharedSpacePropertyValueType } from "@notees/domain";
import type { OpPayload } from "@notees/protocol";
import type {
  SharedSpaceMirrorBootstrapNode,
  SharedSpaceMirrorBootstrapNodeOperation,
  SharedSpaceMirrorBootstrapProjection,
} from "@notees/sync";
import type { NodeRow } from "@notees/store";

import { CliError, EXIT } from "./exit-codes.js";
import type { LocalWorkspace } from "./local-workspace.js";

export interface SharedSpaceProjectionResult {
  projection: SharedSpaceMirrorBootstrapProjection;
  sharedNodeIds: string[];
  supportIds: SharedSpaceMirrorSupportIds;
  propertyValueTypes: Record<string, SharedSpacePropertyValueType>;
  assetIds: string[];
}

export interface CopiedAssetInfo {
  assetId: string;
  hash: string;
  mimeType: string;
  size: number;
  originalName: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function objectCreate(row: NodeRow): OpPayload<"object.create"> {
  return {
    objectId: row.id,
    ...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
    isEmbedded: row.is_embedded === 1,
    classIds: json<string[]>(row.class_ids),
    tagIds: json<string[]>(row.tag_ids),
    contentAst: json<unknown[]>(row.content),
    ...(row.list_style !== null ? { listStyle: row.list_style as OpPayload<"object.create">["listStyle"] } : {}),
  };
}

function nodeOperations(local: LocalWorkspace, row: NodeRow): SharedSpaceMirrorBootstrapNodeOperation[] {
  const db = local.store.database;
  const operations: SharedSpaceMirrorBootstrapNodeOperation[] = [];
  const update: Record<string, unknown> = {};
  if (row.icon !== null) update.icon = row.icon;
  if (row.color !== null) update.color = row.color;
  if (row.description !== null) update.description = row.description;
  if (row.cover_asset_id !== null) update.coverAssetId = row.cover_asset_id;
  if (row.banner_asset_id !== null) update.bannerAssetId = row.banner_asset_id;
  if (row.aliased_node_id !== null) update.aliasedNodeId = row.aliased_node_id;
  if (row.list_style !== null) update.listStyle = row.list_style;
  if (row.is_active === 0) update.active = false;
  if (Object.keys(update).length > 0) {
    operations.push({ opType: "object.update", payload: update as Omit<OpPayload<"object.update">, "objectId"> });
  }
  const assignments = db
    .prepare("SELECT property_schema_id FROM node_property WHERE node_id = ? ORDER BY property_schema_id")
    .all(row.id) as Array<{ property_schema_id: string }>;
  for (const assignment of assignments) {
    operations.push({
      opType: "property.assign",
      payload: { propertySchemaId: assignment.property_schema_id },
    });
  }
  const values = db
    .prepare(
      `SELECT id, property_schema_id, value, idx, metadata FROM property_value
       WHERE node_id = ? ORDER BY idx, id`,
    )
    .all(row.id) as Array<{ id: string; property_schema_id: string; value: string; idx: number; metadata: string | null }>;
  for (const value of values) {
    operations.push({
      opType: "property.set",
      payload: {
        propertySchemaId: value.property_schema_id,
        value: json(value.value),
        idx: value.idx,
        ...(UUID.test(value.id) ? { elementId: value.id } : {}),
        ...(value.metadata !== null ? { metadata: json<Record<string, unknown>>(value.metadata) } : {}),
      },
    });
  }
  const assets = db
    .prepare(
      `SELECT asset_id, hash, mime_type, size, original_name FROM node_asset
       WHERE node_id = ? ORDER BY asset_id`,
    )
    .all(row.id) as Array<{ asset_id: string; hash: string; mime_type: string; size: number; original_name: string }>;
  for (const asset of assets) {
    operations.push({
      opType: "asset.attach",
      payload: {
        assetId: asset.asset_id,
        hash: asset.hash,
        mimeType: asset.mime_type,
        size: asset.size,
        originalName: asset.original_name,
      },
    });
  }
  return operations;
}

function bootstrapNode(local: LocalWorkspace, row: NodeRow): SharedSpaceMirrorBootstrapNode {
  return { create: objectCreate(row), operations: nodeOperations(local, row) };
}

function collectAssetIds(value: unknown, output: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectAssetIds(entry, output);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "assetId" || key === "coverAssetId" || key === "bannerAssetId") && typeof entry === "string") {
      output.add(entry);
    } else {
      collectAssetIds(entry, output);
    }
  }
}

export function buildSharedSpaceProjection(local: LocalWorkspace, rootNodeId: string): SharedSpaceProjectionResult {
  const db = local.store.database;
  const rows = db
    .prepare("SELECT * FROM node WHERE id NOT IN (SELECT node_id FROM trash)")
    .all() as NodeRow[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const root = byId.get(rootNodeId);
  if (root === undefined) throw new CliError(EXIT.domain, `shared root ${rootNodeId} does not exist or is trashed`);
  if (root.is_class === 1) throw new CliError(EXIT.usage, "a shared-space root must be a non-class node");
  const children = new Map<string, NodeRow[]>();
  for (const row of rows) {
    if (row.parent_id === null) continue;
    const siblings = children.get(row.parent_id) ?? [];
    siblings.push(row);
    children.set(row.parent_id, siblings);
  }
  for (const [parentId, siblings] of children) {
    const positions = new Map(
      (db.prepare("SELECT child_id, position FROM node_child_order WHERE parent_id = ?").all(parentId) as Array<{
        child_id: string;
        position: string;
      }>).map((row) => [row.child_id, row.position]),
    );
    siblings.sort((a, b) => (positions.get(a.id) ?? "").localeCompare(positions.get(b.id) ?? "") || a.id.localeCompare(b.id));
  }
  const subtree: NodeRow[] = [];
  const seen = new Set<string>();
  const visit = (row: NodeRow): void => {
    if (seen.has(row.id)) throw new CliError(EXIT.domain, `shared subtree contains a cycle at ${row.id}`);
    seen.add(row.id);
    subtree.push(row);
    for (const child of children.get(row.id) ?? []) visit(child);
  };
  visit(root);
  const sharedNodeIds = subtree.map((row) => row.id);

  const schemaRows = local.listPropertySchemas().propertySchemas as Array<Record<string, unknown>>;
  const propertySchemas = schemaRows.map((schema) => {
    const payload = { ...schema, propertySchemaId: schema.id } as Record<string, unknown>;
    delete payload.id;
    for (const key of Object.keys(payload)) {
      if ((payload[key] === null || payload[key] === undefined) && key !== "scopeClassIds") delete payload[key];
    }
    return payload as unknown as OpPayload<"propertySchema.create">;
  });
  const propertyValueTypes = Object.fromEntries(
    schemaRows.map((schema) => [
      String(schema.id),
      schema.type === "asset" ? "asset" : schema.type === "object" || schema.type === "datetime" ? "node" : "scalar",
    ]),
  ) as Record<string, SharedSpacePropertyValueType>;

  const classRows = db
    .prepare(
      `SELECT n.*, c.icon AS class_icon, c.color AS class_color, c.description AS class_description,
              c.parentless_role AS class_parentless_role, c.display_template AS class_display_template
       FROM class c JOIN node n ON n.id = c.id ORDER BY c.id`,
    )
    .all() as Array<NodeRow & {
      class_icon: string | null;
      class_color: string | null;
      class_description: string | null;
      class_parentless_role: "page" | "block" | null;
      class_display_template: string | null;
    }>;
  const classes = classRows.map((row) => {
    const bindings = db
      .prepare(
        `SELECT property_schema_id, active, pinned, show_in_node_rows FROM class_property
         WHERE class_id = ? ORDER BY property_schema_id`,
      )
      .all(row.id) as Array<{ property_schema_id: string; active: number; pinned: number; show_in_node_rows: number }>;
    return {
      create: {
        classId: row.id,
        contentAst: json<unknown[]>(row.content),
        ...(row.class_icon !== null ? { icon: row.class_icon } : {}),
        ...(row.class_color !== null ? { color: row.class_color } : {}),
        ...(row.class_description !== null ? { description: row.class_description } : {}),
        ...(row.class_parentless_role !== null ? { parentlessRole: row.class_parentless_role } : {}),
        ...(row.class_display_template !== null ? { displayTemplate: row.class_display_template } : {}),
      },
      parentClassIds: local.store.classParentIds(row.id),
      bindings: bindings.map((binding) => ({
        propertySchemaId: binding.property_schema_id,
        active: binding.active === 1,
        pinned: binding.pinned === 1,
        showInNodeRows: binding.show_in_node_rows === 1,
      })),
    };
  });

  const collectionIds = (
    db.prepare(
      `SELECT DISTINCT collection_id FROM collection_member
       WHERE object_id IN (${sharedNodeIds.map(() => "?").join(",")}) ORDER BY collection_id`,
    ).all(...sharedNodeIds) as Array<{ collection_id: string }>
  ).map((row) => row.collection_id);
  const collections = collectionIds.map((collectionId) => {
    const row = byId.get(collectionId);
    if (row === undefined) throw new CliError(EXIT.domain, `collection support node ${collectionId} is missing or trashed`);
    const memberIds = (
      db.prepare("SELECT object_id FROM collection_member WHERE collection_id = ? ORDER BY object_id").all(collectionId) as Array<{
        object_id: string;
      }>
    ).map((member) => member.object_id);
    return { ...bootstrapNode(local, row), memberIds };
  });

  const projection: SharedSpaceMirrorBootstrapProjection = {
    support: { propertySchemas, classes, collections },
    nodes: subtree.map((row) => bootstrapNode(local, row)),
  };
  const assetIds = new Set<string>();
  collectAssetIds(projection, assetIds);
  const assetValues = db
    .prepare(
      `SELECT v.value FROM property_value v JOIN property_schema s ON s.id = v.property_schema_id
       WHERE s.type = 'asset'`,
    )
    .all() as Array<{ value: string }>;
  for (const row of assetValues) {
    const value = json<unknown>(row.value);
    if (typeof value === "object" && value !== null && "nodeId" in value && typeof value.nodeId === "string") {
      assetIds.add(value.nodeId);
    }
  }
  return {
    projection,
    sharedNodeIds,
    supportIds: {
      classIds: classRows.map((row) => row.id),
      propertySchemaIds: schemaRows.map((schema) => String(schema.id)),
      collectionIds,
    },
    propertyValueTypes,
    assetIds: [...assetIds].sort(),
  };
}

export function applyCopiedAssetMetadata(
  projection: SharedSpaceMirrorBootstrapProjection,
  copies: Readonly<Record<string, CopiedAssetInfo>>,
): void {
  const nodes = [...projection.nodes, ...(projection.support?.collections ?? [])];
  for (const node of nodes) {
    for (const operation of node.operations ?? []) {
      if (operation.opType !== "asset.attach") continue;
      const copy = copies[operation.payload.assetId];
      if (copy === undefined) throw new Error(`no copied asset metadata for ${operation.payload.assetId}`);
      operation.payload = {
        ...operation.payload,
        hash: copy.hash,
        mimeType: copy.mimeType,
        size: copy.size,
        originalName: copy.originalName,
      };
    }
  }
}
