import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  createSharedSpaceMirrorState,
  planSharedSpaceMirror,
  SharedSpaceMirrorError,
  type SharedSpaceMirrorConfig,
  type SharedSpaceMirrorDirection,
} from "@notees/domain";
import { b64uDecode, b64uEncode, generateWorkspaceKey, newEnvelope, wrapWorkspaceKey, type Envelope } from "@notees/protocol";
import {
  SharedSpaceMirrorRunner,
  type SharedSpaceMirrorDurableStore,
  type SharedSpaceMirrorMode,
  type SharedSpaceMirrorPersistedState,
  type SharedSpaceMirrorRejectedInput,
  type SharedSpaceMirrorScope,
  type SharedSpaceMirrorScopeResolverInput,
  type SharedSpaceMirrorSession,
} from "@notees/sync";

import { uploadAssetBytes } from "./assets-lib.js";
import { ApiClient } from "./client.js";
import { CliError, EXIT } from "./exit-codes.js";
import {
  openLocalWorkspace,
  resolveAccountMasterKey,
  type LocalWorkspace,
} from "./local-workspace.js";
import { accountSessionClient } from "./recipient-custody.js";
import { SharedSpaceIdCodec } from "./shared-space-id-codec.js";
import {
  applyCopiedAssetMetadata,
  buildSharedSpaceProjection,
  type CopiedAssetInfo,
  type SharedSpaceProjectionResult,
} from "./shared-space-projection.js";
import { deriveUuid, uuidv7 } from "./uuid.js";

export interface SharedSpaceRecord {
  id: string;
  sourceWorkspaceId: string;
  rootNodeId: string;
  sharedWorkspaceId: string;
  ownerUserId: string;
  createdAt: number;
  revokedAt: number | null;
}

type CliMirrorScope = SharedSpaceMirrorScope & {
  assetMetadata?: Readonly<Record<string, Pick<CopiedAssetInfo, "hash" | "size">>>;
};

interface MirrorFileConfig {
  id: string;
  sourceWorkspaceId: string;
  sharedWorkspaceId: string;
  rootNodeId: string;
  mode: SharedSpaceMirrorMode;
}

interface MirrorFile {
  version: 1;
  config: MirrorFileConfig;
  leaderId: string;
  runner: SharedSpaceMirrorPersistedState;
  projection?: SharedSpaceProjectionResult;
}

interface RuntimeOptions {
  client: ApiClient;
  statePath: string;
  stateKey: string;
  storeDir: string;
  record: SharedSpaceRecord;
  mode: SharedSpaceMirrorMode;
  projection?: SharedSpaceProjectionResult;
  projectionCursor?: number;
  onError?: (error: Error) => void;
}

export interface SharedSpaceCreateResult {
  sharedSpaceId: string;
  sourceWorkspaceId: string;
  sharedWorkspaceId: string;
  rootNodeId: string;
  mode: SharedSpaceMirrorMode;
  copiedAssets: Record<string, string>;
  rejected: SharedSpaceMirrorRejectedInput[];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function initialRunnerState(
  scope: SharedSpaceMirrorScope,
  source: number,
  shared: number,
): SharedSpaceMirrorPersistedState {
  return {
    version: 1,
    mirror: createSharedSpaceMirrorState(),
    scope: clone(scope),
    cursors: { source, shared },
    incoming: [],
    outgoing: [],
    rejected: {},
    nextSequence: 0,
    bootstrapped: false,
  };
}

class AtomicMirrorStore implements SharedSpaceMirrorDurableStore {
  private file: MirrorFile;
  private readonly activeLeaderId = uuidv7();

