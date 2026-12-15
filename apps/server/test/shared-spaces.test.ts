import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { ServerContext } from "../src/context.js";
import { AppError, errorBody } from "../src/errors.js";
import { registerSharedSpaceRoutes } from "../src/routes-shared-spaces.js";
import {
  SHARED_SPACE_LEASE_TTL_MS,
  SharedSpaceStorage,
  SharedSpaceStorageError,
  type SharedSpaceRecord,
} from "../src/shared-spaces.js";
import { makeConfig, TEST_API_KEY } from "./helpers";

const ROOT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROOT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ROOT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LEADER_A = "mirror-device-a";
const LEADER_B = "mirror-device-b";
const T0 = 1_800_000_000_000;

let isolatedStorage: SharedSpaceStorage | null = null;
let isolatedDir: string | null = null;
let routeHarness: RouteHarness | null = null;

interface RouteHarness {
  app: FastifyInstance;
  ctx: ServerContext;
  storage: SharedSpaceStorage;
  dir: string;
  setNow: (value: number) => void;
}

afterEach(async () => {
  if (routeHarness !== null) {
    await routeHarness.app.close();
    routeHarness.storage.close();
    await routeHarness.ctx.close();
    rmSync(routeHarness.dir, { recursive: true, force: true });
    routeHarness = null;
  }
  if (isolatedStorage !== null) {
    isolatedStorage.close();
    isolatedStorage = null;
  }
  if (isolatedDir !== null) {
    rmSync(isolatedDir, { recursive: true, force: true });
    isolatedDir = null;
  }
});

function makeStorage(leaseTtlMs?: number): SharedSpaceStorage {
  isolatedDir = mkdtempSync(join(tmpdir(), "notees-shared-space-test-"));
  isolatedStorage = new SharedSpaceStorage(
    join(isolatedDir, "relay.db"),
    ...(leaseTtlMs !== undefined ? [leaseTtlMs] : []),
  );
  return isolatedStorage;
}

async function makeRoutes(leaseTtlMs = SHARED_SPACE_LEASE_TTL_MS): Promise<RouteHarness> {
  const dir = mkdtempSync(join(tmpdir(), "notees-shared-space-routes-test-"));
  const ctx = new ServerContext(makeConfig(dir));
  const storage = new SharedSpaceStorage(join(dir, "relay.db"), leaseTtlMs);
  const app = Fastify({ logger: false });
  let now = T0;
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.status).send(errorBody(error.status, error.code, error.message));
      return;
    }
    reply.code(500).send(errorBody(500, "internal", "internal server error"));
  });
  await app.register(
    async (api) => registerSharedSpaceRoutes(api, ctx, storage, { now: () => now }),
    { prefix: "/api" },
  );
  routeHarness = {
    app,
    ctx,
    storage,
    dir,
    setNow: (value) => {
      now = value;
    },
  };
  return routeHarness;
}

function createUser(
  ctx: ServerContext,
  email: string,
  options: { admin?: boolean } = {},
): { id: string; token: string } {
  const user = ctx.auth.createUser({
    email,
    passwordHash: "unused-by-session-tests",
    ...(options.admin === undefined ? {} : { isAdmin: options.admin }),
  });
  return { id: user.id, token: ctx.auth.createSession(user.id).token };
}

function createWorkspace(ctx: ServerContext, ownerUserId?: string): string {
  const id = randomUUID();
  ctx.auth.createWorkspace({ id, ...(ownerUserId === undefined ? {} : { createdBy: ownerUserId }) });
  if (ownerUserId !== undefined) ctx.auth.addMember(id, ownerUserId, "owner");
  return id;
}

function asUser(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function createBody(sourceWorkspaceId: string, sharedWorkspaceId: string, rootNodeId = ROOT_A) {
  return { sourceWorkspaceId, rootNodeId, sharedWorkspaceId };
}

async function createRouteSpace(
  harness: RouteHarness,
  token: string,
  sourceWorkspaceId: string,
  sharedWorkspaceId: string,
  rootNodeId = ROOT_A,
): Promise<SharedSpaceRecord> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/shared-spaces",
    headers: asUser(token),
    payload: createBody(sourceWorkspaceId, sharedWorkspaceId, rootNodeId),
  });
  expect(response.statusCode).toBe(201);
  return response.json().sharedSpace as SharedSpaceRecord;
}

