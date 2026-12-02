/**
 * Advisory same-block edit-lease tests — the coordination routes
 * (routes-edit-leases.ts) and the storage underneath (edit-leases.ts).
 *
 * The contract under test: acquire/renew (upsert keeping acquiredAt,
 * extending the 45 s TTL), server-side expiry + sweep, idempotent release,
 * batch reads that return only FRESH leases and exclude the caller's own
 * device, membership-scoped auth (anonymous/operator 401, non-member 404),
 * fail-loud validation, and the per-(workspace, device) rate limit.
 * Advisory by law: nothing here ever refuses a content write.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { EditLeaseStorage, EDIT_LEASE_TTL_MS } from "../src/edit-leases.js";
import { EDIT_LEASE_RATE_PER_MINUTE } from "../src/routes-edit-leases.js";
import { hashPassword } from "../src/auth.js";
import { closeTestServer, makeTestServer, type TestServer } from "./helpers";

let server: TestServer | null = null;
const storages: EditLeaseStorage[] = [];

afterEach(async () => {
  while (storages.length > 0) storages.pop()!.close();
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

const NODE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NODE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DEVICE_A = "device-a";
const DEVICE_B = "device-b";

function makeStorage(ttlMs?: number): EditLeaseStorage {
  const dir = mkdtempSync(join(tmpdir(), "notees-edit-lease-test-"));
  const storage = new EditLeaseStorage(join(dir, "relay.db"), ...(ttlMs !== undefined ? [ttlMs] : []));
  storages.push(storage);
  return storage;
}

// --- storage: acquire/renew/expiry/release/sweep (injected clock) -------------

describe("EditLeaseStorage", () => {
  it("acquire stamps acquiredAt/expiresAt (now + TTL); renew keeps acquiredAt and extends expiresAt", () => {
    const storage = makeStorage();
    const t0 = 1_000_000;
    const first = storage.acquire("ws", NODE_A, DEVICE_A, t0);
    expect(first).toEqual({
      nodeId: NODE_A,
      deviceId: DEVICE_A,
      acquiredAt: t0,
      expiresAt: t0 + EDIT_LEASE_TTL_MS,
    });
    const renewed = storage.acquire("ws", NODE_A, DEVICE_A, t0 + 10_000);
    expect(renewed.acquiredAt).toBe(t0);
    expect(renewed.expiresAt).toBe(t0 + 10_000 + EDIT_LEASE_TTL_MS);
  });

  it("freshFor returns only unexpired leases and excludes the caller's own device", () => {
    const storage = makeStorage();
    const t0 = 1_000_000;
    storage.acquire("ws", NODE_A, DEVICE_A, t0);
    storage.acquire("ws", NODE_A, DEVICE_B, t0);
    storage.acquire("ws", NODE_B, DEVICE_B, t0);
    // From device A's perspective at t0: only device B's lease on NODE_A (and NODE_B's).
    const seen = storage.freshFor("ws", [NODE_A, NODE_B], DEVICE_A, t0 + 1);
    expect(seen.map((l) => `${l.nodeId}:${l.deviceId}`)).toEqual([
      `${NODE_A}:${DEVICE_B}`,
      `${NODE_B}:${DEVICE_B}`,
    ]);
    // Past the TTL everything is stale.
    expect(storage.freshFor("ws", [NODE_A, NODE_B], DEVICE_A, t0 + EDIT_LEASE_TTL_MS + 1)).toEqual([]);
  });

  it("a renewed lease outlives the original TTL; an expired row never answers again", () => {
    const storage = makeStorage(1_000);
    const t0 = 1_000_000;
    storage.acquire("ws", NODE_A, DEVICE_A, t0);
    storage.acquire("ws", NODE_A, DEVICE_A, t0 + 900); // renew before expiry
    expect(storage.freshFor("ws", [NODE_A], DEVICE_B, t0 + 1_500)).toHaveLength(1);
    expect(storage.freshFor("ws", [NODE_A], DEVICE_B, t0 + 1_901)).toEqual([]);
  });

  it("release removes exactly one device's lease; releasing a lease not held is a no-op", () => {
    const storage = makeStorage();
    const t0 = 1_000_000;
    storage.acquire("ws", NODE_A, DEVICE_A, t0);
    storage.acquire("ws", NODE_A, DEVICE_B, t0);
    storage.release("ws", NODE_A, DEVICE_A);
    expect(storage.freshFor("ws", [NODE_A], "nobody", t0 + 1).map((l) => l.deviceId)).toEqual([DEVICE_B]);
    expect(() => storage.release("ws", NODE_A, "never-held")).not.toThrow();
    expect(storage.freshFor("ws", [NODE_A], "nobody", t0 + 1)).toHaveLength(1);
  });

  it("sweep deletes expired rows only", () => {
    const storage = makeStorage(1_000);
    const t0 = 1_000_000;
    storage.acquire("ws", NODE_A, DEVICE_A, t0); // expires t0+1000
    storage.acquire("ws", NODE_B, DEVICE_A, t0 + 900); // expires t0+1900
    expect(storage.sweep(t0 + 1_500)).toBe(1);
    expect(storage.freshFor("ws", [NODE_A, NODE_B], "nobody", t0 + 1_500).map((l) => l.nodeId)).toEqual([NODE_B]);
    // A re-acquire on the swept key starts a fresh acquiredAt.
    const reacquired = storage.acquire("ws", NODE_A, DEVICE_A, t0 + 2_000);
    expect(reacquired.acquiredAt).toBe(t0 + 2_000);
  });

  it("leases are workspace-scoped: another workspace's lease never answers", () => {
    const storage = makeStorage();
    const t0 = 1_000_000;
    storage.acquire("ws-1", NODE_A, DEVICE_A, t0);
    expect(storage.freshFor("ws-2", [NODE_A], "nobody", t0 + 1)).toEqual([]);
  });
});

// --- routes: auth, validation, exclusion, release, rate limit ------------------

async function setupMember(): Promise<{ token: string; userId: string; workspaceId: string }> {
  const user = server!.ctx.auth.createUser({
    email: "editor@example.com",
    passwordHash: await hashPassword("editor-password-1"),
  });
  const workspaceId = server!.ctx.defaultWorkspace;
  server!.ctx.auth.addMember(workspaceId, user.id, "owner");
  return { token: server!.ctx.auth.createSession(user.id).token, userId: user.id, workspaceId };
}

const asUser = (token: string) => ({ authorization: `Bearer ${token}` });

describe("edit-lease routes", () => {
  it("PUT acquires, GET answers the foreign device, DELETE releases", async () => {
    server = await makeTestServer();
    const { token, workspaceId } = await setupMember();

    const put = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${workspaceId}/edit-leases/${NODE_A}`,
      headers: asUser(token),
      payload: { deviceId: DEVICE_A },
    });
    expect(put.statusCode).toBe(200);
    const { lease } = put.json();
    expect(lease.nodeId).toBe(NODE_A);
    expect(lease.deviceId).toBe(DEVICE_A);
    expect(lease.expiresAt).toBeGreaterThan(lease.acquiredAt);

    // The caller's own device is excluded from its own batch read…
    const own = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/edit-leases?nodes=${NODE_A},${NODE_B}&deviceId=${DEVICE_A}`,
      headers: asUser(token),
    });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual({ leases: [] });

    // …but another device of the account sees it.
    const foreign = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/edit-leases?nodes=${NODE_A},${NODE_B}&deviceId=${DEVICE_B}`,
      headers: asUser(token),
    });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.json().leases).toHaveLength(1);
    expect(foreign.json().leases[0].deviceId).toBe(DEVICE_A);

    const release = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}/edit-leases/${NODE_A}`,
      headers: asUser(token),
      payload: { deviceId: DEVICE_A },
    });
    expect(release.statusCode).toBe(204);

    const after = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/edit-leases?nodes=${NODE_A}&deviceId=${DEVICE_B}`,
      headers: asUser(token),
    });
    expect(after.json()).toEqual({ leases: [] });
  });

  it("releasing a lease that is not held is still 204 (idempotent)", async () => {
    server = await makeTestServer();
    const { token, workspaceId } = await setupMember();
    const response = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}/edit-leases/${NODE_A}`,
      headers: asUser(token),
      payload: { deviceId: "never-held" },
    });
    expect(response.statusCode).toBe(204);
  });

  it("rejects anonymous callers and the operator key (401), and non-members (404)", async () => {
    server = await makeTestServer();
    const { workspaceId } = await setupMember();
    const url = `/api/workspaces/${workspaceId}/edit-leases/${NODE_A}`;

    const anon = await server.app.inject({ method: "PUT", url, payload: { deviceId: DEVICE_A } });
    expect(anon.statusCode).toBe(401);

    const operator = await server.app.inject({
      method: "PUT",
      url,
      headers: { "x-api-key": server.apiKey },
      payload: { deviceId: DEVICE_A },
    });
    expect(operator.statusCode).toBe(401);

    const outsider = server.ctx.auth.createUser({
      email: "outsider@example.com",
      passwordHash: await hashPassword("outsider-password-1"),
    });
    const outsiderToken = server.ctx.auth.createSession(outsider.id).token;
    const nonMember = await server.app.inject({
      method: "PUT",
      url,
      headers: asUser(outsiderToken),
      payload: { deviceId: DEVICE_A },
    });
    expect(nonMember.statusCode).toBe(404);

    const nonMemberRead = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/edit-leases?nodes=${NODE_A}&deviceId=${DEVICE_A}`,
      headers: asUser(outsiderToken),
    });
    expect(nonMemberRead.statusCode).toBe(404);
  });

  it("validates fail-loud: bad uuids, missing deviceId, oversized batch", async () => {
    server = await makeTestServer();
    const { token, workspaceId } = await setupMember();

    const badNode = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${workspaceId}/edit-leases/not-a-uuid`,
      headers: asUser(token),
      payload: { deviceId: DEVICE_A },
    });
    expect(badNode.statusCode).toBe(422);

    const noDevice = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${workspaceId}/edit-leases/${NODE_A}`,
      headers: asUser(token),
      payload: {},
    });
    expect(noDevice.statusCode).toBe(422);

    const oversized = Array.from({ length: 101 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    ).join(",");
    const tooMany = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/edit-leases?nodes=${oversized}&deviceId=${DEVICE_A}`,
      headers: asUser(token),
    });
    expect(tooMany.statusCode).toBe(422);

    const missingQuery = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/edit-leases`,
      headers: asUser(token),
    });
    expect(missingQuery.statusCode).toBe(422);
  });

  it("the per-(workspace, device) rate limit answers 429 past the budget", async () => {
    server = await makeTestServer();
    const { token, workspaceId } = await setupMember();
    const url = `/api/workspaces/${workspaceId}/edit-leases/${NODE_A}`;
    for (let i = 0; i < EDIT_LEASE_RATE_PER_MINUTE; i += 1) {
      const ok = await server.app.inject({
        method: "PUT",
        url,
        headers: asUser(token),
        payload: { deviceId: DEVICE_A },
      });
      expect(ok.statusCode).toBe(200);
    }
    const limited = await server.app.inject({
      method: "PUT",
      url,
      headers: asUser(token),
      payload: { deviceId: DEVICE_A },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("rate_limited");
    // Another device of the same workspace has its own budget.
    const otherDevice = await server.app.inject({
      method: "PUT",
      url,
      headers: asUser(token),
      payload: { deviceId: DEVICE_B },
    });
    expect(otherDevice.statusCode).toBe(200);
  });
});