  constructor(
    readonly path: string,
    config: MirrorFileConfig,
    scope: SharedSpaceMirrorScope,
    cursors: { source: number; shared: number },
    projection?: SharedSpaceProjectionResult,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as MirrorFile;
      if (parsed.version !== 1 || parsed.leaderId === undefined || parsed.runner?.version !== 1) {
        throw new CliError(EXIT.domain, `unsupported shared-space mirror state in ${path}`);
      }
      if (
        parsed.config.id !== config.id ||
        parsed.config.sourceWorkspaceId !== config.sourceWorkspaceId ||
        parsed.config.sharedWorkspaceId !== config.sharedWorkspaceId ||
        parsed.config.rootNodeId !== config.rootNodeId
      ) {
        throw new CliError(EXIT.conflict, `shared-space mirror state ${path} belongs to a different mirror`);
      }
      this.file = {
        ...parsed,
        leaderId: this.activeLeaderId,
        ...(!parsed.runner.bootstrapped && projection !== undefined ? { projection } : {}),
      };
      this.persist();
    } else {
      this.file = {
        version: 1,
        config,
        leaderId: this.activeLeaderId,
        runner: initialRunnerState(scope, cursors.source, cursors.shared),
        ...(projection !== undefined ? { projection } : {}),
      };
      this.persist();
    }
  }

  get leaderId(): string {
    return this.activeLeaderId;
  }

  get mode(): SharedSpaceMirrorMode {
    return this.file.config.mode;
  }

  get projection(): SharedSpaceProjectionResult | undefined {
    return this.file.runner.bootstrapped ? undefined : this.file.projection;
  }

  load(): SharedSpaceMirrorPersistedState {
    return clone(this.file.runner);
  }

  save(state: SharedSpaceMirrorPersistedState): void {
    this.file = { ...this.file, runner: clone(state) };
    this.persist();
  }

  checkpointScope(scope: SharedSpaceMirrorScope): void {
    this.file = { ...this.file, runner: { ...this.file.runner, scope: clone(scope) } };
    this.persist();
  }

  private persist(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

class LocalMirrorSession implements SharedSpaceMirrorSession {
  private runner: SharedSpaceMirrorRunner | null = null;
  private unsubscribeEnqueued: (() => void) | null = null;
  private stopRealtime: (() => void) | null = null;

  constructor(
    readonly local: LocalWorkspace,
    private readonly direction: SharedSpaceMirrorDirection,
    private readonly onError: (error: Error) => void,
    private readonly codec: SharedSpaceIdCodec,
  ) {}

  async catchUp(after: Parameters<LocalWorkspace["mirrorCatchUp"]>[0]) {
    const page = await this.local.mirrorCatchUp(after);
    return { ...page, envelopes: page.envelopes.map((envelope) => this.codec.encodeEnvelope(envelope)) };
  }

  submit(envelope: Envelope): Promise<void> {
    return this.local.mirrorSubmit(this.codec.decodeEnvelope(envelope));
  }

  flush(): Promise<void> {
    return this.local.mirrorFlush();
  }

  subscribe(onChange: () => void): () => void {
    return this.local.subscribeMirrorChanges(onChange);
  }

  attach(runner: SharedSpaceMirrorRunner): void {
    if (this.runner !== null) return;
    this.runner = runner;
    this.unsubscribeEnqueued = this.local.subscribeMirrorEnvelopes((envelope) => {
      void runner.enqueue(this.direction, this.codec.encodeEnvelope(envelope)).catch((error: unknown) => {
        this.onError(error instanceof Error ? error : new Error(String(error)));
      });
    });
    this.stopRealtime = this.local.startMirrorRealtime();
  }

  close(): void {
    this.unsubscribeEnqueued?.();
    this.unsubscribeEnqueued = null;
    this.stopRealtime?.();
    this.stopRealtime = null;
    this.runner = null;
  }
}

function workspaceClient(client: ApiClient, workspaceId: string, statePath: string, stateKey: string): ApiClient {
  return new ApiClient({ server: client.server, apiKey: client.apiKey, workspace: workspaceId, statePath, stateKey });
}

function configFor(
  record: SharedSpaceRecord,
  local: LocalWorkspace,
  scope: CliMirrorScope,
  codec: SharedSpaceIdCodec,
): SharedSpaceMirrorConfig {
  return ({
    sourceWorkspaceId: record.sourceWorkspaceId,
    sharedWorkspaceId: record.sharedWorkspaceId,
    rootNodeId: codec.encode(record.rootNodeId),
    sharedNodeIds: scope.sharedNodeIds,
    sourceNodeIds: () =>
      (local.store.database.prepare("SELECT id FROM node ORDER BY id").all() as Array<{ id: string }>).map(
        (row) => codec.encode(row.id),
      ),
    supportIds: scope.supportIds,
    ...(scope.assetIds !== undefined ? { assetIds: scope.assetIds } : {}),
    ...(scope.assetMetadata !== undefined ? { assetMetadata: scope.assetMetadata } : {}),
    ...(scope.propertyValueTypes !== undefined ? { propertyValueTypes: scope.propertyValueTypes } : {}),
    allocateEnvelopeId: () => uuidv7(),
    placeholderId: (kind, sourceId) => deriveUuid(`notees:shared-space:${record.id}:${kind}:${sourceId}`),
  } as SharedSpaceMirrorConfig);
}

function collectEnvelopeAssetIds(input: SharedSpaceMirrorScopeResolverInput): Set<string> {
  const ids = new Set<string>();
  const visit = (value: unknown, assetNodeIds = false): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, assetNodeIds);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, entry] of Object.entries(value)) {
      if ((key === "assetId" || key === "coverAssetId" || key === "bannerAssetId") && typeof entry === "string") {
        ids.add(entry);
      } else if (assetNodeIds && key === "nodeId" && typeof entry === "string") {
        ids.add(entry);
      } else {
        visit(entry, assetNodeIds);
      }
    }
  };
  const payload = input.envelope.payload as Record<string, unknown>;
  visit(payload);
  const schemaId = payload.propertySchemaId;
  if (typeof schemaId === "string" && input.scope.propertyValueTypes?.[schemaId] === "asset") {
    visit(payload.value, true);
    const schema = payload.type;
    if (schema === "asset") visit(payload.defaultValue, true);
  }
  return ids;
}

