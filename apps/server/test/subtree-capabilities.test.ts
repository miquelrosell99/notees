import { afterEach, describe, expect, it } from "vitest";
import {
  b64uEncode,
  encryptEnvelope,
  generateKeyDistributionKeypair,
  generateSubtreeKeyBytes,
  generateWriteCapabilityToken,
  importWorkspaceKey,
  sealKeyForPublicKey,
  subtreeKeyIdOf,
  writeCapabilityHashOf,
} from "@notees/protocol";

import { closeTestServer, makeTestServer, pagePayload, TEST_ACTOR, testEnvelope, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

describe("subtree capability write guard + key-scoped catch-up", () => {
  it("admits restricted writes only with a valid edit keyId + bearer token, and scopes catch-up by keyId", async () => {
    server = await makeTestServer();
    const owner = server.ctx.auth.createUser({ email: "owner@example.com", passwordHash: "x" });
    const restricted = server.ctx.auth.createUser({ email: "member@example.com", passwordHash: "x" });
    const ownerToken = server.ctx.auth.createSession(owner.id).token;
    const memberToken = server.ctx.auth.createSession(restricted.id).token;
    const ws = crypto.randomUUID();
    server.ctx.auth.createWorkspace({ id: ws, name: "Scoped", createdBy: owner.id });
    server.ctx.auth.addMember(ws, owner.id, "owner");
    server.ctx.auth.addMember(ws, restricted.id, "member");

    const subtreeBytes = generateSubtreeKeyBytes();
    const keyId = subtreeKeyIdOf(subtreeBytes);
    const subtreeKey = await importWorkspaceKey(subtreeBytes);
    const writeTokenBytes = generateWriteCapabilityToken();
    const writeToken = b64uEncode(writeTokenBytes);
    const pair = await generateKeyDistributionKeypair();
    server.ctx.auth.putUserKeypair(restricted.id, b64uEncode(pair.publicKey), "wrapped-seed");

    // Non-owner cannot mint subtree keys.
    const forbiddenMint = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${ws}/subtree-keys/${keyId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { rootNodeId: crypto.randomUUID(), wraps: [] },
    });
    expect(forbiddenMint.statusCode).toBe(403);

    // Owner registers the subtree key + an edit wrap for the restricted member.
    const rootId = crypto.randomUUID();
    const wrappedForMember = await sealKeyForPublicKey(pair.publicKey, subtreeBytes);
    const mint = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${ws}/subtree-keys/${keyId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        rootNodeId: rootId,
        wraps: [
          {
            userId: restricted.id,
            wrappedKey: wrappedForMember,
            role: "edit",
            writeTokenHash: writeCapabilityHashOf(writeTokenBytes),
          },
        ],
      },
    });
    expect(mint.statusCode).toBe(200);

    // Rebinding the same live keyId to a different root is refused (422).
    const rebind = await server.app.inject({
      method: "PUT",
      url: `/api/workspaces/${ws}/subtree-keys/${keyId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        rootNodeId: crypto.randomUUID(),
        wraps: [{ userId: restricted.id, wrappedKey: wrappedForMember, role: "edit", writeTokenHash: writeCapabilityHashOf(writeTokenBytes) }],
      },
    });
    expect(rebind.statusCode).toBe(422);

    // Member reads their wrap + role.
    const list = await server.app.inject({
      method: "GET",
      url: `/api/workspaces/${ws}/subtree-keys`,
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(list.json().keys).toEqual([
      { keyId, rootNodeId: rootId, role: "edit", wrappedKey: wrappedForMember, canWrite: true },
    ]);

    const childId = crypto.randomUUID();
    const scopedWithKey = await encryptEnvelope(subtreeKey, {
      ...testEnvelope({
        workspaceId: ws,
        actorId: TEST_ACTOR,
        opType: "object.create",
        payload: { ...pagePayload("scoped child"), objectId: childId, parentId: rootId },
      }),
      keyId,
    });
    const scopedWire = await encryptEnvelope(subtreeKey, {
      ...testEnvelope({
        workspaceId: ws,
        actorId: TEST_ACTOR,
        opType: "object.create",
        payload: { ...pagePayload("scoped child"), objectId: childId, parentId: rootId },
      }),
    });
    const memberHeaders = { authorization: `Bearer ${memberToken}`, "content-type": "application/json" };

    // 1. Missing token → 403.
    const noToken = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: memberHeaders,
      payload: { envelopes: [scopedWithKey] },
    });
    expect(noToken.statusCode).toBe(403);

    // 2. Wrong token → 403.
    const wrongToken = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { ...memberHeaders, "x-write-capability": b64uEncode(generateWriteCapabilityToken()) },
      payload: { envelopes: [scopedWithKey] },
    });
    expect(wrongToken.statusCode).toBe(403);

    // 3. Missing keyId on the stub → 403.
    const noKeyId = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { ...memberHeaders, "x-write-capability": writeToken },
      payload: { envelopes: [scopedWire] },
    });
    expect(noKeyId.statusCode).toBe(403);

    // 4. Valid keyId + valid bearer token → 200.
    const ok = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { ...memberHeaders, "x-write-capability": writeToken },
      payload: { envelopes: [scopedWithKey] },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().savedCount).toBe(1);

    // An unscoped owner envelope never leaks into catchUpByKeyId.
    const ownerKey = await importWorkspaceKey(new Uint8Array(32).fill(0x42));
    const unscoped = await encryptEnvelope(
      ownerKey,
      testEnvelope({ workspaceId: ws, opType: "object.create", payload: pagePayload("private") }),
    );
    await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      payload: { envelopes: [unscoped] },
    });
    const scopedPage = server.ctx.relay.catchUpByKeyId(ws, keyId, 0, 100);
    expect(scopedPage.envelopes.map((e) => e.id)).toEqual([scopedWithKey.id]);

    // Revoking the subtree key cuts off the restricted writer immediately.
    const revoke = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${ws}/subtree-keys/${keyId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(revoke.statusCode).toBe(200);
    const afterRevoke = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { ...memberHeaders, "x-write-capability": writeToken },
      payload: { envelopes: [{ ...scopedWithKey, id: crypto.randomUUID() }] },
    });
    expect(afterRevoke.statusCode).toBe(403);
  });
});
