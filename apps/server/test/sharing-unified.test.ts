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
 *  - NOTEES_SHARE_READS=legacy is the rollback switch: the unified surface
 *    keeps working off the retained tables while dual-write stays active;
 *  - the legacy routes keep their byte-compatible transition behavior
 *    (the management list still carries tokens there — the envelope surface
 *    is the digest-only one).
 */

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

const asUser = (token: string) => ({ authorization: `Bearer ${token}` });
const json = { "content-type": "application/json" };

async function mintLink(nodeId: string, extra: Record<string, unknown> = {}): Promise<{ token: string; id: string }> {
  const minted = await server!.app.inject({
    method: "POST",
    url: "/api/shares",
    headers: { ...json, ...server!.authHeaders },
    payload: { nodeId, ...extra },
  });
  const token = minted.json().share.token as string;
  const row = server!.ctx.shareEnvelope.findByToken(token);
  return { token, id: row!.id };
}

describe("GET /api/sharing/shares", () => {
  it("aggregates all three kinds with lifecycle-only rows — no token, no artifact bytes", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Unified");
    const link = await mintLink(nodeId);
    await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeEmail: "pending@example.com", role: "edit" },
    });
    await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { ...json, ...server.authHeaders },
      payload: {
        nodeId,
        recipientEmail: "r@example.com",
        displayName: "Label",
        artifact: "YWFhLXNlY3JldA",
        salt: "c2FsdA",
        kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      },
    });

    const listed = await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: server.authHeaders });
    expect(listed.statusCode).toBe(200);
    const shares = listed.json().shares as Array<Record<string, unknown>>;
    expect(shares).toHaveLength(3);
    expect(new Set(shares.map((s) => s.kind))).toEqual(new Set(["link", "grant", "sealed"]));
    // The digest-only contract: no token, no artifact bytes, anywhere.
    const raw = listed.body;
    expect(raw).not.toContain(link.token);
    expect(raw).not.toContain("YWFhLXNlY3JldA");
    for (const share of shares) {
      expect(share["token"]).toBeUndefined();
      expect(share["artifact"]).toBeUndefined();
      expect(typeof share["id"]).toBe("string");
    }
    const linkRow = shares.find((s) => s.kind === "link")!;
    expect(linkRow).toMatchObject({ id: link.id, nodeId, capability: "read", hasArtifact: false, sealedAt: null });
    const grantRow = shares.find((s) => s.kind === "grant")!;
    expect(grantRow).toMatchObject({ capability: "edit", subjectEmail: "pending@example.com" });
    const sealedRow = shares.find((s) => s.kind === "sealed")!;
    expect(sealedRow).toMatchObject({ subjectEmail: "r@example.com", displayName: "Label", hasArtifact: true });
    expect(sealedRow["sealedAt"]).not.toBeNull();

    // Filters.
    const onlyGrants = await server.app.inject({
      method: "GET",
      url: "/api/sharing/shares?kind=grant",
      headers: server.authHeaders,
    });
    expect(onlyGrants.json().shares).toHaveLength(1);
    const byNode = await server.app.inject({
      method: "GET",
      url: `/api/sharing/shares?nodeId=${nodeId}`,
      headers: server.authHeaders,
    });
    expect(byNode.json().shares).toHaveLength(3);
    const otherNode = await server.app.inject({
      method: "GET",
      url: `/api/sharing/shares?nodeId=${crypto.randomUUID()}`,
      headers: server.authHeaders,
    });
    expect(otherNode.json().shares).toHaveLength(0);
  });

  it("keeps the owner/admin gate: anonymous 401, plain members 403, owner + operator pass", async () => {
    server = await makeTestServer();
    const member = await mintUser("m@example.com", "member");
    const owner = await mintUser("o@example.com", "owner");
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares" })).statusCode).toBe(401);
    expect(
      (await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: asUser(member.token) })).statusCode,
    ).toBe(403);
    expect(
      (await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: asUser(owner.token) })).statusCode,
    ).toBe(200);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: server.authHeaders })).statusCode).toBe(200);
    expect((await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${crypto.randomUUID()}` })).statusCode).toBe(401);
  });
});

describe("DELETE /api/sharing/shares/:id", () => {
  it("revokes a link immediately AND mirrors into the legacy table (rollback cannot resurrect)", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Revoke me");
    const link = await mintLink(nodeId);

    const revoked = await server.app.inject({
      method: "DELETE",
      url: `/api/sharing/shares/${link.id}`,
      headers: server.authHeaders,
    });
    expect(revoked.json()).toEqual({ ok: true });

    // The public view dies on the next request…
    expect((await server.app.inject({ method: "GET", url: `/s/${link.token}` })).statusCode).toBe(404);
    // …the legacy table agrees (the rollback read source)…
    const legacyList = await server.app.inject({ method: "GET", url: "/api/shares", headers: server.authHeaders });
    expect(legacyList.json().shares[0].revokedAt).not.toBeNull();
    // …and the revocation is audited (the 404 probe above is the denied hit).
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: link.id });
    expect(events.map((e) => e.event)).toEqual(["access_denied", "revoke", "mint"]);

    // A second revoke 404s; an unknown id 404s.
    expect(
      (await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${link.id}`, headers: server.authHeaders })).statusCode,
    ).toBe(404);
    expect(
      (
        await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${crypto.randomUUID()}`, headers: server.authHeaders })
      ).statusCode,
    ).toBe(404);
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
    const grantId = grant.json().grant.id as string;
    const sealed = await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { ...json, ...server.authHeaders },
      payload: {
        nodeId,
        recipientEmail: "reader@example.com",
        displayName: "Label",
        artifact: "YWFh",
        salt: "c2FsdA",
        kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      },
    });
    const sealedId = sealed.json().share.id as string;

    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${grantId}`, headers: server.authHeaders });
    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${sealedId}`, headers: server.authHeaders });

    const inbox = await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers: asUser(reader.token) });
    expect(inbox.json()).toEqual({ grants: [], confidential: [] });
  });
});

describe("GET /api/sharing/inbox", () => {
  it("aggregates pending grants + confidential shares, byte-identical to the legacy inboxes", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Inbox");
    // A grant minted against an email with no account yet (pending)…
    await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeEmail: "later@example.com", role: "edit" },
    });
    // …and a confidential share for the same email.
    await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { ...json, ...server.authHeaders },
      payload: {
        nodeId,
        recipientEmail: "later@example.com",
        displayName: "Sealed label",
        artifact: "YWFh",
        salt: "c2FsdA",
        kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      },
    });
    // The account arrives AFTER both — pending resolution with no re-write.
    const later = await mintUser("later@example.com", "member");

    const unified = await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers: asUser(later.token) });
    expect(unified.statusCode).toBe(200);
    const legacyGrants = await server.app.inject({ method: "GET", url: "/api/grants/inbox", headers: asUser(later.token) });
    const legacySealed = await server.app.inject({
      method: "GET",
      url: "/api/confidential-shares/inbox",
      headers: asUser(later.token),
    });
    expect(unified.json().grants).toEqual(legacyGrants.json().grants);
    expect(unified.json().confidential).toEqual(legacySealed.json().shares);
    expect(unified.json().grants).toHaveLength(1);
    expect(unified.json().confidential).toHaveLength(1);

    // Anonymous 401; the operator key answers empty lists.
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/inbox" })).statusCode).toBe(401);
    const operator = await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers: server.authHeaders });
    expect(operator.json()).toEqual({ grants: [], confidential: [] });
  });
});

describe("the envelope-backed public route", () => {
  it("resolves by digest, serves the artifact viewer, and records access audit", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Audited");
    const link = await mintLink(nodeId);
    await server.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(link.token)}/artifact`,
      headers: { ...json, ...server.authHeaders },
      payload: { ciphertext: "YWFhLWFydGlmYWN0" },
    });

    const view = await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain("YWFhLWFydGlmYWN0");
    expect(view.headers["cache-control"]).toBe("no-store");

    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: link.id });
    expect(events.map((e) => e.event)).toEqual(["access_ok", "refresh", "mint"]);
  });

  it("records expire exactly once and access_denied per denied hit; revoked and expired stay the same 404", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Lapse");
    const expiredRow = server.ctx.shares.create({
      workspaceId: server.ctx.defaultWorkspace,
      nodeId,
      createdBy: null,
      expiresAt: Date.now() - 1000,
    });
    const envelopeRow = server.ctx.shareEnvelope.findByToken(expiredRow.token)!;

    const first = await server.app.inject({ method: "GET", url: `/s/${expiredRow.token}` });
    const second = await server.app.inject({ method: "GET", url: `/s/${expiredRow.token}` });
    const unknown = await server.app.inject({ method: "GET", url: "/s/never-existed-000000000000000000" });
    expect(first.statusCode).toBe(404);
    expect(second.statusCode).toBe(404);
    expect(second.body).toBe(unknown.body);

    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: envelopeRow.id });
    expect(events.filter((e) => e.event === "expire")).toHaveLength(1);
    expect(events.filter((e) => e.event === "access_denied")).toHaveLength(2);
  });
});