export class SharedSpaceMirrorController {
  private readonly codec = new SharedSpaceIdCodec();
  private readonly adapters: [LocalMirrorSession, LocalMirrorSession];
  private leaderActive = false;
  private closed = false;
  private tick: ReturnType<typeof setInterval> | null = null;
  private renewal = 0;

  private constructor(
    private readonly options: RuntimeOptions,
    private readonly store: AtomicMirrorStore,
    private readonly runner: SharedSpaceMirrorRunner,
    sourceAdapter: LocalMirrorSession,
    sharedAdapter: LocalMirrorSession,
  ) {
    this.adapters = [sourceAdapter, sharedAdapter];
  }

  static async open(options: RuntimeOptions): Promise<SharedSpaceMirrorController> {
    const source = await openLocalWorkspace({
      server: options.client.server,
      apiKey: options.client.apiKey,
      workspaceId: options.record.sourceWorkspaceId,
      storeDir: options.storeDir,
      statePath: options.statePath,
      stateKey: options.stateKey,
      seedEmpty: false,
    });
    let shared: LocalWorkspace | undefined;
    try {
      shared = await openLocalWorkspace({
        server: options.client.server,
        apiKey: options.client.apiKey,
        workspaceId: options.record.sharedWorkspaceId,
        storeDir: options.storeDir,
        statePath: options.statePath,
        stateKey: options.stateKey,
        seedEmpty: false,
      });
      const [sourceStats, sharedStats] = await Promise.all([source.serverStats(), shared.serverStats()]);
      const codec = new SharedSpaceIdCodec();
      const initialScope = codec.encodeScope(options.projection === undefined
        ? {
            sharedNodeIds: [options.record.rootNodeId],
            supportIds: { classIds: [], propertySchemaIds: [], collectionIds: [] },
          }
        : {
            sharedNodeIds: options.projection.sharedNodeIds,
            supportIds: options.projection.supportIds,
            propertyValueTypes: options.projection.propertyValueTypes,
            assetIds: {},
          });
      const store = new AtomicMirrorStore(
        join(dirname(options.statePath), "shared-spaces", `${options.record.id}.json`),
        {
          id: options.record.id,
          sourceWorkspaceId: options.record.sourceWorkspaceId,
          sharedWorkspaceId: options.record.sharedWorkspaceId,
          rootNodeId: options.record.rootNodeId,
          mode: options.mode,
        },
        initialScope,
        { source: options.projectionCursor ?? sourceStats.latestSeq, shared: sharedStats.latestSeq },
        options.projection,
      );
      const effectiveProjection = options.projection ?? store.projection;
      const effectiveOptions = effectiveProjection === undefined
        ? options
        : { ...options, projection: effectiveProjection };
      const onError = (error: Error): void => options.onError?.(error);
      const sourceAdapter = new LocalMirrorSession(source, "source-to-shared", onError, codec);
      const sharedAdapter = new LocalMirrorSession(shared, "shared-to-source", onError, codec);
      const runner = await SharedSpaceMirrorRunner.open({
        sourceSession: sourceAdapter,
        sharedSession: sharedAdapter,
        config: configFor(options.record, source, store.load().scope as CliMirrorScope, codec),
        store,
        mode: store.mode,
        resolveScope: (input) => this.resolveScope(input, options, source, shared!, store),
        onError,
      });
      return new SharedSpaceMirrorController(effectiveOptions, store, runner, sourceAdapter, sharedAdapter);
    } catch (error) {
      source.close();
      shared?.close();
      throw error;
    }
  }

