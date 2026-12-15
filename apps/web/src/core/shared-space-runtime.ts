import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { uuidv7 } from "uuidv7";
import type { SqlJsStatic } from "sql.js";
import sqlWasmUrl from "sql.js/dist/sql-wasm.wasm?url";

import {
  createSharedSpaceMirrorState,
  planSharedSpaceMirror,
  type SharedSpaceMirrorConfig,
} from "@notees/domain";
import {
  b64uDecode,
  b64uEncode,
  decryptAssetBytes,
  encryptAssetBytes,
  exportWorkspaceKey,
  importWorkspaceKey,
  newEnvelope,
  type Envelope,
} from "@notees/protocol";
import {
  planSharedSpaceBootstrap,
  SharedSpaceMirrorRunner,
  type SharedSpaceMirrorCursor,
  type SharedSpaceMirrorDurableStore,
  type SharedSpaceMirrorMode,
  type SharedSpaceMirrorPersistedState,
  type SharedSpaceMirrorRejectedInput,
  type SharedSpaceMirrorScope,
  type SharedSpaceMirrorScopeResolverInput,
  type SharedSpaceMirrorSession,
} from "@notees/sync";

import type { AnyClient } from "@/ui/app/clients.js";
import { AuthRequestError, createWorkspace, fetchMe } from "./auth-api.js";
import { keyBundleForCreate, readWorkspaceEpochKeyList } from "./crypto-custody.js";
import { getDeviceWorkspaceKeyring } from "./master-key-storage.js";
import { WorkspaceClient, type WorkspaceEpochKeyList } from "./workspace-client/index.js";
import { fetchAssetBlob, fetchAssetInfo, postAssetUpload } from "./workspace-client/asset-transport.js";
import type { AssetUploadResult } from "./workspace-client/types.js";
import type {
  SharedSpaceAuthoredProjection,
  SharedSpaceAssetUploadPlan,
  SharedSpaceCreationRecord,
} from "./workspace-client/client-shared-space.js";
import {
  acquireSharedSpaceLeader,
  createSharedSpace,
  deleteSharedSpace,
  listSharedSpaces,
  releaseSharedSpaceLeader,
  renewSharedSpaceLeader,
  SharedSpaceApiError,
  type SharedSpaceLeaderLease,
  type SharedSpaceRecord,
} from "@/features/sharing/sharedSpaceApi.js";

interface RuntimeOptions {
  serverUrl: string;
  credential: string;
  deviceId: string;
  mode?: SharedSpaceMirrorMode;
  sqlJs?: SqlJsStatic;
}

interface LiveMirror {
  record: SharedSpaceRecord;
  serverUrl: string;
  credential: string;
  runner: SharedSpaceMirrorRunner;
  sourceClient: AnyClient;
  targetClient: WorkspaceClient;
  sourceKeys: WorkspaceEpochKeyList;
  targetKeys: WorkspaceEpochKeyList;
  leaderId: string;
  leader: SharedSpaceLeaderLease | null;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  lastError: string | null;
}

interface MirrorHost {
  source: Set<LiveMirror>;
  shared: Set<LiveMirror>;
}

type MutableMirrorScope = SharedSpaceMirrorScope & {
  assetIds?: Record<string, string>;
  assetMetadata?: Record<string, { hash: string; size: number }>;
};

const mirrorsBySource = new WeakMap<AnyClient, Map<string, LiveMirror>>();
const mirrorHosts = new WeakMap<AnyClient, MirrorHost>();

export interface SharedSpaceMirrorStatus {
  leaderId: string | null;
  expiresAt: number | null;
  leader: boolean;
  lastError: string | null;
  rejected: SharedSpaceMirrorRejectedInput[];
}

function sessionFor(client: AnyClient): SharedSpaceMirrorSession {
  return {
    catchUp: (cursor) => client.sharedSpaceCatchUp(cursor),
    submit: (envelope) => client.submitSharedSpaceEnvelope(envelope),
    flush: () => client.sync(),
    subscribe: (onChange) => client.subscribe(() => onChange()),
  };
}

