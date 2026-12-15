// @vitest-environment node

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { HttpTransport } from "@notees/sync";
import { releaseSharedSpaceLeader } from "../src/features/sharing/sharedSpaceApi.js";
import { importWorkspaceKey } from "@notees/protocol";

import { closeTestServer, makeTestServer } from "../../server/test/helpers.js";
import type { LoginResponse } from "../src/core/auth-api.js";
import { createWorkspace } from "../src/core/auth-api.js";
import {
  createWorkspaceInvitation,
  acceptWorkspaceInvitation,
  handoffWorkspaceInvitation,
} from "../src/features/workspaces/workspaceApi.js";
import {
  clearCryptoCustody,
  deriveMasterKey,
  ensureAccountIdentity,
  keyBundleForCreate,
  readWorkspaceKeyring,
  recipientWrapForWorkspaceKey,
  rotateWorkspaceEpoch,
} from "../src/core/crypto-custody.js";
import {
  closeSharedSpaceMirrors,
  createLiveSharedSpace,
  flushSharedSpaceMirror,
  getSharedSpaceMirrorStatus,
  resumeSharedSpaceMirrors,
} from "../src/core/shared-space-runtime.js";
import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import {
  setWorkspaceKeyStoreForTests,
  type WorkspaceKeyRecord,
  type WorkspaceKeyStore,
} from "../src/core/master-key-storage.js";

const PASSWORD = "correct horse battery staple";
const DEVICE = "shared-space-live-test";

let sqlModule: SqlJsStatic;
let server: Awaited<ReturnType<typeof makeTestServer>> | null = null;
let baseUrl = "";
const clients: WorkspaceClient[] = [];

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

function memoryWorkspaceKeys(): WorkspaceKeyStore {
  const records = new Map<string, WorkspaceKeyRecord & { id: string }>();
  return {
    store: async (id, record) => { records.set(id, { id, ...record }); },
    load: async (id) => records.get(id) ?? null,
    loadAll: async () => [...records.values()],
    delete: async (id) => { records.delete(id); },
    deleteAll: async (workspaceId) => {
      for (const id of records.keys()) {
        if (id === workspaceId || id.startsWith(`${workspaceId}:epoch:`)) records.delete(id);
      }
    },
  };
}