  private static async resolveScope(
    input: SharedSpaceMirrorScopeResolverInput,
    options: RuntimeOptions,
    source: LocalWorkspace,
    shared: LocalWorkspace,
    store: AtomicMirrorStore,
  ): Promise<SharedSpaceMirrorScope> {
    const scope = clone(input.scope) as CliMirrorScope;
    const payload = input.envelope.payload as Record<string, unknown>;
    const sharedNodeIds = new Set(scope.sharedNodeIds);
    if (input.envelope.opType === "object.create" && typeof payload.parentId === "string" && sharedNodeIds.has(payload.parentId)) {
      if (typeof payload.objectId === "string") sharedNodeIds.add(payload.objectId);
    }
    scope.sharedNodeIds = [...sharedNodeIds];
    const referencedAssetIds = collectEnvelopeAssetIds(input);
    const plannedScope = clone(scope) as CliMirrorScope;
    const plannedAssetIds = { ...(plannedScope.assetIds ?? {}) };
    const plannedMetadata = { ...(plannedScope.assetMetadata ?? {}) };
    for (const assetId of referencedAssetIds) {
      if (input.direction === "source-to-shared" && plannedAssetIds[assetId] === undefined) {
        const destinationId = uuidv7();
        plannedAssetIds[assetId] = destinationId;
        plannedMetadata[destinationId] = { hash: "0".repeat(64), size: 0 };
      }
      if (input.direction === "shared-to-source" && !Object.values(plannedAssetIds).includes(assetId)) {
        const destinationId = uuidv7();
        plannedAssetIds[destinationId] = assetId;
        plannedMetadata[destinationId] = { hash: "0".repeat(64), size: 0 };
      }
    }
    plannedScope.assetIds = plannedAssetIds;
    plannedScope.assetMetadata = plannedMetadata;
    let plan: ReturnType<typeof planSharedSpaceMirror>;
    try {
      plan = planSharedSpaceMirror(
        input.direction,
        input.envelope,
        configFor(options.record, source, plannedScope, new SharedSpaceIdCodec()),
        store.load().mirror,
      );
    } catch (error) {
      if (error instanceof SharedSpaceMirrorError) return input.scope;
      throw error;
    }
    if (plan.kind !== "converted") return input.scope;

    const assetIds = { ...(scope.assetIds ?? {}) };
    const assetMetadata = { ...(scope.assetMetadata ?? {}) };
    for (const assetId of referencedAssetIds) {
      const mapped = input.direction === "source-to-shared"
        ? assetIds[assetId] !== undefined
        : Object.values(assetIds).includes(assetId);
      if (mapped) continue;
      const targetWorkspaceId = input.direction === "source-to-shared"
        ? options.record.sharedWorkspaceId
        : options.record.sourceWorkspaceId;
      const copy = await copyAsset(
        input.direction === "source-to-shared" ? source : shared,
        input.direction === "source-to-shared" ? shared : source,
        workspaceClient(options.client, input.envelope.workspaceId, options.statePath, options.stateKey),
        assetId,
        workspaceClient(options.client, targetWorkspaceId, options.statePath, options.stateKey),
      );
      if (input.direction === "source-to-shared") assetIds[assetId] = copy.assetId;
      else assetIds[copy.assetId] = assetId;
      assetMetadata[copy.assetId] = { hash: copy.hash, size: copy.size };
      scope.assetIds = assetIds;
      scope.assetMetadata = assetMetadata;
    }
    return scope;
  }

