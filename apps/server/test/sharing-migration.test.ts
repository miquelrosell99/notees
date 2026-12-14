/**
 * Client-side reseal tests:
 *
 *  - POST /api/sharing/shares/:id/reseal mints the sealed replacement (a
 *    fresh token, returned once), revokes the predecessor immediately,
 *    chains them via replacesId, sets the snapshot export time, and mirrors
 *    BOTH sides into the retained legacy table (rollback safety);
 *  - artifact-less links never resolve on `/s/:token` (404) — only
 *    client-sealed ciphertext is ever served;
 *  - the server never reseals content itself: there is no server path that
 *    produces an artifact from store content (the reseal route only stores
 *    client-sealed ciphertext).
 */

import { afterEach, describe, expect, it } from "vitest";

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

    // The unified management list keeps REPORTING the predecessor (revoked,
    // never silently dropped) alongside the replacement.
    const listed = await server.app.inject({
      method: "GET",
      url: "/api/sharing/shares?kind=link",
      headers: server.authHeaders,
    });
    const rows = listed.json().shares as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.id === old.id)).toMatchObject({ revokedAt: expect.any(Number) });
    expect(rows.find((r) => r.id === replacement.id)).toMatchObject({ revokedAt: null });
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

describe("artifact-less links under E2EE-only", () => {
  it("never serve server-side (404); only client-sealed artifacts resolve", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Legacy");
    const unsealed = await mintLink(nodeId);
    const sealed = await mintLink(nodeId, { sealed: true });

    expect((await server.app.inject({ method: "GET", url: `/s/${sealed.token}` })).statusCode).toBe(200);
    expect((await server.app.inject({ method: "GET", url: `/s/${unsealed.token}` })).statusCode).toBe(404);
  });
});