beforeEach(() => {
  setWorkspaceKeyStoreForTests(memoryWorkspaceKeys());
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => { values.clear(); },
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await closeSharedSpaceMirrors(client);
    client.close();
  }
  await clearCryptoCustody();
  setWorkspaceKeyStoreForTests(undefined);
  vi.unstubAllGlobals();
  if (typeof localStorage !== "undefined") localStorage.clear();
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

async function startServer(): Promise<void> {
  server = await makeTestServer({ signupEnabled: true });
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const address = server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("test server did not bind a port");
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function signup(email: string): Promise<LoginResponse> {
  const response = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!response.ok) throw new Error(`signup failed: ${response.status} ${await response.text()}`);
  const login = await response.json() as LoginResponse;
  await deriveMasterKey(PASSWORD, login.kdf);
  await ensureAccountIdentity(baseUrl, login.token, login.user.id);
  return login;
}

async function unlock(login: LoginResponse): Promise<void> {
  await deriveMasterKey(PASSWORD, login.kdf);
  await ensureAccountIdentity(baseUrl, login.token, login.user.id);
}

async function openClient(token: string, workspaceId: string, key?: Uint8Array): Promise<WorkspaceClient> {
  const workspaceKeys = key !== undefined
    ? { currentEpoch: 0, keys: [{ keyEpoch: 0, key }] }
    : await readWorkspaceKeyring(baseUrl, token, workspaceId);
  if (workspaceKeys === null) throw new Error("workspace has no key custody");
  const client = await WorkspaceClient.createHttp({
    serverUrl: baseUrl,
    apiKey: token,
    workspaceId,
    sqlJs: sqlModule,
    workspaceKeys,
    deviceId: DEVICE,
  });
  clients.push(client);
  await client.bootstrapWorkspace(workspaceId);
  return client;
}

describe("live shared-space integration", () => {
  it("creates and recovers a two-account independently keyed mirrored space", async () => {
    await startServer();
    const realFetch = globalThis.fetch;
    let networkDown = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (networkDown) throw new TypeError("offline test gate");
      return realFetch(input, init);
    }));
    const owner = await signup("owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Private source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const sourceClient = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const classId = await sourceClient.createClass("Shared class");
    const schemaId = await sourceClient.createPropertySchema({ name: "Authored text", type: "text" });
    await sourceClient.setClassProperty(classId, schemaId, { active: true, pinned: true });
    const rootId = await sourceClient.createObject({ name: "Shared root", isEmbedded: false, classIds: [classId] });
    const childId = await sourceClient.createObject({
      parentId: rootId,
      classIds: [classId],
      contentAst: [{ type: "text", text: "Initial child" }],
    });
    await sourceClient.setProperty(childId, schemaId, "initial property");
    const asset = await sourceClient.uploadAsset(new Blob(["independent plaintext"], { type: "text/plain" }), "secret.txt");
    await sourceClient.attachAsset(childId, asset);
    await sourceClient.updateObject(childId, { coverAssetId: asset.assetId });
    await sourceClient.push();

    const sharedSpace = await createLiveSharedSpace(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    });
    expect(sharedSpace.sharedWorkspaceId).not.toBe(source.id);
    expect(getSharedSpaceMirrorStatus(sourceClient, sharedSpace.id)?.leader).toBe(true);

    const recipient = await signup("recipient@example.com");
    await unlock(owner);
    const invitation = await createWorkspaceInvitation(baseUrl, owner.token, sharedSpace.sharedWorkspaceId, {
      email: recipient.user.email,
      role: "editor",
    });
    const targetKeyring = await readWorkspaceKeyring(baseUrl, owner.token, sharedSpace.sharedWorkspaceId);
    const current = targetKeyring?.keys.find((entry) => entry.keyEpoch === targetKeyring.currentEpoch);
    if (current === undefined) throw new Error("owner target key missing");
    const targetCryptoKey = await importWorkspaceKey(current.key);
    const { wrap } = await recipientWrapForWorkspaceKey(
      baseUrl,
      owner.token,
      sharedSpace.sharedWorkspaceId,
      targetCryptoKey,
      targetKeyring!.currentEpoch,
      recipient.user.id,
    );
    await handoffWorkspaceInvitation(baseUrl, owner.token, sharedSpace.sharedWorkspaceId, invitation.invitation.id, [wrap]);
    await unlock(recipient);
    await acceptWorkspaceInvitation(baseUrl, recipient.token, invitation.invitation.id);
    const recipientTarget = await openClient(recipient.token, sharedSpace.sharedWorkspaceId);

    expect(recipientTarget.getNode(rootId)).toBeDefined();
    expect(recipientTarget.getNode(childId)).toBeDefined();
    const copiedAsset = recipientTarget.getAssetInfo(childId);
    expect(copiedAsset).toBeDefined();
    expect(copiedAsset!.assetId).not.toBe(asset.assetId);
    expect(await recipientTarget.fetchAssetBytes(copiedAsset!.assetId).then((blob) => blob.text())).toBe("independent plaintext");

    await expect(new HttpTransport({
      baseUrl,
      apiKey: recipient.token,
      workspaceId: source.id,
    }).catchUp(0)).rejects.toMatchObject({ status: 403 });

    await sourceClient.updateObject(childId, { contentAst: [{ type: "text", text: "Source edit" }] });
    await sourceClient.setProperty(childId, schemaId, "source property");
    const sourceDescendant = await sourceClient.createObject({
      parentId: childId,
      contentAst: [{ type: "text", text: "Source descendant" }],
    });
    await sourceClient.moveObject(sourceDescendant, rootId);
    await sourceClient.deleteObject(sourceDescendant);
    await sourceClient.restoreObject(sourceDescendant);
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await recipientTarget.sync();
    expect(recipientTarget.getNode(childId)?.contentAst).toEqual([{ type: "text", text: "Source edit" }]);
    expect(recipientTarget.getNode(sourceDescendant)?.parentId).toBe(rootId);
    expect(recipientTarget.getNode(sourceDescendant)?.isActive).toBe(true);

    await recipientTarget.updateObject(childId, { contentAst: [{ type: "text", text: "Shared edit" }] });
    const sharedDescendant = await recipientTarget.createObject({
      parentId: childId,
      contentAst: [{ type: "text", text: "Shared descendant" }],
    });
    await recipientTarget.push();
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await sourceClient.sync();
    expect(sourceClient.getNode(childId)?.contentAst).toEqual([{ type: "text", text: "Shared edit" }]);
    expect(sourceClient.getNode(sharedDescendant)).toBeDefined();

    networkDown = true;
    await sourceClient.updateObject(childId, { contentAst: [{ type: "text", text: "Offline once" }] });
    await expect(flushSharedSpaceMirror(sourceClient, sharedSpace.id)).rejects.toThrow(/offline test gate|not relay-acknowledged/i);
    const previousLeaderId = getSharedSpaceMirrorStatus(sourceClient, sharedSpace.id)?.leaderId;
    expect(sourceClient.getNode(childId)?.contentAst).toEqual([{ type: "text", text: "Offline once" }]);
    await closeSharedSpaceMirrors(sourceClient);
    networkDown = false;
    if (previousLeaderId != null) {
      await releaseSharedSpaceLeader(baseUrl, owner.token, sharedSpace.id, previousLeaderId);
    }
    await unlock(owner);
    await resumeSharedSpaceMirrors(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      sqlJs: sqlModule,
    });
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await recipientTarget.sync();
    const latestSeq = await recipientTarget.sharedSpaceLatestSeq();
    const history = await recipientTarget.sharedSpaceCatchUp(Math.max(0, latestSeq - 100));
    const offlineCreatesAndUpdates = history.envelopes.filter((envelope) =>
      JSON.stringify(envelope.payload).includes("Offline once"),
    );
    expect(offlineCreatesAndUpdates).toHaveLength(1);
  }, 120_000);

  it("resumes creation after link and asset-upload crashes without losing boundary edits", async () => {
    await startServer();
    const realFetch = globalThis.fetch;
    let failAfterLink = true;
    let failAfterSharedUpload = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (failAfterLink && method === "POST" && url.endsWith("/api/shared-spaces")) {
        failAfterLink = false;
        throw new TypeError("crash after link commit");
      }
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (
        failAfterSharedUpload && method === "POST" && url.endsWith("/api/assets") &&
        headers.get("x-workspace-id") !== source.id
      ) {
        failAfterSharedUpload = false;
        throw new TypeError("crash after shared asset upload");
      }
      return response;
    }));
    const owner = await signup("resume-owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Resume source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const sourceClient = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const rootId = await sourceClient.createObject({
      name: "Boundary root",
      isEmbedded: false,
      contentAst: [{ type: "text", text: "At projection boundary" }],
    });
    const asset = await sourceClient.uploadAsset(new Blob(["resumable asset"], { type: "text/plain" }), "resume.txt");
    await sourceClient.attachAsset(rootId, asset);
    await sourceClient.push();
    const authoredProjection = sourceClient.sharedSpaceAuthoredProjection.bind(sourceClient);
    vi.spyOn(sourceClient, "sharedSpaceAuthoredProjection").mockImplementation(async (rootNodeId) => {
      const projection = await authoredProjection(rootNodeId);
      await sourceClient.updateObject(rootId, { contentAst: [{ type: "text", text: "After projection boundary" }] });
      await sourceClient.push();
      return projection;
    });

    await expect(createLiveSharedSpace(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    })).rejects.toThrow("crash after link commit");

    failAfterSharedUpload = true;
    await expect(createLiveSharedSpace(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    })).rejects.toThrow("crash after shared asset upload");

    const reloadedSource = await openClient(owner.token, source.id);
    const sharedSpace = await createLiveSharedSpace(reloadedSource, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    });
    await flushSharedSpaceMirror(reloadedSource, sharedSpace.id);
    const target = await openClient(owner.token, sharedSpace.sharedWorkspaceId);
    await target.sync();
    expect(target.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "After projection boundary" }]);
    const copiedAsset = target.getAssetInfo(rootId);
    expect(copiedAsset).toBeDefined();
    expect(await target.fetchAssetBytes(copiedAsset!.assetId).then((blob) => blob.text())).toBe("resumable asset");
    const latestSeq = await target.sharedSpaceLatestSeq();
    const history = await target.sharedSpaceCatchUp(Math.max(0, latestSeq - 100));
    const rootCreates = history.envelopes.filter((envelope) =>
      envelope.opType === "object.create" && envelope.payload.objectId === rootId,
    );
    expect(rootCreates).toHaveLength(1);
  }, 120_000);

  it("recovers when target creation commits but its response is lost", async () => {
    await startServer();
    const realFetch = globalThis.fetch;
    let failAfterTarget = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (failAfterTarget && method === "POST" && String(input instanceof Request ? input.url : input).endsWith("/api/workspaces")) {
        failAfterTarget = false;
        throw new TypeError("target response lost after commit");
      }
      return response;
    }));
    const owner = await signup("create-response-owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Uncertain create source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const sourceClient = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const rootId = await sourceClient.createObject({ name: "Recovered target", isEmbedded: false });
    await sourceClient.push();
    failAfterTarget = true;
    const options = {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write" as const,
      sqlJs: sqlModule,
    };
    await expect(createLiveSharedSpace(sourceClient, options)).rejects.toThrow("target response lost after commit");
    const sharedSpace = await createLiveSharedSpace(sourceClient, options);
    const target = await openClient(owner.token, sharedSpace.sharedWorkspaceId);
    expect(target.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "Recovered target" }]);
  }, 120_000);

  it("persists a local edit while the relay is offline", async () => {
    await startServer();
    const realFetch = globalThis.fetch;
    let networkDown = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (networkDown) throw new TypeError("offline test gate");
      return realFetch(input, init);
    }));
    const owner = await signup("offline-owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Offline source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const sourceClient = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const rootId = await sourceClient.createObject({ name: "Offline root", isEmbedded: false });
    await sourceClient.push();
    const sharedSpace = await createLiveSharedSpace(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    });
    networkDown = true;
    await new Promise((resolve) => setTimeout(resolve, 10_100));
    await sourceClient.updateObject(rootId, { contentAst: [{ type: "text", text: "Offline edit" }] });
    await expect(flushSharedSpaceMirror(sourceClient, sharedSpace.id)).rejects.toThrow(/offline test gate|not relay-acknowledged/i);
    const state = await sourceClient.loadSharedSpaceMirrorState(sharedSpace.id);
    expect(state?.outgoing.length).toBeGreaterThan(0);
  }, 120_000);

  it("copies live assets both ways, refuses missing IVs, and rejects private move-ins without wedging edits", async () => {
    await startServer();
    const realFetch = globalThis.fetch;
    let stripAssetIv: string | null = null;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      const url = String(input instanceof Request ? input.url : input);
      if (stripAssetIv !== null && url.endsWith(`/api/assets/${stripAssetIv}`)) {
        const headers = new Headers(response.headers);
        headers.delete("x-notees-asset-iv");
        return new Response(await response.blob(), { status: response.status, headers });
      }
      return response;
    }));
    const owner = await signup("asset-owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Live asset source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const sourceClient = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const rootId = await sourceClient.createObject({ name: "Live asset root", isEmbedded: false });
    await sourceClient.push();
    const sharedSpace = await createLiveSharedSpace(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    });
    const target = await openClient(owner.token, sharedSpace.sharedWorkspaceId);

    const sourceAsset = await sourceClient.uploadAsset(new Blob(["source live asset"], { type: "text/plain" }), "source.txt");
    await sourceClient.attachAsset(rootId, sourceAsset);
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await target.sync();
    const targetAsset = target.getAssetInfo(rootId);
    expect(targetAsset).toBeDefined();
    expect(targetAsset!.assetId).not.toBe(sourceAsset.assetId);
    expect(await target.fetchAssetBytes(targetAsset!.assetId).then((blob) => blob.text())).toBe("source live asset");

    const sharedAsset = await target.uploadAsset(new Blob(["shared live asset"], { type: "text/plain" }), "shared.txt");
    await target.attachAsset(rootId, sharedAsset);
    await target.push();
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await sourceClient.sync();
    const returnedAsset = sourceClient.getAssetInfo(rootId);
    expect(returnedAsset).toBeDefined();
    expect(returnedAsset!.assetId).not.toBe(sharedAsset.assetId);
    expect(await sourceClient.fetchAssetBytes(returnedAsset!.assetId).then((blob) => blob.text())).toBe("shared live asset");

    const unsealed = await sourceClient.uploadAsset(new Blob(["must not copy unsealed"], { type: "text/plain" }), "unsealed.txt");
    stripAssetIv = unsealed.assetId;
    await sourceClient.attachAsset(rootId, unsealed);
    await expect(flushSharedSpaceMirror(sourceClient, sharedSpace.id)).rejects.toThrow(/declared key epoch and IV/i);
    stripAssetIv = null;
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await target.sync();
    expect(await target.fetchAssetBytes(target.getAssetInfo(rootId)!.assetId).then((blob) => blob.text()))
      .toBe("must not copy unsealed");

    const privateRoot = await sourceClient.createObject({ name: "Private root", isEmbedded: false });
    const privateChild = await sourceClient.createObject({ parentId: privateRoot, contentAst: [{ type: "text", text: "Private" }] });
    await sourceClient.moveObject(privateChild, rootId);
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    expect(getSharedSpaceMirrorStatus(sourceClient, sharedSpace.id)?.rejected.some((entry) =>
      entry.envelope.opType === "object.move" && entry.envelope.payload.objectId === privateChild,
    )).toBe(true);
    await target.sync();
    expect(target.getNode(privateChild)).toBeUndefined();

    await sourceClient.updateObject(rootId, { contentAst: [{ type: "text", text: "Still mirroring" }] });
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await target.sync();
    expect(target.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "Still mirroring" }]);
  }, 120_000);

  it("keeps reader mode source-to-shared only", async () => {
    await startServer();
    const owner = await signup("reader-owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Reader source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const sourceClient = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const rootId = await sourceClient.createObject({ name: "Reader root", isEmbedded: false });
    await sourceClient.push();
    const sharedSpace = await createLiveSharedSpace(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read",
      sqlJs: sqlModule,
    });
    const target = await openClient(owner.token, sharedSpace.sharedWorkspaceId);

    await sourceClient.updateObject(rootId, { contentAst: [{ type: "text", text: "Source reader edit" }] });
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await target.sync();
    expect(target.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "Source reader edit" }]);

    await target.updateObject(rootId, { contentAst: [{ type: "text", text: "Must stay shared" }] });
    await target.push();
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await sourceClient.sync();
    expect(sourceClient.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "Source reader edit" }]);

    await closeSharedSpaceMirrors(sourceClient);
    localStorage.clear();
    await resumeSharedSpaceMirrors(sourceClient, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      sqlJs: sqlModule,
    });
    await target.updateObject(rootId, { contentAst: [{ type: "text", text: "Reader mode must survive storage loss" }] });
    await target.push();
    await flushSharedSpaceMirror(sourceClient, sharedSpace.id);
    await sourceClient.sync();
    expect(sourceClient.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "Source reader edit" }]);
    expect((await sourceClient.loadSharedSpaceMirrorState(sharedSpace.id))?.mode).toBe("read");
  }, 120_000);

  it("allows only one leader across two runtime instances", async () => {
    await startServer();
    const owner = await signup("leader-owner@example.com");
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const source = await createWorkspace(
      baseUrl,
      owner.token,
      "Leader source",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const first = await openClient(owner.token, source.id, sourceBundle.workspaceKey);
    const rootId = await first.createObject({ name: "Leader root", isEmbedded: false });
    await first.push();
    const sharedSpace = await createLiveSharedSpace(first, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      rootNodeId: rootId,
      mode: "read-write",
      sqlJs: sqlModule,
    });
    const second = await openClient(owner.token, source.id);
    await resumeSharedSpaceMirrors(second, {
      serverUrl: baseUrl,
      credential: owner.token,
      deviceId: DEVICE,
      sqlJs: sqlModule,
    });
    const firstStatus = getSharedSpaceMirrorStatus(first, sharedSpace.id);
    const secondStatus = getSharedSpaceMirrorStatus(second, sharedSpace.id);
    expect(firstStatus?.leader).toBe(true);
    expect(secondStatus?.leader).toBe(false);
    expect(firstStatus?.leaderId).not.toBe(secondStatus?.leaderId);
    expect([firstStatus?.leader, secondStatus?.leader].filter(Boolean)).toHaveLength(1);
  }, 120_000);

  it("replays pre-rotation and post-rotation history for a newly invited recipient", async () => {
    await startServer();
    const owner = await signup("rotation-owner@example.com");
    const recipient = await signup("rotation-recipient@example.com");
    await unlock(owner);
    const sourceBundle = await keyBundleForCreate(baseUrl, owner.token);
    if (sourceBundle?.id === undefined || sourceBundle.recipientWrap === undefined) {
      throw new Error("source recipient wrap missing");
    }
    const workspace = await createWorkspace(
      baseUrl,
      owner.token,
      "Rotation history",
      sourceBundle.wrappedKey,
      sourceBundle.id,
      sourceBundle.recipientWrap,
    );
    const ownerClient = await openClient(owner.token, workspace.id, sourceBundle.workspaceKey);
    const rootId = await ownerClient.createObject({
      name: "Rotation root",
      isEmbedded: false,
      contentAst: [{ type: "text", text: "Before rotation" }],
    });
    await ownerClient.push();
    const invitation = await createWorkspaceInvitation(baseUrl, owner.token, workspace.id, {
      email: recipient.user.email,
      role: "editor",
    });
    const beforeRotation = await readWorkspaceKeyring(baseUrl, owner.token, workspace.id);
    if (beforeRotation === null) throw new Error("rotation source keyring missing");
    await rotateWorkspaceEpoch(
      baseUrl,
      owner.token,
      workspace.id,
      0,
      [owner.user.id],
      [],
      beforeRotation.keys,
    );
    const rotatedOwner = await openClient(owner.token, workspace.id);
    await rotatedOwner.updateObject(rootId, { contentAst: [{ type: "text", text: "After rotation" }] });
    await rotatedOwner.push();

    const rotated = await readWorkspaceKeyring(baseUrl, owner.token, workspace.id);
    if (rotated === null || rotated.currentEpoch !== 1) throw new Error("rotated keyring missing");
    const wraps = await Promise.all(rotated.keys.map(async (entry) => {
      const key = await importWorkspaceKey(entry.key);
      return (await recipientWrapForWorkspaceKey(
        baseUrl,
        owner.token,
        workspace.id,
        key,
        entry.keyEpoch,
        recipient.user.id,
      )).wrap;
    }));
    expect(wraps.map((wrap) => wrap.keyEpoch).sort()).toEqual([0, 1]);
    await handoffWorkspaceInvitation(baseUrl, owner.token, workspace.id, invitation.invitation.id, wraps);
    await unlock(recipient);
    await acceptWorkspaceInvitation(baseUrl, recipient.token, invitation.invitation.id);
    const recipientClient = await openClient(recipient.token, workspace.id);
    expect(recipientClient.getNode(rootId)?.contentAst).toEqual([{ type: "text", text: "After rotation" }]);
    const history = await recipientClient.sharedSpaceCatchUp(0);
    const contents = history.envelopes.flatMap((envelope) => {
      if (envelope.opType !== "object.create" && envelope.opType !== "object.update") return [];
      const ast = envelope.payload.contentAst;
      return Array.isArray(ast) ? ast.map((token) => typeof token === "object" && token !== null && "text" in token ? String(token.text) : "") : [];
    });
    expect(contents).toContain("Before rotation");
    expect(contents).toContain("After rotation");
  }, 120_000);
});