  get rejected(): SharedSpaceMirrorRejectedInput[] {
    return this.codec.decode(this.runner.getRejectedInputs());
  }

  get leaderId(): string {
    return this.store.leaderId;
  }

  get state(): SharedSpaceMirrorPersistedState {
    return this.codec.decode(this.runner.getState());
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error("shared-space mirror is closed");
    await this.acquire();
    if (this.options.projection !== undefined && !this.runner.getState().bootstrapped) {
      await this.bootstrapAssets(this.options.projection);
      await this.runner.bootstrap(this.codec.encode(this.options.projection.projection), (input) =>
        newEnvelope({
          workspaceId: this.options.record.sourceWorkspaceId,
          actorId: this.options.record.ownerUserId,
          deviceId: "notees-cli-shared-space",
          client: "cli",
          hlc: { physical: Date.now() + input.sequence, logical: 0 },
          affectedNodeIds: input.affectedNodeIds,
          opType: input.opType,
          payload: input.payload,
          timestamp: new Date().toISOString(),
        }),
      );
    } else {
      await this.runner.flush();
    }
    for (const adapter of this.adapters) adapter.attach(this.runner);
    this.runner.start();
    this.tick = setInterval(() => {
      void this.maintenance();
    }, 1000);
  }

  private async bootstrapAssets(projection: SharedSpaceProjectionResult): Promise<void> {
    const copies: Record<string, CopiedAssetInfo> = {};
    for (const sourceAssetId of projection.assetIds) {
      const current = this.runner.getState().scope;
      const existing = current.assetIds?.[sourceAssetId];
      if (existing !== undefined) {
        copies[sourceAssetId] = await workspaceClient(
          this.options.client,
          this.options.record.sharedWorkspaceId,
          this.options.statePath,
          this.options.stateKey,
        ).getJson<CopiedAssetInfo>(`/api/assets/${encodeURIComponent(existing)}/info`);
        continue;
      }
      const copy = await this.copyAsset("source-to-shared", sourceAssetId);
      copies[sourceAssetId] = copy;
    }
    applyCopiedAssetMetadata(projection.projection, copies);
  }

  private async copyAsset(direction: SharedSpaceMirrorDirection, assetId: string): Promise<CopiedAssetInfo> {
    const [source, target] = direction === "source-to-shared"
      ? [this.adapters[0].local, this.adapters[1].local]
      : [this.adapters[1].local, this.adapters[0].local];
    const sourceClient = workspaceClient(
      this.options.client,
      direction === "source-to-shared" ? this.options.record.sourceWorkspaceId : this.options.record.sharedWorkspaceId,
      this.options.statePath,
      this.options.stateKey,
    );
    const targetClient = workspaceClient(
      this.options.client,
      direction === "source-to-shared" ? this.options.record.sharedWorkspaceId : this.options.record.sourceWorkspaceId,
      this.options.statePath,
      this.options.stateKey,
    );
    const copy = await copyAsset(source, target, sourceClient, assetId, targetClient);
    const scope = this.runner.getState().scope as CliMirrorScope;
    const assetIds = { ...(scope.assetIds ?? {}) };
    if (direction === "source-to-shared") assetIds[assetId] = copy.assetId;
    else assetIds[copy.assetId] = assetId;
    const next: CliMirrorScope = {
      ...scope,
      assetIds,
      assetMetadata: { ...(scope.assetMetadata ?? {}), [copy.assetId]: { hash: copy.hash, size: copy.size } },
    };
    this.store.checkpointScope(next);
    await this.runner.refreshScope(next);
    return copy;
  }

