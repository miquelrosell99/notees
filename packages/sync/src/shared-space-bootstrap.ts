import {
  createSharedSpaceMirrorState,
  planSourceToSharedSpace,
  type SharedSpaceMirrorConfig,
  type SharedSpaceMirrorState,
} from "./shared-space-mirror.js";
import type { Envelope, OpPayload } from "@notees/protocol";

export type SharedSpaceMirrorBootstrapNodeOperation =
  | {
      opType: "object.update";
      payload: Omit<OpPayload<"object.update">, "objectId">;
    }
  | {
      opType: "property.set";
      payload: Omit<OpPayload<"property.set">, "objectId">;
    }
  | {
      opType: "property.assign";
      payload: Omit<OpPayload<"property.assign">, "objectId">;
    }
  | {
      opType: "asset.attach";
      payload: Omit<OpPayload<"asset.attach">, "objectId">;
    };

export interface SharedSpaceMirrorBootstrapNode {
  create: OpPayload<"object.create">;
  operations?: readonly SharedSpaceMirrorBootstrapNodeOperation[];
}

export interface SharedSpaceMirrorBootstrapClass {
  create: OpPayload<"class.create">;
  parentClassIds?: readonly string[];
  bindings?: readonly Omit<OpPayload<"class.property.set">, "classId">[];
}

export interface SharedSpaceMirrorBootstrapCollection extends SharedSpaceMirrorBootstrapNode {
  memberIds?: readonly string[];
}

export interface SharedSpaceMirrorBootstrapProjection {
  /** The shared root first, followed by descendants with every parent before its children. */
  nodes: readonly SharedSpaceMirrorBootstrapNode[];
  support?: {
    propertySchemas?: readonly OpPayload<"propertySchema.create">[];
    classes?: readonly SharedSpaceMirrorBootstrapClass[];
    collections?: readonly SharedSpaceMirrorBootstrapCollection[];
  };
}

export interface SharedSpaceMirrorBootstrapEnvelopeInput {
  sequence: number;
  opType: string;
  payload: Record<string, unknown>;
  affectedNodeIds: string[];
}

export interface SharedSpaceMirrorBootstrapOperation {
  inputId: string;
  envelope: Envelope;
}

export interface SharedSpaceMirrorBootstrapPlan {
  operations: readonly SharedSpaceMirrorBootstrapOperation[];
  state: SharedSpaceMirrorState;
}

export function planSharedSpaceBootstrap(
  projection: SharedSpaceMirrorBootstrapProjection,
  config: SharedSpaceMirrorConfig,
  createEnvelope: (input: SharedSpaceMirrorBootstrapEnvelopeInput) => Envelope,
  initialState: SharedSpaceMirrorState = createSharedSpaceMirrorState(),
): SharedSpaceMirrorBootstrapPlan {
  const expectedNodeIds = new Set([...config.sharedNodeIds, config.rootNodeId]);
  const projectedNodeIds = new Set<string>();
  const seenNodeIds = new Set<string>();
  for (const node of projection.nodes) {
    const objectId = node.create.objectId;
    if (projectedNodeIds.has(objectId)) {
      throw new Error(`shared-space bootstrap contains duplicate node ${objectId}`);
    }
    projectedNodeIds.add(objectId);
    if (!expectedNodeIds.has(objectId)) {
      throw new Error(`shared-space bootstrap node ${objectId} is outside the configured subtree`);
    }
    const parentId = node.create.parentId;
    if (
      objectId !== config.rootNodeId &&
      typeof parentId === "string" &&
      expectedNodeIds.has(parentId) &&
      !seenNodeIds.has(parentId)
    ) {
      throw new Error(`shared-space bootstrap node ${objectId} precedes its parent ${parentId}`);
    }
    seenNodeIds.add(objectId);
  }
  for (const objectId of expectedNodeIds) {
    if (!projectedNodeIds.has(objectId)) {
      throw new Error(`shared-space bootstrap is missing configured node ${objectId}`);
    }
  }
  if (projection.nodes[0]?.create.objectId !== config.rootNodeId) {
    throw new Error("shared-space bootstrap must start with the shared root");
  }

  let state = initialState;
  let sequence = 0;
  const operations: SharedSpaceMirrorBootstrapOperation[] = [];
  const convert = (opType: string, payload: Record<string, unknown>, affectedNodeIds: string[]): void => {
    const input = createEnvelope({ sequence, opType, payload, affectedNodeIds });
    sequence += 1;
    const plan = planSourceToSharedSpace(input, config, state);
    if (plan.kind !== "converted") {
      throw new Error(`shared-space bootstrap input ${input.id} was ${plan.kind}; bootstrap requires new operations`);
    }
    state = plan.state;
    operations.push({ inputId: input.id, envelope: plan.envelope });
  };

  for (const schema of projection.support?.propertySchemas ?? []) {
    convert("propertySchema.create", schema, []);
  }
  for (const supportClass of projection.support?.classes ?? []) {
    convert("class.create", supportClass.create, [supportClass.create.classId]);
  }
  for (const supportClass of projection.support?.classes ?? []) {
    if (supportClass.parentClassIds !== undefined) {
      convert(
        "class.setExtends",
        { classId: supportClass.create.classId, parentClassIds: [...supportClass.parentClassIds] },
        [supportClass.create.classId],
      );
    }
  }
  for (const supportClass of projection.support?.classes ?? []) {
    for (const binding of supportClass.bindings ?? []) {
      convert(
        "class.property.set",
        { ...binding, classId: supportClass.create.classId },
        [supportClass.create.classId],
      );
    }
  }
  for (const collection of projection.support?.collections ?? []) {
    convert("object.create", collection.create, [collection.create.objectId]);
    convertNodeOperations(collection.create.objectId, collection.operations, convert);
  }
  for (const node of projection.nodes) {
    convert("object.create", node.create, [node.create.objectId]);
    convertNodeOperations(node.create.objectId, node.operations, convert);
  }
  for (const collection of projection.support?.collections ?? []) {
    for (const objectId of collection.memberIds ?? []) {
      convert(
        "collection.member.add",
        { collectionId: collection.create.objectId, objectId },
        [collection.create.objectId, objectId],
      );
    }
  }

  return { operations, state };
}

function convertNodeOperations(
  objectId: string,
  operations: readonly SharedSpaceMirrorBootstrapNodeOperation[] | undefined,
  convert: (opType: string, payload: Record<string, unknown>, affectedNodeIds: string[]) => void,
): void {
  for (const operation of operations ?? []) {
    const payload = { ...operation.payload, objectId };
    const affectedNodeIds =
      operation.opType === "asset.attach"
        ? [objectId, operation.payload.assetId]
        : [objectId];
    convert(operation.opType, payload, affectedNodeIds);
  }
}
