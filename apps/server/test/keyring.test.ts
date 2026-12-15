import { afterEach, describe, expect, it } from "vitest";
import {
  b64uEncode,
  decryptEnvelope,
  encryptEnvelope,
  exportWorkspaceKey,
  generateKeyDistributionKeypair,
  generateWorkspaceKey,
  importWorkspaceKey,
  openSealedKey,
  sealKeyForPublicKey,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
  type Envelope,
} from "@notees/protocol";

import { closeTestServer, makeTestServer, pagePayload, TEST_ACTOR, testEnvelope, type TestServer } from "./helpers";

type CryptoKey = Awaited<ReturnType<typeof importWorkspaceKey>>;

const FAST_SCRYPT = { N: 2 ** 14, r: 8, p: 1 } as const;

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

interface Account {
  userId: string;
  email: string;
  token: string;
  master: CryptoKey;
  publicKey: Uint8Array;
  privateSeed: Uint8Array;
}

async function createAccount(email: string, isAdmin = false): Promise<Account> {
  const password = "correct-horse-battery-9";
  const user = server!.ctx.auth.createUser({
    email,
    passwordHash: "scrypt$16384$8$1$c2FsdA$hZ2ZoaDZk",
    isAdmin,
  });
  const kdf = await server!.ctx.auth.ensureKdfRecord(user.id, password);
  const { unwrapMasterKey } = await import("@notees/protocol");
  const master = await unwrapMasterKey(password, kdf);
  const { token } = server!.ctx.auth.createSession(user.id);
  const pair = await generateKeyDistributionKeypair();
  const wrappedPrivateKey = await wrapWorkspaceKey(master, await importWorkspaceKey(pair.privateKey));
  const res = await server!.app.inject({
    method: "PUT",
    url: "/api/auth/me/keys",
    headers: { authorization: `Bearer ${token}` },
    payload: { publicKey: b64uEncode(pair.publicKey), wrappedPrivateKey },
  });
  expect(res.statusCode).toBe(204);
  return { userId: user.id, email, token, master, publicKey: pair.publicKey, privateSeed: pair.privateKey };
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function fetchKeyring(account: Account, workspaceId: string): Promise<Map<number, CryptoKey>> {
  const res = await server!.app.inject({
    method: "GET",
    url: `/api/workspaces/${workspaceId}/keys`,
    headers: auth(account.token),
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { activeEpoch: number; keys: Array<{ epoch: number; wrappedKey: string }> };
  const keyring = new Map<number, CryptoKey>();
  for (const row of body.keys) {
    const key =
      Buffer.from(row.wrappedKey, "base64url").length === 92
        ? await importWorkspaceKey(await openSealedKey(account.privateSeed, row.wrappedKey))
        : await unwrapWorkspaceKey(account.master, row.wrappedKey);
    keyring.set(row.epoch, key);
  }
  return keyring;
}

async function pushOp(
  account: Account,
  workspaceId: string,
  key: CryptoKey,
  keyEpoch: number,
  op: Omit<Envelope, "id" | "protocolVersion" | "workspaceId" | "keyEpoch" | "actorId" | "deviceId" | "hlc" | "timestamp">,
): Promise<Envelope> {
  const base = testEnvelope({
    workspaceId,
    actorId: TEST_ACTOR,
    opType: op.opType,
    payload: op.payload,
  });
  const plain: Envelope = { ...base, affectedNodeIds: op.affectedNodeIds, keyEpoch };
  const sealed = await encryptEnvelope(key, plain);
  const res = await server!.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: auth(account.token),
    payload: { envelopes: [sealed] },
  });
  expect(res.statusCode).toBe(200);
  return plain;
}

describe("workspace keyring lifecycle (X25519 sealed wraps + epoch rotation)", () => {
  it("provisions account keypairs, invites by sealed wrap, rotates epochs, and revokes a removed member", async () => {
    server = await makeTestServer();
    const owner = await createAccount("owner@example.com", true);
    const member = await createAccount("member@example.com");
    const workspaceId = crypto.randomUUID();

    // Keypair install is first-write-wins.
    const reinstall = await server.app.inject({
      method: "PUT",
      url: "/api/auth/me/keys",
      headers: auth(owner.token),
      payload: { publicKey: b64uEncode(owner.publicKey), wrappedPrivateKey: "different" },
    });
    expect(reinstall.statusCode).toBe(409);

    // Owner creates the keyed workspace at epoch 0 (master-wrapped K0).
    const k0 = await generateWorkspaceKey();
    const k0Bytes = await exportWorkspaceKey(k0);
    const create = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: auth(owner.token),
      payload: { id: workspaceId, name: "Shared", wrappedKey: await wrapWorkspaceKey(owner.master, k0) },
    });
    expect(create.statusCode).toBe(201);

    // Lookup publishes the invitee's X25519 public key; invite seals K0 to it.
    const lookup = await server.app.inject({
      method: "GET",
      url: `/api/users/lookup?email=${encodeURIComponent(member.email)}`,
      headers: auth(owner.token),
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().keyPublic).toBe(b64uEncode(member.publicKey));

    const invite = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/members`,
      headers: auth(owner.token),
      payload: {
        email: member.email,
        role: "owner",
        keys: [{ epoch: 0, wrappedKey: await sealKeyForPublicKey(member.publicKey, k0Bytes) }],
      },
    });
    expect(invite.statusCode).toBe(201);

    // Member opens epoch 0 from the sealed wrap alone (no master-key wrap).
    const memberKeys0 = await fetchKeyring(member, workspaceId);
    expect([...memberKeys0.keys()]).toEqual([0]);
    expect(await exportWorkspaceKey(memberKeys0.get(0)!)).toEqual(k0Bytes);

    // Both peers write under epoch 0.
    const pageId = crypto.randomUUID();
    await pushOp(owner, workspaceId, k0, 0, {
      opType: "object.create",
      affectedNodeIds: [pageId],
      payload: { ...pagePayload("epoch zero"), objectId: pageId },
    });
    await pushOp(member, workspaceId, memberKeys0.get(0)!, 0, {
      opType: "object.update",
      affectedNodeIds: [pageId],
      payload: { objectId: pageId, contentAst: [{ type: "text", text: "member edit" }] },
    });

    // Manual rotation to epoch 1: owner self-wrap + sealed wrap for member.
    const k1 = await generateWorkspaceKey();
    const k1Bytes = await exportWorkspaceKey(k1);
    const incomplete = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/keys/rotate`,
      headers: auth(owner.token),
      payload: { reason: "manual", keys: [{ userId: owner.userId, wrappedKey: await wrapWorkspaceKey(owner.master, k1) }] },
    });
    expect(incomplete.statusCode).toBe(422);
    expect(server.ctx.auth.getActiveKeyEpoch(workspaceId)).toBe(0);

    const rotate1 = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/keys/rotate`,
      headers: auth(owner.token),
      payload: {
        reason: "manual",
        keys: [
          { userId: owner.userId, wrappedKey: await wrapWorkspaceKey(owner.master, k1) },
          { userId: member.userId, wrappedKey: await sealKeyForPublicKey(member.publicKey, k1Bytes) },
        ],
      },
    });
    expect(rotate1.statusCode).toBe(200);
    expect(rotate1.json()).toEqual({ activeEpoch: 1, removedUserId: null });

    const marker1 = await pushOp(owner, workspaceId, k1, 1, {
      opType: "workspace.key.rotate",
      affectedNodeIds: [],
      payload: { newEpoch: 1, reason: "manual" },
    });

    // Member converges to epoch 1 from /keys + the sealed log marker.
    const memberKeys1 = await fetchKeyring(member, workspaceId);
    expect([...memberKeys1.keys()]).toEqual([0, 1]);
    const catchUp1 = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: auth(member.token),
      payload: { workspaceId, afterSeq: 0, limit: 100 },
    });
    const wireEnvelopes = catchUp1.json().envelopes as Array<Parameters<typeof decryptEnvelope>[1]>;
    const openedByMember: Envelope[] = [];
    for (const wire of wireEnvelopes) {
      const key = memberKeys1.get(wire.keyEpoch ?? 0);
      expect(key, `member holds epoch ${wire.keyEpoch}`).toBeDefined();
      openedByMember.push(await decryptEnvelope(key!, wire));
    }
    expect(openedByMember.map((e) => e.opType)).toEqual([
      "object.create",
      "object.update",
      "workspace.key.rotate",
    ]);
    expect(openedByMember[2]!.id).toBe(marker1.id);

    // Grant the member edit access, then remove & rotate to epoch 2.
    const grant = server.ctx.auth.createGrant({
      workspaceId,
      nodeId: pageId,
      granteeUserId: member.userId,
      role: "edit",
      createdBy: owner.userId,
    });
    expect(server.ctx.auth.grantInbox(member.userId).map((g) => g.id)).toContain(grant.id);

    // Non-owner cannot rotate or remove members.
    const demote = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${workspaceId}/members/${member.userId}`,
      headers: auth(owner.token),
      payload: { role: "member" },
    });
    expect(demote.statusCode).toBe(200);
    const forbiddenRotate = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/keys/rotate`,
      headers: auth(member.token),
      payload: { reason: "manual", keys: [{ userId: member.userId, wrappedKey: "x" }] },
    });
    expect(forbiddenRotate.statusCode).toBe(403);

    // Removal without fresh wraps for remaining members is refused.
    const noWrapRemoval = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}/members/${member.userId}`,
      headers: auth(owner.token),
      payload: {},
    });
    expect(noWrapRemoval.statusCode).toBe(422);
    expect(server.ctx.auth.membership(workspaceId, member.userId)).toBe("member");

    const k2 = await generateWorkspaceKey();
    const k2Bytes = await exportWorkspaceKey(k2);
    const removal = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}/members/${member.userId}`,
      headers: auth(owner.token),
      payload: { keys: [{ userId: owner.userId, wrappedKey: await wrapWorkspaceKey(owner.master, k2) }] },
    });
    expect(removal.statusCode).toBe(200);
    expect(removal.json()).toEqual({ ok: true, activeEpoch: 2, removedUserId: member.userId });
    expect(server.ctx.auth.grantInbox(member.userId)).toEqual([]);

    const marker2 = await pushOp(owner, workspaceId, k2, 2, {
      opType: "workspace.key.rotate",
      affectedNodeIds: [],
      payload: { newEpoch: 2, reason: "member_removed" },
    });

    // Removed member is cut off from keys, reads, and writes; K2 stays opaque.
    const removedKeys = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/keys`,
      headers: auth(member.token),
    });
    expect(removedKeys.statusCode).toBe(404);
    const removedSingleKey = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/key`,
      headers: auth(member.token),
    });
    expect(removedSingleKey.statusCode).toBe(404);
    const removedRead = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: auth(member.token),
      payload: { workspaceId, afterSeq: 0, limit: 100 },
    });
    expect(removedRead.statusCode).toBe(403);
    const removedWrite = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: auth(member.token),
      payload: {
        envelopes: [
          await encryptEnvelope(memberKeys1.get(1)!, {
            ...testEnvelope({ workspaceId, opType: "object.create", payload: pagePayload("stale write") }),
            keyEpoch: 1,
          }),
        ],
      },
    });
    expect(removedWrite.statusCode).toBe(403);
    await expect(openSealedKey(member.privateSeed, await wrapWorkspaceKey(owner.master, k2))).rejects.toThrow();

    // Owner reads the whole history by selecting each envelope's keyEpoch.
    const ownerKeys = await fetchKeyring(owner, workspaceId);
    expect([...ownerKeys.keys()]).toEqual([0, 1, 2]);
    const ownerWrapOnly = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${workspaceId}/key`,
      headers: auth(owner.token),
    });
    expect(await exportWorkspaceKey(await unwrapWorkspaceKey(owner.master, ownerWrapOnly.json().wrappedKey))).toEqual(k2Bytes);

    const catchUp2 = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: auth(owner.token),
      payload: { workspaceId, afterSeq: 0, limit: 100 },
    });
    const history = catchUp2.json().envelopes as Array<Parameters<typeof decryptEnvelope>[1]>;
    expect(history.map((w) => w.keyEpoch)).toEqual([0, 0, 1, 2]);
    for (const wire of history) {
      const opened = await decryptEnvelope(ownerKeys.get(wire.keyEpoch!)!, wire);
      if (wire.id === marker2.id) expect(opened.payload).toEqual({ newEpoch: 2, reason: "member_removed" });
    }
    await expect(decryptEnvelope(k1, history[3]!)).rejects.toThrow();
  });

  it("refuses invites for accounts without an X25519 keypair and self-removal by the owner", async () => {
    server = await makeTestServer();
    const owner = await createAccount("owner@example.com", true);
    const keyless = server.ctx.auth.createUser({
      email: "keyless@example.com",
      passwordHash: "scrypt$16384$8$1$c2FsdA$hZ2ZoaDZk",
    });
    const { token: keylessToken } = server.ctx.auth.createSession(keyless.id);
    const workspaceId = crypto.randomUUID();
    const k0 = await generateWorkspaceKey();
    await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: auth(owner.token),
      payload: { id: workspaceId, wrappedKey: await wrapWorkspaceKey(owner.master, k0) },
    });

    const invite = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspaceId}/members`,
      headers: auth(owner.token),
      payload: {
        email: "keyless@example.com",
        keys: [{ epoch: 0, wrappedKey: "opaque" }],
      },
    });
    expect(invite.statusCode).toBe(422);
    expect(invite.json().error.code).toBe("keypair_required");

    const selfRemove = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}/members/${owner.userId}`,
      headers: auth(owner.token),
      payload: {},
    });
    expect(selfRemove.statusCode).toBe(422);

    const keylessList = await server.app.inject({
      method: "GET",
      url: "/api/auth/me/keys",
      headers: auth(keylessToken),
    });
    expect(keylessList.statusCode).toBe(404);
  });
});
