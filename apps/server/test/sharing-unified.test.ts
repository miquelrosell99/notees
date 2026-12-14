<<<<<<< HEAD
/**
 * Unified sharing API tests — the consolidation's slice 2:
 *
 *  - GET /api/sharing/shares aggregates all three kinds with lifecycle-only
 *    rows: NO token, NO artifact bytes anywhere in the response;
 *  - DELETE /api/sharing/shares/:id revokes immediately and mirrors into the
 *    retained legacy table (a rollback to legacy reads cannot resurrect);
 *  - GET /api/sharing/inbox aggregates pending grants + confidential shares
 *    with item shapes byte-identical to the legacy inbox routes;
 *  - the public route resolves tokens BY DIGEST against the envelope,
 *    revocation takes effect on the next request, expiry records its audit
 *    event exactly once, and artifact serves record access_ok;
 *  - the legacy routes keep their byte-compatible transition behavior
 *    (the management list still carries tokens there — the envelope surface
 *    is the digest-only one).
 */

=======
import Database from "better-sqlite3";
import { join } from "node:path";
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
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

const json = { "content-type": "application/json" };
const ARTIFACT = "YWFhLXNlY3JldC1jaXBoZXJ0ZXh0";

async function createNode(title: string): Promise<string> {
  await seedSystem(server!, server!.ctx.defaultWorkspace);
  const id = crypto.randomUUID();
  const { objectId: _dropped, ...rest } = pagePayload(title);
  await server!.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: { ...json, ...server!.authHeaders },
    payload: { envelopes: [testEnvelope({ workspaceId: server!.ctx.defaultWorkspace, opType: "object.create", payload: { objectId: id, ...rest } })] },
  });
  return id;
}

async function mintUser(email: string, role: string | null): Promise<{ id: string; token: string }> {
  const user = server!.ctx.auth.createUser({ email, passwordHash: await hashPassword(`${email}-password`) });
  if (role !== null) server!.ctx.auth.addMember(server!.ctx.defaultWorkspace, user.id, role);
  return { id: user.id, token: server!.ctx.auth.createSession(user.id).token };
}

const asUser = (token: string) => ({ authorization: `Bearer ${token}` });

async function mintLink(nodeId: string, extra: Record<string, unknown> = {}): Promise<{ token: string; id: string }> {
  const minted = await server!.app.inject({
    method: "POST",
    url: "/api/shares",
    headers: { ...json, ...server!.authHeaders },
    payload: { nodeId, artifact: ARTIFACT, ...extra },
  });
  const token = minted.json().share.token as string;
  return { token, id: minted.json().share.id as string };
}

async function mintConfidential(nodeId: string, email = "r@example.com", extra: Record<string, unknown> = {}) {
  return server!.app.inject({
    method: "POST",
    url: "/api/confidential-shares",
    headers: { ...json, ...server!.authHeaders },
    payload: {
      nodeId,
      recipientEmail: email,
      displayName: "Label",
      artifact: ARTIFACT,
      salt: "c2FsdA",
      kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      ...extra,
    },
  });
}

