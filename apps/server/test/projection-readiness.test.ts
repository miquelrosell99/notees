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
    });
    expect(typeof res.json().projectionPending).toBe("number");
  });

  it("POST projection/rebuild drops the projection; the next touch rehydrates it (owner-only)", async () => {
    server = await makeTestServer();
    const token = await setupAdmin(server);
    const me = await server.app.inject({ method: "GET", url: "/api/auth/me", headers: sessionHeaders(token) });
    const userId = me.json().id as string;
    const sourceId = server.ctx.auth.createWorkspace({ name: "source", createdBy: userId });
    server.ctx.auth.addMember(sourceId, userId, "owner");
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
    const store = await server.ctx.workspaces.storeFor(sourceId);
    expect(store.getNode(nodeId)).toBeDefined();
    const stats = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${sourceId}`,
      headers: server.authHeaders,
    });
    expect(stats.json().projectionReady).toBe(true);
  });

  it("reports live rebuild progress across replay pages while /stats stays responsive", async () => {
    server = await makeTestServer();
    const token = await setupAdmin(server);
    const created = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: sessionHeaders(token),
      payload: { name: "rebuild-progress", wrappedKey: "cmVidWlsZA" },
    });
    const workspaceId = created.json().id as string;
    const count = 20_005; // three replay pages (10_000-envelope page size)
    const batch = Array.from({ length: count }, (_, index) =>
      testEnvelope({ workspaceId, opType: "object.create", payload: pagePayload(`bulk-${index}`) }),
    );
    // Seed the log directly (HTTP /batch caps at 1_000 envelopes); the rebuild
    // under test replays from the log regardless of how the envelopes landed.
    server.ctx.relay.ingest(batch);
    const targetSeq = server.ctx.relay.latestSeq(workspaceId);

    const rebuilt = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/projection/rebuild`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(rebuilt.statusCode).toBe(200);

    const statsUrl = `/api/relay/v2/stats?workspaceId=${workspaceId}`;
    const started = await server.app.inject({
      method: "GET",
      url: statsUrl,
      headers: server.authHeaders,
    });
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({
      projectionReady: false,
      projectionPhase: "replaying",
      projectionAppliedSeq: 0,
      projectionTargetSeq: targetSeq,
    });
    expect(typeof started.json().projectionStartedAt).toBe("number");

    // One turn of the event loop runs 1–2 pages (each 10_000 envelopes) and
    // yields before the last page — the exact window a rebuild used to block.
    await new Promise((resolve) => setImmediate(resolve));
    const midReplay = await server.app.inject({
      method: "GET",
      url: statsUrl,
      headers: server.authHeaders,
    });
    expect(midReplay.statusCode).toBe(200);
    expect(midReplay.json()).toMatchObject({
      projectionReady: false,
      projectionPhase: "replaying",
    });
    expect(midReplay.json().projectionAppliedSeq).toBeGreaterThanOrEqual(10_000);
    expect(midReplay.json().projectionAppliedSeq).toBeLessThan(targetSeq);

    await server.ctx.workspaces.sweepNow(workspaceId);
    const finished = await server.app.inject({
      method: "GET",
      url: statsUrl,
      headers: server.authHeaders,
    });
    expect(finished.json()).toMatchObject({
      projectionReady: true,
      projectionPhase: null,
      projectionAppliedSeq: targetSeq,
      projectionStartedAt: null,
    });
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
