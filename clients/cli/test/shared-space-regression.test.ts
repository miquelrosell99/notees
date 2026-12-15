import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { generateWorkspaceKey, importMasterKey, unwrapMasterKeyWithBytes, wrapWorkspaceKey } from "@notees/protocol";
import { buildServer } from "@notees/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { uploadAssetBytes } from "../src/assets-lib.js";
import { ApiClient } from "../src/client.js";
import { run, type CliIo } from "../src/cli.js";
import { openLocalWorkspace, type LocalWorkspace } from "../src/local-workspace.js";
import { buildSharedSpaceProjection, type SharedSpaceProjectionResult } from "../src/shared-space-projection.js";
import {
  captureSharedSpaceProjection,
  createSharedSpace,
  openSharedSpaceById,
  SharedSpaceMirrorController,
  type SharedSpaceRecord,
} from "../src/shared-space-runtime.js";
import { serverState } from "../src/state.js";
import { uuidv7 } from "../src/uuid.js";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 90_000 });

class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdout = { write: (chunk: string) => { this.stdoutText += chunk; } };
  stderr = { write: (chunk: string) => { this.stderrText += chunk; } };
}

const EMAIL = "cli-mirror-review@example.test";
const PASSWORD = "correct horse battery staple";
let app: Awaited<ReturnType<typeof buildServer>>["app"];
let baseUrl: string;
let dataDir: string;
let stateFile: string;
let ownerToken: string;
let master: Awaited<ReturnType<typeof importMasterKey>>;
let client: ApiClient;
const savedEnv: Record<string, string | undefined> = {};

