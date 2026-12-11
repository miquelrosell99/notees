/**
 * POST /api/capture/web-page — auth classes, validation, and the refusal
 * stack. Capture is RETIRED server-side with the E2EE-only removal: the
 * route held a plaintext channel into the workspace (url/accessDate
 * stamping, the read-later inbox, idempotent re-capture) — every workspace
 * is keyed now and the server has no plaintext channel, so a valid request
 * answers 409 e2ee_required UNCONDITIONALLY (the client captures through
 * the tab relay). The pins that survive cover the auth classes, the
 * validation-first order, the feature-gate precedence, and the refusal
 * itself; the retired-behavior pins (stamping, inbox, idempotency) died
 * with the behavior they pinned (law 2a).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InjectOptions } from "fastify";

import { chainNodeIds, dayNodeId, SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { closeTestServer, ingest, makeTestServer, testEnvelope, type TestServer } from "./helpers";

const CAPTURE_URL = "https://example.com/article";
const CAPTURE_BODY = { url: CAPTURE_URL, title: "Example article", mode: "source" };

let server: TestServer | null = null;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (server !== null) { await closeTestServer(server); server = null; }
});

async function sessionHeaders(s: TestServer): Promise<Record<string, string>> {
  await s.app.inject({ method: "POST", url: "/api/setup", payload: { email: "admin@example.com", password: "admin-password-1" } });
  const login = await s.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@example.com", password: "admin-password-1" } });
  return { authorization: `Bearer ${login.json().token}` };
}

async function scopedKey(s: TestServer, scopes: string[]): Promise<string> {
  const created = await s.app.inject({
    method: "POST",
    url: "/api/api-keys",
    headers: await sessionHeaders(s),
    payload: { name: "connector", scopes },
  });
  expect(created.statusCode).toBe(201);
  return created.json().token;
}

function capture(s: TestServer, body: unknown, headers: Record<string, string>) {
  return s.app.inject({ method: "POST", url: "/api/capture/web-page", headers: { "content-type": "application/json", ...headers }, payload: body } as InjectOptions);
}

describe("POST /api/capture/web-page — skeleton (task 4)", () => {
  it("rejects unauthenticated calls with 401", async () => {
    server = await makeTestServer();
    const res = await capture(server, CAPTURE_BODY, {});
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthenticated");
  });

  it("rejects a scoped key without capture.write (403 scope_denied)", async () => {
    server = await makeTestServer();
    const key = await scopedKey(server, ["objects.read"]);
    const res = await capture(server, CAPTURE_BODY, { "x-api-key": key });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("scope_denied");
  });

  it("a valid request answers 409 e2ee_required UNCONDITIONALLY — scoped key or session, nothing is stamped", async () => {
    server = await makeTestServer();
    const key = await scopedKey(server, ["capture.write"]);
    const viaKey = await capture(server, CAPTURE_BODY, { "x-api-key": key });
    expect(viaKey.statusCode).toBe(409);
    expect(viaKey.json().error.code).toBe("e2ee_required");
    const viaSession = await capture(server, { ...CAPTURE_BODY, url: "https://example.com/other" }, await sessionHeaders(server));
    expect(viaSession.statusCode).toBe(409);
    expect(server.ctx.relay.envelopeCount(server.ctx.defaultWorkspace)).toBe(0);
  });

  it("rejects malformed bodies with 422 and persists nothing", async () => {
    server = await makeTestServer();
    const bad = await capture(server, { url: "not a url", title: "T", mode: "source" }, server.authHeaders);
    expect(bad.statusCode).toBe(422);
    const oversized = await capture(server, { url: `https://example.com/${"a".repeat(2100)}`, title: "T", mode: "source" }, server.authHeaders);
    expect(oversized.statusCode).toBe(422);
    const ftp = await capture(server, { url: "ftp://example.com/x", title: "T", mode: "readlater" }, server.authHeaders);
    expect(ftp.statusCode).toBe(422);
    const before = server.ctx.relay.envelopeCount(server.ctx.defaultWorkspace);
    expect(before).toBe(0);
  });
});

describe("E2EE rejection (unconditional — task 9)", () => {
  it("every workspace gets 409 e2ee_required and nothing is stamped — key row or not", async () => {
    server = await makeTestServer();
    // No key row on the default workspace: the refusal no longer consults
    // one (E2EE is the only mode).
    const res = await capture(server, CAPTURE_BODY, server.authHeaders);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("e2ee_required");
    expect(server.ctx.relay.envelopeCount(server.ctx.defaultWorkspace)).toBe(0);
  });
});

describe("feature gating (task 10)", () => {
  it("a disabled readItLater row answers 403 feature_disabled for both modes", async () => {
    server = await makeTestServer();
    await ingest(server, [
      testEnvelope({
        workspaceId: server.ctx.defaultWorkspace,
        opType: "workspace.feature.set",
        payload: { feature: "readItLater", enabled: false },
      }),
    ]);
    for (const mode of ["source", "readlater"] as const) {
      const res = await capture(server, { url: `https://off.example/${mode}`, title: "T", mode }, server.authHeaders);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("feature_disabled");
    }
  });

  it("an absent row (F2 default) reaches the same unconditional 409", async () => {
    server = await makeTestServer();
    const res = await capture(server, CAPTURE_BODY, server.authHeaders);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("e2ee_required");
  });
});
