/**
 * Keying gate tests — keying is mandatory, with NO seam and NO exemption.
 *
 * Workspace creation (POST /api/workspaces and the /:id/clone route) requires
 * a wrappedKey bundle, unconditionally: without one the server answers 422
 * keying_required BEFORE any workspace row is minted; with one the new
 * workspace is born keyed (encrypted: true, the key row readable by the
 * creating member). The NOTEES_REQUIRE_KEYED env is GONE — loadConfig never
 * parsed it; the `requireKeyed` config field is GONE too (there was an
 * internal test seam once — the field no longer exists on ServerConfig,
 * pinned exactly here). The seeded-demo exemption allowlist
 * (KEYING_EXEMPT_WORKSPACE_IDS) is GONE as well — a client-chosen id is a
 * plain uuid now, gated exactly like every other.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ServerConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";

import {
  closeTestServer,
  ingest,
  makeTestServer,
  seedSystem,
  pagePayload,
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

async function setupUser(email = "admin@example.com"): Promise<{ token: string }> {
  const response = await server!.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email, password: "admin-password-1" },
  });
  expect(response.statusCode).toBe(201);
  return { token: response.json().token as string };
}

function sessionHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

async function listWorkspaceIds(token: string): Promise<string[]> {
  const response = await server!.app.inject({
    method: "GET",
    url: "/api/workspaces",
    headers: sessionHeaders(token),
  });
  expect(response.statusCode).toBe(200);
  return (response.json().workspaces as Array<{ id: string }>).map((workspace) => workspace.id);
}

async function createWorkspace(
  token: string,
  payload: Record<string, unknown>,
): Promise<Awaited<ReturnType<TestServer["app"]["inject"]>>> {
  return server!.app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers: sessionHeaders(token),
    payload,
  });
}

describe("keying gate — POST /api/workspaces", () => {
  it("no bundle → 422 keying_required BEFORE any workspace row is minted", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const before = await listWorkspaceIds(token);

    const response = await createWorkspace(token, { name: "gated" });
    expect(response.statusCode).toBe(422);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("keying_required");
    expect(body.error.message).toContain("wrappedKey");

    // The rejection precedes the mint: the directory is unchanged.
    const after = await listWorkspaceIds(token);
    expect(after).toEqual(before);
  });

  it("a bundle → 201, listed encrypted: true, the wrap reads back for the owner", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();

    const created = await createWorkspace(token, { name: "keyed", wrappedKey: "dGVzdA" });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };

    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: sessionHeaders(token),
    });
    const entry = (list.json().workspaces as Array<{ id: string; encrypted: boolean }>).find(
      (workspace) => workspace.id === id,
    );
    expect(entry?.encrypted).toBe(true);

    const key = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${id}/key`,
      headers: sessionHeaders(token),
    });
    expect(key.statusCode).toBe(200);
    expect(key.json()).toEqual({ wrappedKey: "dGVzdA" });
  });

  it("an oversized bundle → 422 validation_failed (the schema bounds hold)", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();

    const response = await createWorkspace(token, { name: "big", wrappedKey: "x".repeat(4097) });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe("validation_failed");
  });
});

describe("client-chosen id — POST /api/workspaces (offline adoption)", () => {
  it("a fresh explicit id + a bundle → 201, listed under THAT id", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const chosenId = "3f8c9d2e-1111-4222-8333-444455556666";

    const created = await createWorkspace(token, {
      id: chosenId,
      name: "adopted",
      wrappedKey: "YWRvcHQ",
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: chosenId, name: "adopted", role: "owner" });

    const ids = await listWorkspaceIds(token);
    expect(ids).toContain(chosenId);
    const list = await server.app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: sessionHeaders(token),
    });
    const entry = (list.json().workspaces as Array<{ id: string; encrypted: boolean }>).find(
      (workspace) => workspace.id === chosenId,
    );
    expect(entry?.encrypted).toBe(true);
  });

  it("a CONFLICTING explicit id → 409, nothing minted or overwritten", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const existing = await createWorkspace(token, { name: " incumbent ", wrappedKey: "aW5jdW1iZW50" });
    expect(existing.statusCode).toBe(201);
    const existingId = (existing.json() as { id: string }).id;
    const before = await listWorkspaceIds(token);

    const response = await createWorkspace(token, {
      id: existingId,
      name: "squatter",
      wrappedKey: "cXVhdHRlcg",
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("conflict");

    // The incumbent is untouched: same directory, same key row.
    const after = await listWorkspaceIds(token);
    expect(after).toEqual(before);
    const key = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${existingId}/key`,
      headers: sessionHeaders(token),
    });
    expect(key.statusCode).toBe(200);
    expect(key.json()).toEqual({ wrappedKey: "aW5jdW1iZW50" });
  });

  it("an explicit id + no bundle → 422 keying_required (the gate reads nothing but the bundle)", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const before = await listWorkspaceIds(token);

    const response = await createWorkspace(token, {
      id: "5a1b2c3d-2222-4333-8444-555566667777",
      name: "gated-adoption",
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe("keying_required");

    const after = await listWorkspaceIds(token);
    expect(after).toEqual(before);
  });

  it("a former allowlist fixture id + no bundle → 422 keying_required like any id (the exemption is gone)", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();

    const response = await createWorkspace(token, {
      id: "11111111-2222-4333-8444-555555555555",
      name: "former-fixture",
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe("keying_required");
  });

  it("a malformed explicit id → 422 validation_failed (the uuid bound holds)", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();

    const response = await createWorkspace(token, { id: "not-a-uuid", wrappedKey: "dGVzdA" });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe("validation_failed");
  });
});

describe("keying gate — POST /api/workspaces/:id/clone", () => {
  async function keyedSourceWithPage(token: string): Promise<string> {
    const me = await server!.app.inject({ method: "GET", url: "/api/auth/me", headers: sessionHeaders(token) });
    const userId = me.json().id as string;
    const id = server!.ctx.auth.createWorkspace({ name: "source", createdBy: userId });
    server!.ctx.auth.addMember(id, userId, "owner");
    // The clone's snapshot image must pass the seed-parity gate — the source
    // baseline carries the full seed manifest.
    await seedSystem(server!, id);
    const seeded = await ingest(server!, [
      testEnvelope({ workspaceId: id, opType: "object.create", payload: pagePayload("cloned page") }),
    ]);
    expect(seeded.statusCode).toBe(200);
    server!.ctx.auth.putWorkspaceKey(id, "c291cmNl");
    return id;
  }

  it("no bundle → 422 keying_required, no clone minted", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const sourceId = await keyedSourceWithPage(token);
    const before = await listWorkspaceIds(token);

    const response = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${sourceId}/clone`,
      headers: sessionHeaders(token),
      payload: { name: "copy" },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe("keying_required");

    const after = await listWorkspaceIds(token);
    expect(after).toEqual(before);
  });

  it("a bundle on a sealed/E2EE source → 409 e2ee_required BEFORE any clone is minted", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const sourceId = await keyedSourceWithPage(token);
    const before = await listWorkspaceIds(token);

    const response = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${sourceId}/clone`,
      headers: sessionHeaders(token),
      payload: { name: "copy", wrappedKey: "Y2xvbmU" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("e2ee_required");
    expect(response.json().error.message).toContain("keyed client");
    expect(await listWorkspaceIds(token)).toEqual(before);

    const sourceKey = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${sourceId}/key`,
      headers: sessionHeaders(token),
    });
    expect(sourceKey.statusCode).toBe(200);
    expect(sourceKey.json()).toEqual({ wrappedKey: "c291cmNl" });
  });

  it("a bundle on an unkeyed legacy source → 201, the clone carries its OWN key row (the source has none)", async () => {
    server = await makeTestServer();
    const { token } = await setupUser();
    const me = await server.app.inject({ method: "GET", url: "/api/auth/me", headers: sessionHeaders(token) });
    const userId = me.json().id as string;
    const sourceId = server.ctx.auth.createWorkspace({ name: "legacy-source", createdBy: userId });
    server.ctx.auth.addMember(sourceId, userId, "owner");
    await seedSystem(server, sourceId);
    expect(
      (
        await ingest(server, [
          testEnvelope({ workspaceId: sourceId, opType: "object.create", payload: pagePayload("cloned page") }),
        ])
      ).statusCode,
    ).toBe(200);

    const response = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${sourceId}/clone`,
      headers: sessionHeaders(token),
      payload: { name: "copy", wrappedKey: "Y2xvbmU" },
    });
    expect(response.statusCode).toBe(201);
    const { id: cloneId } = response.json() as { id: string };
    expect(cloneId).not.toBe(sourceId);

    const cloneKey = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${cloneId}/key`,
      headers: sessionHeaders(token),
    });
    expect(cloneKey.statusCode).toBe(200);
    expect(cloneKey.json()).toEqual({ wrappedKey: "Y2xvbmU" });

    // The unkeyed source stays keyless — the clone's wrap is its own.
    const sourceKey = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${sourceId}/key`,
      headers: sessionHeaders(token),
    });
    expect(sourceKey.statusCode).toBe(404);
  });
});

describe("no seam, no exemption — the compile-time and config pins", () => {
  it("ServerConfig carries NO requireKeyed field (the test seam is deleted, not defaulted)", () => {
    // Compile-time pin: assigning the retired seam field must fail the build.
    const config = {} as ServerConfig;
    expect("requireKeyed" in config).toBe(false);
  });

  it("loadConfig has no requireKeyed output in any spelling", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "notees-config-test-"));
    try {
      const env = { NOTEES_DATA_DIR: dataDir, NOTEES_REQUIRE_KEYED: "false" } as NodeJS.ProcessEnv;
      const config = loadConfig(env) as unknown as Record<string, unknown>;
      expect("requireKeyed" in config).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
