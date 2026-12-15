import { describe, expect, it } from "vitest";

import type { SharedSpaceMirrorConfig } from "@notees/domain";
import {
  importWorkspaceKey,
  newEnvelope,
  type Envelope,
} from "@notees/protocol";

import {
  keyCryptoProvider,
  MemoryRelay,
  SharedSpaceMirrorRunner,
  planSharedSpaceBootstrap,
  type SharedSpaceMirrorBootstrapProjection,
  type SharedSpaceMirrorCatchUp,
  type SharedSpaceMirrorCursor,
  type SharedSpaceMirrorDurableStore,
  type SharedSpaceMirrorPersistedState,
  type SharedSpaceMirrorRunnerOptions,
  type SharedSpaceMirrorSession,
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
  privateParent: uuid(12),
  outside: uuid(13),
  descendant: uuid(14),
  grandchild: uuid(15),
  class: uuid(20),
  tag: uuid(21),
  schema: uuid(30),
  collection: uuid(40),
  sourceAsset: uuid(50),
  sharedAsset: uuid(51),
};

const SOURCE_KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x31));
const SHARED_KEY = await importWorkspaceKey(new Uint8Array(32).fill(0x92));

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class IndependentSession implements SharedSpaceMirrorSession {
  readonly relay = new MemoryRelay();
  readonly crypto: ReturnType<typeof keyCryptoProvider>;
  readonly submitted: Envelope[] = [];
  online = true;
  submitAttempts = 0;
  beforeSubmit: ((envelope: Envelope) => void) | null = null;
  afterSubmit: ((envelope: Envelope) => void) | null = null;

  constructor(key: typeof SOURCE_KEY) {
    this.crypto = keyCryptoProvider(key);
  }

  async author(envelope: Envelope): Promise<void> {
    this.relay.ingest([await this.crypto.encryptEnvelope(envelope)]);
  }

  async catchUp(afterCursor: SharedSpaceMirrorCursor): Promise<SharedSpaceMirrorCatchUp> {
    if (!this.online) throw new Error("transport offline");
    const cursor = afterCursor === null ? 0 : Number(afterCursor);
    const page = this.relay.catchUp(cursor, 1000);
    return {
      envelopes: await Promise.all(
        (page.envelopes as Envelope[]).map((envelope) => this.crypto.decryptEnvelope(envelope)),
      ),
      nextCursor: page.nextAfterSeq ?? afterCursor,
    };
  }

  async submit(envelope: Envelope): Promise<void> {
    this.submitAttempts += 1;
    this.beforeSubmit?.(envelope);
    if (!this.online) throw new Error("transport offline");
    this.submitted.push(clone(envelope));
    this.relay.ingest([await this.crypto.encryptEnvelope(envelope)]);
    this.afterSubmit?.(envelope);
  }

  async flush(): Promise<void> {
    if (!this.online) throw new Error("transport offline");
  }

  async plaintext(): Promise<Envelope[]> {
    return Promise.all(
      this.relay.envelopes().map((envelope) => this.crypto.decryptEnvelope(envelope)),
    );
  }
}

class MemoryDurableStore implements SharedSpaceMirrorDurableStore {
  state: SharedSpaceMirrorPersistedState | null = null;
  readonly saves: SharedSpaceMirrorPersistedState[] = [];
  beforeSave: ((state: SharedSpaceMirrorPersistedState) => void) | null = null;
  afterSave: ((state: SharedSpaceMirrorPersistedState) => void) | null = null;

  load(): SharedSpaceMirrorPersistedState | null {
    return clone(this.state);
  }

  save(state: SharedSpaceMirrorPersistedState): void {
    this.beforeSave?.(clone(state));
    this.state = clone(state);
    this.saves.push(clone(state));
    this.afterSave?.(clone(state));
  }
}

