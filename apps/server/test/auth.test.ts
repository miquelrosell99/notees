/**
 * Account auth tests: the setup gate, login/logout, sessions, the workspace
 * list, and relay authorization for account principals (claim-on-first-write,
 * read denial for non-members) — with the operator API key kept as the
 * unrestricted legacy principal.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

import {
  b64uDecode,
  b64uEncode,
  createKdfRecord,
  deriveMachineKey,
  deriveRecoveryKey,
  generateMasterKey,
  importMasterKey,
  recoveryCodeIdOf,
  recoveryKeyVerifierOf,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
} from "@notees/protocol";

import { chainNodeIds, SYSTEM_PAGE_UUIDS } from "@notees/domain";

import { hashPassword } from "../src/auth.js";
import {
  closeTestServer,
  ingest,
  sealForWire,
  makeTestServer,
  pagePayload,
  testEnvelope,
  type TestServer,
} from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

async function setupAdmin(email = "admin@example.com", password = "admin-password-1") {
  const response = await server!.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email, password },
  });
  return response;
}

describe("setup gate", () => {
  it("server-info reports setupRequired on a fresh server and false after setup", async () => {
    server = await makeTestServer();
    const before = await server.app.inject({ method: "GET", url: "/api/server-info" });
    expect(before.statusCode).toBe(200);
    expect(before.json().setupRequired).toBe(true);

    const setup = await setupAdmin();
    expect(setup.statusCode).toBe(201);
    expect(setup.json().token).toMatch(/^nt_/);
    expect(setup.json().user.isAdmin).toBe(true);

    const after = await server.app.inject({ method: "GET", url: "/api/server-info" });
    expect(after.json().setupRequired).toBe(false);
  });

  it("setup is refused once any account exists", async () => {
    server = await makeTestServer();
    expect((await setupAdmin()).statusCode).toBe(201);
    const again = await server.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { email: "other@example.com", password: "admin-password-2" },
    });
    expect(again.statusCode).toBe(409);
  });

  it("setup claims the default workspace for the first account", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.statusCode).toBe(200);
    const ids = list.json().workspaces.map((ws: { id: string }) => ws.id);
    expect(ids).toContain(server.ctx.defaultWorkspace);
  });
});

describe("operator API key on the account-discovery routes", () => {
  it("GET /auth/me answers as the synthetic operator identity", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { "x-api-key": server.apiKey },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      id: "operator",
      email: "operator",
      isAdmin: true,
    });
  });

  it("GET /workspaces lists the whole directory, including relay-log-only workspaces", async () => {
    server = await makeTestServer();
    await setupAdmin();
    // A workspace with envelopes but no workspace row (the migrated/imported
    // shape) — the operator directory must surface it too. A real uuid: the
    // first-open seed sweep authors envelopes for it, and envelope validation
    // requires uuid workspace ids.
    const orphanId = crypto.randomUUID();
    const batch = await ingest(server, [
      testEnvelope({ workspaceId: orphanId, opType: "object.create", payload: pagePayload("orphan") }),
    ]);
    expect(batch.statusCode).toBe(200);

    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { "x-api-key": server.apiKey },
    });
    expect(list.statusCode).toBe(200);
    const workspaces = list.json().workspaces as Array<{ id: string; role: string }>;
    const ids = workspaces.map((ws) => ws.id);
    expect(ids).toContain(server.ctx.defaultWorkspace);
    expect(ids).toContain(orphanId);
    expect(workspaces.find((ws) => ws.id === orphanId)!.role).toBe("operator");
  });

  it("anonymous callers still get 401 on both discovery routes", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const me = await server.app.inject({ method: "GET", url: "/api/auth/me" });
    expect(me.statusCode).toBe(401);
    const list = await server.app.inject({ method: "GET", url: "/api/workspaces" });
    expect(list.statusCode).toBe(401);
  });

  it("mutating account routes still reject the operator key (prefs stay user-bound)", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const prefs = await server.app.inject({
      method: "GET",
      url: "/api/me/prefs",
      headers: { "x-api-key": server.apiKey },
    });
    expect(prefs.statusCode).toBe(401);
    const profile = await server.app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { "x-api-key": server.apiKey },
      payload: { displayName: "nope" },
    });
    expect(profile.statusCode).toBe(401);
  });
});

describe("env-gated signup", () => {
  async function signupUser(email = "user@example.com", password = "user-password-1") {
    return server!.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { email, password },
    });
  }

  it("server-info reports signupEnabled from the server config", async () => {
    server = await makeTestServer();
    const off = await server.app.inject({ method: "GET", url: "/api/server-info" });
    expect(off.json().signupEnabled).toBe(false);
    await closeTestServer(server);
    server = await makeTestServer({ signupEnabled: true });
    const on = await server.app.inject({ method: "GET", url: "/api/server-info" });
    expect(on.json().signupEnabled).toBe(true);
  });

  it("signup answers 404 when the flag is off — the surface does not exist", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const response = await signupUser();
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("not_found");
  });

  it("signup creates a non-admin account and a live session when enabled", async () => {
    server = await makeTestServer({ signupEnabled: true });
    await setupAdmin();
    const signup = await signupUser();
    expect(signup.statusCode).toBe(201);
    expect(signup.json().token).toMatch(/^nt_/);
    expect(signup.json().user.isAdmin).toBe(false);
    expect(signup.json().kdf.algorithm).toBe("scrypt");

    const token = signup.json().token as string;
    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().email).toBe("user@example.com");

    // The signup account starts workspace-less: the admin's default workspace
    // is membership-gated and is not claimed by registration.
    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.json().workspaces.map((ws: { id: string }) => ws.id)).not.toContain(
      server.ctx.defaultWorkspace,
    );
  });

  it("signup refuses a duplicate email with 409", async () => {
    server = await makeTestServer({ signupEnabled: true });
    await setupAdmin("admin@example.com", "admin-password-1");
    expect((await signupUser("admin@example.com")).statusCode).toBe(409);
    expect((await signupUser("user@example.com")).statusCode).toBe(201);
    expect((await signupUser("user@example.com")).statusCode).toBe(409);
  });

  it("signup validates the payload like setup does", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const short = await signupUser("user@example.com", "short");
    expect(short.statusCode).toBe(422);
    const badEmail = await server.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { email: "not-an-email", password: "user-password-1" },
    });
    expect(badEmail.statusCode).toBe(422);
  });

  it("a signup account can log in afterwards", async () => {
    server = await makeTestServer({ signupEnabled: true });
    await signupUser();
    const login = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "user@example.com", password: "user-password-1" },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.email).toBe("user@example.com");
  });
});

describe("login and sessions", () => {
  it("login returns a session that authenticates account routes", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const login = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().token as string;

    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().email).toBe("admin@example.com");
  });

  it("wrong password and unknown email both yield 401", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const wrongPw = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "wrong-password" },
    });
    expect(wrongPw.statusCode).toBe(401);
    const unknown = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "nobody@example.com", password: "admin-password-1" },
    });
    expect(unknown.statusCode).toBe(401);
  });

  it("logout revokes the session", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const out = await server.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(out.statusCode).toBe(200);
    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(401);
  });

  it("session-bound account routes still reject the operator API key (logout is session-only)", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const out = await server.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: server.authHeaders,
    });
    expect(out.statusCode).toBe(401);
  });
});

describe("relay authorization for accounts", () => {
  it("a session token works as the relay credential", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const env = testEnvelope({ opType: "object.create", payload: { objectId: crypto.randomUUID(), isEmbedded: false, contentAst: [{ type: "text", text: "Via session" }] } });
    const response = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      payload: { envelopes: await sealForWire([env]) },
    });
    expect(response.statusCode).toBe(200);
  });

  it("first write claims an unclaimed workspace; a second account is denied", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin("one@example.com");
    const first = setup.json().token as string;
    const secondUser = server.ctx.auth.createUser({
      email: "two@example.com",
      passwordHash: await hashPassword("second-password-1"),
    });
    const second = server.ctx.auth.createSession(secondUser.id).token;

    const workspace = "22222222-3333-4444-8555-666666666666";
    // First account writes → claims the workspace.
    const env = testEnvelope({
      workspaceId: workspace,
      opType: "object.create",
      payload: { objectId: crypto.randomUUID(), isEmbedded: false, contentAst: [{ type: "text", text: "Claimed" }] },
    });
    const write = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", authorization: `Bearer ${first}` },
      payload: { envelopes: await sealForWire([env]) },
    });
    expect(write.statusCode).toBe(200);

    // Second account: read and write both denied.
    const read = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", authorization: `Bearer ${second}` },
      payload: { workspaceId: workspace, afterSeq: 0 },
    });
    expect(read.statusCode).toBe(403);
    const write2 = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", authorization: `Bearer ${second}` },
      payload: { envelopes: await sealForWire([env]) },
    });
    expect(write2.statusCode).toBe(403);
  });

  it("read (catch-up) is denied for a non-member", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const foreign = "22222222-3333-4444-8555-666666666666";
    // Seed the foreign workspace via the operator key, then attempt a read
    // with the account token (membership exists only on the default ws).
    await ingest(server, [
      testEnvelope({ workspaceId: foreign, opType: "object.create", payload: { objectId: crypto.randomUUID(), isEmbedded: false, contentAst: [{ type: "text", text: "Foreign" }] } }),
    ]);
    const response = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      payload: { workspaceId: foreign, afterSeq: 0 },
    });
    expect(response.statusCode).toBe(403);
  });

  it("the operator API key keeps unrestricted access", async () => {
    server = await makeTestServer();
    const foreign = "22222222-3333-4444-8555-666666666666";
    const response = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { workspaceId: foreign, afterSeq: 0 },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe("workspace delete", () => {
  it("DELETE removes the workspace and its data (owner only)", async () => {
    server = await makeTestServer();
    const owner = (await setupAdmin("owner@example.com")).json().token as string;
    const created = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${owner}` },
      payload: { name: "Doomed", wrappedKey: "ZG9vbWVk" },
    });
    const workspaceId = created.json().id as string;

    const memberUser = server.ctx.auth.createUser({
      email: "member@example.com",
      passwordHash: await hashPassword("member-password-1"),
    });
    const member = server.ctx.auth.createSession(memberUser.id).token;
    server.ctx.auth.addMember(workspaceId, memberUser.id, "member");

    // Non-owner member: forbidden.
    const byMember = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${member}` },
    });
    expect(byMember.statusCode).toBe(403);

    // Owner deletes.
    const deleted = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });

    // Gone from the owner's list; memberships went with it.
    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(list.json().workspaces.map((w: { id: string }) => w.id)).not.toContain(workspaceId);

    // A second delete no longer finds it (also for the ex-member).
    const again = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(again.statusCode).toBe(404);
    const byExMember = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${member}` },
    });
    expect(byExMember.statusCode).toBe(404);
  });
});

describe("workspace rename", () => {
  it("PATCH /workspaces/:id renames for the owner and refuses non-owners", async () => {
    server = await makeTestServer();
    const owner = (await setupAdmin("owner@example.com")).json().token as string;

    // A second account the owner adds as a plain (non-owner) member.
    const memberUser = server.ctx.auth.createUser({
      email: "member@example.com",
      passwordHash: await hashPassword("member-password-1"),
    });
    const member = server.ctx.auth.createSession(memberUser.id).token;

    const created = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${owner}` },
      payload: { name: "Old name", wrappedKey: "b2xk" },
    });
    expect(created.statusCode).toBe(201);
    const workspaceId = created.json().id as string;
    server.ctx.auth.addMember(workspaceId, memberUser.id, "member");

    // Non-owner member: forbidden.
    const byMember = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${member}` },
      payload: { name: "Hijacked" },
    });
    expect(byMember.statusCode).toBe(403);

    // Unrelated account: the workspace's existence is not revealed.
    const strangerUser = server.ctx.auth.createUser({
      email: "stranger@example.com",
      passwordHash: await hashPassword("stranger-password-1"),
    });
    const stranger = server.ctx.auth.createSession(strangerUser.id).token;
    const byStranger = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${stranger}` },
      payload: { name: "Hijacked" },
    });
    expect(byStranger.statusCode).toBe(404);

    // Owner: renamed, and the list reflects it.
    const renamed = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${owner}` },
      payload: { name: "New name" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toEqual({ id: workspaceId, name: "New name" });

    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${owner}` },
    });
    const entry = list
      .json()
      .workspaces.find((ws: { id: string }) => ws.id === workspaceId);
    expect(entry.name).toBe("New name");

    // Empty names are rejected outright.
    const empty = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${owner}` },
      payload: { name: "   " },
    });
    expect(empty.statusCode).toBe(422);
  });
});


describe("api keys", () => {
  it("minted keys authenticate as their owner and list workspaces", async () => {
    server = await makeTestServer();
    const session = (await setupAdmin()).json().token as string;
    const created = await server.app.inject({
      method: "POST",
      url: "/api/api-keys",
      headers: { authorization: `Bearer ${session}` },
      payload: { name: "laptop CLI" },
    });
    expect(created.statusCode).toBe(201);
    const key = created.json().token as string;
    expect(key).toMatch(/^nk_[A-Za-z0-9_-]{40}$/);
    expect(created.json().apiKey.prefix).toBe(key.slice(0, 12));

    const workspaces = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${key}` },
    });
    expect(workspaces.statusCode).toBe(200);
    expect(workspaces.json().workspaces.length).toBeGreaterThan(0);
  });

  it("key management is session-only; keys cannot mint keys", async () => {
    server = await makeTestServer();
    const session = (await setupAdmin()).json().token as string;
    const key = (
      await server.app.inject({
        method: "POST",
        url: "/api/api-keys",
        headers: { authorization: `Bearer ${session}` },
        payload: { name: "k" },
      })
    ).json().token as string;
    const denied = await server.app.inject({
      method: "POST",
      url: "/api/api-keys",
      headers: { authorization: `Bearer ${key}` },
      payload: { name: "nested" },
    });
    expect(denied.statusCode).toBe(401);
  });

  it("revoked keys stop authenticating; keys cannot manage themselves", async () => {
    server = await makeTestServer();
    const session = (await setupAdmin()).json().token as string;
    const created = await server.app.inject({
      method: "POST",
      url: "/api/api-keys",
      headers: { authorization: `Bearer ${session}` },
      payload: { name: "temp" },
    });
    const { id } = created.json().apiKey as { id: string };
    const key = created.json().token as string;

    const revoked = await server.app.inject({
      method: "DELETE",
      url: `/api/api-keys/${id}`,
      headers: { authorization: `Bearer ${session}` },
    });
    expect(revoked.statusCode).toBe(200);
    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${key}` },
    });
    expect(me.statusCode).toBe(401);
  });

  it("a key can revoke itself (the CLI logout path) but no other key", async () => {
    server = await makeTestServer();
    const session = (await setupAdmin()).json().token as string;
    const authHeaders = { authorization: `Bearer ${session}` };
    const self = (
      await server.app.inject({ method: "POST", url: "/api/api-keys", headers: authHeaders, payload: { name: "self" } })
    ).json() as { apiKey: { id: string }; token: string };
    const other = (
      await server.app.inject({ method: "POST", url: "/api/api-keys", headers: authHeaders, payload: { name: "other" } })
    ).json() as { apiKey: { id: string }; token: string };

    // Managing another key still demands an account session.
    const foreign = await server.app.inject({
      method: "DELETE",
      url: `/api/api-keys/${other.apiKey.id}`,
      headers: { authorization: `Bearer ${self.token}` },
    });
    expect(foreign.statusCode).toBe(401);

    // Self-revocation succeeds and kills the key immediately.
    const own = await server.app.inject({
      method: "DELETE",
      url: `/api/api-keys/${self.apiKey.id}`,
      headers: { authorization: `Bearer ${self.token}` },
    });
    expect(own.statusCode).toBe(200);
    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${self.token}` },
    });
    expect(me.statusCode).toBe(401);
    const otherMe = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${other.token}` },
    });
    expect(otherMe.statusCode).toBe(200);
  });

  it("an api key syncs the relay with its owner's memberships", async () => {
    server = await makeTestServer();
    const session = (await setupAdmin()).json().token as string;
    const key = (
      await server.app.inject({
        method: "POST",
        url: "/api/api-keys",
        headers: { authorization: `Bearer ${session}` },
        payload: { name: "sync" },
      })
    ).json().token as string;
    const env = testEnvelope({ opType: "object.create", payload: { objectId: crypto.randomUUID(), isEmbedded: false, contentAst: [{ type: "text", text: "Via key" }] } });
    const response = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      payload: { envelopes: await sealForWire([env]) },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe("machine-key custody", () => {
  it("two-phase mint → self-fetch → local unwrap reproduces the master; sessions/operator refused; idempotent install; revoke clears", async () => {
    server = await makeTestServer();
    const session = (await setupAdmin()).json().token as string;
    const authHeaders = { authorization: `Bearer ${session}` };

    // Phase 1: mint — the token shows once; the fresh key is human.
    const created = await server.app.inject({
      method: "POST",
      url: "/api/api-keys",
      headers: authHeaders,
      payload: { name: "ci bot" },
    });
    expect(created.statusCode).toBe(201);
    const { apiKey, token } = created.json() as { apiKey: { id: string; machine: boolean }; token: string };
    expect(apiKey.machine).toBe(false);

    // A human key has no custody record (404, existence unrevealed either way).
    const humanFetch = await server.app.inject({
      method: "GET",
      url: "/api/api-keys/self/custody",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(humanFetch.statusCode).toBe(404);

    // Phase 2: wrap the master under a key derived from the token, install.
    const master = await generateMasterKey();
    const masterBytes = new Uint8Array(await crypto.subtle.exportKey("raw", master));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const machineKey = await importMasterKey(deriveMachineKey(token, salt));
    const wrappedMaster = await wrapWorkspaceKey(machineKey, master);
    const install = await server.app.inject({
      method: "POST",
      url: `/api/api-keys/${apiKey.id}/custody`,
      headers: authHeaders,
      payload: { salt: b64uEncode(salt), wrappedMaster },
    });
    expect(install.statusCode).toBe(204);

    // The listing now marks the key a machine key.
    const list = await server.app.inject({ method: "GET", url: "/api/api-keys", headers: authHeaders });
    const row = (list.json().apiKeys as Array<{ id: string; machine: boolean }>).find((k) => k.id === apiKey.id);
    expect(row?.machine).toBe(true);

    // Self-fetch (the key authenticates itself) and the local unwrap round-trip.
    const fetch = await server.app.inject({
      method: "GET",
      url: "/api/api-keys/self/custody",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fetch.statusCode).toBe(200);
    const { salt: fetchedSalt, wrappedMaster: fetchedWrap } = fetch.json() as {
      salt: string;
      wrappedMaster: string;
    };
    const reopened = await unwrapWorkspaceKey(
      await importMasterKey(deriveMachineKey(token, b64uDecode(fetchedSalt))),
      fetchedWrap,
    );
    expect([...new Uint8Array(await crypto.subtle.exportKey("raw", reopened as never))]).toEqual([...masterBytes]);

    // Sessions manage keys but never read custody material; the operator
    // key is refused by design (user custody, same as the workspace-key surface).
    const sessionFetch = await server.app.inject({
      method: "GET",
      url: "/api/api-keys/self/custody",
      headers: authHeaders,
    });
    expect(sessionFetch.statusCode).toBe(403);
    const operatorFetch = await server.app.inject({
      method: "GET",
      url: "/api/api-keys/self/custody",
      headers: { "x-api-key": server.apiKey },
    });
    expect(operatorFetch.statusCode).toBe(403);

    // Install is idempotent and never overwrites; unknown keys 404; garbage 422.
    const again = await server.app.inject({
      method: "POST",
      url: `/api/api-keys/${apiKey.id}/custody`,
      headers: authHeaders,
      payload: { salt: "junk", wrappedMaster: "junk" },
    });
    expect(again.statusCode).toBe(204);
    const fetchStill = await server.app.inject({
      method: "GET",
      url: "/api/api-keys/self/custody",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fetchStill.json().wrappedMaster).toBe(fetchedWrap);
    const unknown = await server.app.inject({
      method: "POST",
      url: "/api/api-keys/nope/custody",
      headers: authHeaders,
      payload: { salt: "s", wrappedMaster: "w" },
    });
    expect(unknown.statusCode).toBe(404);
    const garbage = await server.app.inject({
      method: "POST",
      url: `/api/api-keys/${apiKey.id}/custody`,
      headers: authHeaders,
      payload: {},
    });
    expect(garbage.statusCode).toBe(422);

    // Revoke clears the custody record with the key: the wrap does not linger,
    // and the revoked key stops authenticating at all.
    const revoked = await server.app.inject({
      method: "DELETE",
      url: `/api/api-keys/${apiKey.id}`,
      headers: authHeaders,
    });
    expect(revoked.statusCode).toBe(200);
    const after = await server.app.inject({
      method: "GET",
      url: "/api/api-keys/self/custody",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.statusCode).toBe(401);
  });
});

describe("POST /auth/unlock", () => {
  it("a good password returns the kdf record only — no token, no session row", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const sessionsBefore = server.ctx.auth.sessionCount();

    const res = await server.app.inject({
      method: "POST",
      url: "/api/auth/unlock",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().kdf).toMatchObject({ algorithm: "scrypt" });
    expect(res.json().kdf.wrappedMasterKey).toBeDefined();
    expect(res.json().kdf.keyVerifier).toBeDefined();
    // The hygiene contract: kdf ONLY — no token field, sessions untouched.
    expect(res.json().token).toBeUndefined();
    expect(server.ctx.auth.sessionCount()).toBe(sessionsBefore);
  });

  it("a bad password yields 401 without minting anything", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const sessionsBefore = server.ctx.auth.sessionCount();
    const res = await server.app.inject({
      method: "POST",
      url: "/api/auth/unlock",
      payload: { email: "admin@example.com", password: "wrong-password" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_credentials");
    expect(server.ctx.auth.sessionCount()).toBe(sessionsBefore);
  });

  it("feeds the SAME per-account lockout as login (it is a password oracle)", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const bad = { email: "admin@example.com", password: "wrong-password" };
    // Failures 1–4 answer 401; the 5th crosses the threshold and answers 429 —
    // exactly the login arms.
    for (let i = 0; i < 4; i += 1) {
      const response = await server.app.inject({ method: "POST", url: "/api/auth/unlock", payload: bad });
      expect(response.statusCode).toBe(401);
    }
    const fifth = await server.app.inject({ method: "POST", url: "/api/auth/unlock", payload: bad });
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error.code).toBe("account_locked");
    // And the lockout is SHARED: an immediately following login is refused too.
    const login = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(login.statusCode).toBe(429);
  });
});

describe("POST /auth/change-password", () => {
  function newRecord(fp: string) {
    return {
      algorithm: "scrypt" as const,
      N: 131072,
      r: 8,
      p: 1,
      salt: "c2FsdA",
      wrappedMasterKey: "d3JhcHBlZA",
      keyVerifier: "dmVyaWZpZXI",
      keyFp: fp,
    };
  }

  async function change(payload: Record<string, unknown>, token: string) {
    return server!.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
  }

  it("installs a same-key record on a valid current password; sessions stay valid", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const userId = setup.json().user.id as string;
    const storedFp = setup.json().kdf.keyFp as string;

    const originalMaster = await unwrapMasterKeyWithBytes("admin-password-1", setup.json().kdf);
    const nextRecord = await createKdfRecord(await importMasterKey(originalMaster.bytes, true), "new-password-1");
    const res = await change(
      { currentPassword: "admin-password-1", newPassword: "new-password-1", newKdfRecord: nextRecord },
      token,
    );
    expect(res.statusCode).toBe(200);
    const stored = server.ctx.auth.getKdfRecord(userId);
    expect(stored?.keyFp).toBe(storedFp);
    // The session that made the change keeps working (no forced sign-out).
    const me = await server.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    const login = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "new-password-1" },
    });
    expect(login.statusCode).toBe(200);
    const nextMaster = await unwrapMasterKeyWithBytes("new-password-1", login.json().kdf);
    expect(nextMaster).toEqual(originalMaster);
    const oldLogin = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(oldLogin.statusCode).toBe(401);
  });

  it("the current password is verified (wrong → 401, record untouched)", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const userId = setup.json().user.id as string;
    const before = server.ctx.auth.getKdfRecord(userId);

    const res = await change(
      { currentPassword: "wrong-password", newPassword: "new-password-1", newKdfRecord: newRecord(before!.keyFp!) },
      token,
    );
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_credentials");
    expect(server.ctx.auth.getKdfRecord(userId)?.salt).toBe(before?.salt);
  });

  it("a keyFp MISMATCH is refused 422 — the lock-the-account footgun stays shut", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const userId = setup.json().user.id as string;
    const before = server.ctx.auth.getKdfRecord(userId);

    const res = await change(
      { currentPassword: "admin-password-1", newPassword: "new-password-1", newKdfRecord: newRecord("QUJDREVGRw") },
      token,
    );
    expect(res.statusCode).toBe(422);
    expect(server.ctx.auth.getKdfRecord(userId)?.salt).toBe(before?.salt);
  });

  it("a legacy stored record (no keyFp) is accepted and gains the new record's fp", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const userId = setup.json().user.id as string;
    // Downgrade the stored record to the legacy shape (no fingerprint).
    server.ctx.auth.replaceKdfRecord(userId, {
      algorithm: "scrypt",
      N: 131072,
      r: 8,
      p: 1,
      salt: "bGVnYWN5",
      wrappedMasterKey: "bGVnYWN5",
      keyVerifier: "bGVnYWN5",
    });

    const res = await change(
      { currentPassword: "admin-password-1", newPassword: "new-password-1", newKdfRecord: newRecord("bGVnYWN5LWZw") },
      token,
    );
    expect(res.statusCode).toBe(200);
    expect(server.ctx.auth.getKdfRecord(userId)?.salt).toBe("c2FsdA");
    expect(server.ctx.auth.getKdfRecord(userId)?.keyFp).toBe("bGVnYWN5LWZw");
  });

  it("a session-only route: the operator API key is refused", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const storedFp = setup.json().kdf.keyFp as string;
    const res = await change(
      { currentPassword: "admin-password-1", newPassword: "new-password-1", newKdfRecord: newRecord(storedFp) },
      setup.json().token as string,
    );
    expect(res.statusCode).toBe(200);
    const operator = await server.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: server.authHeaders,
      payload: { currentPassword: "x", newPassword: "new-password-1", newKdfRecord: newRecord("QUJDREVGRw") },
    });
    expect(operator.statusCode).toBe(401);
  });
});

describe("recovery codes", () => {
  /** Build a REAL opaque record wrapping `masterBytes` under `code` (client-side recipe). */
  async function buildCode(masterBytes: Uint8Array, code: string) {
    const salt = new Uint8Array(16);
    globalThis.crypto.getRandomValues(salt);
    const recoveryKeyBytes = deriveRecoveryKey(code, salt);
    const recoveryKey = await importMasterKey(recoveryKeyBytes);
    const master = await importMasterKey(masterBytes, true);
    const wrappedRecovery = await wrapWorkspaceKey(recoveryKey, master);
    return {
      code,
      record: {
        id: recoveryCodeIdOf(code),
        salt: b64uEncode(salt),
        wrappedRecovery,
        verifier: b64uEncode(recoveryKeyVerifierOf(recoveryKeyBytes)),
      },
    };
  }

  async function install(records: unknown[], token: string) {
    return server!.app.inject({
      method: "POST",
      url: "/api/auth/recovery-codes",
      headers: { authorization: `Bearer ${token}` },
      payload: { records },
    });
  }

  it("full round-trip: install → list → fetch → redeem burns the code and installs the new password record", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const userId = setup.json().user.id as string;
    const oldSalt = (setup.json().kdf as { salt: string }).salt;
    // The real master, unwrapped client-side the way the app does it.
    const { bytes: masterBytes } = await unwrapMasterKeyWithBytes(
      "admin-password-1",
      setup.json().kdf,
    );

    const codes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => buildCode(masterBytes, `testcode-${i}-abcdef`)),
    );
    const installed = await install(codes.map((c) => c.record), token);
    expect(installed.statusCode).toBe(200);
    expect(installed.json().count).toBe(8);

    const listed = await server.app.inject({
      method: "GET",
      url: "/api/auth/recovery-codes",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listed.json().codes).toHaveLength(8);
    // The listing exposes ids + stamps ONLY — no code material.
    expect(Object.keys(listed.json().codes[0]).sort()).toEqual(["createdAt", "id"]);

    // The public fetch carries the salt + wrap, NEVER the verifier (and the
    // plaintext code appears nowhere).
    const victim = codes[3]!;
    const fetched = await server.app.inject({ method: "GET", url: `/api/auth/recovery/${victim.record.id}` });
    expect(fetched.statusCode).toBe(200);
    expect(Object.keys(fetched.json()).sort()).toEqual(["salt", "wrappedRecovery"]);
    expect(fetched.json().verifier).toBeUndefined();
    expect(JSON.stringify(fetched.json())).not.toContain(victim.code);

    // Redeem: a client-side new record wrapping the SAME master under the new
    // password (its keyFp matches the stored one by construction).
    const newKdf = await createKdfRecord(await importMasterKey(masterBytes, true), "new-password-1");
    const redeem = await server.app.inject({
      method: "POST",
      url: "/api/auth/redeem-recovery",
      payload: { id: victim.record.id, verifier: victim.record.verifier, newPassword: "new-password-1", newKdfRecord: newKdf },
    });
    expect(redeem.statusCode).toBe(200);
    // The code is BURNED and the new record installed (same key, new wrap).
    const after = server.ctx.auth.getKdfRecord(userId)!;
    expect(after.salt).not.toBe(oldSalt);
    expect(after.keyFp).toBe(setup.json().kdf.keyFp);
    const relisted = await server.app.inject({
      method: "GET",
      url: "/api/auth/recovery-codes",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(relisted.json().codes).toHaveLength(7);
    // A second redeem of the same code is a 404.
    const again = await server.app.inject({
      method: "POST",
      url: "/api/auth/redeem-recovery",
      payload: { id: victim.record.id, verifier: victim.record.verifier, newPassword: "new-password-1", newKdfRecord: newKdf },
    });
    expect(again.statusCode).toBe(404);
  });

  it("a wrong verifier is 401 and the code is NOT burned (a typo must not cost a code)", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const { bytes } = await unwrapMasterKeyWithBytes("admin-password-1", setup.json().kdf);
    const code = await buildCode(bytes, "wrong-verifier-code");
    await install([code.record], token);

    const res = await server.app.inject({
      method: "POST",
      url: "/api/auth/redeem-recovery",
      payload: { id: code.record.id, verifier: "QUJDREVGR0g", newPassword: "new-password-1", newKdfRecord: { ...setup.json().kdf, keyFp: setup.json().kdf.keyFp } },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_credentials");
    const listed = await server.app.inject({
      method: "GET",
      url: "/api/auth/recovery-codes",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listed.json().codes).toHaveLength(1);
  });

  it("a new record wrapping a DIFFERENT key is refused 422 and the code is NOT burned", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const { bytes } = await unwrapMasterKeyWithBytes("admin-password-1", setup.json().kdf);
    const code = await buildCode(bytes, "different-key-code");
    await install([code.record], token);

    // A record wrapping a FRESH master (the mistyped-new-password shape).
    const wrongKey = await createKdfRecord(await generateMasterKey(), "typo-password");
    const res = await server.app.inject({
      method: "POST",
      url: "/api/auth/redeem-recovery",
      payload: { id: code.record.id, verifier: code.record.verifier, newPassword: "new-password-1", newKdfRecord: wrongKey },
    });
    expect(res.statusCode).toBe(422);
    const listed = await server.app.inject({
      method: "GET",
      url: "/api/auth/recovery-codes",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listed.json().codes).toHaveLength(1);
  });

  it("the session routes refuse the operator API key; install revokes the previous set", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    const token = setup.json().token as string;
    const { bytes } = await unwrapMasterKeyWithBytes("admin-password-1", setup.json().kdf);

    const denied = await install([], server.authHeaders["x-api-key"] ?? "");
    expect(denied.statusCode).toBe(401);

    const first = await buildCode(bytes, "first-set-code-1");
    await install([first.record], token);
    const second = await buildCode(bytes, "second-set-code-1");
    await install([second.record], token);
    const listed = await server.app.inject({
      method: "GET",
      url: "/api/auth/recovery-codes",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listed.json().codes).toHaveLength(1);
    expect(listed.json().codes[0].id).toBe(second.record.id);
  });
});

describe("per-account lockout", () => {
  it("locks after 5 failures for 15 minutes, even with the right password", async () => {
    server = await makeTestServer();
    await setupAdmin();
    const bad = { email: "admin@example.com", password: "wrong-password" };
    // Failures 1–4 answer 401; the 5th crosses the threshold and answers 429.
    for (let i = 0; i < 4; i += 1) {
      const response = await server.app.inject({ method: "POST", url: "/api/auth/login", payload: bad });
      expect(response.statusCode).toBe(401);
    }
    const fifth = await server.app.inject({ method: "POST", url: "/api/auth/login", payload: bad });
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error.code).toBe("account_locked");
    // The next attempt with the CORRECT password is refused while locked.
    const locked = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe("account_locked");
  });

  it("a successful login clears the failure count", async () => {
    server = await makeTestServer();
    await setupAdmin();
    for (let i = 0; i < 3; i += 1) {
      await server.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "admin@example.com", password: "wrong-password" },
      });
    }
    const good = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(good.statusCode).toBe(200);
    // Failures were reset: it takes a full 5 again to lock.
    for (let i = 0; i < 4; i += 1) {
      const response = await server.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "admin@example.com", password: "wrong-password" },
      });
      expect(response.statusCode).toBe(401);
    }
    const stillOpen = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "admin@example.com", password: "admin-password-1" },
    });
    expect(stillOpen.statusCode).toBe(200);
  });
});

describe("password-derived encryption keys", () => {
  it("setup and login return the kdf record; it backfills lazily", async () => {
    server = await makeTestServer();
    const setup = await setupAdmin();
    expect(setup.statusCode).toBe(201);
    const kdf = setup.json().kdf;
    expect(kdf.algorithm).toBe("scrypt");
    expect(kdf.N).toBe(131072);
    expect(typeof kdf.salt).toBe("string");
    expect(typeof kdf.wrappedMasterKey).toBe("string");
    expect(typeof kdf.keyVerifier).toBe("string");

    // Accounts created directly in storage (no setup) get the record on login.
    const legacy = server.ctx.auth.createUser({
      email: "legacy@example.com",
      passwordHash: await hashPassword("legacy-password-1"),
    });
    const login = await server.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "legacy@example.com", password: "legacy-password-1" },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().kdf.wrappedMasterKey).toBeTruthy();
    // The record persisted: a second login returns the SAME wrapped key.
    const stored = server.ctx.auth.getKdfRecord(legacy.id);
    expect(stored?.wrappedMasterKey).toBe(login.json().kdf.wrappedMasterKey);
  });
});
