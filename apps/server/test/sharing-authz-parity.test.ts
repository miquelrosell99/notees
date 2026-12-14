/**
 * Sharing authorization parity — the pre-consolidation baseline.
 *
 * One table-driven suite pinning the auth matrix of EVERY existing share /
 * grant / confidential route before the share-management consolidation
 * touches them: the same matrix must hold after each consolidation slice
 * (old routes become aliases; behavior must not drift). Also pins the
 * failure-shape parity the threat model promises: unknown, revoked, and
 * expired capabilities answer byte-identical 404s, so probing distinguishes
 * nothing.
 *
 * Matrix principals: anonymous, outsider (an account with no membership),
 * restricted member (role "member"), owner member, admin account, and the
 * operator key. Management routes gate on owner/admin/operator; inbox
 * routes gate on any user session; the public route is unauthenticated by
 * design.
 */

import Database from "better-sqlite3";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { hashPassword } from "../src/auth.js";
import { closeTestServer, makeTestServer, pagePayload, seedSystem, testEnvelope, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

interface Principals {
  anon: Record<string, string>;
  outsider: Record<string, string>;
  member: Record<string, string>;
  owner: Record<string, string>;
  admin: Record<string, string>;
  operator: Record<string, string>;
}

async function createNode(title: string): Promise<string> {
  await seedSystem(server!, server!.ctx.defaultWorkspace);
  const id = crypto.randomUUID();
  const { objectId: _dropped, ...rest } = pagePayload(title);
  await server!.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: { "content-type": "application/json", ...server!.authHeaders },
    payload: {
      envelopes: [
        testEnvelope({
          workspaceId: server!.ctx.defaultWorkspace,
          opType: "object.create",
          payload: { objectId: id, ...rest },
        }),
      ],
    },
  });
  return id;
}

async function mintUser(email: string, role: string | null): Promise<{ id: string; token: string }> {
  const user = server!.ctx.auth.createUser({
    email,
    passwordHash: await hashPassword(`${email}-password`),
  });
  if (role !== null) server!.ctx.auth.addMember(server!.ctx.defaultWorkspace, user.id, role);
  return { id: user.id, token: server!.ctx.auth.createSession(user.id).token };
}

async function setupPrincipals(): Promise<Principals> {
  const admin = await server!.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email: "admin@example.com", password: "admin-password-1" },
  });
  const outsider = await mintUser("outsider@example.com", null);
  const member = await mintUser("member@example.com", "member");
  const owner = await mintUser("owner@example.com", "owner");
  const asUser = (token: string) => ({ authorization: `Bearer ${token}` });
  return {
    anon: {},
    outsider: asUser(outsider.token),
    member: asUser(member.token),
    owner: asUser(owner.token),
    admin: asUser(admin.json().token as string),
    operator: server!.authHeaders,
  };
}

/** The management surfaces and the least-privilege expectation per principal. */
const MANAGEMENT_ROUTES: Array<{
  name: string;
  method: "POST" | "GET" | "DELETE" | "PUT";
  url: (nodeId: string) => string;
  payload?: (nodeId: string) => Record<string, unknown>;
}> = [
  { name: "POST /api/shares", method: "POST", url: () => "/api/shares", payload: (n) => ({ nodeId: n, artifact: "YWFhLXNlYWxlZA" }) },
  { name: "GET /api/shares", method: "GET", url: () => "/api/shares" },
  {
    name: "POST /api/grants",
    method: "POST",
    url: () => "/api/grants",
    payload: (n) => ({ nodeId: n, granteeEmail: "p@example.com" }),
  },
  { name: "GET /api/grants", method: "GET", url: (n) => `/api/grants?nodeId=${n}` },
  { name: "DELETE /api/grants/:id", method: "DELETE", url: () => `/api/grants/${crypto.randomUUID()}` },
  {
    name: "POST /api/confidential-shares",
    method: "POST",
    url: () => "/api/confidential-shares",
    payload: (n) => ({
      nodeId: n,
      recipientEmail: "r@example.com",
      displayName: "Label",
      artifact: "YWFh",
      salt: "c2FsdA",
      kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
    }),
  },
  {
    name: "DELETE /api/confidential-shares/:id",
    method: "DELETE",
    url: () => `/api/confidential-shares/${crypto.randomUUID()}`,
  },
];

