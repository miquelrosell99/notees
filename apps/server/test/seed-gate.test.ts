/**
 * Seed-shim gate: the server seeds ONLY keyless workspaces. A workspace that
 * carries a `workspace_key` row is client-seeded (the client stamps the
 * system seeds with its own device and pushes them encrypted); the server
 * must never write plaintext seeds into it. Keyless workspaces keep the
 * server shim that GTK/Flutter/CLI rely on today.
 *
 * API workspace creation is keyed-only (a wrappedKey bundle is mandatory),
 * so the keyless fixtures here are bare workspace ids — no row, no key, no
 * envelopes: exactly the shape the shim is invoked on (the gate is the
 * workspace_key row itself, checked before anything else).
 */

import { afterEach, describe, expect, it } from "vitest";

import { closeTestServer, makeTestServer, type TestServer, TEST_WORKSPACE } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

function envelopeCount(workspaceId: string): number {
  return server!.ctx.relay.stats(workspaceId).envelopeCount;
}

describe("seed shim gate", () => {
  it("a keyless workspace seeds as today (server shim)", async () => {
    server = await makeTestServer();

    const result = await server.ctx.ensureSeeded(TEST_WORKSPACE);
    expect(result.seededCount).toBeGreaterThan(0);
    expect(envelopeCount(TEST_WORKSPACE)).toBeGreaterThan(0);
  });

  it("a workspace WITH a workspace_key row stays empty (client-seeded only)", async () => {
    server = await makeTestServer();
    const workspaceId = crypto.randomUUID();
    server.ctx.auth.putWorkspaceKey(workspaceId, "b64u-opaque-wrapped-key");

    const result = await server.ctx.ensureSeeded(workspaceId);

    expect(result.seededCount).toBe(0);
    expect(envelopeCount(workspaceId)).toBe(0);
    const store = server.ctx.workspaces.storeFor(workspaceId);
    const row = store.database.prepare("SELECT COUNT(*) AS n FROM node").get() as { n: number };
    expect(row.n).toBe(0);
  });
});
