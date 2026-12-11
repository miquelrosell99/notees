/**
 * Projection readiness + rebuild (the reindex-observability slice):
 *
 *  - GET /stats carries projectionReady/projectionPending/projectionDiverged —
 *    the server's honest answer for "can content queries be trusted right
 *    now" (a workspace whose derived projection is mid-rehydration or
 *    latched diverged answers reads incompletely; clients warn from this);
 *  - POST /workspaces/:id/projection/rebuild (owner-only) drops the derived
 *    projection so the next touch rehydrates from the log — the derived
 *    state is disposable, the log is the authority.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  closeTestServer,
  ingest,
  makeTestServer,
  pagePayload,
  seedSystem,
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

async function setupAdmin(target: TestServer): Promise<string> {
  const res = await target.app.inject({
    method: "POST",
    url: "/api/setup",
    headers: { "content-type": "application/json" },
    payload: { email: "owner@example.test", password: "correct-horse-24" },
  });
  expect(res.statusCode).toBe(201);
  return res.json().token as string;
}

function sessionHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

describe("projection readiness + rebuild", () => {
  it("GET /stats reports projectionReady once the projection is hydrated", async () => {
    server = await makeTestServer();
    await seedSystem(server, server.workspaceId);
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const res = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      projectionReady: true,
      projectionDiverged: false,
      // The hydrated seeded workspace carries the full seed manifest.
      seedsConverged: true,
    });
    expect(typeof res.json().projectionPending).toBe("number");
  });

  it("POST projection/rebuild drops the projection; the next touch rehydrates it (owner-only)", async () => {
    server = await makeTestServer();
    const token = await setupAdmin(server);
    const created = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: sessionHeaders(token),
      payload: { name: "source", wrappedKey: "c291cmNl" },
    });
    const sourceId = created.json().id as string;
    await seedSystem(server, sourceId);
    const nodeId = "11111111-2222-4333-8444-5555555555aa";
    const ingested = await ingest(server, [
      testEnvelope({ workspaceId: sourceId, opType: "object.create", payload: pagePayload("rebuild-me", { objectId: nodeId }) }),
    ]);
    expect(ingested.statusCode).toBe(200);

    const rebuilt = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${sourceId}/projection/rebuild`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(rebuilt.statusCode).toBe(200);
    expect(rebuilt.json()).toEqual({ rebuilt: true, workspaceId: sourceId });

    // The derived file is gone; the next read rehydrates from the log and
    // the projection answers again (the node is readable, readiness green).
    const store = server.ctx.workspaces.storeFor(sourceId);
    expect(store.getNode(nodeId)).toBeDefined();
    const stats = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${sourceId}`,
      headers: server.authHeaders,
    });
    expect(stats.json().projectionReady).toBe(true);
  });

  it("a non-owner member is refused 403", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const ownerToken = await setupAdmin(server);
    const created = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: sessionHeaders(ownerToken),
      payload: { name: "mine", wrappedKey: "bWluZQ" },
    });
    const sourceId = created.json().id as string;
    const signup = await server.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      headers: { "content-type": "application/json" },
      payload: { email: "member@example.test", password: "correct-horse-24" },
    });
    const memberToken = signup.json().token as string;
    server.ctx.auth.addMember(sourceId, signup.json().user.id as string, "member");

    const res = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${sourceId}/projection/rebuild`,
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(res.statusCode).toBe(403);
  });
});
