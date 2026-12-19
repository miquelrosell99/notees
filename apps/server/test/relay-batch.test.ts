import { afterEach, describe, expect, it } from "vitest";

import { hashPassword } from "../src/auth.js";
import { closeTestServer, ingest, sealForWire, makeTestServer, pagePayload, testEnvelope, TEST_ACTOR, type TestServer } from "./helpers";
import type { Envelope } from "@notees/protocol";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

describe("POST /batch", () => {
  it("saves a valid envelope and reports savedCount/savedIds", async () => {
    server = await makeTestServer();
    const env = testEnvelope({ opType: "object.create", payload: pagePayload("First") });
    const res = await ingest(server, [env]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ savedCount: 1, savedIds: [env.id] });
  });

  it("duplicate ids are silently ignored (idempotent retry)", async () => {
    server = await makeTestServer();
    const env = testEnvelope({ opType: "object.create", payload: pagePayload("Twice") });
    const first = await ingest(server, [env]);
    expect(first.json().savedCount).toBe(1);
    const retry = await ingest(server, [env]);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ savedCount: 0, savedIds: [] });

    const catchUp = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { workspaceId: server.workspaceId, afterSeq: 0, limit: 100 },
    });
    const body = catchUp.json();
    expect(body.envelopes).toHaveLength(1);
    expect(body.envelopes[0].id).toBe(env.id);
    // catch-up envelopes never carry a server seq inside the envelope.
    expect(body.envelopes[0].seq).toBeUndefined();
  });

  it("mixed batches across workspaces ingest independently", async () => {
    server = await makeTestServer();
    const otherWorkspace = "22222222-2222-4333-8444-555555555555";
    const a = testEnvelope({ opType: "object.create", payload: pagePayload("A") });
    const b = testEnvelope({ workspaceId: otherWorkspace, opType: "object.create", payload: pagePayload("B") });
    const res = await ingest(server, [a, b]);
    expect(res.statusCode).toBe(200);
    expect(res.json().savedCount).toBe(2);
    const statsA = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(statsA.json().envelopeCount).toBe(1);
  });

  it("per-envelope rate accounting: exceeding the workspace bucket answers 429", async () => {
    server = await makeTestServer({ relayBatchPerMinute: 3 });
    const envelopes = Array.from({ length: 4 }, () =>
      testEnvelope({ opType: "object.create", payload: pagePayload("r") }),
    );
    const res = await ingest(server, envelopes);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe("rate_limited");
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(res.headers["retry-after"])).toBeLessThanOrEqual(60);
  });
});

describe("ingest validation (WIRE error shapes)", () => {
  it("requires authentication", async () => {
    server = await makeTestServer();
    const env = testEnvelope({ opType: "object.create", payload: pagePayload("x") });
    const res = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json" },
      payload: { envelopes: [env] },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatchObject({ code: "unauthenticated", status: 401 });
  });

  it("rejects a wrong key with the unauthenticated envelope", async () => {
    server = await makeTestServer();
    const env = testEnvelope({ opType: "object.create", payload: pagePayload("x") });
    const res = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", "x-api-key": `nk_${"b".repeat(32)}` },
      payload: { envelopes: [env] },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthenticated");
  });

  it("rejects envelopes without protocolVersion (422 validation_failed)", async () => {
    server = await makeTestServer();
    const env = testEnvelope({ opType: "object.create", payload: pagePayload("x") });
    const broken = { ...env, protocolVersion: undefined } as Record<string, unknown>;
    delete broken.protocolVersion;
    const res = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { envelopes: [broken] },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: "validation_failed", status: 422 });
  });

  it("rejects PLAINTEXT payloads outright (E2EE-only wire — semantic validation is client-side)", async () => {
    server = await makeTestServer();
    const res = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { envelopes: [testEnvelope({ opType: "object.create", payload: pagePayload("plain") })] },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("validation_failed");
    expect(res.json().error.message).toContain("$e");
  });

  it("treats sealed payloads as opaque (unknown opType / inner payload shape ride the seal)", async () => {
    server = await makeTestServer();
    const env = testEnvelope({ opType: "object.explode", payload: { anything: "goes-inside-the-seal" } });
    const res = await ingest(server, [env]);
    expect(res.statusCode).toBe(200);
    expect(res.json().savedCount).toBe(1);
  });

  it("accepts a sealed trash.empty op and round-trips it through catch-up; rejects a malformed $e slot", async () => {
    server = await makeTestServer();
    const ok = testEnvelope({ opType: "trash.empty", payload: {} });
    const res = await ingest(server, [ok]);
    expect(res.statusCode).toBe(200);
    const catchUp = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { workspaceId: server.workspaceId, afterSeq: 0, limit: 100 },
    });
    expect(catchUp.json().envelopes.map((e: { id: string }) => e.id)).toContain(ok.id);

    const malformed = { ...ok, id: crypto.randomUUID(), payload: { $e: { iv: "x" } } };
    const rejected = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { envelopes: [malformed] },
    });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().error.code).toBe("validation_failed");
  });

  it("rejects batches over 1000 envelopes", async () => {
    server = await makeTestServer();
    const envelopes = Array.from({ length: 1001 }, () =>
      testEnvelope({ opType: "object.create", payload: pagePayload("bulk") }),
    );
    const res = await ingest(server, envelopes);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("validation_failed");
  });

  it("rejects a sealed envelope smuggled with retired plaintext metadata keys (422)", async () => {
    server = await makeTestServer();
    const [sealed] = await sealForWire([testEnvelope({ opType: "object.create", payload: pagePayload("strict") })]);
    const res = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { envelopes: [{ ...sealed, opType: "object.create", actorId: TEST_ACTOR }] },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("validation_failed");
  });
});