function placeholderId(kind: string, sourceId: string): string {
  const bytes = sha256(utf8ToBytes(`notees-shared-space:${kind}:${sourceId}`));
  const hex = bytesToHex(bytes.slice(0, 16)).split("");
  hex[12] = "8";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16]!, 16) % 4]!;
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function creationIdFor(sourceWorkspaceId: string, rootNodeId: string): string {
  return `creation:${sourceWorkspaceId}:${rootNodeId}`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function latestCursor(client: AnyClient): Promise<SharedSpaceMirrorCursor> {
  return client.sharedSpaceLatestSeq();
}

function runnerStore(client: AnyClient, sharedSpaceId: string, initial: SharedSpaceMirrorPersistedState | null): SharedSpaceMirrorDurableStore {
  return {
    load: async () => (await client.loadSharedSpaceMirrorState(sharedSpaceId)) ?? initial,
    save: (state) => client.saveSharedSpaceMirrorState(sharedSpaceId, state),
  };
}

function hostFor(client: AnyClient): MirrorHost {
  let host = mirrorHosts.get(client);
  if (host === undefined) {
    host = { source: new Set(), shared: new Set() };
    mirrorHosts.set(client, host);
  }
  void client.setSharedSpaceEnvelopeListener((envelope) => {
    if (envelope.client === "seed") return;
    for (const mirror of host!.source) {
      if (mirror.leader === null || !mirror.runner.getState().bootstrapped) continue;
      void mirror.runner.enqueueSource(envelope).catch((error: unknown) => {
        mirror.lastError = error instanceof Error ? error.message : String(error);
      });
    }
    for (const mirror of host!.shared) {
      if (mirror.leader === null || !mirror.runner.getState().bootstrapped) continue;
      void mirror.runner.enqueueShared(envelope).catch((error: unknown) => {
        mirror.lastError = error instanceof Error ? error.message : String(error);
      });
    }
  });
  return host;
}

function attachMirror(mirror: LiveMirror): void {
  hostFor(mirror.sourceClient).source.add(mirror);
  hostFor(mirror.targetClient).shared.add(mirror);
  let bySource = mirrorsBySource.get(mirror.sourceClient);
  if (bySource === undefined) {
    bySource = new Map();
    mirrorsBySource.set(mirror.sourceClient, bySource);
  }
  bySource.set(mirror.record.id, mirror);
}

function detachMirror(mirror: LiveMirror): void {
  const sourceHost = mirrorHosts.get(mirror.sourceClient);
  sourceHost?.source.delete(mirror);
  const targetHost = mirrorHosts.get(mirror.targetClient);
  targetHost?.shared.delete(mirror);
  mirrorsBySource.get(mirror.sourceClient)?.delete(mirror.record.id);
  if (sourceHost !== undefined && sourceHost.source.size === 0 && sourceHost.shared.size === 0) {
    void mirror.sourceClient.setSharedSpaceEnvelopeListener(null);
    mirrorHosts.delete(mirror.sourceClient);
  }
  if (targetHost !== undefined && targetHost.source.size === 0 && targetHost.shared.size === 0) {
    void mirror.targetClient.setSharedSpaceEnvelopeListener(null);
    mirrorHosts.delete(mirror.targetClient);
  }
}

function scheduleLeaderRenewal(mirror: LiveMirror): void {
  if (mirror.timer !== null) clearTimeout(mirror.timer);
  mirror.timer = setTimeout(() => {
    mirror.timer = null;
    void renewLeader(mirror);
  }, 10_000);
  (mirror.timer as unknown as { unref?: () => void }).unref?.();
}

async function renewLeader(mirror: LiveMirror): Promise<void> {
  if (mirror.stopped) return;
  try {
    const result = await renewSharedSpaceLeader(
      mirror.serverUrl,
      mirror.credential,
      mirror.record.id,
      mirror.leaderId,
    );
    mirror.leader = result.lease;
    mirror.lastError = null;
    mirror.runner.start();
  } catch (error) {
    mirror.lastError = error instanceof Error ? error.message : String(error);
    const transportFailure = !(error instanceof SharedSpaceApiError) || error.status === 429 || error.status >= 500;
    if (transportFailure && mirror.leader !== null && mirror.leader.expiresAt > Date.now()) {
      mirror.runner.start();
      scheduleLeaderRenewal(mirror);
      return;
    }
    mirror.leader = null;
    mirror.runner.stop();
    await acquireLeader(mirror);
    return;
  }
  scheduleLeaderRenewal(mirror);
}

async function acquireLeader(mirror: LiveMirror, startRunner = true): Promise<void> {
  if (mirror.stopped) return;
  try {
    const result = await acquireSharedSpaceLeader(
      mirror.serverUrl,
      mirror.credential,
      mirror.record.id,
      mirror.leaderId,
    );
    mirror.leader = result.lease;
    mirror.lastError = null;
    if (startRunner) mirror.runner.start();
  } catch (error) {
    mirror.leader = null;
    mirror.runner.stop();
    mirror.lastError = error instanceof Error ? error.message : String(error);
  }
  scheduleLeaderRenewal(mirror);
}

async function stopMirror(mirror: LiveMirror): Promise<void> {
  if (mirror.stopped) return;
  mirror.stopped = true;
  if (mirror.timer !== null) clearTimeout(mirror.timer);
  mirror.runner.stop();
  detachMirror(mirror);
  if (mirror.leader !== null) {
    await releaseSharedSpaceLeader(mirror.serverUrl, mirror.credential, mirror.record.id, mirror.leaderId)
      .catch(() => ({ released: false }));
  }
  mirror.targetClient.close();
}

async function secondaryKeys(serverUrl: string, credential: string, workspaceId: string): Promise<WorkspaceEpochKeyList> {
  try {
    const list = await readWorkspaceEpochKeyList(serverUrl, credential, workspaceId);
    if (list !== null) return list;
  } catch (error) {
    if (error instanceof Error && /sealed workspace key|wrong master key|refused/i.test(error.message)) throw error;
  }
  const restored = await getDeviceWorkspaceKeyring(workspaceId);
  const list: WorkspaceEpochKeyList = { currentEpoch: restored.currentEpoch, keys: [] };
  for (const [keyEpoch, key] of restored.keys) {
    list.keys.push({ keyEpoch, key: await exportWorkspaceKey(key) });
  }
  if (list.keys.length === 0) throw new Error("shared target key custody is unavailable");
  return list;
}

async function openTargetClient(
  options: RuntimeOptions,
  workspaceId: string,
  workspaceKeys: WorkspaceEpochKeyList,
): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.createHttp({
    serverUrl: options.serverUrl,
    apiKey: options.credential,
    workspaceId,
    ...(options.sqlJs !== undefined ? { sqlJs: options.sqlJs } : {}),
    ...(options.sqlJs === undefined ? { sqlJsConfig: { locateFile: () => sqlWasmUrl } } : {}),
    workspaceKey: workspaceKeys.keys.find((entry) => entry.keyEpoch === workspaceKeys.currentEpoch)!.key,
    workspaceKeyring: {
      activeEpoch: workspaceKeys.currentEpoch,
      epochs: workspaceKeys.keys.map((entry) => ({ epoch: entry.keyEpoch, key: entry.key })),
    },
    deviceId: options.deviceId,
  });
  try {
    await client.bootstrapWorkspace(workspaceId);
    await client.push();
  } catch {
    // Durable runner queues retain work while the target is offline.
  }
  try {
    await client.startRealtime();
  } catch {
    // Catch-up remains the recovery path.
  }
  return client;
}

