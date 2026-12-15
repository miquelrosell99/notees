import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateWorkspaceKey, importMasterKey, unwrapMasterKeyWithBytes, wrapWorkspaceKey } from "@notees/protocol";
import { buildServer } from "@notees/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ApiClient } from "../src/client.js";
import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";
import { openSharedSpaceById, type SharedSpaceMirrorController } from "../src/shared-space-runtime.js";
import { serverState } from "../src/state.js";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 180_000 });

class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdout = { write: (chunk: string) => { this.stdoutText += chunk; } };
  stderr = { write: (chunk: string) => { this.stderrText += chunk; } };
}

const OWNER_EMAIL = "cli-live-owner@example.test";
const RECIPIENT_EMAIL = "cli-live-recipient@example.test";
const PASSWORD = "correct horse battery staple";

let app: Awaited<ReturnType<typeof buildServer>>["app"];
let baseUrl: string;
let dataDir: string;
let stateFile: string;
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

async function invoke(profile: string, workspaceId: string | undefined, ...args: string[]): Promise<{ code: number; io: Capture }> {
  const io = new Capture();
  const code = await run([
    "--server", baseUrl,
    "--profile", profile,
    ...(workspaceId !== undefined ? ["--workspace", workspaceId] : []),
    ...args,
  ], io);
  return { code, io };
}

async function cli(profile: string, workspaceId: string | undefined, ...args: string[]): Promise<Capture> {
  const { code, io } = await invoke(profile, workspaceId, ...args);
  expect(code, `${profile} ${args.join(" ")}: ${io.stderrText}`).toBe(EXIT.ok);
  return io;
}

