/**
 * Sealed-only migration tests — the consolidation's slice 3:
 *
 *  - GET /api/sharing/legacy-plaintext lists the reseal candidates (live
 *    links with NO artifact) with the announced cutoff, owner/admin gated;
 *  - POST /api/sharing/shares/:id/reseal mints the sealed replacement (a
 *    fresh token, returned once), revokes the predecessor immediately,
 *    chains them via replacesId, sets the snapshot export time, and mirrors
 *    BOTH sides into the retained legacy table (rollback safety);
 *  - the announced cutoff REVOKES un-resealed plaintext links (never
 *    deletes) — on the owner listing AND on a public hit — audits
 *    cutoff_revoke, leaves sealed links untouched, and reports the revoked
 *    rows to the owner;
 *  - the server never reseals content itself: there is no server path that
 *    produces an artifact from store content (the reseal route only stores
 *    client-sealed ciphertext).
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

const json = { "content-type": "application/json" };
const ARTIFACT = "YjY0dS1pdi10YWctY3Qtc2VhbGVk";

async function createNode(title: string): Promise<string> {
  await seedSystem(server!, server!.ctx.defaultWorkspace);
  const id = crypto.randomUUID();
  const { objectId: _dropped, ...rest } = pagePayload(title);
  await server!.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: { ...json, ...server!.authHeaders },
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

/** Mint a link through the legacy route; sealed links get an artifact attached. */
async function mintLink(nodeId: string, options: { sealed?: boolean } = {}): Promise<{ token: string; id: string }> {
  const minted = await server!.app.inject({
    method: "POST",
    url: "/api/shares",
    headers: { ...json, ...server!.authHeaders },
    payload: { nodeId },
  });
  const token = minted.json().share.token as string;
  if (options.sealed === true) {
    await server!.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(token)}/artifact`,
      headers: { ...json, ...server!.authHeaders },
      payload: { ciphertext: ARTIFACT },
    });
  }
  return { token, id: server!.ctx.shareEnvelope.findByToken(token)!.id };
}

describe("GET /api/sharing/legacy-plaintext", () => {
  it("lists exactly the live plaintext links with the announced cutoff; sealed links and other kinds stay out", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Register");
    const plaintext = await mintLink(nodeId);
    await mintLink(nodeId, { sealed: true });
    await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId, granteeEmail: "g@example.com" },
    });

    const listed = await server.app.inject({
      method: "GET",
      url: "/api/sharing/legacy-plaintext",
      headers: server.authHeaders,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().cutoffAt).toBeNull();
    const rows = listed.json().shares as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: plaintext.id, nodeId, status: "pending-reseal" });
    // The register never leaks tokens.
    expect(listed.body).not.toContain(plaintext.token);
  });

  it("is owner/admin gated", async () => {
    server = await makeTestServer();
    const member = server.ctx.auth.createUser({
      email: "m@example.com",
      passwordHash: await hashPassword("pw-123456"),
    });
    server.ctx.auth.addMember(server.ctx.defaultWorkspace, member.id, "member");
    const memberToken = server.ctx.auth.createSession(member.id).token;
    expect((await server.app.inject({ method: "GET", url: "/api/sharing/legacy-plaintext" })).statusCode).toBe(401);
    expect(
      (
        await server.app.inject({
          method: "GET",
          url: "/api/sharing/legacy-plaintext",
          headers: { authorization: `Bearer ${memberToken}` },
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe("POST /api/sharing/shares/:id/reseal", () => {
  it("mints the sealed replacement, revokes the predecessor, chains them, and mirrors both into the legacy table", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Reseal me");
    const old = await mintLink(nodeId);

    const resealed = await server.app.inject({
      method: "POST",
      url: `/api/sharing/shares/${old.id}/reseal`,
      headers: { ...json, ...server.authHeaders },
      payload: { artifact: ARTIFACT },
    });
    expect(resealed.statusCode).toBe(201);
    const replacement = resealed.json().share;
    expect(replacement.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(replacement.token).not.toBe(old.token);
    expect(replacement.replacesId).toBe(old.id);
    expect(replacement.sealedAt).not.toBeNull();

    // The predecessor dies immediately; the replacement serves the viewer.
    expect((await server.app.inject({ method: "GET", url: `/s/${old.token}` })).statusCode).toBe(404);
    const view = await server.app.inject({ method: "GET", url: `/s/${replacement.token}` });
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain(ARTIFACT);

    // The audit chain: the old row's revoke, the new row's mint.
    const oldEvents = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: old.id });
    expect(oldEvents.map((e) => e.event)).toContain("revoke");
    const newEvents = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: replacement.id });
    expect(newEvents.map((e) => e.event)).toEqual(["access_ok", "mint"]);

    // Rollback safety: BOTH sides mirrored into the retained legacy table.
    const legacyOld = server.ctx.shares.listAll().find((row) => row.token === old.token);
    expect(legacyOld?.revokedAt).not.toBeNull();
    const legacyNew = server.ctx.shares.listAll().find((row) => row.token === replacement.token);
    expect(legacyNew).toBeDefined();
    expect(legacyNew?.artifact).toBe(ARTIFACT);

    // The register keeps REPORTING the predecessor (revoked, never silently
    // dropped) — no longer as a reseal candidate.
    const register = await server.app.inject({
      method: "GET",
      url: "/api/sharing/legacy-plaintext",
      headers: server.authHeaders,
    });
    const registerRows = register.json().shares as Array<Record<string, unknown>>;
    expect(registerRows).toHaveLength(1);
    expect(registerRows[0]).toMatchObject({ id: old.id, status: "revoked" });
  });

  it("fails loud: unknown/revoked/non-link ids 404, a missing artifact 422, anonymous 401", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Gates");
    const old = await mintLink(nodeId);
    const headers = { ...json, ...server.authHeaders };

    expect(
      (
        await server.app.inject({
          method: "POST",
          url: `/api/sharing/shares/${crypto.randomUUID()}/reseal`,
          headers,
          payload: { artifact: ARTIFACT },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.app.inject({
          method: "POST",
          url: `/api/sharing/shares/${old.id}/reseal`,
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (await server.app.inject({ method: "POST", url: `/api/sharing/shares/${old.id}/reseal`, headers: json, payload: { artifact: ARTIFACT } })).statusCode,
    ).toBe(401);

    // A grant id is not a link — 404 the same way.
    const grant = await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers,
      payload: { nodeId, granteeEmail: "g@example.com" },
    });
    expect(
      (
        await server.app.inject({
          method: "POST",
          url: `/api/sharing/shares/${grant.json().grant.id}/reseal`,
          headers,
          payload: { artifact: ARTIFACT },
        })
      ).statusCode,
    ).toBe(404);

    // A revoked link cannot be resealed.
    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${old.id}`, headers: server.authHeaders });
    expect(
      (
        await server.app.inject({
          method: "POST",
          url: `/api/sharing/shares/${old.id}/reseal`,
          headers,
          payload: { artifact: ARTIFACT },
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe("the announced cutoff", () => {
  it("revokes un-resealed plaintext links on the owner listing — never deletes — and reports them", async () => {
    server = await makeTestServer({ legacyShareCutoff: Date.now() - 1000 });
    const nodeId = await createNode("Cutoff");
    const plaintext = await mintLink(nodeId);
    const sealed = await mintLink(nodeId, { sealed: true });

    const register = await server.app.inject({
      method: "GET",
      url: "/api/sharing/legacy-plaintext",
      headers: server.authHeaders,
    });
    expect(register.json().cutoffAt).toBeTypeOf("number");
    const rows = register.json().shares as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: plaintext.id, status: "revoked-by-cutoff" });

    // Revoked, never deleted: the envelope AND the legacy table keep the row.
    expect(server.ctx.shareEnvelope.get(plaintext.id)!.revokedAt).not.toBeNull();
    expect(server.ctx.shares.listAll().some((row) => row.token === plaintext.token)).toBe(true);
    // The cutoff revocation is audited as such.
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: plaintext.id });
    expect(events.map((e) => e.event)).toContain("cutoff_revoke");
    // Sealed links are untouched.
    expect(server.ctx.shareEnvelope.get(sealed.id)!.revokedAt).toBeNull();
    expect((await server.app.inject({ method: "GET", url: `/s/${sealed.token}` })).statusCode).toBe(200);
    expect((await server.app.inject({ method: "GET", url: `/s/${plaintext.token}` })).statusCode).toBe(404);
  });

  it("revokes on a public plaintext hit past the cutoff (lazy enforcement, no sweeper)", async () => {
    server = await makeTestServer({ legacyShareCutoff: Date.now() - 1000 });
    const nodeId = await createNode("Lazy");
    const plaintext = await mintLink(nodeId);

    const view = await server.app.inject({ method: "GET", url: `/s/${plaintext.token}` });
    expect(view.statusCode).toBe(404);
    expect(server.ctx.shareEnvelope.get(plaintext.id)!.revokedAt).not.toBeNull();
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: plaintext.id });
    expect(events.map((e) => e.event)).toContain("cutoff_revoke");
  });

  it("a FUTURE cutoff revokes nothing", async () => {
    server = await makeTestServer({ legacyShareCutoff: Date.now() + 60 * 60 * 1000 });
    const nodeId = await createNode("Future");
    const plaintext = await mintLink(nodeId);

    const view = await server.app.inject({ method: "GET", url: `/s/${plaintext.token}` });
    expect(view.statusCode).toBe(200);
    const register = await server.app.inject({
      method: "GET",
      url: "/api/sharing/legacy-plaintext",
      headers: server.authHeaders,
    });
    expect(register.json().shares[0]).toMatchObject({ id: plaintext.id, status: "pending-reseal" });
  });
});
