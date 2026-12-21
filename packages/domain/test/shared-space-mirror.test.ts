import { describe, expect, it } from "vitest";

import type { Envelope } from "@notees/protocol";

import {
  SharedSpaceMirrorError,
  createSharedSpaceMirrorState,
  planSharedSpaceMirror,
  planSharedSpaceToSource,
  planSourceToSharedSpace,
  type SharedSpaceMirrorConfig,
  type SharedSpaceMirrorDirection,
  type SharedSpaceMirrorPlan,
  type SharedSpaceMirrorState,
} from "../src/index.js";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

const ids = {
  sourceWorkspace: uuid(1),
  sharedWorkspace: uuid(2),
  actor: uuid(3),
  root: uuid(10),
  child: uuid(11),
  sibling: uuid(12),
  privateNode: uuid(20),
  privateNodeB: uuid(21),
  privateDate: uuid(22),
  class: uuid(30),
  supportClass: uuid(32),
  privateClass: uuid(31),
  schema: uuid(40),
  privateSchema: uuid(41),
  collection: uuid(50),
  privateCollection: uuid(51),
  sourceAsset: uuid(60),
  sharedAsset: uuid(61),
  privateAsset: uuid(62),
};

let inputSequence = 1000;

function envelope(
  opType: string,
  payload: Record<string, unknown>,
  workspace: "source" | "shared" = "source",
  overrides: Partial<Envelope> = {},
): Envelope {
  inputSequence += 1;
  return {
    id: uuid(inputSequence),
    protocolVersion: 4,
    keyEpoch: 0,
    workspaceId: workspace === "source" ? ids.sourceWorkspace : ids.sharedWorkspace,
    actorId: ids.actor,
    deviceId: "device-a",
    client: "test",
    hlc: { physical: 123456, logical: 7 },
    affectedNodeIds: [],
    opType,
    timestamp: "2026-01-02T03:04:05.000Z",
    payload,
    ...overrides,
  };
}

function harness(configOverrides: Partial<SharedSpaceMirrorConfig> = {}) {
  let envelopeSequence = 100000;
  let placeholderSequence = 200000;
  let allocations = 0;
  const placeholders = new Map<string, string>();
  const config: SharedSpaceMirrorConfig = {
    sourceWorkspaceId: ids.sourceWorkspace,
    sharedWorkspaceId: ids.sharedWorkspace,
    rootNodeId: ids.root,
    sharedNodeIds: [ids.root, ids.child, ids.sibling],
    sourceNodeIds: Object.values(ids),
    supportIds: {
      classIds: [ids.class, ids.supportClass],
      propertySchemaIds: [ids.schema],
      collectionIds: [ids.collection],
    },
    assetIds: { [ids.sourceAsset]: ids.sharedAsset },
    assetMetadata: {
      [ids.sourceAsset]: { hash: "a".repeat(64), size: 12 },
      [ids.sharedAsset]: { hash: "b".repeat(64), size: 34 },
    },
    propertyValueTypes: { [ids.schema]: "node" },
    allocateEnvelopeId: () => {
      allocations += 1;
      envelopeSequence += 1;
      return uuid(envelopeSequence);
    },
    placeholderId: (kind, sourceId) => {
      const key = `${kind}:${sourceId}`;
      const existing = placeholders.get(key);
      if (existing !== undefined) return existing;
      placeholderSequence += 1;
      const created = uuid(placeholderSequence);
      placeholders.set(key, created);
      return created;
    },
    ...configOverrides,
  };
  return {
    config,
    get allocations() {
      return allocations;
    },
  };
}

function converted(plan: SharedSpaceMirrorPlan) {
  if (plan.kind !== "converted") throw new Error(`expected converted plan, got ${plan.kind}`);
  return plan;
}

function conversionError(run: () => unknown): SharedSpaceMirrorError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SharedSpaceMirrorError);
    return error as SharedSpaceMirrorError;
  }
  throw new Error("expected conversion to fail");
}

function convertNewShadowEdit(
  sourcePlan: Extract<SharedSpaceMirrorPlan, { kind: "converted" }>,
  config: SharedSpaceMirrorConfig,
): Extract<SharedSpaceMirrorPlan, { kind: "converted" }> {
  const shadowEdit = envelope("object.update", sourcePlan.envelope.payload as Record<string, unknown>, "shared", {
    affectedNodeIds: sourcePlan.envelope.affectedNodeIds,
  });
  return converted(planSharedSpaceToSource(shadowEdit, config, sourcePlan.state));
}