function input(
  workspaceId: string,
  physical: number,
  opType: string,
  payload: Record<string, unknown>,
): Envelope {
  return newEnvelope({
    workspaceId,
    actorId: ids.actor,
    deviceId: workspaceId === ids.sourceWorkspace ? "source-device" : "shared-device",
    client: "cli",
    hlc: { physical, logical: 0 },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

function makeConfig(): SharedSpaceMirrorConfig {
  let allocated = 1000;
  const placeholders = new Map<string, string>();
  let placeholder = 2000;
  return {
    sourceWorkspaceId: ids.sourceWorkspace,
    sharedWorkspaceId: ids.sharedWorkspace,
    rootNodeId: ids.root,
    sharedNodeIds: [ids.root, ids.child],
    sourceNodeIds: [ids.root, ids.child, ids.privateParent, ids.outside],
    supportIds: {
      classIds: [ids.class, ids.tag],
      propertySchemaIds: [ids.schema],
      collectionIds: [ids.collection],
    },
    assetIds: { [ids.sourceAsset]: ids.sharedAsset },
    assetMetadata: {
      [ids.sourceAsset]: { hash: "a".repeat(64), size: 12 },
      [ids.sharedAsset]: { hash: "b".repeat(64), size: 34 },
    },
    allocateEnvelopeId: () => uuid(++allocated),
    placeholderId: (kind, sourceId) => {
      const key = `${kind}:${sourceId}`;
      const existing = placeholders.get(key);
      if (existing !== undefined) return existing;
      const created = uuid(++placeholder);
      placeholders.set(key, created);
      return created;
    },
  };
}

function projection(): SharedSpaceMirrorBootstrapProjection {
  return {
    support: {
      propertySchemas: [
        {
          propertySchemaId: ids.schema,
          name: "Authored text",
          type: "text",
          multi: false,
          defaultValue: "derived default must not be materialized",
        },
      ],
      classes: [
        {
          create: {
            classId: ids.class,
            contentAst: [{ type: "text", text: "Shared class" }],
          },
          bindings: [{ propertySchemaId: ids.schema, active: true, pinned: true }],
        },
        {
          create: {
            classId: ids.tag,
            contentAst: [{ type: "text", text: "Shared tag" }],
          },
        },
      ],
      collections: [
        {
          create: {
            objectId: ids.collection,
            parentId: null,
            classIds: [ids.class],
            tagIds: [],
            contentAst: [{ type: "text", text: "Shared collection" }],
          },
          memberIds: [ids.child],
        },
      ],
    },
    nodes: [
      {
        create: {
          objectId: ids.root,
          parentId: ids.privateParent,
          afterId: ids.privateParent,
          classIds: [],
          tagIds: [],
          contentAst: [{ type: "text", text: "Detached shared root" }],
        },
      },
      {
        create: {
          objectId: ids.child,
          parentId: ids.root,
          classIds: [ids.class],
          tagIds: [ids.tag],
          contentAst: [{ type: "text", text: "Shared child" }],
        },
        operations: [
          {
            opType: "object.update",
            payload: {
              description: "authored object state",
              coverAssetId: ids.sourceAsset,
            },
          },
          {
            opType: "property.assign",
            payload: { propertySchemaId: ids.schema },
          },
          {
            opType: "property.set",
            payload: { propertySchemaId: ids.schema, value: "authored value", idx: 0 },
          },
          {
            opType: "asset.attach",
            payload: {
              assetId: ids.sourceAsset,
              hash: "a".repeat(64),
              mimeType: "image/png",
              size: 12,
              originalName: "copied.png",
            },
          },
        ],
      },
    ],
  };
}

function bootstrapEnvelope(input: {
  sequence: number;
  opType: string;
  payload: Record<string, unknown>;
  affectedNodeIds: string[];
}): Envelope {
  return newEnvelope({
    workspaceId: ids.sourceWorkspace,
    actorId: ids.actor,
    deviceId: "bootstrap-device",
    client: "cli",
    hlc: { physical: 100 + input.sequence, logical: 0 },
    affectedNodeIds: input.affectedNodeIds,
    opType: input.opType,
    payload: input.payload,
    timestamp: new Date(100 + input.sequence).toISOString(),
  });
}

async function harness(
  overrides: Partial<SharedSpaceMirrorRunnerOptions> = {},
): Promise<{
  runner: SharedSpaceMirrorRunner;
  source: IndependentSession;
  shared: IndependentSession;
  store: MemoryDurableStore;
  config: SharedSpaceMirrorConfig;
  errors: Error[];
}> {
  const source = new IndependentSession(SOURCE_KEY);
  const shared = new IndependentSession(SHARED_KEY);
  const store = new MemoryDurableStore();
  const config = makeConfig();
  const errors: Error[] = [];
  const runner = await SharedSpaceMirrorRunner.open({
    sourceSession: source,
    sharedSession: shared,
    config,
    store,
    onError: (error) => errors.push(error),
    ...overrides,
  });
  return { runner, source, shared, store, config, errors };
}

async function reopen(
  current: Awaited<ReturnType<typeof harness>>,
  overrides: Partial<SharedSpaceMirrorRunnerOptions> = {},
): Promise<SharedSpaceMirrorRunner> {
  return SharedSpaceMirrorRunner.open({
    sourceSession: current.source,
    sharedSession: current.shared,
    config: current.config,
    store: current.store,
    onError: (error) => current.errors.push(error),
    ...overrides,
  });
}

describe("shared-space bootstrap", () => {
  it("plans authored support and subtree state in valid order with detached root and copied assets", () => {
    const config = makeConfig();
    const plan = planSharedSpaceBootstrap(projection(), config, bootstrapEnvelope);
    const envelopes = plan.operations.map((operation) => operation.envelope);
    const root = envelopes.find(
      (envelope) =>
        envelope.opType === "object.create" &&
        (envelope.payload as { objectId?: string }).objectId === ids.root,
    );
    expect(root?.workspaceId).toBe(ids.sharedWorkspace);
    expect(root?.payload).not.toHaveProperty("parentId");
    expect(root?.payload).not.toHaveProperty("afterId");
    expect(envelopes.map((envelope) => envelope.opType)).toEqual([
      "propertySchema.create",
      "class.create",
      "class.create",
      "class.property.set",
      "object.create",
      "object.create",
      "object.create",
      "object.update",
      "property.assign",
      "property.set",
      "asset.attach",
      "collection.member.add",
    ]);
    const childCreate = envelopes.find(
      (envelope) =>
        envelope.opType === "object.create" &&
        (envelope.payload as { objectId?: string }).objectId === ids.child,
    );
    expect(childCreate?.payload).toMatchObject({ classIds: [ids.class], tagIds: [ids.tag] });
    expect(envelopes.filter((envelope) => envelope.opType === "property.set")).toHaveLength(1);
    const assetAttach = envelopes.find((envelope) => envelope.opType === "asset.attach");
    expect(assetAttach?.payload).toEqual({
      objectId: ids.child,
      assetId: ids.sharedAsset,
      hash: "b".repeat(64),
      mimeType: "image/png",
      size: 34,
      originalName: "copied.png",
    });
    const serialized = JSON.stringify(envelopes);
    expect(serialized).not.toContain(ids.sourceAsset);
    expect(serialized).not.toContain(ids.privateParent);
    expect(serialized).toContain(ids.sharedAsset);
    expect(envelopes.at(-1)?.opType).toBe("collection.member.add");

    for (const operation of plan.operations) {
      expect(plan.state.operations[operation.inputId]?.envelope.id).toBe(operation.envelope.id);
    }
  });

  it("submits plaintext only through independently keyed sessions and persists bootstrap before submission", async () => {
    const h = await harness();
    await h.runner.bootstrap(projection(), bootstrapEnvelope);

    const firstConversion = h.store.saves.findIndex((state) => Object.keys(state.mirror.operations).length > 0);
    const firstOutgoing = h.store.saves.findIndex((state) => state.outgoing.length > 0);
    expect(firstConversion).toBe(firstOutgoing);
    expect(h.shared.relay.envelopeCount).toBe(12);
    expect(h.shared.relay.envelopes().every((envelope) => "$e" in envelope.payload)).toBe(true);
    await expect(h.source.crypto.decryptEnvelope(h.shared.relay.envelopes()[0]!)).rejects.toThrow();
    expect((await h.shared.plaintext()).at(-1)?.opType).toBe("collection.member.add");

    const count = h.shared.relay.envelopeCount;
    await h.runner.bootstrap(projection(), bootstrapEnvelope);
    expect(h.shared.relay.envelopeCount).toBe(count);
  });
});

describe("shared-space live mirroring", () => {
  it("flows local and remote edits in both directions without reflection or duplicate retries", async () => {
    const h = await harness();
    await h.runner.bootstrap(projection(), bootstrapEnvelope);
    const bootstrappedCount = h.source.relay.envelopeCount + h.shared.relay.envelopeCount;

    const sourceEdit = input(ids.sourceWorkspace, 1000, "object.update", {
      objectId: ids.child,
      description: "source edit",
    });
    await h.source.author(sourceEdit);
    await h.runner.enqueueSource(sourceEdit);
    await h.runner.enqueueSource(sourceEdit);
    await h.runner.flush();
    const sharedEdit = (await h.shared.plaintext()).find(
      (envelope) =>
        envelope.opType === "object.update" &&
        (envelope.payload as { description?: string }).description === "source edit",
    );
    expect(sharedEdit).toBeDefined();
    expect(sharedEdit?.id).not.toBe(sourceEdit.id);

    const remoteEdit = input(ids.sharedWorkspace, 2000, "object.update", {
      objectId: ids.child,
      description: "shared edit",
    });
    await h.shared.author(remoteEdit);
    await h.runner.flush();
    expect(
      (await h.source.plaintext()).some(
        (envelope) =>
          envelope.opType === "object.update" &&
          (envelope.payload as { description?: string }).description === "shared edit",
      ),
    ).toBe(true);

    const convergedCount = h.source.relay.envelopeCount + h.shared.relay.envelopeCount;
    await h.runner.flush();
    await h.runner.enqueueSource(sourceEdit);
    await h.runner.enqueueShared(sharedEdit!);
    await h.runner.flush();
    expect(h.source.relay.envelopeCount + h.shared.relay.envelopeCount).toBe(convergedCount);
    expect(convergedCount).toBe(bootstrappedCount + 4);
  });

  it("keeps queued work for reconnect and disables only reverse conversion in read mode", async () => {
    const h = await harness();
    const sourceEdit = input(ids.sourceWorkspace, 1000, "object.update", {
      objectId: ids.child,
      description: "offline edit",
    });
    await h.runner.enqueueSource(sourceEdit);
    h.shared.online = false;
    await expect(h.runner.flush()).rejects.toThrow("transport offline");
    expect(h.shared.relay.envelopeCount).toBe(0);
    expect(h.runner.getState().outgoing).toHaveLength(1);

    h.shared.online = true;
    await h.runner.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);

    const read = await harness({ mode: "read" });
    const sharedEdit = input(ids.sharedWorkspace, 2000, "object.update", {
      objectId: ids.child,
      description: "must stay in shared",
    });
    await read.shared.author(sharedEdit);
    await read.runner.flush();
    expect(read.source.relay.envelopeCount).toBe(0);

    const readSourceEdit = input(ids.sourceWorkspace, 3000, "object.update", {
      objectId: ids.child,
      description: "read mode still publishes source edits",
    });
    await read.runner.enqueueSource(readSourceEdit);
    await read.runner.flush();
    expect(read.shared.relay.envelopeCount).toBe(2);
  });

  it("restores reader mode from durable state and fails closed when it is unknown", async () => {
    const h = await harness({ mode: "read" });
    expect(h.runner.getState().mode).toBe("read");

    const resumed = await reopen(h);
    await h.shared.author(input(ids.sharedWorkspace, 2000, "object.update", {
      objectId: ids.child,
      description: "persisted reader mode",
    }));
    await resumed.flush();
    expect(h.source.relay.envelopeCount).toBe(0);

    const legacyState = { ...h.store.state! };
    delete legacyState.mode;
    h.store.state = legacyState;
    const unknownMode = await reopen(h);
    await h.shared.author(input(ids.sharedWorkspace, 3000, "object.update", {
      objectId: ids.child,
      description: "unknown mode stays read-only",
    }));
    await unknownMode.flush();
    expect(h.source.relay.envelopeCount).toBe(0);
  });

  it("checkpoints resolver progress without reentering the active flush queue", async () => {
    let runner: SharedSpaceMirrorRunner | null = null;
    const h = await harness({
      resolveScope: async (input) => {
        await runner!.checkpointScope(input.scope);
        return input.scope;
      },
    });
    runner = h.runner;
    await h.runner.enqueueSource(input(ids.sourceWorkspace, 1000, "object.update", {
      objectId: ids.child,
      description: "resolver checkpoint",
    }));
    await h.runner.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);
  });

  it("resumes a crash before conversion persist without submitting", async () => {
    const h = await harness();
    const edit = input(ids.sourceWorkspace, 1000, "object.update", {
      objectId: ids.child,
      description: "crash before conversion persist",
    });
    await h.runner.enqueueSource(edit);
    h.store.beforeSave = (state) => {
      if (state.outgoing.length > 0) throw new Error("crash before conversion persist");
    };
    await expect(h.runner.flush()).rejects.toThrow("crash before conversion persist");
    expect(h.shared.relay.envelopeCount).toBe(0);

    h.store.beforeSave = null;
    const resumed = await reopen(h);
    await resumed.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);
    await resumed.enqueueSource(edit);
    await resumed.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);
  });

  it("resumes a crash after conversion persist but before submit with the same envelope", async () => {
    const h = await harness();
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 1000, "object.update", {
        objectId: ids.child,
        description: "crash before submit",
      }),
    );
    h.shared.beforeSubmit = () => {
      throw new Error("crash before submit");
    };
    await expect(h.runner.flush()).rejects.toThrow("crash before submit");
    const pending = h.runner.getState().outgoing;
    expect(pending).toHaveLength(1);
    expect(h.shared.relay.envelopeCount).toBe(0);

    h.shared.beforeSubmit = null;
    const resumed = await reopen(h);
    await resumed.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);
    expect((await h.shared.plaintext())[0]!.id).toBe(pending[0]!.envelope.id);
  });

  it("retries idempotently after submit succeeded but the runner crashed before acknowledgement", async () => {
    const h = await harness();
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 1000, "object.update", {
        objectId: ids.child,
        description: "crash after submit",
      }),
    );
    h.shared.afterSubmit = () => {
      throw new Error("crash after submit");
    };
    await expect(h.runner.flush()).rejects.toThrow("crash after submit");
    expect(h.shared.relay.envelopeCount).toBe(1);
    expect(h.runner.getState().outgoing).toHaveLength(1);

    h.shared.afterSubmit = null;
    const resumed = await reopen(h);
    await resumed.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);
    expect(h.shared.submitted).toHaveLength(2);
    expect(h.shared.submitted[0]!.id).toBe(h.shared.submitted[1]!.id);
  });

  it("does not resubmit after acknowledgement persisted but its caller observed a crash", async () => {
    const h = await harness();
    const edit = input(ids.sourceWorkspace, 1000, "object.update", {
      objectId: ids.child,
      description: "crash after acknowledgement",
    });
    await h.runner.enqueueSource(edit);
    h.store.afterSave = (state) => {
      if (state.outgoing.length === 0 && Object.keys(state.mirror.operations).length > 0) {
        throw new Error("crash after acknowledgement");
      }
    };
    await expect(h.runner.flush()).rejects.toThrow("crash after acknowledgement");
    expect(h.shared.relay.envelopeCount).toBe(1);
    expect(h.store.state?.outgoing).toEqual([]);

    h.store.afterSave = null;
    const resumed = await reopen(h);
    await resumed.enqueueSource(edit);
    await resumed.flush();
    expect(h.shared.relay.envelopeCount).toBe(1);
    expect(h.shared.submitted).toHaveLength(1);
  });

  it("admits new descendants, refreshes scope for moves in, and rejects moves out without blocking later edits", async () => {
    let h = await harness({
      resolveScope: ({ envelope, scope }) => {
        const payload = envelope.payload as { objectId?: string };
        if (envelope.opType === "object.move" && payload.objectId === ids.outside) {
          return { ...scope, sharedNodeIds: [...scope.sharedNodeIds, ids.outside] };
        }
        return scope;
      },
    });
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 1000, "object.create", {
        objectId: ids.descendant,
        parentId: ids.root,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "new descendant" }],
      }),
    );
    await h.runner.flush();
    expect(h.runner.getState().mirror.createdNodeIds).toContain(ids.descendant);

    await h.shared.author(
      input(ids.sharedWorkspace, 2000, "object.create", {
        objectId: ids.grandchild,
        parentId: ids.descendant,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "shared grandchild" }],
      }),
    );
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 3000, "object.move", {
        objectId: ids.outside,
        parentId: ids.root,
      }),
    );
    await h.runner.flush();
    expect(h.runner.getState().scope.sharedNodeIds).toContain(ids.outside);
    expect(
      (await h.source.plaintext()).some(
        (envelope) =>
          envelope.opType === "object.create" &&
          (envelope.payload as { objectId?: string }).objectId === ids.grandchild,
      ),
    ).toBe(true);

    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 4000, "object.move", {
        objectId: ids.child,
        parentId: ids.privateParent,
      }),
    );
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 5000, "object.update", {
        objectId: ids.child,
        description: "valid after rejected move",
      }),
    );
    await h.runner.flush();
    expect(h.runner.getRejectedInputs().map((item) => item.code)).toContain("ROOT_ESCAPE");
    expect(
      (await h.shared.plaintext()).some(
        (envelope) =>
          (envelope.payload as { description?: string }).description === "valid after rejected move",
      ),
    ).toBe(true);

    h = await harness();
    await h.shared.author(
      input(ids.sharedWorkspace, 1000, "object.update", {
        objectId: ids.outside,
        description: "invalid scope",
      }),
    );
    await h.shared.author(
      input(ids.sharedWorkspace, 2000, "object.update", {
        objectId: ids.child,
        description: "valid after invalid scope",
      }),
    );
    await h.runner.flush();
    expect(h.runner.getRejectedInputs().map((item) => item.code)).toContain("OUT_OF_SCOPE");
    expect(
      (await h.source.plaintext()).some(
        (envelope) =>
          (envelope.payload as { description?: string }).description === "valid after invalid scope",
      ),
    ).toBe(true);
  });

  it("keeps deletes and restores source-authoritative while rejecting unsupported reverse lifecycle edits", async () => {
    const h = await harness();
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 1000, "object.delete", { objectId: ids.child, permanent: false }),
    );
    await h.runner.flush();
    expect((await h.shared.plaintext()).some((envelope) => envelope.opType === "object.delete")).toBe(true);

    await h.shared.author(
      input(ids.sharedWorkspace, 2000, "object.delete", { objectId: ids.child, permanent: false }),
    );
    await h.shared.author(
      input(ids.sharedWorkspace, 3000, "object.restore", { objectId: ids.child }),
    );
    await h.runner.enqueueSource(
      input(ids.sourceWorkspace, 4000, "object.restore", { objectId: ids.child }),
    );
    await h.runner.flush();
    expect(h.runner.getRejectedInputs().map((item) => item.code)).toEqual([
      "SOURCE_AUTHORITATIVE_DELETE",
      "SOURCE_AUTHORITATIVE_DELETE",
    ]);
    expect((await h.shared.plaintext()).some((envelope) => envelope.opType === "object.restore")).toBe(true);
    expect((await h.source.plaintext()).filter((envelope) => envelope.opType === "object.delete")).toHaveLength(0);
  });
});