interface SealedAssetPlan extends SharedSpaceAssetUploadPlan {
  blob: Uint8Array;
  iv: Uint8Array;
}

async function sealSharedAsset(
  serverUrl: string,
  credential: string,
  sourceWorkspaceId: string,
  sourceKeys: WorkspaceEpochKeyList,
  targetKeys: WorkspaceEpochKeyList,
  assetId: string,
  info: { mimeType: string; originalName: string },
  destinationAssetId = uuidv7(),
): Promise<SealedAssetPlan> {
  const fetched = await fetchAssetBlob(serverUrl, credential, assetId, sourceWorkspaceId);
  if (fetched.iv === null || fetched.keyEpoch === null) {
    throw new Error(`shared-space asset ${assetId} must be sealed with a declared key epoch and IV`);
  }
  const iv = b64uDecode(fetched.iv);
  if (iv.length !== 12 || b64uEncode(iv) !== fetched.iv) {
    throw new Error(`shared-space asset ${assetId} has an invalid IV`);
  }
  const source = sourceKeys.keys.find((entry) => entry.keyEpoch === fetched.keyEpoch);
  if (source === undefined) throw new Error(`shared-space source key epoch ${fetched.keyEpoch} is unavailable`);
  const target = targetKeys.keys.find((entry) => entry.keyEpoch === targetKeys.currentEpoch);
  if (target === undefined) throw new Error(`shared-space target key epoch ${targetKeys.currentEpoch} is unavailable`);
  const sourceKey = await importWorkspaceKey(source.key);
  const targetKey = await importWorkspaceKey(target.key);
  const ciphertext = new Uint8Array(await fetched.blob.arrayBuffer());
  const plaintext = await decryptAssetBytes(sourceKey, iv, ciphertext);
  const sealed = await encryptAssetBytes(targetKey, plaintext);
  return {
    assetId: destinationAssetId,
    hash: bytesToHex(sha256(sealed.blob)),
    mimeType: info.mimeType,
    size: sealed.blob.byteLength,
    originalName: info.originalName,
    uploaded: false,
    blob: sealed.blob,
    iv: sealed.iv,
  };
}

