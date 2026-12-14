import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  b64uEncode,
  deriveMachineKey,
  encryptEnvelope,
  generateWorkspaceKey,
  importMasterKey,
  type Envelope,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
} from "@notees/protocol";
import { buildServer, defaultWorkspaceId } from "@notees/server";

import { run, type CliIo } from "../../src/cli.js";

export const API_KEY = `nk_${"c".repeat(32)}`;

export const HARNESS_EMAIL = "cli-ws@example.test";
export const HARNESS_PASSWORD = "correct horse battery staple";

/** The harness account's extractable master key (the custody install WRAPS
 * the master — the unwrap path's handle is non-extractable by construction). */
export async function harnessMasterKey(
  app: Awaited<ReturnType<typeof buildServer>>["app"],
  authHeaders: Record<string, string>,
): Promise<Awaited<ReturnType<typeof importMasterKey>>> {
  const unlock = await app.inject({
    method: "POST",
    url: "/api/auth/unlock",
    headers: authHeaders,
    payload: { email: HARNESS_EMAIL, password: HARNESS_PASSWORD },
  });
  const { bytes: masterBytes } = await unwrapMasterKeyWithBytes(HARNESS_PASSWORD, unlock.json().kdf);
  return importMasterKey(masterBytes, true);
}

/** Create a keyed workspace under the harness account's master key. */
export async function createKeyedWorkspace(
  app: Awaited<ReturnType<typeof buildServer>>["app"],
  authHeaders: Record<string, string>,
  masterKey: Awaited<ReturnType<typeof importMasterKey>>,
  name: string,
): Promise<string> {
  const workspaceKey = await generateWorkspaceKey();
  const created = await app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers: authHeaders,
    payload: { name, wrappedKey: await wrapWorkspaceKey(masterKey, workspaceKey) },
  });
  if (created.statusCode !== 201) {
    throw new Error(`harness workspace creation failed: HTTP ${created.statusCode}`);
  }
  return created.json().id as string;
}

/**
 * Mint a machine-custody API key — a CLI credential that opens any workspace
 * keyed under this master with NO password (the flow `notees auth unlock`
 * documents: the two-phase /api/api-keys custody install).
 */
export async function mintMachineCustodyKey(
  app: Awaited<ReturnType<typeof buildServer>>["app"],
  authHeaders: Record<string, string>,
  masterKey: Awaited<ReturnType<typeof importMasterKey>>,
): Promise<string> {
  const minted = await app.inject({
    method: "POST",
    url: "/api/api-keys",
    headers: authHeaders,
    payload: { name: "harness-machine" },
  });
  const { apiKey, token } = minted.json() as { apiKey: { id: string }; token: string };
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const machineKey = await importMasterKey(deriveMachineKey(token, salt));
  const install = await app.inject({
    method: "POST",
    url: `/api/api-keys/${apiKey.id}/custody`,
    headers: authHeaders,
    payload: { salt: b64uEncode(salt), wrappedMaster: await wrapWorkspaceKey(machineKey, masterKey) },
  });
  if (install.statusCode !== 204) {
    throw new Error(`harness custody install failed: HTTP ${install.statusCode}`);
  }
  return token;
}

/**
 * Key the default workspace and mint a machine-custody API key — the
 * harness's CLI credential. Since the E2EE-only removal the server seeds
 * nothing (no keyless shim): the harness workspace is keyed like every
 * workspace, and the CLI seeds its store client-side on first open (the
 * keyed bootstrap in local-workspace.ts).
 */
export async function keyWorkspaceForHarness(app: Awaited<ReturnType<typeof buildServer>>["app"]): Promise<string> {
  const json = { "content-type": "application/json" };
  let login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: json,
    payload: { email: HARNESS_EMAIL, password: HARNESS_PASSWORD },
  });
  if (login.statusCode === 401) {
    login = await app.inject({
      method: "POST",
      url: "/api/setup",
      headers: json,
      payload: { email: HARNESS_EMAIL, password: HARNESS_PASSWORD },
    });
  }
  if (![200, 201].includes(login.statusCode)) {
    throw new Error(`harness account provisioning failed: HTTP ${login.statusCode}`);
  }
  const session = login.json().token as string;
  const authHeaders = { authorization: `Bearer ${session}`, ...json };

  const masterKey = await harnessMasterKey(app, authHeaders);
  const workspaceKey = await generateWorkspaceKey();
  const putKey = await app.inject({
    method: "PUT",
    url: `/api/workspaces/${defaultWorkspaceId()}/key`,
    headers: authHeaders,
    payload: { wrappedKey: await wrapWorkspaceKey(masterKey, workspaceKey) },
  });
  if (![200, 204].includes(putKey.statusCode)) {
    throw new Error(`harness workspace keying failed: HTTP ${putKey.statusCode}`);
  }
  return mintMachineCustodyKey(app, authHeaders, masterKey);
}

export class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdout = { write: (chunk: string) => { this.stdoutText += chunk; } };
  stderr = { write: (chunk: string) => { this.stderrText += chunk; } };
}

export interface Harness {
  app: Awaited<ReturnType<typeof buildServer>>["app"];
  server: import("node:net").Server;
  baseUrl: string;
  dataDir: string;
  stateFile: string;
  /** The machine-custody API key the CLI sessions ride (the keyed harness boot). */
  cliKey: string;
  runCli(...args: string[]): Promise<number>;
  seedObject(name: string, classIds: string[]): Promise<string>;
  seedProperty(objectId: string, schemaId: string, value: unknown): Promise<void>;
  close(): Promise<void>;
}