describe("GET /api/sharing/shares", () => {
  it("aggregates all kinds with lifecycle counters and no token or artifact bytes", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Unified");
    const link = await mintLink(nodeId, { maxAccesses: 4 });
    await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeEmail: "pending@example.com", role: "edit" },
    });
    await mintConfidential(nodeId);

    const listed = await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: server.authHeaders });
    expect(listed.statusCode).toBe(200);
    const shares = listed.json().shares as Array<Record<string, unknown>>;
    expect(shares).toHaveLength(3);
    expect(new Set(shares.map((share) => share.kind))).toEqual(new Set(["link", "grant", "sealed"]));
    expect(listed.body).not.toContain(link.token);
    expect(listed.body).not.toContain(ARTIFACT);
    for (const share of shares) {
      expect(share.token).toBeUndefined();
      expect(share.artifact).toBeUndefined();
      expect(share.accessCount).toBe(0);
      expect(share).toHaveProperty("maxAccesses");
    }
    expect(shares.find((share) => share.kind === "link")).toMatchObject({ id: link.id, hasArtifact: true, maxAccesses: 4 });
    expect(shares.find((share) => share.kind === "grant")).toMatchObject({ capability: "edit", subjectEmail: "pending@example.com" });
    expect(shares.find((share) => share.kind === "sealed")).toMatchObject({ subjectEmail: "r@example.com", hasArtifact: true });

    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares?kind=grant", headers: server.authHeaders })).json().shares).toHaveLength(1);
    expect((await server.app.inject({ method: "GET", url: `/api/sharing/shares?nodeId=${nodeId}`, headers: server.authHeaders })).json().shares).toHaveLength(3);
    expect((await server.app.inject({ method: "GET", url: `/api/sharing/shares?nodeId=${crypto.randomUUID()}`, headers: server.authHeaders })).json().shares).toHaveLength(0);
  });

  it("keeps the owner/admin gate", async () => {
    server = await makeTestServer();
    const member = await mintUser("m@example.com", "member");
    const owner = await mintUser("o@example.com", "owner");
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares" })).statusCode).toBe(401);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: asUser(member.token) })).statusCode).toBe(403);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: asUser(owner.token) })).statusCode).toBe(200);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: server.authHeaders })).statusCode).toBe(200);
  });
});