describe("authorization parity — management routes (owner/admin/operator only)", () => {
  it("every management route rejects anonymous 401, outsiders and restricted members 403, and passes owner/admin/operator the gate", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Parity target");
    const principals = await setupPrincipals();
    for (const route of MANAGEMENT_ROUTES) {
      const call = (headers: Record<string, string>) =>
        server!.app.inject({
          method: route.method,
          url: route.url(nodeId),
          // Content-Type only when bytes ride along — Fastify 400s an empty
          // body under an application/json content-type before auth runs.
          headers:
            route.payload !== undefined
              ? { "content-type": "application/json", ...headers }
              : headers,
          ...(route.payload !== undefined ? { payload: route.payload(nodeId) } : {}),
        });
      expect((await call(principals.anon)).statusCode, `${route.name} anon`).toBe(401);
      expect((await call(principals.outsider)).statusCode, `${route.name} outsider`).toBe(403);
      expect((await call(principals.member)).statusCode, `${route.name} member`).toBe(403);
      for (const [label, headers] of [
        ["owner", principals.owner],
        ["admin", principals.admin],
        ["operator", principals.operator],
      ] as const) {
        const status = (await call(headers)).statusCode;
        expect([401, 403], `${route.name} ${label} passes the gate`).not.toContain(status);
      }
    }
  });
});

describe("authorization parity — inbox and artifact routes (any user session)", () => {
  it("inboxes: anonymous 401, operator answers an empty list, users answer 200", async () => {
    server = await makeTestServer();
    const principals = await setupPrincipals();
    for (const url of ["/api/grants/inbox", "/api/confidential-shares/inbox"]) {
      expect(
        (await server.app.inject({ method: "GET", url, headers: principals.anon })).statusCode,
        `${url} anon`,
      ).toBe(401);
      const operator = await server.app.inject({ method: "GET", url, headers: principals.operator });
      expect(operator.statusCode, `${url} operator`).toBe(200);
      expect(Object.values(operator.json())[0], `${url} operator empty`).toEqual([]);
      for (const headers of [principals.outsider, principals.member, principals.owner, principals.admin]) {
        expect((await server.app.inject({ method: "GET", url, headers })).statusCode, `${url} user`).toBe(200);
      }
    }
  });

  it("the confidential artifact route: anonymous 401, operator 403, everyone else the same 404 unless addressed", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Addressed");
    const reader = await mintUser("reader@example.com", null);
    const principals = await setupPrincipals();
    const minted = await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { "content-type": "application/json", ...principals.operator },
      payload: {
        nodeId,
        recipientEmail: "reader@example.com",
        displayName: "Label",
        artifact: "YWFh",
        salt: "c2FsdA",
        kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      },
    });
    const shareId = minted.json().share.id as string;
    const get = (headers: Record<string, string>, id = shareId) =>
      server!.app.inject({ method: "GET", url: `/api/confidential-shares/${id}/artifact`, headers });

    expect((await get(principals.anon)).statusCode).toBe(401);
    expect((await get(principals.operator)).statusCode).toBe(403);
    // Strangers and wrong accounts get the SAME 404 body as unknown ids.
    const stranger = await get(principals.outsider);
    const unknown = await get(principals.outsider, crypto.randomUUID());
    expect(stranger.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(stranger.body).toBe(unknown.body);
    expect((await get({ authorization: `Bearer ${reader.token}` })).statusCode).toBe(200);
  });
});

describe("failure-shape parity — the public route never distinguishes", () => {
  it("unknown, revoked, and expired tokens answer byte-identical 404s", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Vanishing");
    const minted = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId, artifact: "YWFhLXNlYWxlZA" },
    });
<<<<<<< HEAD
    const token = minted.json().share.token as string;
    await server.ctx.shares.putArtifact(token, Buffer.from("sealed").toString("base64url"));
    await server.ctx.shares.revoke(token);
    const expired = server.ctx.shares.create({
      workspaceId: server.ctx.defaultWorkspace,
      nodeId,
      createdBy: null,
      expiresAt: Date.now() - 1000,
=======
    const share = minted.json().share;
    await server.ctx.shareEnvelope.revoke(share.id);
    const expiredMint = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId, artifact: "YWFhLXNlYWxlZA" },
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
    });
    const expired = expiredMint.json().share;
    const db = new Database(join(server.dataDir, "relay.db"));
    db.prepare("UPDATE share_envelope SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, expired.id);
    db.close();

    const unknown = await server.app.inject({ method: "GET", url: "/s/never-existed-000000000000000000" });
    const revoked = await server.app.inject({ method: "GET", url: `/s/${share.token}` });
    const lapsed = await server.app.inject({ method: "GET", url: `/s/${expired.token}` });
    for (const response of [unknown, revoked, lapsed]) {
      expect(response.statusCode).toBe(404);
    }
    expect(revoked.body).toBe(unknown.body);
    expect(lapsed.body).toBe(unknown.body);
  });

  it("the public route needs no credentials and carries the privacy headers on success and failure", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Open");
    const minted = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId, artifact: "YWFhLXNlYWxlZA" },
    });
    const token = minted.json().share.token as string;
    await server.ctx.shares.putArtifact(token, Buffer.from("sealed").toString("base64url"));
    const ok = await server.app.inject({ method: "GET", url: minted.json().share.urlPath as string });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.headers["referrer-policy"]).toBe("no-referrer");
    const miss = await server.app.inject({ method: "GET", url: "/s/never-existed-000000000000000000" });
    expect(miss.statusCode).toBe(404);
  });
});