export async function bootServer(): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "notees-serve-test-"));
  const stateFile = join(dataDir, "cli-state.json");
  // The operator shell may export NOTEES_* defaults (the fleet host does) —
  // blank them for the harness run and point the CLI state file at the
  // harness temp dir, so stored defaults/credentials/stores from the
  // developer's real ~/.notees can never leak into the tests (mirrors
  // test/cli.test.ts). A fresh state dir also means the FIRST seeded CLI
  // call opens an empty store, so its bootstrap fires the server-side seed
  // shim (GET /api/classes) and the system classes enter the relay log
  // before any object is created.
  const savedEnv: Record<string, string | undefined> = {};
  process.env.NOTEES_STATE_FILE = stateFile;
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD"]) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  const { app } = await buildServer({
    dataDir,
    apiKey: API_KEY,
    port: 0,
    host: "127.0.0.1",
    logger: false,
    relayBatchPerMinute: 30_000,
    globalRequestsPerMinute: 10_000,
    maxMediaBytes: 50 * 1024 * 1024,
    maxDocumentBytes: 100 * 1024 * 1024,
    loginPerMinute: 1000,
    signupEnabled: false,
    shareReads: "envelope",
      resolverTimeoutMs: 10_000,
    corsOrigins: [],
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const server = app.server;
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  // The keyed harness boot: the default workspace carries a workspace_key
  // row and the CLI rides a machine-custody key — its bootstrap seeds the
  // store client-side (the server no longer seeds anything).
  const cliKey = await keyWorkspaceForHarness(app);
  const io = new Capture();
  const runCli = async (...args: string[]): Promise<number> => {
    io.stdoutText = "";
    io.stderrText = "";
    // The workspace flag is pinned to the test server's default workspace:
    // a host-stored default (or NOTEES_WORKSPACE env) must not leak into
    // the harness from the developer's real state file.
    return run(["--server", baseUrl, "--key", cliKey, "--workspace", defaultWorkspaceId(), ...args], io);
  };
  const seedObject = async (name: string, classIds: string[]): Promise<string> => {
    const code = await runCli("object", "create", "--name", name, ...classIds.flatMap((id) => ["--class", id]));
    if (code !== 0) throw new Error(`seedObject ${name} failed: ${io.stderrText}`);
    const id = io.stdoutText.trim().split("\n").pop() ?? "";
    io.stdoutText = "";
    return id;
  };
  const seedProperty = async (objectId: string, schemaId: string, value: unknown): Promise<void> => {
    // One property.set op carries ONE value (the applier validates text
    // schemas as a single string / {nodeId} ref); a multi-valued seed sets
    // each element at its own idx.
    const values = Array.isArray(value) ? value : [value];
    for (const [idx, element] of values.entries()) {
      const code = await runCli("object", "property", "set", objectId, schemaId, JSON.stringify(element), "--idx", String(idx));
      if (code !== 0) throw new Error(`seedProperty failed: ${io.stderrText}`);
      io.stdoutText = "";
    }
  };
  const close = async (): Promise<void> => {
    await app.close();
    server.close();
    delete process.env.NOTEES_STATE_FILE;
    for (const name of Object.keys(savedEnv)) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name]!;
    }
  };
  return { app, server, baseUrl, dataDir, stateFile, cliKey, runCli, seedObject, seedProperty, close };
}

/** Open a workspace's envelope key (the harness account's custody): tests
 * asserting on sealed wire envelopes decrypt them with this. */
export async function openHarnessWorkspaceKey(
  app: Awaited<ReturnType<typeof buildServer>>["app"],
  workspaceId: string,
): Promise<Awaited<ReturnType<typeof unwrapWorkspaceKey>>> {
  const json = { "content-type": "application/json" };
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: json,
    payload: { email: HARNESS_EMAIL, password: HARNESS_PASSWORD },
  });
  const session = login.json().token as string;
  const authHeaders = { authorization: `Bearer ${session}`, ...json };
  const keyRow = await app.inject({
    method: "GET",
    url: `/api/workspaces/${encodeURIComponent(workspaceId)}/key`,
    headers: authHeaders,
  });
  if (keyRow.statusCode !== 200) throw new Error(`harness key read failed: HTTP ${keyRow.statusCode}`);
  const masterKey = await harnessMasterKey(app, authHeaders);
  return unwrapWorkspaceKey(masterKey, (keyRow.json() as { wrappedKey: string }).wrappedKey);
}

type HarnessApp = Awaited<ReturnType<typeof buildServer>>["app"];
const workspaceKeys = new WeakMap<HarnessApp, Awaited<ReturnType<typeof generateWorkspaceKey>>>();

/** Unwrap the default harness workspace's key (cached per app) and seal test envelopes for /batch. */
export async function sealForHarness(app: HarnessApp, envelopes: Envelope[]): Promise<Envelope[]> {
  let workspaceKey = workspaceKeys.get(app);
  if (workspaceKey === undefined) {
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "content-type": "application/json" },
      payload: { email: HARNESS_EMAIL, password: HARNESS_PASSWORD },
    });
    const authHeaders = { authorization: `Bearer ${login.json().token as string}` };
    const masterKey = await harnessMasterKey(app, authHeaders);
    const keyRes = await app.inject({ method: "GET", url: `/api/workspaces/${defaultWorkspaceId()}/key`, headers: authHeaders });
    workspaceKey = await unwrapWorkspaceKey(masterKey, keyRes.json().wrappedKey as string);
    workspaceKeys.set(app, workspaceKey);
  }
  return Promise.all(envelopes.map((envelope) => encryptEnvelope(workspaceKey, envelope)));
}