describe("actor attribution registry (GET /api/actors)", () => {
  it("records X-Actor-Id -> userId at first authenticated ingest; operator-key ingests record nothing; first claim wins", async () => {
    server = await makeTestServer();
    const srv = server;
    // Operator-key ingest: no user principal, no claim (even with X-Actor-Id).
    const actorId = "0192a000-0000-7000-8000-000000000042";
    await srv.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", ...srv.authHeaders, "x-actor-id": actorId },
      payload: { envelopes: await sealForWire([testEnvelope({ actorId, opType: "object.create", payload: pagePayload("By operator") })]) },
    });

    const writer = server.ctx.auth.createUser({
      email: "writer@example.com",
      passwordHash: await hashPassword("writer-password-1"),
    });
    server.ctx.auth.addMember(server.workspaceId, writer.id, "owner");
    const session = server.ctx.auth.createSession(writer.id).token;
    const asUser = async (payload: { envelopes: Envelope[]; actorId?: string }) =>
      srv.app.inject({
        method: "POST",
        url: "/api/relay/v2/batch",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session}`,
          ...(payload.actorId !== undefined ? { "x-actor-id": payload.actorId } : {}),
        },
        payload: { envelopes: await sealForWire(payload.envelopes) },
      });
    const res = await asUser({
      actorId,
      envelopes: [testEnvelope({ actorId, opType: "object.create", payload: pagePayload("By user") })],
    });
    expect(res.statusCode).toBe(200);

    const actors = await server.app.inject({
      method: "GET",
      url: "/api/actors",
      headers: { authorization: `Bearer ${session}` },
    });
    expect(actors.statusCode).toBe(200);
    expect(actors.json().actors).toEqual([
      { actorId, userId: writer.id, email: "writer@example.com", displayName: null },
    ]);

    // First claim wins: the same actor claiming as ANOTHER user keeps the
    // original mapping (INSERT OR IGNORE — a device actor never re-points).
    const other = server.ctx.auth.createUser({
      email: "other@example.com",
      passwordHash: await hashPassword("other-password-1"),
    });
    server.ctx.auth.addMember(server.workspaceId, other.id, "owner");
    const otherSession = server.ctx.auth.createSession(other.id).token;
    await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", authorization: `Bearer ${otherSession}`, "x-actor-id": actorId },
      payload: {
        envelopes: await sealForWire([testEnvelope({ actorId, opType: "object.create", payload: pagePayload("By other") })]),
      },
    });
    const after = await server.app.inject({
      method: "GET",
      url: "/api/actors",
      headers: { authorization: `Bearer ${otherSession}` },
    });
    expect(after.json().actors).toHaveLength(1);
    expect(after.json().actors[0].userId).toBe(writer.id);
  });

  it("rejects anonymous reads with 401", async () => {
    server = await makeTestServer();
    const res = await server.app.inject({ method: "GET", url: "/api/actors" });
    expect(res.statusCode).toBe(401);
  });
});