async function uploadSealedAsset(
  serverUrl: string,
  credential: string,
  targetWorkspaceId: string,
  targetEpoch: number,
  plan: SealedAssetPlan,
): Promise<SharedSpaceAssetUploadPlan> {
  const uploaded = await postAssetUpload(
    serverUrl,
    credential,
    targetWorkspaceId,
    new Blob([plan.blob as BlobPart], { type: plan.mimeType }),
    plan.originalName,
    { encrypted: "1", mimeType: plan.mimeType, iv: b64uEncode(plan.iv), keyEpoch: String(targetEpoch) },
  );
  return { ...uploaded, uploaded: true };
}

function configFor(
  record: SharedSpaceRecord,
  scope: SharedSpaceMirrorScope,
  sourceNodeIds: () => readonly string[],
): SharedSpaceMirrorConfig {
  return {
    sourceWorkspaceId: record.sourceWorkspaceId,
    sharedWorkspaceId: record.sharedWorkspaceId,
    rootNodeId: record.rootNodeId,
    sharedNodeIds: scope.sharedNodeIds,
    sourceNodeIds,
    supportIds: scope.supportIds,
    ...(scope.assetIds !== undefined ? { assetIds: scope.assetIds } : {}),
    ...(scope.assetMetadata !== undefined ? { assetMetadata: scope.assetMetadata } : {}),
    ...(scope.propertyValueTypes !== undefined ? { propertyValueTypes: scope.propertyValueTypes } : {}),
    allocateEnvelopeId: () => uuidv7(),
    placeholderId,
  };
}

function validateBootstrap(
  record: SharedSpaceRecord,
  creation: SharedSpaceCreationRecord,
  sourceNodeIds: readonly string[],
): void {
  planSharedSpaceBootstrap(
    creation.projection,
    configFor(record, creation.scope, () => sourceNodeIds),
    (input) => newEnvelope({
      workspaceId: record.sourceWorkspaceId,
      actorId: record.ownerUserId,
      deviceId: "shared-space-bootstrap-validation",
      hlc: { physical: Date.now(), logical: input.sequence },
      affectedNodeIds: input.affectedNodeIds,
      opType: input.opType,
      payload: input.payload,
      timestamp: new Date().toISOString(),
    }),
  );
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
    if (payload.type === "asset") visit(payload.defaultValue, true);
  }
  return ids;
}

async function refreshMirrorKeys(mirror: LiveMirror): Promise<void> {
  try {
    mirror.sourceKeys = await secondaryKeys(mirror.serverUrl, mirror.credential, mirror.record.sourceWorkspaceId);
  } catch (error) {
    if (mirror.sourceKeys.keys.length === 0) throw error;
  }
  try {
    mirror.targetKeys = await secondaryKeys(mirror.serverUrl, mirror.credential, mirror.record.sharedWorkspaceId);
  } catch (error) {
    if (mirror.targetKeys.keys.length === 0) throw error;
  }
}