describe("the legacy read rollback (NOTEES_SHARE_READS=legacy)", () => {
  it("serves the unified surface from the retained tables while dual-write stays active", async () => {
    server = await makeTestServer({ shareReads: "legacy" });
    const nodeId = await createNode("Rollback");
    const link = await mintLink(nodeId);

    // The unified list works off the legacy tables.
    const listed = await server.app.inject({ method: "GET", url: "/api/sharing/shares", headers: server.authHeaders });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().shares).toHaveLength(1);
    expect(listed.json().shares[0]).toMatchObject({ kind: "link", nodeId, hasArtifact: false });
    expect(listed.body).not.toContain(link.token);

    // The public route serves the sealed artifact.
    await server.ctx.shares.putArtifact(link.token, Buffer.from("sealed").toString("base64url"));
    const view = await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    expect(view.statusCode).toBe(200);

    // Dual-write stayed active: the envelope mirrors the mint…
    expect(server.ctx.shareEnvelope.findByToken(link.token)).not.toBeNull();
    // …and a unified revoke still lands on both stores.
    const id = listed.json().shares[0].id as string;
    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${id}`, headers: server.authHeaders });
    expect((await server.app.inject({ method: "GET", url: `/s/${link.token}` })).statusCode).toBe(404);
    expect(server.ctx.shareEnvelope.findByToken(link.token)!.revokedAt).not.toBeNull();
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
  });
});

describe("GET /api/sharing/audit", () => {
  it("serves the lifecycle + access events with no secrets or content metadata anywhere", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Audited surface");
    const link = await mintLink(nodeId);
    await server.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(link.token)}/artifact`,
      headers: { ...json, ...server.authHeaders },
      payload: { ciphertext: "YWFhLXNlY3JldC1jaXBoZXJ0ZXh0" },
    });
    await server.app.inject({ method: "GET", url: `/s/${link.token}` });
    await server.app.inject({
      method: "DELETE",
      url: `/api/sharing/shares/${link.id}`,
      headers: server.authHeaders,
    });

    const audit = await server.app.inject({ method: "GET", url: "/api/sharing/audit", headers: server.authHeaders });
    expect(audit.statusCode).toBe(200);
    const events = audit.json().events as Array<Record<string, unknown>>;
    expect(events.map((e) => e.event)).toEqual(["revoke", "access_ok", "refresh", "mint"]);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(["actorId", "at", "event", "id", "kind", "outcome", "shareId"]);
    }
    // The privacy contract, on the wire: no token, no digest, no ciphertext,
    // no node id, no title.
    expect(audit.body).not.toContain(link.token);
    expect(audit.body).not.toContain("YWFhLXNlY3JldC1jaXBoZXJ0ZXh0");
    expect(audit.body).not.toContain(nodeId);
  });

  it("filters by shareId and kind, and caps the limit", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Filters");
    const a = await mintLink(nodeId);
    const b = await mintLink(nodeId);
    await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeEmail: "g@example.com" },
    });

    const forA = await server.app.inject({
      method: "GET",
      url: `/api/sharing/audit?shareId=${a.id}`,
      headers: server.authHeaders,
    });
    expect(forA.json().events.every((e: { shareId: string }) => e.shareId === a.id)).toBe(true);
    expect(forA.json().events).toHaveLength(1);

    const linksOnly = await server.app.inject({
      method: "GET",
      url: "/api/sharing/audit?kind=link",
      headers: server.authHeaders,
    });
    expect(linksOnly.json().events).toHaveLength(2);
    expect(linksOnly.json().events.every((e: { kind: string }) => e.kind === "link")).toBe(true);

    const limited = await server.app.inject({
      method: "GET",
      url: "/api/sharing/audit?limit=1",
      headers: server.authHeaders,
    });
    expect(limited.json().events).toHaveLength(1);

    const bogus = await server.app.inject({
      method: "GET",
      url: "/api/sharing/audit?limit=notanumber",
      headers: server.authHeaders,
    });
    expect(bogus.statusCode).toBe(422);
    void b;
  });

  it("is owner/admin only", async () => {
    server = await makeTestServer();
    const member = await mintUser("audit-member@example.com", "member");
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/audit" })).statusCode).toBe(401);
    expect(
      (await server.app.inject({ method: "GET", url: "/api/sharing/audit", headers: asUser(member.token) })).statusCode,
    ).toBe(403);
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/audit", headers: server.authHeaders })).statusCode).toBe(200);
  });
});