async function eventually(runCheck: () => Promise<void>): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      await runCheck();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "notees-cli-live-share-test-"));
  stateFile = join(dataDir, "state.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD", "NOTEES_STATE_FILE", "NOTEES_CONFIG_FILE"]) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  process.env.NOTEES_STATE_FILE = stateFile;
  process.env.NOTEES_CONFIG_FILE = join(dataDir, "config.json");
  ({ app } = await buildServer({
    dataDir,
    apiKey: `nk_${"l".repeat(32)}`,
    port: 0,
    host: "127.0.0.1",
    logger: false,
    relayBatchPerMinute: 30_000,
    globalRequestsPerMinute: 10_000,
    maxMediaBytes: 50 * 1024 * 1024,
    maxDocumentBytes: 100 * 1024 * 1024,
    loginPerMinute: 1000,
    signupEnabled: true,
    resolverTimeoutMs: 10_000,
    corsOrigins: [],
  }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("isolated shared-space live mirror", () => {
  it("bootstraps, mirrors both ways with independent keys, and recovers without duplicates", async () => {
    const ownerSetup = await api("/setup", { method: "POST", body: { email: OWNER_EMAIL, password: PASSWORD, displayName: "Owner" } });
    const recipientSetup = await api("/auth/signup", { method: "POST", body: { email: RECIPIENT_EMAIL, password: PASSWORD, displayName: "Recipient" } });
    const ownerToken = ownerSetup.body.token as string;
    const recipientToken = recipientSetup.body.token as string;
    const unlock = await api("/auth/unlock", { method: "POST", token: ownerToken, body: { email: OWNER_EMAIL, password: PASSWORD } });
    const { bytes: masterBytes } = await unwrapMasterKeyWithBytes(PASSWORD, unlock.body.kdf);
    const master = await importMasterKey(masterBytes, true);
    const sourceKey = await generateWorkspaceKey();
    const created = await api("/workspaces", {
      method: "POST",
      token: ownerToken,
      body: { name: "Private source", wrappedKey: await wrapWorkspaceKey(master, sourceKey) },
    });
    const sourceId = created.body.id as string;

    await cli("owner", undefined, "auth", "login", "--email", OWNER_EMAIL, "--password", PASSWORD);
    await cli("recipient", undefined, "auth", "login", "--email", RECIPIENT_EMAIL, "--password", PASSWORD);
    await cli("recipient", undefined, "auth", "key", "show");
    const rootId = JSON.parse((await cli("owner", sourceId, "--json", "object", "create", "--name", "Shared root")).stdoutText).id as string;
    const childId = JSON.parse((await cli("owner", sourceId, "--json", "object", "create", "--name", "Shared child", "--parent", rootId)).stdoutText).id as string;
    const privateId = JSON.parse((await cli("owner", sourceId, "--json", "object", "create", "--name", "Private sibling")).stdoutText).id as string;
    const schemaId = JSON.parse((await cli("owner", sourceId, "--json", "property", "create", "sharedText", "--type", "text")).stdoutText).propertySchema.id as string;
    await cli("owner", sourceId, "object", "property", "set", childId, schemaId, JSON.stringify("initial property"), "--idx", "0");
    const sourceAssetPath = join(dataDir, "source.png");
    writeFileSync(sourceAssetPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 3, 2, 1]));
    const sourceAssetId = JSON.parse((await cli("owner", sourceId, "--json", "asset", "add", sourceAssetPath, "--object", childId)).stdoutText).assetId as string;

    const shared = JSON.parse((await cli(
      "owner", sourceId, "--json", "workspace", "share", "create", sourceId, rootId, "--name", "Isolated target",
    )).stdoutText) as { sharedSpaceId: string; sharedWorkspaceId: string; copiedAssets: Record<string, string> };
    const targetId = shared.sharedWorkspaceId;
    expect(targetId).not.toBe(sourceId);
    expect(shared.copiedAssets[sourceAssetId]).toBeDefined();
    expect(shared.copiedAssets[sourceAssetId]).not.toBe(sourceAssetId);

    const invited = JSON.parse((await cli("owner", targetId, "--json", "workspace", "invite", targetId, RECIPIENT_EMAIL, "--role", "editor")).stdoutText).invitation as { id: string };
    await cli("owner", targetId, "workspace", "handoff", targetId, invited.id);
    await cli("recipient", undefined, "workspace", "accept", invited.id);
    expect((await cli("recipient", targetId, "--json", "object", "get", childId)).stdoutText).toContain("Shared child");
    expect((await invoke("recipient", targetId, "--json", "object", "get", privateId)).code).toBe(EXIT.domain);
    expect((await api(`/workspaces/${sourceId}/keys`, { token: recipientToken })).status).toBe(404);
    const forbiddenSource = await fetch(`${baseUrl}/api/relay/v2/catch-up`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": recipientToken },
      body: JSON.stringify({ workspaceId: sourceId, afterSeq: 0, limit: 10 }),
    });
    expect([403, 404]).toContain(forbiddenSource.status);
    const targetAssetPath = join(dataDir, "target.png");
    await cli("recipient", targetId, "asset", "get", shared.copiedAssets[sourceAssetId]!, "--output", targetAssetPath);
    expect(readFileSync(targetAssetPath)).toEqual(readFileSync(sourceAssetPath));

    const ownerCredential = serverState(stateFile, `owner:${baseUrl}`).credential!;
    const controllerOptions = {
      client: new ApiClient({ server: baseUrl, apiKey: ownerCredential.token, statePath: stateFile, stateKey: `owner:${baseUrl}` }),
      statePath: stateFile,
      stateKey: `owner:${baseUrl}`,
      storeDir: join(dataDir, "stores"),
      sharedSpaceId: shared.sharedSpaceId,
    };
    let controller: SharedSpaceMirrorController = await openSharedSpaceById(controllerOptions);
    await controller.start();
    const contender = await openSharedSpaceById(controllerOptions);
    await expect(contender.start()).rejects.toThrow("different leader");
    await contender.close({ release: false, flush: false });

    const reverseId = JSON.parse((await cli("recipient", targetId, "--json", "object", "create", "--name", "Recipient descendant", "--parent", rootId)).stdoutText).id as string;
    await eventually(async () => {
      expect((await cli("owner", sourceId, "--json", "object", "get", reverseId)).stdoutText).toContain("Recipient descendant");
    });
    const forwardId = JSON.parse((await cli("owner", sourceId, "--json", "object", "create", "--name", "Owner descendant", "--parent", rootId)).stdoutText).id as string;
    await eventually(async () => {
      expect((await cli("recipient", targetId, "--json", "object", "get", forwardId)).stdoutText).toContain("Owner descendant");
    });

    await cli("owner", sourceId, "object", "update", rootId, "--name", "Owner root edit");
    await eventually(async () => {
      expect((await cli("recipient", targetId, "--json", "object", "get", rootId)).stdoutText).toContain("Owner root edit");
    });
    await cli("recipient", targetId, "object", "update", childId, "--name", "Recipient child edit");
    await eventually(async () => {
      expect((await cli("owner", sourceId, "--json", "object", "get", childId)).stdoutText).toContain("Recipient child edit");
    });
    await cli("owner", sourceId, "object", "property", "set", childId, schemaId, JSON.stringify("owner property edit"), "--idx", "0");
    await eventually(async () => {
      expect((await cli("recipient", targetId, "--json", "object", "get", childId)).stdoutText).toContain("owner property edit");
    });
    await cli("recipient", targetId, "object", "property", "set", childId, schemaId, JSON.stringify("recipient property edit"), "--idx", "0");
    await eventually(async () => {
      expect((await cli("owner", sourceId, "--json", "object", "get", childId)).stdoutText).toContain("recipient property edit");
    });

    const liveSourcePath = join(dataDir, "live-source.png");
    writeFileSync(liveSourcePath, readFileSync(sourceAssetPath));
    const liveSourceAssetId = JSON.parse((await cli("owner", sourceId, "--json", "asset", "add", liveSourcePath, "--object", childId)).stdoutText).assetId as string;
    let copiedLiveSourceId = "";
    await eventually(async () => {
      const assets = JSON.parse((await cli("recipient", targetId, "--json", "asset", "list")).stdoutText).assets as Array<{ assetId: string; originalName: string }>;
      copiedLiveSourceId = assets.find((asset) => asset.originalName === "live-source.png")?.assetId ?? "";
      expect(copiedLiveSourceId).not.toBe("");
    });
    expect(copiedLiveSourceId).not.toBe(liveSourceAssetId);
    const liveTargetPath = join(dataDir, "live-target.png");
    writeFileSync(liveTargetPath, readFileSync(sourceAssetPath));
    const liveTargetAssetId = JSON.parse((await cli("recipient", targetId, "--json", "asset", "add", liveTargetPath, "--object", childId)).stdoutText).assetId as string;
    let copiedLiveTargetId = "";
    await eventually(async () => {
      const assets = JSON.parse((await cli("owner", sourceId, "--json", "asset", "list")).stdoutText).assets as Array<{ assetId: string; originalName: string }>;
      copiedLiveTargetId = assets.find((asset) => asset.originalName === "live-target.png")?.assetId ?? "";
      expect(copiedLiveTargetId).not.toBe("");
    });
    expect(copiedLiveTargetId).not.toBe(liveTargetAssetId);

    await cli("owner", sourceId, "object", "delete", childId, "--yes");
    await eventually(async () => {
      const listing = await cli("recipient", targetId, "--json", "object", "list", "--parent", rootId);
      expect(listing.stdoutText).not.toContain(childId);
    });
    await cli("owner", sourceId, "object", "restore", childId);
    await eventually(async () => {
      expect((await cli("recipient", targetId, "--json", "object", "get", childId)).stdoutText).toContain("Recipient child edit");
    });

    await controller.close({ release: false, flush: false });
    const offlineId = JSON.parse((await cli("recipient", targetId, "--json", "object", "create", "--name", "Offline descendant", "--parent", rootId)).stdoutText).id as string;
    await cli("owner", sourceId, "object", "update", rootId, "--name", "Offline owner edit");
    await api(`/shared-spaces/${shared.sharedSpaceId}/leader`, {
      method: "DELETE",
      token: ownerToken,
      body: { leaderId: controller.leaderId },
    });
    controller = await openSharedSpaceById(controllerOptions);
    await controller.start();
    await eventually(async () => {
      expect((await cli("owner", sourceId, "--json", "object", "get", offlineId)).stdoutText).toContain("Offline descendant");
      expect((await cli("recipient", targetId, "--json", "object", "get", rootId)).stdoutText).toContain("Offline owner edit");
    });
    await controller.flush();
    const sourceSeq = (await api("/relay/v2/stats?workspaceId=" + sourceId, { token: ownerToken })).body.latestSeq;
    const targetSeq = (await api("/relay/v2/stats?workspaceId=" + targetId, { token: ownerToken })).body.latestSeq;
    await controller.flush();
    expect((await api("/relay/v2/stats?workspaceId=" + sourceId, { token: ownerToken })).body.latestSeq).toBe(sourceSeq);
    expect((await api("/relay/v2/stats?workspaceId=" + targetId, { token: ownerToken })).body.latestSeq).toBe(targetSeq);
    await controller.close({ release: true, flush: false });
    expect((await api(`/shared-spaces/${shared.sharedSpaceId}/state`, { token: ownerToken })).body.leader).toBeNull();
    const rejectedId = JSON.parse((await cli(
      "owner", targetId, "--json", "object", "create", "--name", "Out of scope shared edit",
    )).stdoutText).id as string;
    const rejectedRun = await cli("owner", sourceId, "--json", "workspace", "share", "run", shared.sharedSpaceId, "--once");
    const rejectedBody = JSON.parse(rejectedRun.stdoutText) as {
      rejected: Array<{ code: string; envelope: { payload: { objectId: string } } }>;
    };
    expect(rejectedBody.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "ROOT_ESCAPE", envelope: expect.objectContaining({ payload: expect.objectContaining({ objectId: rejectedId }) }) }),
    ]));
    expect((await invoke("owner", sourceId, "--json", "object", "get", rejectedId)).code).toBe(EXIT.domain);

    const readerRootId = JSON.parse((await cli("owner", sourceId, "--json", "object", "create", "--name", "Reader root")).stdoutText).id as string;
    const readerShare = JSON.parse((await cli(
      "owner", sourceId, "--json", "workspace", "share", "create", sourceId, readerRootId, "--mode", "read",
    )).stdoutText) as { sharedSpaceId: string; sharedWorkspaceId: string };
    const reverseReaderId = JSON.parse((await cli(
      "owner", readerShare.sharedWorkspaceId, "--json", "object", "create", "--name", "Reader reverse stays local", "--parent", readerRootId,
    )).stdoutText).id as string;
    await cli("owner", sourceId, "--json", "workspace", "share", "run", readerShare.sharedSpaceId, "--once");
    expect((await invoke("owner", sourceId, "--json", "object", "get", reverseReaderId)).code).toBe(EXIT.domain);
    const forwardReaderId = JSON.parse((await cli(
      "owner", sourceId, "--json", "object", "create", "--name", "Reader forward converges", "--parent", readerRootId,
    )).stdoutText).id as string;
    await cli("owner", sourceId, "--json", "workspace", "share", "run", readerShare.sharedSpaceId, "--once");
    expect((await cli("owner", readerShare.sharedWorkspaceId, "--json", "object", "get", forwardReaderId)).stdoutText).toContain("Reader forward converges");
  });
});