async function resolveLiveScope(
  mirror: LiveMirror,
  input: SharedSpaceMirrorScopeResolverInput,
): Promise<SharedSpaceMirrorScope> {
  const scope = clone(input.scope) as MutableMirrorScope;
  const planned = clone(scope) as MutableMirrorScope;
  planned.assetIds = { ...(planned.assetIds ?? {}) };
  planned.assetMetadata = { ...(planned.assetMetadata ?? {}) };
  const referenced = collectEnvelopeAssetIds(input);
  for (const assetId of referenced) {
    if (input.direction === "source-to-shared" && planned.assetIds[assetId] === undefined) {
      const destinationId = uuidv7();
      planned.assetIds[assetId] = destinationId;
      planned.assetMetadata[destinationId] = { hash: "0".repeat(64), size: 0 };
    }
    if (input.direction === "shared-to-source" && !Object.values(planned.assetIds).includes(assetId)) {
      const destinationId = uuidv7();
      planned.assetIds[destinationId] = assetId;
      planned.assetMetadata[destinationId] = { hash: "0".repeat(64), size: 0 };
    }
  }
  const sourceNodeIds = await mirror.sourceClient.listNodeIdsFresh();
  let plan: ReturnType<typeof planSharedSpaceMirror>;
  try {
    plan = planSharedSpaceMirror(
      input.direction,
      input.envelope,
      configFor(mirror.record, planned, () => sourceNodeIds),
      mirror.runner.getState().mirror,
    );
  } catch {
    return scope;
  }
  if (plan.kind !== "converted") return scope;

  if (referenced.size > 0) await refreshMirrorKeys(mirror);
  for (const assetId of referenced) {
    const mapped = input.direction === "source-to-shared"
      ? scope.assetIds?.[assetId] !== undefined
      : Object.values(scope.assetIds ?? {}).includes(assetId);
    if (mapped) continue;
    const forward = input.direction === "source-to-shared";
    const sourceKeys = forward ? mirror.sourceKeys : mirror.targetKeys;
    const targetKeys = forward ? mirror.targetKeys : mirror.sourceKeys;
    const targetWorkspaceId = forward ? mirror.record.sharedWorkspaceId : mirror.record.sourceWorkspaceId;
    const info = await fetchAssetInfo(mirror.serverUrl, mirror.credential, assetId, input.envelope.workspaceId);
    const sealed = await sealSharedAsset(
      mirror.serverUrl,
      mirror.credential,
      input.envelope.workspaceId,
      sourceKeys,
      targetKeys,
      assetId,
      info,
    );
    const uploaded = await uploadSealedAsset(
      mirror.serverUrl,
      mirror.credential,
      targetWorkspaceId,
      targetKeys.currentEpoch,
      sealed,
    );
    const assetIds = { ...(scope.assetIds ?? {}) };
    if (forward) assetIds[assetId] = uploaded.assetId;
    else assetIds[uploaded.assetId] = assetId;
    scope.assetIds = assetIds;
    scope.assetMetadata = {
      ...(scope.assetMetadata ?? {}),
      [uploaded.assetId]: { hash: uploaded.hash, size: uploaded.size },
    };
    await mirror.runner.checkpointScope(scope);
  }
  return scope;
}