async function api(path: string, options: { method?: string; token?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

function workspaceClient(workspaceId: string): ApiClient {
  return new ApiClient({ server: baseUrl, apiKey: client.apiKey, workspace: workspaceId, statePath: stateFile, stateKey: `default:${baseUrl}` });
}

async function openWorkspace(workspaceId: string): Promise<LocalWorkspace> {
  return openLocalWorkspace({
    server: baseUrl,
    apiKey: client.apiKey,
    workspaceId,
    storeDir: join(dataDir, "stores"),
    statePath: stateFile,
    stateKey: `default:${baseUrl}`,
    seedEmpty: false,
  });
}

async function createSource(): Promise<{ workspaceId: string; rootId: string }> {
  const workspaceKey = await generateWorkspaceKey();
  const created = await api("/workspaces", {
    method: "POST",
    token: ownerToken,
    body: { name: "Review source", wrappedKey: await wrapWorkspaceKey(master, workspaceKey) },
  });
  const workspaceId = created.body.id as string;
  const rootId = uuidv7();
  const local = await openWorkspace(workspaceId);
  try {
    await local.submit("object.create", {
      objectId: rootId,
      parentId: null,
      isEmbedded: false,
      classIds: [],
      tagIds: [],
      contentAst: [{ type: "text", text: "Review root" }],
    }, [rootId]);
  } finally {
    local.close();
  }
  return { workspaceId, rootId };
}

async function projectionFor(workspaceId: string, rootId: string): Promise<{ projection: SharedSpaceProjectionResult; cursor: number }> {
  const local = await openWorkspace(workspaceId);
  try {
    return {
      projection: buildSharedSpaceProjection(local, rootId),
      cursor: (await local.serverStats()).latestSeq,
    };
  } finally {
    local.close();
  }
}

async function linkedTarget(sourceWorkspaceId: string, rootNodeId: string): Promise<SharedSpaceRecord> {
  const workspaceKey = await generateWorkspaceKey();
  const created = await api("/workspaces", {
    method: "POST",
    token: ownerToken,
    body: { name: "Review target", wrappedKey: await wrapWorkspaceKey(master, workspaceKey) },
  });
  const linked = await api("/shared-spaces", {
    method: "POST",
    token: ownerToken,
    body: { sourceWorkspaceId, rootNodeId, sharedWorkspaceId: created.body.id },
  });
  return linked.body.sharedSpace as SharedSpaceRecord;
}

function controllerOptions(sharedSpaceId: string) {
  return {
    client,
    statePath: stateFile,
    stateKey: `default:${baseUrl}`,
    storeDir: join(dataDir, "stores"),
    sharedSpaceId,
  };
}

async function assetInfo(workspaceId: string, assetId: string): Promise<{ hash: string; size: number; originalName: string }> {
  return workspaceClient(workspaceId).getJson(`/api/assets/${assetId}/info`);
}

function attachPayload(
  asset: { assetId: string; hash: string; mimeType: string; size: number; originalName: string },
  objectId: string,
) {
  return {
    objectId,
    assetId: asset.assetId,
    hash: asset.hash,
    mimeType: asset.mimeType,
    size: asset.size,
    originalName: asset.originalName,
  };
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "notees-cli-mirror-review-test-"));
  stateFile = join(dataDir, "state.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD", "NOTEES_STATE_FILE", "NOTEES_CONFIG_FILE"]) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  process.env.NOTEES_STATE_FILE = stateFile;
  process.env.NOTEES_CONFIG_FILE = join(dataDir, "config.json");
  ({ app } = await buildServer({
    dataDir,
    apiKey: `nk_${"r".repeat(32)}`,
    port: 0,
    host: "127.0.0.1",
    logger: false,
    relayBatchPerMinute: 30_000,
    globalRequestsPerMinute: 10_000,
    maxMediaBytes: 50 * 1024 * 1024,
    maxDocumentBytes: 100 * 1024 * 1024,
    loginPerMinute: 1000,
    signupEnabled: false,
    resolverTimeoutMs: 10_000,
    corsOrigins: [],
  }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const setup = await api("/setup", { method: "POST", body: { email: EMAIL, password: PASSWORD, displayName: "Reviewer" } });
  ownerToken = setup.body.token as string;
  const unlock = await api("/auth/unlock", { method: "POST", token: ownerToken, body: { email: EMAIL, password: PASSWORD } });
  const { bytes } = await unwrapMasterKeyWithBytes(PASSWORD, unlock.body.kdf);
  master = await importMasterKey(bytes, true);
  const io = new Capture();
  expect(await run(["--server", baseUrl, "auth", "login", "--email", EMAIL, "--password", PASSWORD], io)).toBe(0);
  client = new ApiClient({
    server: baseUrl,
    apiKey: serverState(stateFile, `default:${baseUrl}`).credential!.token,
    statePath: stateFile,
    stateKey: `default:${baseUrl}`,
  });
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("shared-space review regressions", () => {
  it("rejects private-node asset references before any target upload or scope commit", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const shared = await createSharedSpace({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      sourceWorkspaceId: sourceId,
      rootNodeId: rootId,
    });
    const source = await openWorkspace(sourceId);
    const privateId = uuidv7();
    let privateAssetId: string;
    try {
      await source.submit("object.create", {
        objectId: privateId,
        parentId: null,
        isEmbedded: false,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "Private asset holder" }],
      }, [privateId]);
      const file = join(dataDir, "private.png");
      writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]));
      const asset = await uploadAssetBytes(workspaceClient(sourceId), source, readFileSync(file), "image/png", "private.png");
      privateAssetId = asset.assetId;
      await source.submit("object.update", { objectId: privateId, coverAssetId: privateAssetId }, [privateId, privateAssetId]);
    } finally {
      source.close();
    }
    const controller = await openSharedSpaceById(controllerOptions(shared.sharedSpaceId));
    try {
      await controller.start();
      expect(controller.rejected.map((item) => item.code)).toContain("OUT_OF_SCOPE");
      expect(controller.state.scope.sharedNodeIds).not.toContain(privateId);
      expect(controller.state.scope.assetIds?.[privateAssetId!]).toBeUndefined();
      const targetAssets = await workspaceClient(shared.sharedWorkspaceId).getJson<{ assets: unknown[] }>("/api/assets");
      expect(targetAssets.assets).toHaveLength(0);
    } finally {
      await controller.close({ release: true, flush: false });
    }
  });

  it("resumes an interrupted bootstrap by rebuilding the missing projection", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const record = await linkedTarget(sourceId, rootId);
    const { projection, cursor } = await projectionFor(sourceId, rootId);
    const interrupted = await SharedSpaceMirrorController.open({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      record,
      mode: "read-write",
      projection,
      projectionCursor: cursor,
    });
    await interrupted.close({ release: false, flush: false });
    const resumed = await openSharedSpaceById(controllerOptions(record.id));
    try {
      await resumed.start();
      expect(resumed.state.bootstrapped).toBe(true);
      const target = await openWorkspace(record.sharedWorkspaceId);
      try {
        expect(target.getObject(rootId).object.name).toBe("Review root");
      } finally {
        target.close();
      }
    } finally {
      await resumed.close({ release: true, flush: false });
    }
  });

  it("uses the projection-matching cursor so writes in the target-creation gap are not skipped", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const record = await linkedTarget(sourceId, rootId);
    const { projection, cursor } = await projectionFor(sourceId, rootId);
    const controller = await SharedSpaceMirrorController.open({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      record,
      mode: "read-write",
      projection,
      projectionCursor: cursor,
    });
    const gapId = uuidv7();
    const source = await openWorkspace(sourceId);
    try {
      await source.submit("object.create", {
        objectId: gapId,
        parentId: rootId,
        isEmbedded: true,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "Written after projection" }],
      }, [gapId, rootId]);
    } finally {
      source.close();
    }
    try {
      await controller.start();
      expect(controller.state.cursors.source).toBeGreaterThan(cursor);
      const target = await openWorkspace(record.sharedWorkspaceId);
      try {
        expect(target.getObject(gapId).object.name).toBe("Written after projection");
      } finally {
        target.close();
      }
    } finally {
      await controller.close({ release: true, flush: false });
    }
  });

  it("captures the cursor before projection when a write lands between those exact operations", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const local = await openWorkspace(sourceId);
    const writer = await openWorkspace(sourceId);
    const gapId = uuidv7();
    const readStats = local.serverStats.bind(local);
    let injected = false;
    local.serverStats = async () => {
      const stats = await readStats();
      if (!injected) {
        injected = true;
        await writer.submit("object.create", {
          objectId: gapId,
          parentId: rootId,
          isEmbedded: true,
          classIds: [],
          tagIds: [],
          contentAst: [{ type: "text", text: "Between cursor and projection" }],
        }, [gapId, rootId]);
      }
      return stats;
    };
    try {
      const { projection, cursor } = await captureSharedSpaceProjection(local, rootId);
      expect(projection.sharedNodeIds).toContain(gapId);
      expect((await readStats()).latestSeq).toBeGreaterThan(cursor);
    } finally {
      local.close();
      writer.close();
    }
  });

  it("rejects first-time move-in forward and reverse without poisoning ordinary moves", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const parentB = uuidv7();
    const existingChild = uuidv7();
    const forwardPrivate = uuidv7();
    const forwardPrivateChild = uuidv7();
    let source = await openWorkspace(sourceId);
    try {
      for (const [objectId, parentId, text] of [
        [parentB, rootId, "Parent B"],
        [existingChild, rootId, "Mirrored child"],
        [forwardPrivate, null, "Private move root"],
        [forwardPrivateChild, forwardPrivate, "Private move child"],
      ] as const) {
        await source.submit("object.create", {
          objectId,
          ...(parentId !== null ? { parentId } : {}),
          isEmbedded: parentId !== null,
          classIds: [],
          tagIds: [],
          contentAst: [{ type: "text", text }],
        }, [objectId]);
      }
    } finally {
      source.close();
    }
    const shared = await createSharedSpace({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      sourceWorkspaceId: sourceId,
      rootNodeId: rootId,
    });
    const forwardChild = uuidv7();
    source = await openWorkspace(sourceId);
    try {
      await source.submit("object.move", { objectId: forwardPrivate, parentId: rootId }, [forwardPrivate, rootId]);
      await source.submit("object.create", {
        objectId: forwardChild,
        parentId: rootId,
        isEmbedded: true,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "Forward ordinary move" }],
      }, [forwardChild, rootId]);
      await source.submit("object.move", { objectId: forwardChild, parentId: parentB }, [forwardChild, parentB]);
      await source.submit("object.move", { objectId: existingChild, parentId: parentB }, [existingChild, parentB]);
    } finally {
      source.close();
    }
    const reversePrivate = uuidv7();
    const reverseChild = uuidv7();
    const target = await openWorkspace(shared.sharedWorkspaceId);
    try {
      await target.submit("object.create", {
        objectId: reversePrivate,
        isEmbedded: false,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "Reverse private root" }],
      }, [reversePrivate]);
      await target.submit("object.move", { objectId: reversePrivate, parentId: rootId }, [reversePrivate, rootId]);
      await target.submit("object.create", {
        objectId: reverseChild,
        parentId: rootId,
        isEmbedded: true,
        classIds: [],
        tagIds: [],
        contentAst: [{ type: "text", text: "Reverse ordinary move" }],
      }, [reverseChild, rootId]);
      await target.submit("object.move", { objectId: reverseChild, parentId: parentB }, [reverseChild, parentB]);
    } finally {
      target.close();
    }
    const controller = await openSharedSpaceById(controllerOptions(shared.sharedSpaceId));
    try {
      await controller.start();
      expect(controller.rejected.map((item) => item.code)).toContain("OUT_OF_SCOPE");
      expect(controller.state.scope.sharedNodeIds).not.toContain(forwardPrivate);
      expect(controller.state.scope.sharedNodeIds).not.toContain(forwardPrivateChild);
      expect(controller.state.scope.sharedNodeIds).not.toContain(reversePrivate);
      const finalTarget = await openWorkspace(shared.sharedWorkspaceId);
      const finalSource = await openWorkspace(sourceId);
      try {
        expect(finalTarget.store.getNode(forwardChild)?.parent_id).toBe(parentB);
        expect(finalTarget.store.getNode(existingChild)?.parent_id).toBe(parentB);
        expect(finalSource.store.getNode(reverseChild)?.parent_id).toBe(parentB);
        expect(finalTarget.store.getNode(forwardPrivate)).toBeUndefined();
        expect(finalSource.store.getNode(reversePrivate)).toBeUndefined();
      } finally {
        finalTarget.close();
        finalSource.close();
      }
    } finally {
      await controller.close({ release: true, flush: false });
    }
  });

  it("uses copied hash and size for live asset.attach in both directions", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const shared = await createSharedSpace({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      sourceWorkspaceId: sourceId,
      rootNodeId: rootId,
    });
    const source = await openWorkspace(sourceId);
    const sourceAsset = await uploadAssetBytes(
      workspaceClient(sourceId),
      source,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 8]),
      "image/png",
      "forward.png",
    );
    await source.submit("asset.attach", attachPayload(sourceAsset, rootId), [rootId, sourceAsset.assetId]);
    source.close();
    const controller = await openSharedSpaceById(controllerOptions(shared.sharedSpaceId));
    try {
      await controller.start();
      expect(controller.state.scope).toHaveProperty("assetMetadata");
      expect(controller.rejected).toEqual([]);
      const target = await openWorkspace(shared.sharedWorkspaceId);
      const targetAssetRow = target.store.database.prepare("SELECT hash, size FROM node_asset WHERE node_id = ?").get(rootId) as { hash: string; size: number };
      const targetAssetId = controller.state.scope.assetIds![sourceAsset.assetId]!;
      const targetInfo = await assetInfo(shared.sharedWorkspaceId, targetAssetId);
      expect(targetAssetRow).toEqual({ hash: targetInfo.hash, size: targetInfo.size });
      expect(targetAssetRow.hash).not.toBe(sourceAsset.hash);
      const copiedBack = await uploadAssetBytes(
        workspaceClient(shared.sharedWorkspaceId),
        target,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]),
        "image/png",
        "reverse.png",
      );
      await target.submit("asset.attach", attachPayload(copiedBack, rootId), [rootId, copiedBack.assetId]);
      target.close();
      await controller.flush();
      const sourceCopyId = Object.entries(controller.state.scope.assetIds!).find(([, sharedId]) => sharedId === copiedBack.assetId)?.[0]!;
      const sourceCopyInfo = await assetInfo(sourceId, sourceCopyId);
      const reopenedSource = await openWorkspace(sourceId);
      let sourceCopyRow: { hash: string; size: number };
      try {
        sourceCopyRow = reopenedSource.store.database.prepare(
          "SELECT hash, size FROM node_asset WHERE node_id = ? AND asset_id = ?",
        ).get(rootId, sourceCopyId) as { hash: string; size: number };
      } finally {
        reopenedSource.close();
      }
      expect(sourceCopyRow).toEqual({ hash: sourceCopyInfo.hash, size: sourceCopyInfo.size });
      expect(sourceCopyRow.hash).not.toBe(copiedBack.hash);
    } finally {
      await controller.close({ release: true, flush: false });
    }
  });

  it.each(["x-notees-asset-iv", "x-notees-asset-key-epoch"])("rejects copied assets with missing %s", async (missingHeader) => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const shared = await createSharedSpace({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      sourceWorkspaceId: sourceId,
      rootNodeId: rootId,
    });
    const source = await openWorkspace(sourceId);
    const upload = await uploadAssetBytes(
      workspaceClient(sourceId),
      source,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10]),
      "image/png",
      "plain.png",
    );
    await source.submit("asset.attach", attachPayload(upload, rootId), [rootId, upload.assetId]);
    source.close();
    const realFetch = globalThis.fetch;
    const downloadUrl = `${baseUrl}/api/assets/${upload.assetId}`;
    const missingIv = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await realFetch(input, init);
      if (String(input) !== downloadUrl) return response;
      const headers = new Headers(response.headers);
      headers.delete(missingHeader);
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    });
    const controller = await openSharedSpaceById(controllerOptions(shared.sharedSpaceId));
    try {
      await expect(controller.start()).rejects.toThrow("declared key epoch and IV");
      const targetAssets = await workspaceClient(shared.sharedWorkspaceId).getJson<{ assets: unknown[] }>("/api/assets");
      expect(targetAssets.assets).toHaveLength(0);
    } finally {
      missingIv.mockRestore();
      await controller.close({ release: true, flush: false });
    }
  });

  it("resumes a partial asset-copy bootstrap without duplicating the completed copy", async () => {
    const { workspaceId: sourceId, rootId } = await createSource();
    const source = await openWorkspace(sourceId);
    const first = await uploadAssetBytes(
      workspaceClient(sourceId),
      source,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11]),
      "image/png",
      "first.png",
    );
    const second = await uploadAssetBytes(
      workspaceClient(sourceId),
      source,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 12]),
      "image/png",
      "second.png",
    );
    await source.submit("asset.attach", attachPayload(first, rootId), [rootId, first.assetId]);
    await source.submit("asset.attach", attachPayload(second, rootId), [rootId, second.assetId]);
    source.close();
    const record = await linkedTarget(sourceId, rootId);
    const { projection, cursor } = await projectionFor(sourceId, rootId);
    const controller = await SharedSpaceMirrorController.open({
      client,
      statePath: stateFile,
      stateKey: `default:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      record,
      mode: "read-write",
      projection,
      projectionCursor: cursor,
    });
    const realFetch = globalThis.fetch;
    const secondUrl = `${baseUrl}/api/assets/${second.assetId}`;
    const missingEpoch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await realFetch(input, init);
      if (String(input) !== secondUrl) return response;
      const headers = new Headers(response.headers);
      headers.delete("x-notees-asset-key-epoch");
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    });
    let firstCopyId = "";
    try {
      await expect(controller.start()).rejects.toThrow("declared key epoch and IV");
      expect(controller.state.bootstrapped).toBe(false);
      firstCopyId = controller.state.scope.assetIds![first.assetId]!;
      expect(firstCopyId).toBeDefined();
    } finally {
      missingEpoch.mockRestore();
      await controller.close({ release: true, flush: false });
    }
    const resumed = await openSharedSpaceById(controllerOptions(record.id));
    try {
      await resumed.start();
      expect(resumed.state.bootstrapped).toBe(true);
      expect(resumed.state.scope.assetIds![first.assetId]).toBe(firstCopyId);
      expect(resumed.state.scope.assetIds![second.assetId]).toBeDefined();
      const targetAssets = await workspaceClient(record.sharedWorkspaceId).getJson<{ assets: unknown[] }>("/api/assets");
      expect(targetAssets.assets).toHaveLength(2);
    } finally {
      await resumed.close({ release: true, flush: false });
    }
  });
});