describe("shared-space mirror conversion", () => {
  it("preserves identity, attribution, ordering metadata, and timestamps across forward and reverse edits", () => {
    const { config } = harness();
    const input = envelope(
      "object.update",
      {
        objectId: ids.child,
        contentAst: [
          { type: "text", text: "before " },
          { type: "mention", targetNodeId: ids.sibling, linkId: uuid(70) },
        ],
        color: "sky",
      },
      "source",
      { affectedNodeIds: [ids.privateNode, ids.child, ids.privateNodeB] },
    );
    const forward = converted(planSourceToSharedSpace(input, config, createSharedSpaceMirrorState()));

    expect(forward.envelope.id).not.toBe(input.id);
    expect(forward.envelope.workspaceId).toBe(ids.sharedWorkspace);
    expect(forward.envelope.actorId).toBe(input.actorId);
    expect(forward.envelope.deviceId).toBe(input.deviceId);
    expect(forward.envelope.client).toBe(input.client);
    expect(forward.envelope.hlc).toEqual(input.hlc);
    expect(forward.envelope.timestamp).toBe(input.timestamp);
    expect(forward.envelope.affectedNodeIds).toHaveLength(3);
    expect(forward.envelope.affectedNodeIds[1]).toBe(ids.child);
    expect(forward.envelope.affectedNodeIds[0]).not.toBe(ids.privateNode);
    expect(forward.envelope.affectedNodeIds[2]).not.toBe(ids.privateNodeB);

    const shadowEdit = envelope("object.update", forward.envelope.payload as Record<string, unknown>, "shared", {
      affectedNodeIds: forward.envelope.affectedNodeIds,
    });
    const reverse = converted(planSharedSpaceToSource(shadowEdit, config, forward.state));
    expect(reverse.envelope.workspaceId).toBe(ids.sourceWorkspace);
    expect(reverse.envelope.payload).toEqual(input.payload);
    expect(reverse.envelope.affectedNodeIds).toEqual(input.affectedNodeIds);
    expect(reverse.envelope.actorId).toBe(ids.actor);
    expect(reverse.envelope.hlc).toEqual(input.hlc);
    expect(reverse.envelope.timestamp).toBe(input.timestamp);
  });

  it("deduplicates retries from serialized durable state and suppresses both reflection directions", () => {
    const live = harness();
    const input = envelope("object.update", { objectId: ids.child, description: "shared edit" });
    const initial = createSharedSpaceMirrorState();
    const first = converted(planSourceToSharedSpace(input, live.config, initial));
    expect(first.state).not.toBe(initial);
    expect(initial.operations).toEqual({});
    const durable = JSON.parse(JSON.stringify(first.state)) as SharedSpaceMirrorState;
    const callsAfterFirst = live.allocations;

    const retry = planSourceToSharedSpace(input, live.config, durable);
    if (retry.kind !== "duplicate") throw new Error(`expected duplicate plan, got ${retry.kind}`);
    expect(retry.envelope).toEqual(first.envelope);
    expect(retry.state).toBe(durable);
    expect(live.allocations).toBe(callsAfterFirst);

    const echo = planSharedSpaceToSource(first.envelope, live.config, durable);
    expect(echo).toMatchObject({ kind: "suppressed", originalInputId: input.id });
    const reverseInput = envelope("object.update", { objectId: ids.child, description: "recipient edit" }, "shared");
    const reverse = converted(planSharedSpaceToSource(reverseInput, live.config, durable));
    const reverseEcho = planSourceToSharedSpace(reverse.envelope, live.config, reverse.state);
    expect(reverseEcho).toMatchObject({ kind: "suppressed", originalInputId: reverseInput.id });
  });

  it("detaches the root in both create directions without carrying source parent or sibling anchors", () => {
    const { config } = harness();
    const rootCreate = envelope("object.create", {
      objectId: ids.root,
      parentId: ids.privateNode,
      afterId: ids.privateNodeB,
      contentAst: [{ type: "text", text: "Shared root" }],
      classIds: [],
      tagIds: [],
    });
    const forward = converted(planSourceToSharedSpace(rootCreate, config, createSharedSpaceMirrorState()));
    expect(forward.envelope.payload).not.toHaveProperty("parentId");
    expect(forward.envelope.payload).not.toHaveProperty("afterId");
    expect(forward.envelope.payload).not.toHaveProperty("beforeId");

    const shadowRootMembership = envelope(
      "object.create",
      { ...forward.envelope.payload, parentId: null, tagIds: [ids.class] },
      "shared",
    );
    const reverse = converted(planSharedSpaceToSource(shadowRootMembership, config, forward.state));
    expect(reverse.envelope.payload).not.toHaveProperty("parentId");
    expect(reverse.envelope.payload).not.toHaveProperty("afterId");
    expect(reverse.envelope.payload).not.toHaveProperty("beforeId");
  });

  it("admits newly created descendants into durable scope in both directions and rejects other subjects", () => {
    const { config, allocations } = harness();
    const initial = createSharedSpaceMirrorState();
    const create = envelope("object.create", {
      objectId: uuid(80),
      parentId: ids.child,
      afterId: ids.sibling,
      contentAst: [{ type: "text", text: "new descendant" }],
      classIds: [],
      tagIds: [],
    });
    const forward = converted(planSourceToSharedSpace(create, config, initial));
    expect(forward.state.createdNodeIds).toContain(uuid(80));
    expect((forward.envelope.payload as { afterId: string }).afterId).toBe(ids.sibling);

    const shadowGrandchild = envelope(
      "object.create",
      { objectId: uuid(81), parentId: uuid(80), contentAst: [{ type: "text", text: "recipient child" }] },
      "shared",
    );
    const reverse = converted(planSharedSpaceToSource(shadowGrandchild, config, forward.state));
    expect(reverse.state.createdNodeIds).toEqual(expect.arrayContaining([uuid(80), uuid(81)]));

    const before = JSON.stringify(reverse.state);
    const calls = allocations;
    const error = conversionError(() =>
      planSourceToSharedSpace(
        envelope("object.update", { objectId: ids.privateNode, description: "private" }),
        config,
        reverse.state,
      ),
    );
    expect(error.code).toBe("OUT_OF_SCOPE");
    expect(JSON.stringify(reverse.state)).toBe(before);
    expect(allocations).toBe(calls);
  });

  it("rejects a reverse create whose id already belongs to a private source node", () => {
    const { config, allocations } = harness();
    const before = createSharedSpaceMirrorState();
    const error = conversionError(() =>
      planSharedSpaceToSource(
        envelope("object.create", { objectId: ids.privateNode, parentId: ids.root, contentAst: [{ type: "text", text: "capture" }] }, "shared"),
        config,
        before,
      ),
    );
    expect(error.code).toBe("OP_ID_COLLISION");
    expect(error.path).toBe("payload.objectId");
    expect(allocations).toBe(0);
    expect(before.createdNodeIds).toEqual([]);
  });

  it("redacts and restores every content and node-field reference without leaking source ids", () => {
    const { config } = harness();
    const contentAst = [
      { type: "mention", targetNodeId: ids.privateNode },
      { type: "embed_ref", nodeId: ids.privateNodeB, view: "small_card" },
      { type: "class_link", classId: ids.privateClass },
      { type: "text", text: "evidence", marks: [{ type: "verb", verb: { propertySchemaId: ids.privateSchema } }] },
      { type: "quote", children: [{ type: "mention", targetNodeId: ids.privateDate }] },
      { type: "asset_ref", assetId: ids.sourceAsset },
      { type: "asset_ref", assetId: ids.privateAsset },
    ];
    const input = envelope(
      "object.update",
      {
        objectId: ids.child,
        contentAst,
        coverAssetId: ids.sourceAsset,
        bannerAssetId: ids.privateAsset,
        aliasedNodeId: ids.privateNode,
      },
      "source",
      { affectedNodeIds: [ids.privateNode, ids.sourceAsset] },
    );
    const forward = converted(planSourceToSharedSpace(input, config, createSharedSpaceMirrorState()));
    const serialized = JSON.stringify(forward.envelope);
    for (const privateId of [
      ids.privateNode,
      ids.privateNodeB,
      ids.privateDate,
      ids.privateClass,
      ids.privateSchema,
      ids.sourceAsset,
      ids.privateAsset,
    ]) {
      expect(serialized).not.toContain(privateId);
    }
    expect(serialized).toContain(ids.sharedAsset);

    const reverse = convertNewShadowEdit(forward, config);
    expect(reverse.envelope.payload).toEqual(input.payload);
    expect(reverse.envelope.affectedNodeIds).toEqual(input.affectedNodeIds);
  });

  it("reuses one stable placeholder per reference and rejects unknown shadow-authored ids", () => {
    const { config } = harness();
    const input = envelope("object.update", {
      objectId: ids.child,
      contentAst: [
        { type: "mention", targetNodeId: ids.privateNode },
        { type: "embed_ref", nodeId: ids.privateNode },
      ],
    });
    const first = converted(planSourceToSharedSpace(input, config, createSharedSpaceMirrorState()));
    const ast = (first.envelope.payload as { contentAst: Array<Record<string, string>> }).contentAst;
    expect(ast[0]!.targetNodeId).toBe(ast[1]!.nodeId);

    const unknown = envelope(
      "object.update",
      { objectId: ids.child, contentAst: [{ type: "mention", targetNodeId: uuid(999) }] },
      "shared",
    );
    expect(conversionError(() => planSharedSpaceToSource(unknown, config, first.state)).code).toBe(
      "UNKNOWN_SHARED_REFERENCE",
    );
  });

  it("preserves move parents and sibling anchors while rejecting root escapes and root moves", () => {
    const { config } = harness();
    const move = envelope("object.move", {
      objectId: ids.child,
      parentId: ids.root,
      afterId: ids.sibling,
      beforeId: uuid(82),
    });
    const outsideSibling = conversionError(() =>
      planSourceToSharedSpace(move, config, createSharedSpaceMirrorState()),
    );
    expect(outsideSibling.code).toBe("OUT_OF_SCOPE");

    const validMove = envelope("object.move", {
      objectId: ids.child,
      parentId: ids.root,
      afterId: ids.sibling,
      beforeId: ids.root,
    });
    const forward = converted(planSourceToSharedSpace(validMove, config, createSharedSpaceMirrorState()));
    expect(forward.envelope.payload).toEqual(validMove.payload);
    const reverseMove = envelope("object.move", forward.envelope.payload as Record<string, unknown>, "shared");
    expect(converted(planSharedSpaceToSource(reverseMove, config, forward.state)).envelope.payload).toEqual(
      validMove.payload,
    );

    for (const payload of [
      { objectId: ids.child, parentId: null },
      { objectId: ids.child, parentId: ids.privateNode },
      { objectId: ids.root, parentId: ids.child },
    ]) {
      expect(
        conversionError(() =>
          planSharedSpaceToSource(envelope("object.move", payload, "shared"), config, forward.state),
        ).code,
      ).toBe("ROOT_ESCAPE");
    }
  });

  it("remaps node, datetime, qualifier, and legacy bare-UUID property values in both directions", () => {
    const { config } = harness();
    const propertySet = envelope("property.set", {
      objectId: ids.child,
      propertySchemaId: ids.schema,
      elementId: uuid(90),
      idx: 2,
      value: { start: { nodeId: ids.privateDate }, end: { nodeId: ids.child, time: "12:30" } },
      metadata: { startDate: { nodeId: ids.privateDate }, note: "kept" },
    });
    const forward = converted(planSourceToSharedSpace(propertySet, config, createSharedSpaceMirrorState()));
    const output = forward.envelope.payload as {
      elementId: string;
      value: { start: { nodeId: string }; end: { nodeId: string } };
      metadata: { startDate: { nodeId: string } };
    };
    expect(output.elementId).toBe(uuid(90));
    expect(output.value.start.nodeId).not.toBe(ids.privateDate);
    expect(output.value.end.nodeId).toBe(ids.child);
    expect(output.metadata.startDate.nodeId).toBe(output.value.start.nodeId);

    const reverseInput = envelope("property.set", forward.envelope.payload as Record<string, unknown>, "shared");
    const reverse = converted(planSharedSpaceToSource(reverseInput, config, forward.state));
    expect(reverse.envelope.payload).toEqual(propertySet.payload);

    const legacy = envelope("property.set", {
      objectId: ids.child,
      propertySchemaId: ids.schema,
      value: ids.privateNode,
      idx: 0,
    });
    const legacyForward = converted(planSourceToSharedSpace(legacy, config, reverse.state));
    expect((legacyForward.envelope.payload as { value: string }).value).not.toBe(ids.privateNode);
    const legacyReverse = converted(
      planSharedSpaceToSource(
        envelope("property.set", legacyForward.envelope.payload as Record<string, unknown>, "shared"),
        config,
        legacyForward.state,
      ),
    );
    expect(legacyReverse.envelope.payload).toEqual(legacy.payload);
  });

  it("passes UUID-valued scalar properties and select defaults through verbatim", () => {
    const { config } = harness({ propertyValueTypes: {} });
    const schema = envelope("propertySchema.create", {
      propertySchemaId: ids.schema,
      name: "Scalar choice",
      type: "select",
      multi: false,
      options: [{ id: ids.privateNode, label: "Existing option" }],
      defaultValue: ids.privateNode,
    });
    const created = converted(planSourceToSharedSpace(schema, config, createSharedSpaceMirrorState()));
    expect(created.envelope.payload).toMatchObject({
      options: [{ id: ids.privateNode, label: "Existing option" }],
      defaultValue: ids.privateNode,
    });

    const property = envelope("property.set", {
      objectId: ids.child,
      propertySchemaId: ids.schema,
      value: ids.privateNode,
      idx: 0,
    });
    const forward = converted(planSourceToSharedSpace(property, config, created.state));
    expect(forward.envelope.payload).toMatchObject({ value: ids.privateNode });
  });

  it("supports the property lifecycle and preserves non-reference element identity", () => {
    const { config } = harness();
    let state = createSharedSpaceMirrorState();
    for (const [opType, extra] of [
      ["property.unset", { elementId: uuid(91), idx: 3 }],
      ["property.assign", {}],
      ["property.unassign", {}],
      ["property.empty", {}],
    ] as const) {
      const input = envelope(opType, {
        objectId: ids.child,
        propertySchemaId: ids.schema,
        ...extra,
      });
      const plan = converted(planSourceToSharedSpace(input, config, state));
      expect(plan.envelope.payload).toEqual(input.payload);
      state = plan.state;
    }
  });

  it("mirrors source class/schema definitions and membership while making shadow definitions read-only", () => {
    const { config } = harness();
    let state = createSharedSpaceMirrorState();
    const definitions = [
      envelope("class.create", { classId: ids.class, contentAst: [{ type: "text", text: "Class" }] }),
      envelope("class.update", { classId: ids.class, description: "definition" }),
      envelope("class.setExtends", { classId: ids.class, parentClassIds: [ids.supportClass] }),
      envelope("class.property.set", {
        classId: ids.class,
        propertySchemaId: ids.schema,
        active: true,
        pinned: true,
      }),
      envelope("class.property.unset", { classId: ids.class, propertySchemaId: ids.schema }),
      envelope("propertySchema.create", {
        propertySchemaId: ids.schema,
        name: "Relation",
        type: "object",
        multi: false,
        scopeClassIds: [ids.privateClass],
        targetClassFilter: [ids.class],
      }),
      envelope("propertySchema.update", { propertySchemaId: ids.schema, name: "Renamed" }),
      envelope("propertySchema.delete", { propertySchemaId: ids.schema }),
    ];
    for (const input of definitions) {
      const plan = converted(planSourceToSharedSpace(input, config, state));
      expect(JSON.stringify(plan.envelope)).not.toContain(ids.privateClass);
      state = plan.state;
      const shadowEdit = envelope(input.opType, input.payload, "shared");
      expect(conversionError(() => planSharedSpaceToSource(shadowEdit, config, state)).code).toBe(
        "SUPPORT_DEFINITION_WRITE",
      );
    }

    for (const [opType, payload] of [
      ["class.unassign", { objectId: ids.child, classId: ids.privateClass }],
      ["class.reorder", { objectId: ids.child, classIds: [ids.class, ids.privateClass] }],
      ["tag.unassign", { objectId: ids.child, tagId: ids.privateClass }],
    ] as const) {
      const input = envelope(opType, payload);
      const forward = converted(planSourceToSharedSpace(input, config, state));
      expect(JSON.stringify(forward.envelope)).not.toContain(ids.privateClass);
      const reverse = converted(
        planSharedSpaceToSource(envelope(opType, forward.envelope.payload as Record<string, unknown>, "shared"), config, forward.state),
      );
      expect(reverse.envelope.payload).toEqual(input.payload);
      state = reverse.state;
    }
  });

  it("rejects an extends parent that is not a real support class", () => {
    const { config, allocations } = harness();
    const error = conversionError(() =>
      planSourceToSharedSpace(
        envelope("class.setExtends", { classId: ids.class, parentClassIds: [ids.privateClass] }),
        config,
        createSharedSpaceMirrorState(),
      ),
    );
    expect(error.code).toBe("OUT_OF_SCOPE");
    expect(error.path).toBe("payload.parentClassIds");
    expect(allocations).toBe(0);
  });

  it("rejects shadow edits to collection support definitions and unlisted support ids", () => {
    const { config } = harness();
    const state = createSharedSpaceMirrorState();
    expect(
      conversionError(() =>
        planSharedSpaceToSource(
          envelope("object.update", { objectId: ids.collection, description: "edit" }, "shared"),
          config,
          state,
        ),
      ).code,
    ).toBe("SUPPORT_DEFINITION_WRITE");
    expect(
      conversionError(() =>
        planSourceToSharedSpace(
          envelope("class.update", { classId: ids.privateClass, description: "private" }),
          config,
          state,
        ),
      ).code,
    ).toBe("OUT_OF_SCOPE");
    expect(
      conversionError(() =>
        planSourceToSharedSpace(
          envelope("collection.member.add", { collectionId: ids.privateCollection, objectId: ids.child }),
          config,
          state,
        ),
      ).code,
    ).toBe("OUT_OF_SCOPE");
  });

  it("remaps recursive QueryAST references, aggregations, and whiteboard card keys", () => {
    const { config } = harness({ propertyValueTypes: { [ids.privateSchema]: "node" } });
    const queryAst = {
      version: 2,
      scope: { type: "subtree", pageId: ids.privateNode },
      root: {
        type: "group",
        logic: "and",
        children: [
          {
            type: "member",
            family: "class",
            op: "in",
            target: { mode: "ids", ids: [ids.privateClass] },
          },
          {
            type: "member",
            family: "links",
            op: "in",
            target: {
              mode: "query",
              root: {
                type: "group",
                logic: "or",
                children: [
                  {
                    type: "member",
                    family: "parent",
                    op: "in",
                    target: { mode: "ids", ids: [ids.privateNodeB] },
                  },
                ],
              },
            },
          },
          { type: "property", schemaId: ids.privateSchema, op: "eq", value: { nodeId: ids.privateNode } },
          { type: "nodeField", field: "coverAsset", op: "eq", value: ids.sourceAsset },
        ],
      },
      aggregation: {
        dimensions: [
          { kind: "class", id: ids.privateClass },
          { kind: "property", id: ids.privateSchema },
        ],
        measures: [{ function: "sum", kind: "property", id: ids.privateSchema }],
      },
    };
    const input = envelope("object.update", {
      objectId: ids.child,
      contentAst: [
        { type: "query", queryAst },
        {
          type: "whiteboard",
          layout: {
            cards: {
              [ids.child]: { x: 1, y: 2, w: 3, h: 4 },
              [ids.privateNode]: { x: 5, y: 6, w: 7, h: 8 },
            },
            shapes: [],
            strokes: [],
          },
        },
      ],
    });
    const forward = converted(planSourceToSharedSpace(input, config, createSharedSpaceMirrorState()));
    const serialized = JSON.stringify(forward.envelope);
    for (const privateId of [ids.privateNode, ids.privateNodeB, ids.privateClass, ids.privateSchema, ids.sourceAsset]) {
      expect(serialized).not.toContain(privateId);
    }
    expect(serialized).toContain(ids.sharedAsset);

    const reverse = convertNewShadowEdit(forward, config);
    expect(reverse.envelope.payload).toEqual(input.payload);
  });

  it("supports collections and remaps copied asset ids and CAS metadata in both directions", () => {
    const { config } = harness();
    const add = envelope("collection.member.add", { collectionId: ids.collection, objectId: ids.privateNode });
    const forward = converted(planSourceToSharedSpace(add, config, createSharedSpaceMirrorState()));
    expect((forward.envelope.payload as { objectId: string }).objectId).not.toBe(ids.privateNode);
    const reverse = converted(
      planSharedSpaceToSource(
        envelope("collection.member.add", forward.envelope.payload as Record<string, unknown>, "shared"),
        config,
        forward.state,
      ),
    );
    expect(reverse.envelope.payload).toEqual(add.payload);

    const attach = envelope("asset.attach", {
      objectId: ids.child,
      assetId: ids.sourceAsset,
      hash: "a".repeat(64),
      mimeType: "image/png",
      size: 12,
      originalName: "image.png",
    });
    const attached = converted(planSourceToSharedSpace(attach, config, reverse.state));
    expect(attached.envelope.payload).toEqual({
      ...attach.payload,
      assetId: ids.sharedAsset,
      hash: "b".repeat(64),
      size: 34,
    });
    const reverseAttached = converted(
      planSharedSpaceToSource(
        envelope("asset.attach", attached.envelope.payload as Record<string, unknown>, "shared"),
        config,
        attached.state,
      ),
    );
    expect(reverseAttached.envelope.payload).toEqual(attach.payload);

    const detached = converted(
      planSharedSpaceToSource(
        envelope("asset.detach", { objectId: ids.child, assetId: ids.sharedAsset }, "shared"),
        config,
        reverseAttached.state,
      ),
    );
    expect((detached.envelope.payload as { assetId: string }).assetId).toBe(ids.sourceAsset);
    expect(
      conversionError(() =>
        planSourceToSharedSpace(
          envelope("asset.detach", { objectId: ids.child, assetId: ids.privateAsset }),
          config,
          detached.state,
        ),
      ).code,
    ).toBe("ASSET_NOT_COPIED");
  });

  it("rejects copied asset attaches without destination CAS metadata while detaches need only id mappings", () => {
    const { config, allocations } = harness({ assetMetadata: {} });
    const state = createSharedSpaceMirrorState();
    const sourceAttach = envelope("asset.attach", {
      objectId: ids.child,
      assetId: ids.sourceAsset,
      hash: "a".repeat(64),
      mimeType: "image/png",
      size: 12,
      originalName: "image.png",
    });
    const forwardError = conversionError(() => planSourceToSharedSpace(sourceAttach, config, state));
    expect(forwardError.code).toBe("INVALID_STATE");
    expect(forwardError.path).toBe(`config.assetMetadata.${ids.sharedAsset}`);
    expect(forwardError.message).toContain("destination hash and size");

    const sharedAttach = envelope(
      "asset.attach",
      { ...sourceAttach.payload, assetId: ids.sharedAsset, hash: "b".repeat(64), size: 34 },
      "shared",
    );
    const reverseError = conversionError(() => planSharedSpaceToSource(sharedAttach, config, state));
    expect(reverseError.code).toBe("INVALID_STATE");
    expect(reverseError.path).toBe(`config.assetMetadata.${ids.sourceAsset}`);
    expect(allocations).toBe(0);
    expect(state).toEqual(createSharedSpaceMirrorState());

    const forwardDetach = converted(
      planSourceToSharedSpace(
        envelope("asset.detach", { objectId: ids.child, assetId: ids.sourceAsset }),
        config,
        state,
      ),
    );
    expect(forwardDetach.envelope.payload).toEqual({ objectId: ids.child, assetId: ids.sharedAsset });
    const reverseDetach = converted(
      planSharedSpaceToSource(
        envelope("asset.detach", forwardDetach.envelope.payload as Record<string, unknown>, "shared"),
        config,
        forwardDetach.state,
      ),
    );
    expect(reverseDetach.envelope.payload).toEqual({ objectId: ids.child, assetId: ids.sourceAsset });
  });

  it("allows only source-authoritative delete/restore and rejects bulk or permanent shadow deletion", () => {
    const { config } = harness();
    let state = createSharedSpaceMirrorState();
    for (const permanent of [false, true]) {
      const plan = converted(
        planSourceToSharedSpace(envelope("object.delete", { objectId: ids.child, permanent }), config, state),
      );
      expect(plan.envelope.payload).toEqual({ objectId: ids.child, permanent });
      state = plan.state;
    }
    state = converted(
      planSourceToSharedSpace(envelope("object.restore", { objectId: ids.child }), config, state),
    ).state;

    for (const [opType, payload] of [
      ["object.delete", { objectId: ids.child, permanent: false }],
      ["object.delete", { objectId: ids.child, permanent: true }],
      ["object.restore", { objectId: ids.child }],
    ] as const) {
      const error = conversionError(() =>
        planSharedSpaceToSource(envelope(opType, payload, "shared"), config, state),
      );
      expect(error.code).toBe("SOURCE_AUTHORITATIVE_DELETE");
      if (opType === "object.delete" && payload.permanent) expect(error.message).toContain("permanent shadow deletion");
    }
    for (const direction of ["source-to-shared", "shared-to-source"] as const) {
      const input = envelope("trash.empty", {}, direction === "source-to-shared" ? "source" : "shared");
      expect(conversionError(() => planSharedSpaceMirror(direction, input, config, state)).code).toBe(
        "TRASH_EMPTY_UNSUPPORTED",
      );
    }
  });

  it("fails unsupported and opaque operations before allocating ids or changing durable state", () => {
    const live = harness();
    const state = createSharedSpaceMirrorState();
    const unsupported = [
      envelope("workspace.feature.set", { feature: "tasks", enabled: false }),
      envelope("external_ref.set", { ref: "test:item:1", nodeId: ids.child }),
      envelope("external_ref.delete", { ref: "test:item:1" }),
      envelope("object.update", { objectId: ids.child, contentDeltaB64: "AAEC" }),
      envelope("future.op", {}),
    ];
    for (const input of unsupported) {
      expect(conversionError(() => planSourceToSharedSpace(input, live.config, state)).code).toBe("UNSUPPORTED_OP");
      expect(live.allocations).toBe(0);
      expect(state).toEqual(createSharedSpaceMirrorState());
    }
    const encrypted = envelope("object.update", { objectId: ids.child });
    encrypted.payload = { $e: { iv: "iv", ct: "ct" } };
    expect(conversionError(() => planSourceToSharedSpace(encrypted, live.config, state)).code).toBe("INVALID_ENVELOPE");
    expect(live.allocations).toBe(0);
  });

  it("rejects unsafe allocator results and placeholder collisions without a partial plan", () => {
    const sameId = harness({ allocateEnvelopeId: (input) => input.id });
    const input = envelope("object.update", { objectId: ids.child, description: "edit" });
    expect(
      conversionError(() => planSourceToSharedSpace(input, sameId.config, createSharedSpaceMirrorState())).code,
    ).toBe("INVALID_ALLOCATED_ID");

    const collision = harness({ placeholderId: () => ids.child });
    const mention = envelope("object.update", {
      objectId: ids.child,
      contentAst: [{ type: "mention", targetNodeId: ids.privateNode }],
    });
    expect(
      conversionError(() => planSourceToSharedSpace(mention, collision.config, createSharedSpaceMirrorState())).code,
    ).toBe("INVALID_PLACEHOLDER");
  });

  it("remaps RGA replica ids across chained object.update textSplice and object.text.merge ops", () => {
    const { config } = harness();
    let state = createSharedSpaceMirrorState();
    const firstInput = envelope("object.update", {
      objectId: ids.child,
      contentAst: [{ type: "text", text: "Owner root edit" }],
      textSplice: {
        prefixAnchors: [],
        delete: [[0, "00000000-0000-0000-0000-000000000000", 0]],
        after: null,
        atoms: [..."Owner root edit"].map((char) => ({ kind: "text", char })),
        suffixAnchors: [],
      },
    });
    const first = converted(planSourceToSharedSpace(firstInput, config, state));
    state = first.state;
    const firstSplice = (first.envelope.payload as { textSplice: { atoms: unknown[] } }).textSplice;
    const spliceLamport = 1_000_000_000_000_000 + 123456 * 1000 + 7;
    const firstIds = firstSplice.atoms.map((_, index) => [spliceLamport, firstInput.id, index]);

    const second = converted(
      planSourceToSharedSpace(
        envelope("object.update", {
          objectId: ids.child,
          contentAst: [{ type: "text", text: "Offline owner edit" }],
          textSplice: {
            prefixAnchors: [firstIds[0]],
            delete: firstIds.slice(1, 11),
            after: firstIds[0],
            atoms: [..."ffline owner"].map((char) => ({ kind: "text", char })),
            suffixAnchors: firstIds.slice(14),
          },
        }),
        config,
        state,
      ),
    );
    state = second.state;
    const secondSplice = (second.envelope.payload as { textSplice: Record<string, unknown> }).textSplice;
    expect(secondSplice.prefixAnchors).toEqual([[spliceLamport, first.envelope.id, 0]]);
    expect((secondSplice.delete as unknown[])[0]).toEqual([spliceLamport, first.envelope.id, 1]);
    expect(secondSplice.after).toEqual([spliceLamport, first.envelope.id, 0]);
    expect((secondSplice.suffixAnchors as unknown[])[0]).toEqual([spliceLamport, first.envelope.id, 14]);

    const merge = converted(
      planSourceToSharedSpace(
        envelope("object.text.merge", {
          objectId: ids.child,
          lamport: 1,
          edits: [
            { type: "delete", targets: [firstIds[2]] },
            {
              type: "insert",
              after: firstIds[2],
              atoms: [
                { kind: "token", token: { type: "mention", targetNodeId: ids.privateNode } },
                { kind: "text", char: "!" },
              ],
            },
          ],
        }),
        config,
        state,
      ),
    );
    const edits = (merge.envelope.payload as { edits: Array<Record<string, unknown>> }).edits;
    expect(edits[0]!.targets).toEqual([[spliceLamport, first.envelope.id, 2]]);
    expect(edits[1]!.after).toEqual([spliceLamport, first.envelope.id, 2]);
    const inserted = edits[1]!.atoms as Array<{ kind: string; token?: { targetNodeId: string } }>;
    expect(inserted[0]!.token?.targetNodeId).not.toBe(ids.privateNode);
    expect(merge.state.references.byPlaceholder[inserted[0]!.token!.targetNodeId]?.sourceId).toBe(ids.privateNode);

    // An anchor naming an envelope outside the mirrored history fails loud.
    expect(
      conversionError(() =>
        planSourceToSharedSpace(
          envelope("object.text.merge", {
            objectId: ids.child,
            lamport: 2,
            edits: [{ type: "delete", targets: [[1, ids.privateNode, 0]] }],
          }),
          config,
          merge.state,
        ),
      ).code,
    ).toBe("OUT_OF_SCOPE");
  });

  it("preserves reserved system node identifiers during bootstrap conversion", () => {
    const reservedDate = "00000000-0000-0000-0002-000000000002";
    const { config } = harness({ sharedNodeIds: [ids.root, ids.child, reservedDate] });
    const input = envelope("object.create", {
      objectId: reservedDate,
      parentId: ids.root,
      isEmbedded: false,
      classIds: [],
      tagIds: [],
      contentAst: [],
    });
    const plan = converted(planSourceToSharedSpace(input, config, createSharedSpaceMirrorState()));
    expect(plan.envelope.payload).toMatchObject({ objectId: reservedDate, parentId: ids.root });
  });
});