async function openMirror(
  sourceClient: AnyClient,
  record: SharedSpaceRecord,
  options: RuntimeOptions,
  initialScope?: SharedSpaceMirrorScope,
  targetClient?: WorkspaceClient,
): Promise<LiveMirror> {
  const existing = mirrorsBySource.get(sourceClient)?.get(record.id);
  if (existing !== undefined) return existing;
  const creation = await sourceClient.loadSharedSpaceCreation(creationIdFor(record.sourceWorkspaceId, record.rootNodeId));
  const target = targetClient ?? await openTargetClient(
    options,
    record.sharedWorkspaceId,
    await secondaryKeys(options.serverUrl, options.credential, record.sharedWorkspaceId),
  );
  const sourceNodeIds = await sourceClient.listNodeIdsFresh();
  const persisted = await sourceClient.loadSharedSpaceMirrorState(record.id);
  const scope = persisted?.scope ?? creation?.scope ?? initialScope;
  if (scope === undefined) throw new Error(`shared space ${record.id} has no bootstrap scope on this device`);
  const sourceKeys = await secondaryKeys(options.serverUrl, options.credential, record.sourceWorkspaceId);
  const targetKeys = target === sourceClient
    ? sourceKeys
    : await secondaryKeys(options.serverUrl, options.credential, record.sharedWorkspaceId);
  const initial = persisted === null
    ? {
        version: 1 as const,
        mirror: createSharedSpaceMirrorState(),
        scope,
        cursors: {
          source: creation?.sourceCursor ?? await latestCursor(sourceClient),
          shared: await latestCursor(target),
        },
        incoming: [],
        outgoing: [],
        rejected: {},
        nextSequence: 0,
        bootstrapped: false,
        mode: options.mode ?? creation?.mode ?? ("read" as const),
      }
    : null;
  let mirror!: LiveMirror;
  const sourceSession = sessionFor(sourceClient);
  const sharedSession = sessionFor(target);
  const flushShared = sharedSession.flush;
  sharedSession.flush = async () => {
    await refreshMirrorKeys(mirror);
    await flushShared();
  };
  const runner = await SharedSpaceMirrorRunner.open({
    sourceSession,
    sharedSession,
    config: configFor(record, scope, () => sourceNodeIds),
    store: runnerStore(sourceClient, record.id, initial),
    mode: options.mode ?? persisted?.mode ?? creation?.mode ?? "read",
    resolveScope: (input) => resolveLiveScope(mirror, input),
    onError: (error) => {
      mirror.lastError = error.message;
    },
  });
  mirror = {
    record,
    serverUrl: options.serverUrl,
    credential: options.credential,
    runner,
    sourceClient,
    targetClient: target,
    sourceKeys,
    targetKeys,
    leaderId: `${options.deviceId}:${record.id}:${uuidv7()}`,
    leader: null,
    timer: null,
    stopped: false,
    lastError: null,
  };
  attachMirror(mirror);
  try {
    await acquireLeader(mirror, false);
    if (mirror.leader !== null && !runner.getState().bootstrapped) {
      await completePendingBootstrap(mirror);
    }
    if (mirror.leader !== null) runner.start();
    return mirror;
  } catch (error) {
    await stopMirror(mirror);
    throw error;
  }
}

async function uploadPendingAssets(mirror: LiveMirror, creation: SharedSpaceCreationRecord): Promise<void> {
  for (const [sourceAssetId, info] of Object.entries(creation.projection.assets)) {
    let uploaded = creation.assetUploads[sourceAssetId];
    if (uploaded?.uploaded) {
      const response = await fetch(
        `${mirror.serverUrl.replace(/\/$/, "")}/api/assets/${encodeURIComponent(uploaded.assetId)}/info`,
        { headers: { "X-API-Key": mirror.credential, "X-Workspace-Id": mirror.record.sharedWorkspaceId } },
      );
      if (response.ok) continue;
      uploaded = undefined;
    }
    const sealed = await sealSharedAsset(
      mirror.serverUrl,
      mirror.credential,
      mirror.record.sourceWorkspaceId,
      mirror.sourceKeys,
      mirror.targetKeys,
      sourceAssetId,
      info,
      uploaded?.assetId,
    );
    const completed = await uploadSealedAsset(
      mirror.serverUrl,
      mirror.credential,
      mirror.record.sharedWorkspaceId,
      mirror.targetKeys.currentEpoch,
      sealed,
    );
    const previousId = creation.scope.assetIds?.[sourceAssetId];
    creation.assetUploads[sourceAssetId] = completed;
    creation.scope.assetIds = { ...(creation.scope.assetIds ?? {}), [sourceAssetId]: completed.assetId };
    const metadata = { ...(creation.scope.assetMetadata ?? {}) };
    if (previousId !== undefined && previousId !== completed.assetId) delete metadata[previousId];
    metadata[completed.assetId] = { hash: completed.hash, size: completed.size };
    creation.scope.assetMetadata = metadata;
    await mirror.sourceClient.saveSharedSpaceCreation(
      creationIdFor(mirror.record.sourceWorkspaceId, mirror.record.rootNodeId),
      creation,
    );
    await mirror.runner.refreshScope(creation.scope);
  }
}

