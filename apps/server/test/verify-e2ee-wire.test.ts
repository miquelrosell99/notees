/**
 * verify-e2ee-wire — the trustless E2EE wire verification script, end to end.
 *
 * Stages a REAL server with a sealed workspace (a genuine wrap minted under
 * the account's master key, envelopes sealed with encryptEnvelope) and a
 * LEAKY one (keyed at creation, but one plaintext envelope sits in its log —
 * the pre-migration-history violation class), then spawns the script over
 * HTTP:
 *
 *  - the sealed workspace alone → VERIFY-E2EE-PASS, every envelope decrypted
 *    and schema-validated, ZERO plaintext
 *  - both workspaces → VERIFY-E2EE-FAIL naming the plaintext payload in the
 *    keyed-but-leaky workspace (the honest negative arm)
 *  - a wrong password → the verifier fail-fast, before any claim
 *  - --max-envelopes truncates honestly and still passes the scoped run
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  accountAgreementPublicKeyFingerprint,
  encryptEnvelope,
  generateAccountAgreementKeyPair,
  generateWorkspaceKey,
  newEnvelope,
  exportAccountAgreementPrivateKey,
  exportAccountAgreementPublicKey,
  unwrapMasterKey,
  wrapAccountAgreementPrivateKey,
  wrapWorkspaceKey,
  wrapWorkspaceKeyForRecipient,
  type KdfRecord,
} from "@notees/protocol";

import { makeTestServer, ingest, pagePayload, closeTestServer, type TestServer } from "./helpers";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSX = join(REPO_ROOT, "apps", "server", "node_modules", ".bin", "tsx");
const SCRIPT = "../../scripts/verify-e2ee-wire.mts";

const EMAIL = "verify@example.com";
const PASSWORD = "wire-verify-password-1";

let server: TestServer | null = null;
let base = "";
let sealedWorkspaceId = "";
let leakyWorkspaceId = "";
let ownerToken = "";
let ownerMaster: Awaited<ReturnType<typeof unwrapMasterKey>> | null = null;
let ownerUserId = "";

// ASYNC spawn is load-bearing: the server under test listens IN THIS PROCESS,
// and a synchronous execFileSync would block the event loop and deadlock the
// spawned script's HTTP calls against a server that can never answer.
const execFileAsync = promisify(execFile);

async function runScript(
  args: string[],
  password: string,
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout } = await execFileAsync(
      TSX,
      [SCRIPT, "--server", base, "--email", EMAIL, ...args],
      {
        cwd: join(REPO_ROOT, "apps", "server"),
        encoding: "utf8",
        timeout: 120_000,
        env: { ...process.env, NOTEES_VERIFY_TEST_PASSWORD: password },
      },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return {
      status: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

beforeAll(async () => {
  server = await makeTestServer();
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (server.app.server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  const setup = await server.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email: EMAIL, password: PASSWORD },
  });
  expect(setup.statusCode).toBe(201);
  const { token, kdf } = setup.json() as { token: string; kdf: KdfRecord };
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };

  // The genuine custody chain: unwrap the account master from the setup kdf,
  // mint a workspace key, wrap it under the master — the exact bundle a
  // client would send.
  const master = await unwrapMasterKey(PASSWORD, kdf);
  ownerToken = token;
  ownerMaster = master;
  ownerUserId = setup.json().user.id as string;
  const workspaceKey = await generateWorkspaceKey();
  const wrappedKey = await wrapWorkspaceKey(master, workspaceKey);

  const sealed = await server.app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers,
    payload: { name: "sealed", wrappedKey },
  });
  expect(sealed.statusCode).toBe(201);
  sealedWorkspaceId = (sealed.json() as { id: string }).id;

  const sealedEnvelopes = [];
  for (const title of ["alpha", "beta", "gamma"]) {
    sealedEnvelopes.push(
      await encryptEnvelope(
        workspaceKey,
        newEnvelope({
          workspaceId: sealedWorkspaceId,
          actorId: "99999999-8888-4777-8666-555555555555",
          deviceId: "verify-device",
          client: "test",
          hlc: { physical: 1_700_000_000_000 + sealedEnvelopes.length, logical: 0 },
          affectedNodeIds: [],
          opType: "object.create",
          payload: pagePayload(title),
        }),
      ),
    );
  }
  // The registry is not all bare objects — object.update ends in .refine()
  // (a ZodEffects), the exact shape that broke the first live run's
  // .strict() call. It must verify like any other op.
  sealedEnvelopes.push(
    await encryptEnvelope(
      workspaceKey,
      newEnvelope({
        workspaceId: sealedWorkspaceId,
        actorId: "99999999-8888-4777-8666-555555555555",
        deviceId: "verify-device",
        client: "test",
        hlc: { physical: 1_700_000_000_010, logical: 0 },
        affectedNodeIds: [],
        opType: "object.update",
        payload: { objectId: crypto.randomUUID(), isEmbedded: false },
      }),
    ),
  );
  const sealedIngest = await ingest(server, sealedEnvelopes);
  expect(sealedIngest.statusCode).toBe(200);

  // The leaky workspace: keyed at creation like any workspace, but ONE
  // plaintext envelope sits in its log — the violation class the verifier
  // exists to catch (pre-migration history that migrate-e2ee.mts has not
  // sealed yet). Stage that historical row directly: new HTTP plaintext
  // ingest is refused on a keyed workspace.
  const leakyKey = await generateWorkspaceKey();
  const leakyWrapped = await wrapWorkspaceKey(master, leakyKey);
  const leaky = await server.app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers,
    payload: { name: "leaky", wrappedKey: leakyWrapped },
  });
  expect(leaky.statusCode).toBe(201);
  leakyWorkspaceId = (leaky.json() as { id: string }).id;
  const leakyEnvelope = newEnvelope({
    workspaceId: leakyWorkspaceId,
    actorId: "99999999-8888-4777-8666-555555555555",
    deviceId: "verify-device",
    client: "test",
    hlc: { physical: 1_700_000_000_200, logical: 0 },
    affectedNodeIds: [],
    opType: "object.create",
    payload: pagePayload("exposed"),
  });
  server.ctx.relay.ingest([leakyEnvelope]);
  expect(server.ctx.relay.hasEnvelope(leakyEnvelope.id)).toBe(true);
}, 120_000);

afterAll(async () => {
  if (server !== null) {
    await server.app.close();
    await closeTestServer(server);
    server = null;
  }
});

describe("verify-e2ee-wire (script)", () => {  it("the sealed workspace alone → VERIFY-E2EE-PASS, every envelope opened, ZERO plaintext", async () => {
    const result = await runScript(
      ["--workspace", sealedWorkspaceId, "--password-env", "NOTEES_VERIFY_TEST_PASSWORD"],
      PASSWORD,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("4 envelope(s), 4 decrypted+validated, 0 plaintext");
    expect(result.stdout).toContain("VERIFY-E2EE-PASS");
    expect(result.stdout).toContain("ZERO plaintext");
  });

  it("a plaintext envelope in a keyed workspace's log → VERIFY-E2EE-FAIL naming the exposure", async () => {
    const result = await runScript(["--password-env", "NOTEES_VERIFY_TEST_PASSWORD"], PASSWORD);
    expect(result.status).toBe(1);
    // The leaky workspace is keyed, but its plaintext envelope fails the run.
    expect(result.stdout).toContain("1 plaintext");
    expect(result.stdout).toContain("VERIFY-E2EE-FAIL");
    // The sealed workspace still reports its honest counts.
    expect(result.stdout).toContain("4 envelope(s), 4 decrypted+validated, 0 plaintext");
  });

  it("opens legacy epoch-0 and recipient epoch-1 ciphertext in one workspace", async () => {
    const workspaceId = crypto.randomUUID();
    const identity = await generateAccountAgreementKeyPair();
    const publicJwk = await exportAccountAgreementPublicKey(identity.publicKey);
    const privateJwk = await exportAccountAgreementPrivateKey(identity.privateKey);
    const wrappedPrivateJwk = await wrapAccountAgreementPrivateKey(ownerMaster!, identity.privateKey);
    const published = await server!.app.inject({
      method: "POST",
      url: "/api/auth/keys",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      payload: { publicJwk, wrappedPrivateJwk, fingerprint: accountAgreementPublicKeyFingerprint(publicJwk) },
    });
    expect(published.statusCode).toBe(201);

    const epochZeroKey = await generateWorkspaceKey();
    const recipientWrap = await wrapWorkspaceKeyForRecipient(identity.publicKey, epochZeroKey, {
      workspaceId,
      recipientId: ownerUserId,
      keyEpoch: 0,
    });
    const created = await server!.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      payload: { id: workspaceId, name: "mixed epochs", wrappedKey: await wrapWorkspaceKey(ownerMaster!, epochZeroKey), recipientWrap },
    });
    expect(created.statusCode).toBe(201);
    const epochZeroEnvelope = await encryptEnvelope(
      epochZeroKey,
      newEnvelope({
        workspaceId,
        actorId: "99999999-8888-4777-8666-555555555555",
        deviceId: "verify-device",
        client: "test",
        hlc: { physical: 1_700_000_000_300, logical: 0 },
        affectedNodeIds: [],
        opType: "object.create",
        payload: pagePayload("epoch zero"),
      }),
    );
    expect((await ingest(server!, [epochZeroEnvelope])).statusCode).toBe(200);

    const epochOneKey = await generateWorkspaceKey();
    const epochOneWrap = await wrapWorkspaceKeyForRecipient(identity.publicKey, epochOneKey, {
      workspaceId,
      recipientId: ownerUserId,
      keyEpoch: 1,
    });
    const rotated = await server!.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/key-epochs`,
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      payload: {
        expectedEpoch: 0,
        newEpoch: 1,
        wraps: [epochOneWrap],
        removeUserIds: [],
      },
    });
    expect(rotated.statusCode).toBe(200);
    const epochOneEnvelope = await encryptEnvelope(
      epochOneKey,
      newEnvelope({
        workspaceId,
        actorId: "99999999-8888-4777-8666-555555555555",
        deviceId: "verify-device",
        client: "test",
        hlc: { physical: 1_700_000_000_301, logical: 0 },
        affectedNodeIds: [],
        opType: "object.create",
        payload: pagePayload("epoch one"),
      }),
      1,
    );
    expect((await ingest(server!, [epochOneEnvelope])).statusCode).toBe(200);

    const result = await runScript(["--workspace", workspaceId, "--password-env", "NOTEES_VERIFY_TEST_PASSWORD"], PASSWORD);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 envelope(s), 2 decrypted+validated, 0 plaintext");
    expect(result.stdout).toContain("VERIFY-E2EE-PASS");
  });

  it("a wrong password → refused at login, before any claim", async () => {
    const result = await runScript(
      ["--workspace", sealedWorkspaceId, "--password-env", "NOTEES_VERIFY_TEST_PASSWORD"],
      "wrong-password",
    );
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/HTTP 401/);
    expect(result.stdout).not.toContain("VERIFY-E2EE-PASS");
  });

  it("--max-envelopes truncates honestly and the scoped run still passes", async () => {
    const result = await runScript(
      [
        "--workspace",
        sealedWorkspaceId,
        "--max-envelopes",
        "1",
        "--password-env",
        "NOTEES_VERIFY_TEST_PASSWORD",
      ],
      PASSWORD,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 envelope(s), 1 decrypted+validated, 0 plaintext");
    expect(result.stdout).toContain("TRUNCATED by --max-envelopes");
    expect(result.stdout).toContain("VERIFY-E2EE-PASS");
  });
}, 120_000);