describe("DELETE /api/sharing/shares/:id", () => {
  it("revokes a link immediately and records denied reads without a legacy mirror", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Revoke me");
    const link = await mintLink(nodeId);

    expect((await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${link.id}`, headers: server.authHeaders })).json()).toEqual({ ok: true });
    expect((await server.app.inject({ method: "GET", url: `/s/${link.token}` })).statusCode).toBe(404);
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: link.id });
    expect(events.map((event) => event.event)).toEqual(["access_denied", "revoke", "mint"]);
    expect((await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${link.id}`, headers: server.authHeaders })).statusCode).toBe(404);
    expect((await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${crypto.randomUUID()}`, headers: server.authHeaders })).statusCode).toBe(404);
  });

  it("revokes grants and sealed shares by id, dropping them from every inbox", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Revoke both");
    const reader = await mintUser("reader@example.com", "member");
    const grant = await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeUserId: reader.id },
    });
    const sealed = await mintConfidential(nodeId, "reader@example.com");
    const sealedId = sealed.json().share.id as string;

    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${grant.json().grant.id}`, headers: server.authHeaders });
    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${sealedId}`, headers: server.authHeaders });
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers: asUser(reader.token) })).json()).toEqual({ grants: [], confidential: [] });
  });
});

describe("GET /api/sharing/inbox", () => {
  it("aggregates grants and confidential rows with lifecycle counters, byte-identical to the confidential alias", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Inbox");
    await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeEmail: "later@example.com", role: "edit" },
    });
    await mintConfidential(nodeId, "later@example.com", { maxAccesses: 2, expiresAt: Date.now() + 60_000 });
    const later = await mintUser("later@example.com", "member");

    const unified = await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers: asUser(later.token) });
    const legacyGrants = await server.app.inject({ method: "GET", url: "/api/grants/inbox", headers: asUser(later.token) });
    const sealedAlias = await server.app.inject({ method: "GET", url: "/api/confidential-shares/inbox", headers: asUser(later.token) });
    expect(unified.json().grants).toEqual(legacyGrants.json().grants);
    expect(unified.json().confidential).toEqual(sealedAlias.json().shares);
    expect(unified.json().confidential[0]).toMatchObject({ accessCount: 0, maxAccesses: 2 });
    expect(unified.json().confidential[0].expiresAt).toBeTypeOf("number");
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/inbox" })).statusCode).toBe(401);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers: server.authHeaders })).json()).toEqual({ grants: [], confidential: [] });
  });
});

describe("the envelope-backed public route", () => {
  it("resolves by digest, serves the artifact viewer, and records access audit", async () => {
    server = await makeTestServer();
    const link = await mintLink(await createNode("Audited"));
    const view = await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain(ARTIFACT);
    expect(view.headers["cache-control"]).toBe("no-store");
    expect(server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: link.id }).map((event) => event.event)).toEqual(["access_ok", "mint"]);
  });

  it("records expire once and access_denied per hit without incrementing the counter", async () => {
    server = await makeTestServer();
    const link = await mintLink(await createNode("Lapse"));
    const db = new Database(join(server.dataDir, "relay.db"));
    db.prepare("UPDATE share_envelope SET expires_at = ? WHERE id = ?").run(Date.now() - 1_000, link.id);
    db.close();

    const first = await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    const second = await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    const unknown = await server.app.inject({ method: "GET", url: "/s/never-existed-000000000000000000" });
    expect(first.statusCode).toBe(404);
    expect(second.body).toBe(unknown.body);
<<<<<<< HEAD

    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: envelopeRow.id });
    expect(events.filter((e) => e.event === "expire")).toHaveLength(1);
    expect(events.filter((e) => e.event === "access_denied")).toHaveLength(2);
  });
});

describe("legacy routes keep their transition behavior (thin aliases)", () => {
  it("the old management list still carries tokens; the envelope list never does", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Aliases");
    const link = await mintLink(nodeId);

    const legacy = await server.app.inject({ method: "GET", url: "/api/shares", headers: server.authHeaders });
    expect(legacy.json().shares[0].token).toBe(link.token);
    expect(legacy.json().shares[0].urlPath).toBe(`/s/${link.token}`);

    const unified = await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: server.authHeaders });
    expect(unified.body).not.toContain(link.token);
=======
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: link.id });
    expect(events.filter((event) => event.event === "expire")).toHaveLength(1);
    expect(events.filter((event) => event.event === "access_denied")).toHaveLength(2);
    expect(server.ctx.shareEnvelope.get(link.id)!.accessCount).toBe(0);
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
  });
});

describe("GET /api/sharing/audit", () => {
  it("serves lifecycle and access events with no secrets or content metadata", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Audited surface");
    const link = await mintLink(nodeId);
    await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${link.id}`, headers: server.authHeaders });

    const audit = await server.app.inject({ method: "GET", url: "/api/sharing/audit", headers: server.authHeaders });
    const events = audit.json().events as Array<Record<string, unknown>>;
    expect(events.map((event) => event.event)).toEqual(["revoke", "access_ok", "mint"]);
    for (const event of events) expect(Object.keys(event).sort()).toEqual(["actorId", "at", "event", "id", "kind", "outcome", "shareId"]);
    expect(audit.body).not.toContain(link.token);
    expect(audit.body).not.toContain(ARTIFACT);
    expect(audit.body).not.toContain(nodeId);
  });

  it("filters by share and kind, caps limit, validates input, and requires owner/admin", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Filters");
    const a = await mintLink(nodeId);
    await mintLink(nodeId);
    await server.app.inject({ method: "POST", url: "/api/grants", headers: { ...json, ...server.authHeaders }, payload: { nodeId, granteeEmail: "g@example.com" } });

    const forA = await server.app.inject({ method: "GET", url: `/api/sharing/audit?shareId=${a.id}`, headers: server.authHeaders });
    expect(forA.json().events).toHaveLength(1);
    expect(forA.json().events[0].shareId).toBe(a.id);
    const links = await server.app.inject({ method: "GET", url: "/api/sharing/audit?kind=link", headers: server.authHeaders });
    expect(links.json().events).toHaveLength(2);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/audit?limit=1", headers: server.authHeaders })).json().events).toHaveLength(1);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/audit?limit=notanumber", headers: server.authHeaders })).statusCode).toBe(422);

    const member = await mintUser("audit-member@example.com", "member");
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/audit" })).statusCode).toBe(401);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/audit", headers: asUser(member.token) })).statusCode).toBe(403);
  });
});
