import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  generateWorkspaceKey,
  importMasterKey,
  unwrapMasterKeyWithBytes,
  wrapWorkspaceKey,
} from "@notees/protocol";
import { buildServer } from "@notees/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { run, type CliIo } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 120_000 });

class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdout = { write: (chunk: string) => { this.stdoutText += chunk; } };
  stderr = { write: (chunk: string) => { this.stderrText += chunk; } };
}

const OWNER_EMAIL = "cli-share-owner@example.test";
const RECIPIENT_EMAIL = "cli-share-recipient@example.test";
const PASSWORD = "correct horse battery staple";

let app: Awaited<ReturnType<typeof buildServer>>["app"];
let baseUrl: string;
let dataDir: string;
let stateFile: string;
const savedEnv: Record<string, string | undefined> = {};

async function api(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

async function cli(profile: string, workspaceId: string | undefined, ...args: string[]): Promise<Capture> {
  const io = new Capture();
  const code = await run(
    [
      "--server",
      baseUrl,
      "--profile",
      profile,
      ...(workspaceId !== undefined ? ["--workspace", workspaceId] : []),
      ...args,
    ],
    io,
  );
  expect(code, `${profile} ${args.join(" ")}: ${io.stderrText}`).toBe(EXIT.ok);
  return io;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "notees-cli-sharing-test-"));
  stateFile = join(dataDir, "state.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD"]) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  savedEnv.NOTEES_STATE_FILE = process.env.NOTEES_STATE_FILE;
  savedEnv.NOTEES_CONFIG_FILE = process.env.NOTEES_CONFIG_FILE;
  process.env.NOTEES_STATE_FILE = stateFile;
  process.env.NOTEES_CONFIG_FILE = join(dataDir, "config.json");
  ({ app } = await buildServer({
    dataDir,
    apiKey: `nk_${"s".repeat(32)}`,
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

describe("two-account shared workspace onboarding", () => {
  it("verifies recipient custody, syncs as an editor, and continues across a key rotation", async () => {
    const ownerSetup = await api("/setup", {
      method: "POST",
      body: { email: OWNER_EMAIL, password: PASSWORD, displayName: "Owner" },
    });
    expect(ownerSetup.status).toBe(201);
    const recipientSetup = await api("/auth/signup", {
      method: "POST",
      body: { email: RECIPIENT_EMAIL, password: PASSWORD, displayName: "Recipient" },
    });
    expect(recipientSetup.status).toBe(201);
    const ownerToken = ownerSetup.body.token as string;

    const unlock = await api("/auth/unlock", {
      method: "POST",
      token: ownerToken,
      body: { email: OWNER_EMAIL, password: PASSWORD },
    });
    const { bytes: masterBytes } = await unwrapMasterKeyWithBytes(PASSWORD, unlock.body.kdf);
    const master = await importMasterKey(masterBytes, true);
    const workspaceKey = await generateWorkspaceKey();
    const created = await api("/workspaces", {
      method: "POST",
      token: ownerToken,
      body: { name: "CLI shared workspace", wrappedKey: await wrapWorkspaceKey(master, workspaceKey) },
    });
    expect(created.status).toBe(201);
    const workspaceId = created.body.id as string;

    await cli("owner", undefined, "auth", "login", "--email", OWNER_EMAIL, "--password", PASSWORD);
    await cli("recipient", undefined, "auth", "login", "--email", RECIPIENT_EMAIL, "--password", PASSWORD);
    const ownerKey = await cli("owner", undefined, "--json", "auth", "key", "show");
    const recipientKey = await cli("recipient", undefined, "--json", "auth", "key", "show");
    expect(JSON.parse(ownerKey.stdoutText).fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(recipientKey.stdoutText).fingerprint).not.toBe(JSON.parse(ownerKey.stdoutText).fingerprint);

    const invited = await cli(
      "owner",
      workspaceId,
      "--json",
      "workspace",
      "invite",
      workspaceId,
      RECIPIENT_EMAIL,
      "--role",
      "editor",
    );
    const invitation = JSON.parse(invited.stdoutText).invitation as { id: string; status: string };
    expect(invitation.status).toBe("awaiting-key");
    const incomingBefore = await cli("recipient", undefined, "--json", "workspace", "invitations");
    expect(JSON.parse(incomingBefore.stdoutText).invitations[0].wraps).toEqual([]);

    await cli("owner", workspaceId, "workspace", "handoff", workspaceId, invitation.id);
    const incoming = await cli("recipient", undefined, "--json", "workspace", "invitations");
    expect(JSON.parse(incoming.stdoutText).invitations[0].wraps[0].recipientId).toBe(recipientSetup.body.user.id);
    const accepted = await cli("recipient", undefined, "--json", "workspace", "accept", invitation.id);
    expect(JSON.parse(accepted.stdoutText)).toMatchObject({ accepted: true, workspaceId, role: "editor" });
    const members = await cli("recipient", workspaceId, "--json", "workspace", "members", workspaceId);
    expect(JSON.parse(members.stdoutText).members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: OWNER_EMAIL, role: "owner" }),
        expect.objectContaining({ email: RECIPIENT_EMAIL, role: "editor" }),
      ]),
    );

    const recipientCreated = await cli(
      "recipient",
      workspaceId,
      "--json",
      "object",
      "create",
      "--name",
      "recipient-before-rotation",
    );
    const beforeId = JSON.parse(recipientCreated.stdoutText).id as string;
    const ownerRead = await cli("owner", workspaceId, "--json", "object", "get", beforeId);
    expect(JSON.parse(ownerRead.stdoutText).object.name).toBe("recipient-before-rotation");

    const source = join(dataDir, "shared.png");
    writeFileSync(source, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
    const uploaded = await cli("owner", workspaceId, "--json", "asset", "add", source);
    const assetId = JSON.parse(uploaded.stdoutText).assetId as string;
    const downloaded = join(dataDir, "downloaded.png");
    await cli("recipient", workspaceId, "asset", "get", assetId, "--output", downloaded);
    expect(readFileSync(downloaded)).toEqual(readFileSync(source));

    const rotated = await cli("owner", workspaceId, "--json", "workspace", "rotate", workspaceId);
    expect(JSON.parse(rotated.stdoutText)).toMatchObject({ previousEpoch: 0, currentEpoch: 1, recipients: 2 });
    const ownerCreated = await cli("owner", workspaceId, "--json", "object", "create", "--name", "owner-after-rotation");
    const afterId = JSON.parse(ownerCreated.stdoutText).id as string;
    const recipientRead = await cli("recipient", workspaceId, "--json", "object", "get", afterId);
    expect(JSON.parse(recipientRead.stdoutText).object.name).toBe("owner-after-rotation");
    const recipientStillReads = await cli("recipient", workspaceId, "--json", "object", "get", beforeId);
    expect(JSON.parse(recipientStillReads.stdoutText).object.name).toBe("recipient-before-rotation");
    const ownerStillReads = await cli("owner", workspaceId, "--json", "object", "get", beforeId);
    expect(JSON.parse(ownerStillReads.stdoutText).object.name).toBe("recipient-before-rotation");
    const ownerOldAsset = join(dataDir, "owner-old-download.png");
    await cli("owner", workspaceId, "asset", "get", assetId, "--output", ownerOldAsset);
    expect(readFileSync(ownerOldAsset)).toEqual(readFileSync(source));

    const rotatedUpload = await cli("recipient", workspaceId, "--json", "asset", "add", source);
    const rotatedAssetId = JSON.parse(rotatedUpload.stdoutText).assetId as string;
    const rotatedDownload = join(dataDir, "rotated-download.png");
    await cli("owner", workspaceId, "asset", "get", rotatedAssetId, "--output", rotatedDownload);
    expect(readFileSync(rotatedDownload)).toEqual(readFileSync(source));
    const custody = await api(`/workspaces/${workspaceId}/keys`, { token: recipientSetup.body.token });
    expect(custody.body.currentEpoch).toBe(1);
    expect(custody.body.wraps.map((wrap: { keyEpoch: number }) => wrap.keyEpoch)).toEqual([0, 1]);
  });
});