function expectStorageError(run: () => unknown, code: SharedSpaceStorageError["code"]): void {
  try {
    run();
    expect.unreachable(`expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(SharedSpaceStorageError);
    expect((error as SharedSpaceStorageError).code).toBe(code);
  }
}

describe("SharedSpaceStorage", () => {
  it("creates and lists only coordination identifiers and timestamps", () => {
    const storage = makeStorage();
    const sourceWorkspaceId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const ownerUserId = randomUUID();
    const created = storage.create(
      { sourceWorkspaceId, rootNodeId: ROOT_A, sharedWorkspaceId, ownerUserId },
      T0,
    );

    expect(created).toEqual({
      id: created.id,
      sourceWorkspaceId,
      rootNodeId: ROOT_A,
      sharedWorkspaceId,
      ownerUserId,
      createdAt: T0,
      revokedAt: null,
    });
    expect(storage.list(sourceWorkspaceId)).toEqual([created]);
    expect(storage.history(created.id)).toEqual([
      {
        sequence: 1,
        sharedSpaceId: created.id,
        event: "created",
        actorUserId: ownerUserId,
        leaderId: null,
        createdAt: T0,
        expiresAt: null,
      },
    ]);
  });

  it("enforces active source and target uniqueness while allowing reuse after revocation", () => {
    const storage = makeStorage(1_000);
    const sourceWorkspaceId = randomUUID();
    const otherSourceWorkspaceId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const first = storage.create({
      sourceWorkspaceId,
      rootNodeId: ROOT_A,
      sharedWorkspaceId,
      ownerUserId: randomUUID(),
    }, T0);

    expectStorageError(() => storage.create({
      sourceWorkspaceId,
      rootNodeId: ROOT_A,
      sharedWorkspaceId: randomUUID(),
      ownerUserId: randomUUID(),
    }), "duplicate_source");
    expectStorageError(() => storage.create({
      sourceWorkspaceId: otherSourceWorkspaceId,
      rootNodeId: ROOT_A,
      sharedWorkspaceId,
      ownerUserId: randomUUID(),
    }), "duplicate_target");

    storage.acquireLeader(first.id, LEADER_A, null, T0);
    const revoked = storage.revoke(first.id, null, T0 + 10);
    expect(revoked.revokedAt).toBe(T0 + 10);
    expect(storage.state(first.id, T0 + 11).leader).toBeNull();

    const replacement = storage.create({
      sourceWorkspaceId,
      rootNodeId: ROOT_A,
      sharedWorkspaceId,
      ownerUserId: first.ownerUserId,
    }, T0 + 20);
    expect(replacement.id).not.toBe(first.id);
    expect(storage.list(sourceWorkspaceId)).toHaveLength(2);
  });

  it("fences a live leader, preserves acquisition on renewal, and permits takeover only after expiry", () => {
    const storage = makeStorage(1_000);
    const space = storage.create({
      sourceWorkspaceId: randomUUID(),
      rootNodeId: ROOT_A,
      sharedWorkspaceId: randomUUID(),
      ownerUserId: randomUUID(),
    });

    expect(storage.acquireLeader(space.id, LEADER_A, null, T0)).toEqual({
      leaderId: LEADER_A,
      acquiredAt: T0,
      expiresAt: T0 + 1_000,
    });
    expectStorageError(() => storage.acquireLeader(space.id, LEADER_B, null, T0 + 100), "leader_conflict");
    expectStorageError(() => storage.renewLeader(space.id, LEADER_B, null, T0 + 100), "leader_conflict");
    expectStorageError(() => storage.releaseLeader(space.id, LEADER_B, null, T0 + 100), "leader_conflict");

    expect(storage.renewLeader(space.id, LEADER_A, null, T0 + 500)).toEqual({
      leaderId: LEADER_A,
      acquiredAt: T0,
      expiresAt: T0 + 1_500,
    });
    expect(storage.state(space.id, T0 + 1_500).leader).toBeNull();
    expectStorageError(() => storage.renewLeader(space.id, LEADER_A, null, T0 + 1_500), "leader_conflict");

    expect(storage.acquireLeader(space.id, LEADER_B, null, T0 + 1_500)).toEqual({
      leaderId: LEADER_B,
      acquiredAt: T0 + 1_500,
      expiresAt: T0 + 2_500,
    });
    expect(storage.releaseLeader(space.id, LEADER_B, null, T0 + 1_600)).toBe(true);
    expect(storage.releaseLeader(space.id, LEADER_A, null, T0 + 1_601)).toBe(false);
    expect(storage.state(space.id, T0 + 1_602).leader).toBeNull();
    expect(storage.history(space.id).map((entry) => entry.event)).toEqual([
      "created",
      "leader_acquired",
      "leader_renewed",
      "leader_acquired",
      "leader_released",
    ]);
  });

  it("rejects every leadership operation after revocation", () => {
    const storage = makeStorage();
    const space = storage.create({
      sourceWorkspaceId: randomUUID(),
      rootNodeId: ROOT_A,
      sharedWorkspaceId: randomUUID(),
      ownerUserId: randomUUID(),
    });
    storage.revoke(space.id, null, T0);

    expectStorageError(() => storage.acquireLeader(space.id, LEADER_A, null, T0 + 1), "revoked");
    expectStorageError(() => storage.renewLeader(space.id, LEADER_A, null, T0 + 1), "revoked");
    expectStorageError(() => storage.releaseLeader(space.id, LEADER_A, null, T0 + 1), "revoked");
  });

  it("cleans up links and history from either the source or target workspace side", () => {
    const storage = makeStorage();
    const sourceA = randomUUID();
    const sourceB = randomUUID();
    const targetA = randomUUID();
    const targetB = randomUUID();
    const retained = storage.create({
      sourceWorkspaceId: randomUUID(),
      rootNodeId: ROOT_C,
      sharedWorkspaceId: randomUUID(),
      ownerUserId: randomUUID(),
    });
    const bySource = storage.create({
      sourceWorkspaceId: sourceA,
      rootNodeId: ROOT_A,
      sharedWorkspaceId: targetA,
      ownerUserId: randomUUID(),
    });
    const byTarget = storage.create({
      sourceWorkspaceId: sourceB,
      rootNodeId: ROOT_B,
      sharedWorkspaceId: targetB,
      ownerUserId: randomUUID(),
    });

    expect(storage.cleanupWorkspace(sourceA)).toBe(1);
    expect(storage.cleanupWorkspace(targetB)).toBe(1);
    expect(storage.cleanupWorkspace(sourceA)).toBe(0);
    expect(storage.get(bySource.id)).toBeNull();
    expect(storage.get(byTarget.id)).toBeNull();
    expectStorageError(() => storage.history(bySource.id), "not_found");
    expect(storage.get(retained.id)).toEqual(retained);
  });

  it("bounds lease TTL configuration to the short server lease", () => {
    expect(() => makeStorage(SHARED_SPACE_LEASE_TTL_MS + 1)).toThrow(RangeError);
  });
});

describe("shared-space routes", () => {
  it("creates, lists, rejects duplicates, revokes, and reads state/history without secret fields", async () => {
    const harness = await makeRoutes();
    const owner = createUser(harness.ctx, "owner@example.com");
    const sourceWorkspaceId = createWorkspace(harness.ctx, owner.id);
    const sharedWorkspaceId = createWorkspace(harness.ctx, owner.id);

    const created = await createRouteSpace(harness, owner.token, sourceWorkspaceId, sharedWorkspaceId);
    expect(Object.keys(created).sort()).toEqual([
      "createdAt",
      "id",
      "ownerUserId",
      "revokedAt",
      "rootNodeId",
      "sharedWorkspaceId",
      "sourceWorkspaceId",
    ]);
    expect(created.ownerUserId).toBe(owner.id);

    const duplicate = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: asUser(owner.token),
      payload: createBody(sourceWorkspaceId, createWorkspace(harness.ctx, owner.id)),
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe("conflict");

    const list = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces?sourceWorkspaceId=${sourceWorkspaceId}`,
      headers: asUser(owner.token),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().sharedSpaces).toEqual([created]);

    const revoked = await harness.app.inject({
      method: "DELETE",
      url: `/api/shared-spaces/${created.id}`,
      headers: asUser(owner.token),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().sharedSpace.revokedAt).toBe(T0);

    const state = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${created.id}/state`,
      headers: asUser(owner.token),
    });
    expect(state.statusCode).toBe(200);
    expect(state.json()).toEqual({ sharedSpace: revoked.json().sharedSpace, leader: null });

    const history = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${created.id}/history`,
      headers: asUser(owner.token),
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().history.map((entry: { event: string }) => entry.event)).toEqual(["created", "revoked"]);
    expect(Object.keys(history.json().history[0]).sort()).toEqual([
      "actorUserId",
      "createdAt",
      "event",
      "expiresAt",
      "leaderId",
      "sequence",
      "sharedSpaceId",
    ]);

    await createRouteSpace(harness, owner.token, sourceWorkspaceId, sharedWorkspaceId);
  });

  it("requires target ownership at creation and lets the target owner discover and revoke without source leadership", async () => {
    const harness = await makeRoutes();
    const sourceOwner = createUser(harness.ctx, "source-owner-target-check@example.com");
    const targetOwner = createUser(harness.ctx, "target-owner@example.com");
    const sourceWorkspaceId = createWorkspace(harness.ctx, sourceOwner.id);
    const sharedWorkspaceId = createWorkspace(harness.ctx, targetOwner.id);

    const sourceOnly = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: asUser(sourceOwner.token),
      payload: createBody(sourceWorkspaceId, sharedWorkspaceId),
    });
    expect(sourceOnly.statusCode).toBe(404);
    expect(harness.storage.list(sourceWorkspaceId)).toEqual([]);

    harness.ctx.auth.addMember(sharedWorkspaceId, sourceOwner.id, "owner");
    const created = await createRouteSpace(harness, sourceOwner.token, sourceWorkspaceId, sharedWorkspaceId);
    harness.ctx.auth.removeMember(sharedWorkspaceId, sourceOwner.id);
    const leaderUrl = `/api/shared-spaces/${created.id}/leader`;
    const sourceLease = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/acquire`,
      headers: asUser(sourceOwner.token),
      payload: { leaderId: LEADER_A },
    });
    expect(sourceLease.statusCode).toBe(200);

    const targetList = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces?sharedWorkspaceId=${sharedWorkspaceId}`,
      headers: asUser(targetOwner.token),
    });
    expect(targetList.statusCode).toBe(200);
    expect(targetList.json().sharedSpaces).toEqual([created]);
    const targetState = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${created.id}/state`,
      headers: asUser(targetOwner.token),
    });
    expect(targetState.statusCode).toBe(200);
    const targetAcquire = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/acquire`,
      headers: asUser(targetOwner.token),
      payload: { leaderId: LEADER_B },
    });
    expect(targetAcquire.statusCode).toBe(404);
    const targetRenew = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/renew`,
      headers: asUser(targetOwner.token),
      payload: { leaderId: LEADER_A },
    });
    expect(targetRenew.statusCode).toBe(404);
    const targetRelease = await harness.app.inject({
      method: "DELETE",
      url: leaderUrl,
      headers: asUser(targetOwner.token),
      payload: { leaderId: LEADER_A },
    });
    expect(targetRelease.statusCode).toBe(404);
    expect(harness.storage.state(created.id, T0).leader?.leaderId).toBe(LEADER_A);

    const revoked = await harness.app.inject({
      method: "DELETE",
      url: `/api/shared-spaces/${created.id}`,
      headers: asUser(targetOwner.token),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().sharedSpace.revokedAt).toBe(T0);
  });

  it("authorizes against the source workspace rather than default-workspace ownership", async () => {
    const harness = await makeRoutes();
    const defaultOwner = createUser(harness.ctx, "default-owner@example.com");
    const editor = createUser(harness.ctx, "editor@example.com");
    const sourceOwner = createUser(harness.ctx, "source-owner@example.com");
    const admin = createUser(harness.ctx, "admin@example.com", { admin: true });
    const sourceWorkspaceId = createWorkspace(harness.ctx, sourceOwner.id);
    harness.ctx.auth.addMember(harness.ctx.defaultWorkspace, defaultOwner.id, "owner");
    harness.ctx.auth.addMember(sourceWorkspaceId, editor.id, "editor");

    const nonMember = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: asUser(defaultOwner.token),
      payload: createBody(sourceWorkspaceId, randomUUID()),
    });
    expect(nonMember.statusCode).toBe(404);

    const nonOwner = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: asUser(editor.token),
      payload: createBody(sourceWorkspaceId, randomUUID()),
    });
    expect(nonOwner.statusCode).toBe(403);

    const ownerSpace = await createRouteSpace(
      harness,
      sourceOwner.token,
      sourceWorkspaceId,
      createWorkspace(harness.ctx, sourceOwner.id),
      ROOT_A,
    );
    const adminSpace = await createRouteSpace(
      harness,
      admin.token,
      sourceWorkspaceId,
      randomUUID(),
      ROOT_B,
    );
    expect(adminSpace.ownerUserId).toBe(sourceOwner.id);

    const operator = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: { "x-api-key": TEST_API_KEY },
      payload: createBody(sourceWorkspaceId, randomUUID(), ROOT_C),
    });
    expect(operator.statusCode).toBe(201);
    expect(operator.json().sharedSpace.ownerUserId).toBe(sourceOwner.id);

    const adminList = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces?sourceWorkspaceId=${sourceWorkspaceId}`,
      headers: asUser(admin.token),
    });
    expect(adminList.statusCode).toBe(200);
    expect(adminList.json().sharedSpaces).toHaveLength(3);

    const editorState = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${ownerSpace.id}/state`,
      headers: asUser(editor.token),
    });
    expect(editorState.statusCode).toBe(403);
  });

  it("acquires, renews, conflicts, expires, releases, and revokes single-leader leases", async () => {
    const harness = await makeRoutes(1_000);
    const owner = createUser(harness.ctx, "lease-owner@example.com");
    const sourceWorkspaceId = createWorkspace(harness.ctx, owner.id);
    const space = await createRouteSpace(harness, owner.token, sourceWorkspaceId, createWorkspace(harness.ctx, owner.id));
    const leaderUrl = `/api/shared-spaces/${space.id}/leader`;

    const acquire = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/acquire`,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_A },
    });
    expect(acquire.statusCode).toBe(200);
    expect(acquire.json().lease).toEqual({
      leaderId: LEADER_A,
      acquiredAt: T0,
      expiresAt: T0 + 1_000,
    });

    harness.setNow(T0 + 500);
    const renew = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/renew`,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_A },
    });
    expect(renew.statusCode).toBe(200);
    expect(renew.json().lease.acquiredAt).toBe(T0);
    expect(renew.json().lease.expiresAt).toBe(T0 + 1_500);

    const conflict = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/acquire`,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_B },
    });
    expect(conflict.statusCode).toBe(409);

    const foreignRelease = await harness.app.inject({
      method: "DELETE",
      url: leaderUrl,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_B },
    });
    expect(foreignRelease.statusCode).toBe(409);

    harness.setNow(T0 + 1_500);
    const expired = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${space.id}/state`,
      headers: asUser(owner.token),
    });
    expect(expired.json().leader).toBeNull();

    const takeover = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/acquire`,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_B },
    });
    expect(takeover.statusCode).toBe(200);
    expect(takeover.json().lease.leaderId).toBe(LEADER_B);

    const release = await harness.app.inject({
      method: "DELETE",
      url: leaderUrl,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_B },
    });
    expect(release.statusCode).toBe(200);
    expect(release.json()).toEqual({ released: true });

    await harness.app.inject({
      method: "DELETE",
      url: `/api/shared-spaces/${space.id}`,
      headers: asUser(owner.token),
    });
    const afterRevoke = await harness.app.inject({
      method: "POST",
      url: `${leaderUrl}/acquire`,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_A },
    });
    expect(afterRevoke.statusCode).toBe(409);

    const history = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${space.id}/history`,
      headers: asUser(owner.token),
    });
    expect(history.json().history.map((entry: { event: string }) => entry.event)).toEqual([
      "created",
      "leader_acquired",
      "leader_renewed",
      "leader_acquired",
      "leader_released",
      "revoked",
    ]);
  });

  it("validates all route inputs strictly and rejects unauthenticated callers", async () => {
    const harness = await makeRoutes();
    const owner = createUser(harness.ctx, "validation-owner@example.com");
    const sourceWorkspaceId = createWorkspace(harness.ctx, owner.id);

    const anonymous = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      payload: createBody(sourceWorkspaceId, randomUUID()),
    });
    expect(anonymous.statusCode).toBe(401);

    const unknownSecretField = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: asUser(owner.token),
      payload: { ...createBody(sourceWorkspaceId, randomUUID()), fragmentKey: "must-not-be-accepted" },
    });
    expect(unknownSecretField.statusCode).toBe(422);

    const sameWorkspace = await harness.app.inject({
      method: "POST",
      url: "/api/shared-spaces",
      headers: asUser(owner.token),
      payload: createBody(sourceWorkspaceId, sourceWorkspaceId),
    });
    expect(sameWorkspace.statusCode).toBe(422);

    const badUuid = await harness.app.inject({
      method: "GET",
      url: "/api/shared-spaces?sourceWorkspaceId=not-a-uuid",
      headers: asUser(owner.token),
    });
    expect(badUuid.statusCode).toBe(422);

    const space = await createRouteSpace(harness, owner.token, sourceWorkspaceId, createWorkspace(harness.ctx, owner.id));
    const badLeader = await harness.app.inject({
      method: "POST",
      url: `/api/shared-spaces/${space.id}/leader/acquire`,
      headers: asUser(owner.token),
      payload: { leaderId: LEADER_A, wrappedKey: "must-not-be-accepted" },
    });
    expect(badLeader.statusCode).toBe(422);

    const badHistoryLimit = await harness.app.inject({
      method: "GET",
      url: `/api/shared-spaces/${space.id}/history?limit=501`,
      headers: asUser(owner.token),
    });
    expect(badHistoryLimit.statusCode).toBe(422);
  });
});