  private async acquire(): Promise<void> {
    await this.options.client.postJson(`/api/shared-spaces/${this.options.record.id}/leader/acquire`, {
      leaderId: this.store.leaderId,
    });
    this.leaderActive = true;
  }

  private async maintenance(): Promise<void> {
    if (this.closed) return;
    this.renewal += 1;
    try {
      if (!this.leaderActive) {
        await this.acquire();
        this.runner.start();
      } else if (this.renewal % 10 === 0) {
        await this.options.client.postJson(`/api/shared-spaces/${this.options.record.id}/leader/renew`, {
          leaderId: this.store.leaderId,
        });
      }
      await this.runner.flush();
    } catch (error) {
      this.leaderActive = false;
      this.runner.stop();
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async flush(): Promise<void> {
    if (!this.leaderActive) await this.acquire();
    await this.runner.flush();
  }

  async close(options: { release?: boolean; flush?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.tick !== null) clearInterval(this.tick);
    this.tick = null;
    this.runner.stop();
    if ((this.leaderActive || options.flush === true) && this.runner.getState().bootstrapped) {
      await this.runner.whenIdle().catch((error: unknown) => {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
    for (const adapter of this.adapters) adapter.close();
    if (options.flush === true && this.leaderActive && this.runner.getState().bootstrapped) {
      await this.runner.flush().catch((error: unknown) => {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
    if (options.release !== false && this.leaderActive) {
      await this.options.client.deleteJson(`/api/shared-spaces/${this.options.record.id}/leader`, {
        leaderId: this.store.leaderId,
      }).catch(() => undefined);
      this.leaderActive = false;
    }
    this.adapters[0].local.close();
    this.adapters[1].local.close();
  }
}

async function copyAsset(
  source: LocalWorkspace,
  target: LocalWorkspace,
  sourceClient: ApiClient,
  assetId: string,
  targetClient: ApiClient,
): Promise<CopiedAssetInfo> {
  const info = await sourceClient.getJson<{
    mimeType: string;
    originalName: string;
  }>(`/api/assets/${encodeURIComponent(assetId)}/info`);
  const response = await sourceClient.getBytes(`/api/assets/${encodeURIComponent(assetId)}`);
  const encrypted = new Uint8Array(await response.arrayBuffer());
  const encodedIv = response.headers.get("x-notees-asset-iv");
  const epochHeader = response.headers.get("x-notees-asset-key-epoch");
  if (encodedIv === null || epochHeader === null || !/^(0|[1-9][0-9]*)$/.test(epochHeader)) {
    throw new CliError(EXIT.domain, `shared-space asset ${assetId} must be sealed with a declared key epoch and IV`);
  }
  const epoch = Number(epochHeader);
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new CliError(EXIT.domain, `shared-space asset ${assetId} has an invalid key epoch`);
  }
  const iv = b64uDecode(encodedIv);
  if (iv.length !== 12 || b64uEncode(iv) !== encodedIv) {
    throw new CliError(EXIT.domain, `shared-space asset ${assetId} has an invalid IV`);
  }
  const bytes = await source.openAsset(encrypted, iv, epoch);
  return uploadAssetBytes(targetClient, target, bytes, info.mimeType, info.originalName);
}

export async function captureSharedSpaceProjection(
  local: LocalWorkspace,
  rootNodeId: string,
): Promise<{ projection: SharedSpaceProjectionResult; cursor: number }> {
  const cursor = (await local.serverStats()).latestSeq;
  return { projection: buildSharedSpaceProjection(local, rootNodeId), cursor };
}

export async function createSharedSpace(options: {
  client: ApiClient;
  statePath: string;
  stateKey: string;
  storeDir: string;
  sourceWorkspaceId: string;
  rootNodeId: string;
  name?: string;
  mode?: SharedSpaceMirrorMode;
  onError?: (error: Error) => void;
}): Promise<SharedSpaceCreateResult> {
  const mode = options.mode ?? "read-write";
  const source = await openLocalWorkspace({
    server: options.client.server,
    apiKey: options.client.apiKey,
    workspaceId: options.sourceWorkspaceId,
    storeDir: options.storeDir,
    statePath: options.statePath,
    stateKey: options.stateKey,
    seedEmpty: false,
  });
  let projection: SharedSpaceProjectionResult;
  let projectionCursor: number;
  try {
    ({ projection, cursor: projectionCursor } = await captureSharedSpaceProjection(source, options.rootNodeId));
  } finally {
    source.close();
  }
  const master = await resolveAccountMasterKey({
    base: options.client.server,
    apiKey: options.client.apiKey,
    fetchImpl: fetch,
    statePath: options.statePath,
    stateKey: options.stateKey,
  });
  const targetKey = await generateWorkspaceKey();
  const sessionClient = accountSessionClient(options.client, options.statePath, options.stateKey);
  const created = await sessionClient.postJson<{ id: string }>("/api/workspaces", {
    ...(options.name !== undefined ? { name: options.name } : {}),
    wrappedKey: await wrapWorkspaceKey(master.key, targetKey),
  });
  let linked: SharedSpaceRecord;
  try {
    const response = await options.client.postJson<{ sharedSpace: SharedSpaceRecord }>("/api/shared-spaces", {
      sourceWorkspaceId: options.sourceWorkspaceId,
      rootNodeId: options.rootNodeId,
      sharedWorkspaceId: created.id,
    });
    linked = response.sharedSpace;
  } catch (error) {
    await sessionClient.deleteJson(`/api/workspaces/${created.id}`).catch(() => undefined);
    throw error;
  }
  const controller = await SharedSpaceMirrorController.open({
    client: options.client,
    statePath: options.statePath,
    stateKey: options.stateKey,
    storeDir: options.storeDir,
    record: linked,
    mode,
    projection,
    projectionCursor,
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  try {
    await controller.start();
    return {
      sharedSpaceId: linked.id,
      sourceWorkspaceId: linked.sourceWorkspaceId,
      sharedWorkspaceId: linked.sharedWorkspaceId,
      rootNodeId: linked.rootNodeId,
      mode,
      copiedAssets: { ...(controller.state.scope.assetIds ?? {}) },
      rejected: controller.rejected,
    };
  } finally {
    await controller.close({ release: true, flush: false });
  }
}

export async function openSharedSpaceById(options: {
  client: ApiClient;
  statePath: string;
  stateKey: string;
  storeDir: string;
  sharedSpaceId: string;
  onError?: (error: Error) => void;
}): Promise<SharedSpaceMirrorController> {
  const body = await options.client.getJson<{ sharedSpace: SharedSpaceRecord }>(
    `/api/shared-spaces/${encodeURIComponent(options.sharedSpaceId)}/state`,
  );
  if (body.sharedSpace.revokedAt !== null) throw new CliError(EXIT.conflict, "the shared space is revoked");
  const statePath = join(dirname(options.statePath), "shared-spaces", `${options.sharedSpaceId}.json`);
  const persisted = JSON.parse(readFileSync(statePath, "utf8")) as MirrorFile;
  let projection: SharedSpaceProjectionResult | undefined;
  let projectionCursor: number | undefined;
  if (!persisted.runner.bootstrapped) {
    const source = await openLocalWorkspace({
      server: options.client.server,
      apiKey: options.client.apiKey,
      workspaceId: body.sharedSpace.sourceWorkspaceId,
      storeDir: options.storeDir,
      statePath: options.statePath,
      stateKey: options.stateKey,
      seedEmpty: false,
    });
    try {
      ({ projection, cursor: projectionCursor } = await captureSharedSpaceProjection(source, body.sharedSpace.rootNodeId));
    } finally {
      source.close();
    }
  }
  return SharedSpaceMirrorController.open({
    ...options,
    record: body.sharedSpace,
    mode: persisted.config.mode,
    ...(projection !== undefined ? { projection } : {}),
    ...(projectionCursor !== undefined ? { projectionCursor } : {}),
  });
}