async function completePendingBootstrap(mirror: LiveMirror): Promise<void> {
  const creationId = creationIdFor(mirror.record.sourceWorkspaceId, mirror.record.rootNodeId);
  const creation = await mirror.sourceClient.loadSharedSpaceCreation(creationId);
  if (creation === null) {
    throw new Error(`shared space ${mirror.record.id} has no durable bootstrap plan`);
  }
  await uploadPendingAssets(mirror, creation);
  validateBootstrap(mirror.record, creation, await mirror.sourceClient.listNodeIdsFresh());
  await mirror.runner.bootstrap(creation.projection, (input) => newEnvelope({
    workspaceId: mirror.record.sourceWorkspaceId,
    actorId: mirror.record.ownerUserId,
    deviceId: "shared-space-bootstrap",
    client: "shared-space-bootstrap",
    hlc: { physical: Math.max(0, creation.projectedAt - 1), logical: input.sequence },
    affectedNodeIds: input.affectedNodeIds,
    opType: input.opType,
    payload: input.payload,
    timestamp: new Date(creation.projectedAt).toISOString(),
  }));
  await mirror.sourceClient.deleteSharedSpaceCreation(creationId);
}

async function prepareCreation(
  sourceClient: AnyClient,
  options: RuntimeOptions & { rootNodeId: string; mode: SharedSpaceMirrorMode },
): Promise<SharedSpaceCreationRecord> {
  const sourceWorkspaceId = sourceClient.getWorkspaceId();
  const sourceCursor = await latestCursor(sourceClient);
  const projectedAt = Date.now();
  const projection = await sourceClient.sharedSpaceAuthoredProjection(options.rootNodeId);
  const bundle = await keyBundleForCreate(options.serverUrl, options.credential);
  if (bundle?.id === undefined) {
    throw new Error("shared-space creation needs an unlocked account master key");
  }
  const owner = await fetchMe(options.serverUrl, options.credential);
  const sourceKeys = await secondaryKeys(options.serverUrl, options.credential, sourceWorkspaceId);
  const targetKeys: WorkspaceEpochKeyList = {
    currentEpoch: 0,
    keys: [{ keyEpoch: 0, key: bundle.workspaceKey }],
  };
  const scope: MutableMirrorScope = {
    sharedNodeIds: projection.nodes.map((node) => node.create.objectId),
    supportIds: {
      classIds: (projection.support?.classes ?? []).map((support) => support.create.classId),
      propertySchemaIds: (projection.support?.propertySchemas ?? []).map((schema) => schema.propertySchemaId),
      collectionIds: (projection.support?.collections ?? []).map((collection) => collection.create.objectId),
    },
    assetIds: {},
    assetMetadata: {},
    propertyValueTypes: projection.propertyValueTypes,
  };
  const assetUploads: Record<string, SharedSpaceAssetUploadPlan> = {};
  for (const [sourceAssetId, info] of Object.entries(projection.assets)) {
    const sealed = await sealSharedAsset(
      options.serverUrl,
      options.credential,
      sourceWorkspaceId,
      sourceKeys,
      targetKeys,
      sourceAssetId,
      info,
    );
    scope.assetIds![sourceAssetId] = sealed.assetId;
    scope.assetMetadata![sourceAssetId] = { hash: info.hash, size: info.size };
    scope.assetMetadata![sealed.assetId] = { hash: sealed.hash, size: sealed.size };
    assetUploads[sourceAssetId] = {
      assetId: sealed.assetId,
      hash: sealed.hash,
      mimeType: sealed.mimeType,
      size: sealed.size,
      originalName: sealed.originalName,
      uploaded: false,
    };
  }
  const creation: SharedSpaceCreationRecord = {
    projection,
    scope,
    sourceCursor,
    projectedAt,
    targetWorkspaceId: bundle.id,
    targetCreated: false,
    wrappedKey: bundle.wrappedKey,
    ownerUserId: owner.id,
    mode: options.mode,
    assetUploads,
  };
  const record: SharedSpaceRecord = {
    id: creationIdFor(sourceWorkspaceId, options.rootNodeId),
    sourceWorkspaceId,
    rootNodeId: options.rootNodeId,
    sharedWorkspaceId: bundle.id,
    ownerUserId: owner.id,
    createdAt: 0,
    revokedAt: null,
  };
  validateBootstrap(record, creation, await sourceClient.listNodeIdsFresh());
  await sourceClient.saveSharedSpaceCreation(creationIdFor(sourceWorkspaceId, options.rootNodeId), creation);
  return creation;
}

