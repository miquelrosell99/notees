/**
 * POST /api/admin/prune (routes-admin.ts): deletes envelopes covered by the
 * workspace's stored SEALED snapshot older than the retention tail, records
 * compaction_segment bookkeeping, and VACUUMs. Operator key or workspace
 * owner only; refuses 409 no_snapshot without a restore point.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { newEnvelope, type Envelope } from "@notees/protocol";

import {
  closeTestServer,
  makeTestServer,
  sealForWire,
  TEST_ACTOR,
  type TestServer,
} from "./helpers";

let server: TestServer | null = null;

const WORKSPACE = "4b7d1a00-2222-4000-8000-000000000003";

function admin(method: string, url: string, payload?: unknown) {
  return server!.app.inject({
    method: method as "GET",
    url,
    headers: { "content-type": "application/json", ...server!.authHeaders },
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

beforeEach(async () => {
  server = await makeTestServer();
});

afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

describe("POST /api/admin/prune", () => {
  const DAY = 86_400_000;

  function envelopeAt(physical: number, name: string): Envelope {
    return newEnvelope({
      workspaceId: WORKSPACE,
      actorId: TEST_ACTOR,
      deviceId: "prune-test",
      client: "test",
      hlc: { physical, logical: 0 },
      affectedNodeIds: [],
      opType: "propertySchema.create",
      payload: {
        propertySchemaId: crypto.randomUUID(),
        name,
        type: "text",
      },
    });
  }

  it("refuses 409 no_snapshot when no snapshot covers the workspace", async () => {
    const res = await admin("POST", "/api/admin/prune", { workspaceId: WORKSPACE });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("no_snapshot");
  });

  it("prunes covered envelopes older than the retention tail and keeps the rest", async () => {
    const now = Date.now();
    const old = envelopeAt(now - 40 * DAY, "prune-old");
    const recent = envelopeAt(now - 1 * DAY, "prune-recent");
    const { seqs } = server!.ctx.relay.ingest(await sealForWire([old]), now - 40 * DAY);
    server!.ctx.relay.ingest(await sealForWire([recent]), now - 1 * DAY);
    const watermark = Math.max(...Object.values(seqs));
    server!.ctx.relay.saveSnapshot(
      WORKSPACE,
      crypto.randomUUID(),
      0,
      watermark,
      Buffer.from("sealed-snapshot-bytes"),
    );
    const res = await admin("POST", "/api/admin/prune", { workspaceId: WORKSPACE, retentionDays: 30 });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.watermarkSeq).toBe(watermark);
    // prune-old is covered + older than the tail; prune-recent survives.
    expect(body.prunedCount).toBe(1);
    expect(body.keptCount).toBe(1);
    expect(body.vacuumed).toBe(true);
    expect(server!.ctx.relay.stats(WORKSPACE).envelopeCount).toBe(1);
    expect(server!.ctx.relay.stats(WORKSPACE).compactedOperationCount).toBeGreaterThanOrEqual(1);
  });

  it("retentionDays 0 prunes everything covered; post-watermark envelopes survive", async () => {
    const now = Date.now();
    const coveredEnv = envelopeAt(now - 1 * DAY, "prune-covered");
    const { seqs } = server!.ctx.relay.ingest(await sealForWire([coveredEnv]));
    const watermark = Math.max(...Object.values(seqs));
    server!.ctx.relay.saveSnapshot(
      WORKSPACE,
      crypto.randomUUID(),
      0,
      watermark,
      Buffer.from("sealed-snapshot-bytes"),
    );
    const after = envelopeAt(now, "prune-after-watermark");
    server!.ctx.relay.ingest(await sealForWire([after]));
    const res = await admin("POST", "/api/admin/prune", {
      workspaceId: WORKSPACE,
      retentionDays: 0,
      vacuum: false,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.vacuumed).toBe(false);
    // Everything at or below the watermark is pruned (covered);
    // the post-watermark envelope is not covered and survives.
    expect(body.prunedCount).toBe(1);
    expect(body.keptCount).toBe(1);
  });
});

describe("POST /api/admin/prune — owner authorization", () => {
  it("rejects unauthenticated callers and non-owner accounts; the workspace owner prunes", async () => {
    await closeTestServer(server!);
    server = await makeTestServer({ signupEnabled: true });
    await server.app.inject({ method: "POST", url: "/api/setup", payload: { email: "admin@example.com", password: "admin-password-1" } });

    // Seed a covered envelope + snapshot so the prune itself would succeed.
    const now = Date.now();
    const env = newEnvelope({
      workspaceId: WORKSPACE,
      actorId: TEST_ACTOR,
      deviceId: "prune-auth-test",
      client: "test",
      hlc: { physical: now - 40 * 86_400_000, logical: 0 },
      affectedNodeIds: [],
      opType: "propertySchema.create",
      payload: { propertySchemaId: crypto.randomUUID(), name: "auth-probe", type: "text" },
    });
    const { seqs } = server.ctx.relay.ingest(await sealForWire([env]), now - 40 * 86_400_000);
    server.ctx.relay.saveSnapshot(
      WORKSPACE,
      crypto.randomUUID(),
      0,
      Math.max(...Object.values(seqs)),
      Buffer.from("sealed-snapshot-bytes"),
    );

    // No credentials → 401.
    const anon = await server.app.inject({
      method: "POST",
      url: "/api/admin/prune",
      headers: { "content-type": "application/json" },
      payload: { workspaceId: WORKSPACE },
    });
    expect(anon.statusCode).toBe(401);

    // A signed-in NON-member account → 403.
    const outsider = await server.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { email: "outsider@example.com", password: "outsider-pass-1" },
    });
    const outsiderToken = outsider.json().token as string;
    const denied = await server.app.inject({
      method: "POST",
      url: "/api/admin/prune",
      headers: { "content-type": "application/json", authorization: `Bearer ${outsiderToken}` },
      payload: { workspaceId: WORKSPACE },
    });
    expect(denied.statusCode).toBe(403);

    // The workspace OWNER (session credential, not the operator key) prunes.
    const owner = await server.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { email: "owner@example.com", password: "owner-password-1" },
    });
    const ownerToken = owner.json().token as string;
    const ownerId = owner.json().user.id as string;
    server.ctx.auth.addMember(WORKSPACE, ownerId, "owner");
    const allowed = await server.app.inject({
      method: "POST",
      url: "/api/admin/prune",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      payload: { workspaceId: WORKSPACE },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().prunedCount).toBe(1);
  });
});