export async function createLiveSharedSpace(
  sourceClient: AnyClient,
  options: RuntimeOptions & { rootNodeId: string; mode: SharedSpaceMirrorMode },
): Promise<SharedSpaceRecord> {
  const sourceWorkspaceId = sourceClient.getWorkspaceId();
  const creationId = creationIdFor(sourceWorkspaceId, options.rootNodeId);
  const creation = await sourceClient.loadSharedSpaceCreation(creationId) ?? await prepareCreation(sourceClient, options);
  const targetId = creation.targetWorkspaceId;
  if (targetId === undefined) throw new Error("shared-space creation has no target workspace id");
  if (creation.targetCreated !== true) {
    try {
      await createWorkspace(
        options.serverUrl,
        options.credential,
        `Shared ${options.rootNodeId}`,
        creation.wrappedKey,
        targetId,
      );
    } catch (error) {
      if (!(error instanceof AuthRequestError) || error.status !== 409) throw error;
      await secondaryKeys(options.serverUrl, options.credential, targetId);
    }
    creation.targetCreated = true;
    await sourceClient.saveSharedSpaceCreation(creationId, creation);
  }
  let record = (await listSharedSpaces(options.serverUrl, options.credential, sourceWorkspaceId))
    .find((candidate) => candidate.sharedWorkspaceId === targetId && candidate.revokedAt === null);
  if (record === undefined) {
    record = await createSharedSpace(options.serverUrl, options.credential, {
      sourceWorkspaceId,
      rootNodeId: options.rootNodeId,
      sharedWorkspaceId: targetId,
    });
  }
  const target = await openTargetClient(options, targetId, {
    currentEpoch: 0,
    keys: [{ keyEpoch: 0, key: (await secondaryKeys(options.serverUrl, options.credential, targetId)).keys.find((entry) => entry.keyEpoch === 0)!.key }],
  });
  const mirror = await openMirror(sourceClient, record, options, creation.scope, target);
  if (mirror.leader === null) {
    await stopMirror(mirror);
    throw new Error(mirror.lastError ?? "shared-space leader acquisition failed");
  }
  return record;
}

export async function resumeSharedSpaceMirrors(
  sourceClient: AnyClient,
  options: RuntimeOptions,
): Promise<void> {
  if (options.serverUrl === "" || options.credential === "") return;
  try {
    const records = await listSharedSpaces(options.serverUrl, options.credential, sourceClient.getWorkspaceId());
    for (const record of records.filter((candidate) => candidate.revokedAt === null)) {
      try {
        await openMirror(sourceClient, record, options);
      } catch (error) {
        console.warn(
          `[notees-web] shared-space mirroring unavailable for ${record.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } catch (error) {
    console.warn(
      `[notees-web] shared-space discovery unavailable for ${sourceClient.getWorkspaceId()}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function flushSharedSpaceMirror(
  sourceClient: AnyClient,
  sharedSpaceId: string,
): Promise<void> {
  const mirror = mirrorsBySource.get(sourceClient)?.get(sharedSpaceId);
  if (mirror === undefined) throw new Error("shared space is not open on this client");
  if (mirror.leader === null) throw new Error(mirror.lastError ?? "this client is not the shared-space leader");
  await refreshMirrorKeys(mirror);
  await mirror.runner.flush();
}

export function getSharedSpaceMirrorStatus(
  sourceClient: AnyClient,
  sharedSpaceId: string,
): SharedSpaceMirrorStatus | null {
  const mirror = mirrorsBySource.get(sourceClient)?.get(sharedSpaceId);
  if (mirror === undefined) return null;
  return {
    leader: mirror.leader !== null,
    leaderId: mirror.leader?.leaderId ?? null,
    expiresAt: mirror.leader?.expiresAt ?? null,
    lastError: mirror.lastError,
    rejected: mirror.runner.getRejectedInputs(),
  };
}

export async function revokeSharedSpaceMirror(
  sourceClient: AnyClient,
  sharedSpaceId: string,
  options: { serverUrl: string; credential: string },
): Promise<void> {
  const mirror = mirrorsBySource.get(sourceClient)?.get(sharedSpaceId);
  if (mirror !== undefined) await stopMirror(mirror);
  await deleteSharedSpace(options.serverUrl, options.credential, sharedSpaceId);
}

export async function closeSharedSpaceMirrors(sourceClient: AnyClient): Promise<void> {
  const mirrors = [...(mirrorsBySource.get(sourceClient)?.values() ?? [])];
  await Promise.all(mirrors.map(stopMirror));
  mirrorsBySource.delete(sourceClient);
}
