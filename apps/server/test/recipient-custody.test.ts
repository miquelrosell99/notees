import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import {
  accountAgreementPublicKeyFingerprint,
  encryptSnapshotBytes,
  exportAccountAgreementPrivateKey,
  exportAccountAgreementPublicKey,
  exportWorkspaceKey,
  generateAccountAgreementKeyPair,
  importAccountAgreementPublicKey,
  openWorkspaceKeyForRecipient,
  unwrapAccountAgreementPrivateKey,
  wrapAccountAgreementPrivateKey,
  wrapWorkspaceKeyForRecipient,
  type AccountAgreementPrivateJwk,
  type AccountAgreementPublicJwk,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";

import { closeTestServer, makeTestServer, testEnvelope, type TestServer } from "./helpers";

type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

interface Account {
  token: string;
  userId: string;
  email: string;
  publicJwk: AccountAgreementPublicJwk;
  privateJwk: AccountAgreementPrivateJwk;
  masterKey: CryptoKey;
  fingerprint: string;
}

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

const headers = (account: Account) => ({ authorization: `Bearer ${account.token}` });

async function createAccount(email: string, first = false): Promise<Account> {
  const response = await server!.app.inject({
    method: "POST",
    url: first ? "/api/setup" : "/api/auth/signup",
    payload: { email, password: "recipient-test-password" },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  const pair = await generateAccountAgreementKeyPair();
  const publicJwk = await exportAccountAgreementPublicKey(pair.publicKey);
  const privateJwk = await exportAccountAgreementPrivateKey(pair.privateKey);
  const masterKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["wrapKey", "unwrapKey"]);
  const keys = {
    publicJwk,
    wrappedPrivateJwk: await wrapAccountAgreementPrivateKey(masterKey, pair.privateKey),
    fingerprint: accountAgreementPublicKeyFingerprint(publicJwk),
  };
  const installed = await server!.app.inject({
    method: "POST",
    url: "/api/auth/keys",
    headers: { authorization: `Bearer ${body.token}` },
    payload: keys,
  });
  expect(installed.statusCode).toBe(201);
  return { token: body.token, userId: body.user.id, email, publicJwk, privateJwk, masterKey, fingerprint: keys.fingerprint };
}

async function workspaceKey() {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

async function recipientWrap(workspaceId: string, account: Account, key: CryptoKey, keyEpoch = 0) {
  return wrapWorkspaceKeyForRecipient(await importAccountAgreementPublicKey(account.publicJwk), key, {
    workspaceId,
    recipientId: account.userId,
    keyEpoch,
  });
}

async function createWorkspace(owner: Account, key = workspaceKey()) {
  const resolvedKey = await key;
  const id = crypto.randomUUID();
  const wrap = await recipientWrap(id, owner, resolvedKey);
  const response = await server!.app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers: headers(owner),
    payload: { id, name: "Recipient custody", recipientWrap: wrap },
  });
  expect(response.statusCode).toBe(201);
  return { id, key: resolvedKey, wrap };
}

async function invite(owner: Account, workspaceId: string, recipient: Account, key: CryptoKey, role: "reader" | "editor" | "member", keyEpoch = 0) {
  const wrap = await recipientWrap(workspaceId, recipient, key, keyEpoch);
  const response = await server!.app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/invitations`,
    headers: headers(owner),
    payload: { email: recipient.email, role, wraps: [wrap] },
  });
  expect(response.statusCode).toBe(201);
  return response.json().invitation as { id: string; status: string; wraps: RecipientWorkspaceKeyWrap[] };
}

async function accept(account: Account, invitationId: string) {
  return server!.app.inject({
    method: "POST",
    url: `/api/invitations/${invitationId}/accept`,
    headers: headers(account),
    payload: {},
  });
}

function sealedEnvelope(workspaceId: string, keyEpoch?: number) {
  return {
    ...testEnvelope({
      workspaceId,
      opType: "object.create",
      payload: { $e: { iv: "AAECAwQFBgcICQoL", ct: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" } },
    }),
    ...(keyEpoch === undefined ? {} : { keyEpoch }),
  };
}

async function ingest(account: Account, envelopes: unknown[]) {
  return server!.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: headers(account),
    payload: { envelopes },
  });
}

async function openWrap(account: Account, wrap: RecipientWorkspaceKeyWrap) {
  const own = await server!.app.inject({ method: "GET", url: "/api/auth/keys", headers: headers(account) });
  expect(own.statusCode).toBe(200);
  const privateKey = await unwrapAccountAgreementPrivateKey(account.masterKey, own.json().wrappedPrivateJwk);
  return openWorkspaceKeyForRecipient(privateKey, wrap, {
    workspaceId: wrap.workspaceId,
    recipientId: account.userId,
    keyEpoch: wrap.keyEpoch,
  });
}

describe("recipient account identity and workspace custody", () => {
  it("runs a real two-account identity, invite, accept, and key-open flow without leaking private keys", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const reader = await createAccount("reader@example.com");
    const outsider = await createAccount("outsider@example.com");

    const own = await server.app.inject({ method: "GET", url: "/api/auth/keys", headers: headers(reader) });
    expect(own.statusCode).toBe(200);
    expect(own.json().wrappedPrivateJwk).toEqual(expect.any(String));
    const publicKey = await server.app.inject({ method: "GET", url: `/api/users/${reader.userId}/key`, headers: headers(owner) });
    expect(publicKey.statusCode).toBe(200);
    expect(publicKey.json()).toEqual({ userId: reader.userId, publicJwk: reader.publicJwk, fingerprint: reader.fingerprint });
    expect(JSON.stringify(publicKey.json())).not.toContain("wrappedPrivateJwk");
    expect(JSON.stringify(publicKey.json())).not.toContain(privateJwkMarker(reader));

    const badFingerprint = await server.app.inject({
      method: "POST",
      url: "/api/auth/keys",
      headers: headers(reader),
      payload: { publicJwk: reader.publicJwk, wrappedPrivateJwk: own.json().wrappedPrivateJwk, fingerprint: "wrong" },
    });
    expect(badFingerprint.statusCode).toBe(422);

    const workspace = await createWorkspace(owner);
    const invitation = await invite(owner, workspace.id, reader, workspace.key, "reader");
    expect(invitation.status).toBe("pending");
    expect((await accept(outsider, invitation.id)).statusCode).toBe(403);
    const accepted = await accept(reader, invitation.id);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().membership).toEqual({ workspaceId: workspace.id, userId: reader.userId, role: "reader" });

    const keys = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/keys`, headers: headers(reader) });
    expect(keys.statusCode).toBe(200);
    expect(keys.json()).toMatchObject({ workspaceId: workspace.id, currentEpoch: 0 });
    expect(keys.json().wraps).toHaveLength(1);
    const opened = await openWrap(reader, keys.json().wraps[0]);
    expect(Buffer.from(await exportWorkspaceKey(opened)).equals(Buffer.from(await exportWorkspaceKey(workspace.key)))).toBe(true);

    const wrongWrap = { ...keys.json().wraps[0], recipientId: reader.userId };
    const refused = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/invitations`,
      headers: headers(owner),
      payload: { email: outsider.email, role: "reader", wraps: [wrongWrap] },
    });
    expect(refused.statusCode).toBe(422);
    expect(ctxMembership(workspace.id, outsider.userId)).toBeNull();
  });

  it("holds an email invitation awaiting-key through account creation and owner handoff", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const workspace = await createWorkspace(owner);
    const created = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/invitations`,
      headers: headers(owner),
      payload: { email: "later@example.com", role: "editor" },
    });
    expect(created.statusCode).toBe(201);
    const invitation = created.json().invitation;
    expect(invitation).toMatchObject({ status: "awaiting-key", recipientUserId: null, wraps: [] });

    const recipient = await createAccount("later@example.com");
    const incoming = await server.app.inject({ method: "GET", url: "/api/invitations/incoming", headers: headers(recipient) });
    expect(incoming.json().invitations).toHaveLength(1);
    expect((await accept(recipient, invitation.id)).statusCode).toBe(409);
    expect(ctxMembership(workspace.id, recipient.userId)).toBeNull();

    const wrap = await recipientWrap(workspace.id, recipient, workspace.key);
    const handoff = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspace.id}/invitations/${invitation.id}`,
      headers: headers(owner),
      payload: { wraps: [wrap] },
    });
    expect(handoff.statusCode).toBe(200);
    expect(handoff.json().invitation).toMatchObject({ status: "pending", recipientUserId: recipient.userId });
    expect((await accept(recipient, invitation.id)).statusCode).toBe(200);
    expect(ctxMembership(workspace.id, recipient.userId)).toBe("editor");
  });

  it("enforces reader and editor capabilities and keeps recipient-less acceptance impossible", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const reader = await createAccount("reader@example.com");
    const editor = await createAccount("editor@example.com");
    const workspace = await createWorkspace(owner);
    const readerInvite = await invite(owner, workspace.id, reader, workspace.key, "reader");
    const editorInvite = await invite(owner, workspace.id, editor, workspace.key, "editor");
    await accept(reader, readerInvite.id);
    await accept(editor, editorInvite.id);

    expect((await ingest(reader, [sealedEnvelope(workspace.id)])).statusCode).toBe(403);
    expect((await ingest(editor, [sealedEnvelope(workspace.id)])).statusCode).toBe(200);
    const plaintext = testEnvelope({ workspaceId: workspace.id, opType: "object.create", payload: { objectId: crypto.randomUUID(), isEmbedded: false } });
    const plaintextRefusal = await ingest(editor, [plaintext]);
    expect(plaintextRefusal.statusCode).toBe(409);
    expect(plaintextRefusal.json().error.code).toBe("e2ee_required");
    expect(server.ctx.relay.hasEnvelope(plaintext.id)).toBe(false);
    const outsider = await createAccount("outsider@example.com");
    const nonmemberRefusal = await ingest(outsider, [plaintext]);
    expect(nonmemberRefusal.statusCode).toBe(403);
    expect(nonmemberRefusal.json().error.code).toBe("forbidden");
    expect(server.ctx.relay.hasEnvelope(plaintext.id)).toBe(false);
    const readerManage = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/invitations`,
      headers: headers(reader),
      payload: { email: "nobody@example.com", role: "reader" },
    });
    expect(readerManage.statusCode).toBe(403);
    const editorManage = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/invitations`, headers: headers(editor) });
    expect(editorManage.statusCode).toBe(403);
    const members = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/members`, headers: headers(reader) });
    expect(members.statusCode).toBe(200);
    expect(members.json().members.map((member: { role: string }) => member.role).sort()).toEqual(["editor", "owner", "reader"]);

    const asset = await uploadAsset(reader, workspace.id, 0);
    expect(asset.statusCode).toBe(403);
    expect(ctxMembership(workspace.id, editor.userId)).toBe("editor");
    const editorAssetList = await server.app.inject({ method: "GET", url: "/api/assets", headers: { ...headers(editor), "x-workspace-id": workspace.id } });
    expect(editorAssetList.statusCode, editorAssetList.body).toBe(200);
    const editorAsset = await uploadAsset(editor, workspace.id, 0);
    expect(editorAsset.statusCode, editorAsset.body).toBe(201);
    const plaintextAsset = await uploadAsset(editor, workspace.id, 0, "0");
    expect(plaintextAsset.statusCode).toBe(409);
    expect(plaintextAsset.json().error.code).toBe("e2ee_required");
  });

  it("rotates to independent epoch keys, closes removed sockets, and rejects mixed or stale writes", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const editor = await createAccount("editor@example.com");
    const removed = await createAccount("removed@example.com");
    const workspace = await createWorkspace(owner);
    const editorInvite = await invite(owner, workspace.id, editor, workspace.key, "editor");
    const removedInvite = await invite(owner, workspace.id, removed, workspace.key, "reader");
    await accept(editor, editorInvite.id);
    await accept(removed, removedInvite.id);

    const legacy = sealedEnvelope(workspace.id);
    expect((await ingest(editor, [legacy])).statusCode).toBe(200);
    await server.app.ready();
    const ownerSocket = await server.app.injectWS(`/api/relay/v2/ws/${workspace.id}`, { headers: headers(owner) });
    const removedSocket = await server.app.injectWS(`/api/relay/v2/ws/${workspace.id}`, { headers: headers(removed) });
    const ownerFrames: Array<Record<string, unknown>> = [];
    ownerSocket.on("message", (data) => ownerFrames.push(JSON.parse(data.toString())));
    const removedClosed = new Promise<number>((resolve) => removedSocket.on("close", (code) => resolve(code)));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const nextKey = await workspaceKey();
    expect(Buffer.from(await exportWorkspaceKey(nextKey)).equals(Buffer.from(await exportWorkspaceKey(workspace.key)))).toBe(false);
    const rotated = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/key-epochs`,
      headers: headers(owner),
      payload: {
        expectedEpoch: 0,
        newEpoch: 1,
        wraps: [await recipientWrap(workspace.id, owner, nextKey, 1), await recipientWrap(workspace.id, editor, nextKey, 1)],
        removeUserIds: [removed.userId],
      },
    });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json()).toEqual({ workspaceId: workspace.id, currentEpoch: 1, removedUserIds: [removed.userId] });
    expect(await removedClosed).toBe(1008);
    await waitFor(() => ownerFrames.some((frame) => frame.type === "keyEpoch"));
    expect(ownerFrames.find((frame) => frame.type === "keyEpoch")).toMatchObject({ keyEpoch: 1, workspaceId: workspace.id });

    expect((await ingest(removed, [sealedEnvelope(workspace.id, 1)])).statusCode).toBe(403);
    const removedKeys = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/keys`, headers: headers(removed) });
    expect(removedKeys.statusCode).toBe(404);
    const retainedKeys = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/keys`, headers: headers(editor) });
    expect(retainedKeys.json().wraps.map((wrap: RecipientWorkspaceKeyWrap) => wrap.keyEpoch)).toEqual([0, 1]);
    const openedNext = await openWrap(editor, retainedKeys.json().wraps[1]);
    expect(Buffer.from(await exportWorkspaceKey(openedNext)).equals(Buffer.from(await exportWorkspaceKey(nextKey)))).toBe(true);

    const mixed = await ingest(editor, [sealedEnvelope(workspace.id, 0), sealedEnvelope(workspace.id, 1)]);
    expect(mixed.statusCode).toBe(409);
    expect((await ingest(editor, [legacy])).statusCode).toBe(200);
    expect((await ingest(editor, [legacy])).json().savedCount).toBe(0);
    expect((await ingest(editor, [sealedEnvelope(workspace.id)])).statusCode).toBe(409);
    expect((await ingest(editor, [sealedEnvelope(workspace.id, 0)])).statusCode).toBe(409);
    expect((await ingest(editor, [sealedEnvelope(workspace.id, 1)])).statusCode).toBe(200);

    const staleSnapshot = await putSnapshot(editor, workspace.id, Buffer.from("legacy-sealed"), 0);
    expect(staleSnapshot.statusCode).toBe(409);
    const snapshotBytes = await encryptSnapshotBytes(nextKey, new Uint8Array([1, 2, 3, 4]), 1);
    const snapshot = await putSnapshot(editor, workspace.id, Buffer.from(snapshotBytes), 1);
    expect(snapshot.statusCode).toBe(201);
    expect(snapshot.json().keyEpoch).toBe(1);
    const snapshotMeta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${workspace.id}`,
      headers: headers(editor),
    });
    expect(snapshotMeta.json().keyEpoch).toBe(1);
    expect((await uploadAsset(editor, workspace.id, 0)).statusCode).toBe(409);
    const asset = await uploadAsset(editor, workspace.id, 1);
    expect(asset.statusCode).toBe(201);
    expect(asset.json().keyEpoch).toBe(1);
    const otherWorkspace = await createWorkspace(editor);
    const crossWorkspace = await server.app.inject({
      method: "GET",
      url: `/api/assets/${asset.json().assetId}/info`,
      headers: { ...headers(editor), "x-workspace-id": otherWorkspace.id },
    });
    expect(crossWorkspace.statusCode).toBe(404);
    ownerSocket.terminate();
  });

  it("installs every retained epoch for post-rotation invitations and rejects invalid wrap sets atomically", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const editor = await createAccount("editor@example.com");
    const newcomer = await createAccount("newcomer@example.com");
    const workspace = await createWorkspace(owner);
    const editorInvite = await invite(owner, workspace.id, editor, workspace.key, "editor");
    await accept(editor, editorInvite.id);
    const nextKey = await workspaceKey();
    const rotated = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/key-epochs`,
      headers: headers(owner),
      payload: {
        expectedEpoch: 0,
        newEpoch: 1,
        wraps: [await recipientWrap(workspace.id, owner, nextKey, 1), await recipientWrap(workspace.id, editor, nextKey, 1)],
        removeUserIds: [],
      },
    });
    expect(rotated.statusCode).toBe(200);

    const oldWrap = await recipientWrap(workspace.id, newcomer, workspace.key, 0);
    const currentWrap = await recipientWrap(workspace.id, newcomer, nextKey, 1);
    const created = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/invitations`,
      headers: headers(owner),
      payload: { email: newcomer.email, role: "reader", wraps: [currentWrap, oldWrap] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().invitation.wraps.map((wrap: RecipientWorkspaceKeyWrap) => wrap.keyEpoch)).toEqual([0, 1]);
    expect(created.json().invitation.wrap).toBeUndefined();
    expect((await accept(newcomer, created.json().invitation.id)).statusCode).toBe(200);
    const installed = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/keys`, headers: headers(newcomer) });
    expect(installed.json().wraps.map((wrap: RecipientWorkspaceKeyWrap) => wrap.keyEpoch)).toEqual([0, 1]);
    for (const [index, expectedKey] of [workspace.key, nextKey].entries()) {
      const opened = await openWrap(newcomer, installed.json().wraps[index]);
      expect(Buffer.from(await exportWorkspaceKey(opened)).equals(Buffer.from(await exportWorkspaceKey(expectedKey)))).toBe(true);
    }

    const invalid = await createAccount("invalid@example.com");
    const validOld = await recipientWrap(workspace.id, invalid, workspace.key, 0);
    const validCurrent = await recipientWrap(workspace.id, invalid, nextKey, 1);
    const wrongRecipientOld = await recipientWrap(workspace.id, newcomer, workspace.key, 0);
    const wrongRecipientCurrent = await recipientWrap(workspace.id, newcomer, nextKey, 1);
    const wrongWorkspace = crypto.randomUUID();
    const wrongWorkspaceOld = await recipientWrap(wrongWorkspace, invalid, workspace.key, 0);
    const wrongWorkspaceCurrent = await recipientWrap(wrongWorkspace, invalid, nextKey, 1);
    const cases: Array<{ wraps: RecipientWorkspaceKeyWrap[]; status: number }> = [
      { wraps: [validOld, validOld, validCurrent], status: 422 },
      { wraps: [validOld], status: 409 },
      { wraps: [wrongRecipientOld, wrongRecipientCurrent], status: 422 },
      { wraps: [wrongWorkspaceOld, wrongWorkspaceCurrent], status: 422 },
    ];
    for (const testCase of cases) {
      const invitation = server.ctx.auth.createInvitation({
        workspaceId: workspace.id,
        email: invalid.email,
        recipientUserId: invalid.userId,
        recipientPublicJwk: invalid.publicJwk,
        recipientFingerprint: invalid.fingerprint,
        role: "reader",
        wraps: testCase.wraps,
        createdBy: owner.userId,
      });
      const accepted = await accept(invalid, invitation.id);
      expect(accepted.statusCode).toBe(testCase.status);
      expect(ctxMembership(workspace.id, invalid.userId)).toBeNull();
      expect(server.ctx.auth.recipientWraps(workspace.id, invalid.userId)).toEqual([]);
      expect(server.ctx.auth.invitation(invitation.id)?.status).toBe("pending");
    }
  });

  it("validates handoffs against workspace history when the inviter joined after rotation", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const lateOwner = await createAccount("late-owner@example.com");
    const recipient = await createAccount("recipient@example.com");
    const workspace = await createWorkspace(owner);
    const nextKey = await workspaceKey();
    const rotated = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/key-epochs`,
      headers: headers(owner),
      payload: {
        expectedEpoch: 0,
        newEpoch: 1,
        wraps: [await recipientWrap(workspace.id, owner, nextKey, 1)],
        removeUserIds: [],
      },
    });
    expect(rotated.statusCode).toBe(200);

    server.ctx.auth.addMember(workspace.id, lateOwner.userId, "owner");
    server.ctx.auth.installRecipientWrap(await recipientWrap(workspace.id, lateOwner, nextKey, 1));
    expect(server.ctx.auth.recipientWraps(workspace.id, lateOwner.userId).map((wrap) => wrap.keyEpoch)).toEqual([1]);
    expect(server.ctx.auth.workspaceKeyEpochs(workspace.id)).toEqual([0, 1]);

    const created = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/invitations`,
      headers: headers(lateOwner),
      payload: { email: recipient.email, role: "reader" },
    });
    expect(created.statusCode).toBe(201);
    const invitationId = created.json().invitation.id as string;
    const currentWrap = await recipientWrap(workspace.id, recipient, nextKey, 1);
    const incomplete = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspace.id}/invitations/${invitationId}`,
      headers: headers(lateOwner),
      payload: { wraps: [currentWrap] },
    });
    expect(incomplete.statusCode).toBe(422);
    expect(server.ctx.auth.invitation(invitationId)?.status).toBe("awaiting-key");

    const oldWrap = await recipientWrap(workspace.id, recipient, workspace.key, 0);
    const complete = await server.app.inject({
      method: "PATCH",
      url: `/api/workspaces/${workspace.id}/invitations/${invitationId}`,
      headers: headers(lateOwner),
      payload: { wraps: [currentWrap, oldWrap] },
    });
    expect(complete.statusCode).toBe(200);
    expect(complete.json().invitation.wraps.map((wrap: RecipientWorkspaceKeyWrap) => wrap.keyEpoch)).toEqual([0, 1]);
    expect((await accept(recipient, invitationId)).statusCode).toBe(200);
    expect(server.ctx.auth.recipientWraps(workspace.id, recipient.userId).map((wrap) => wrap.keyEpoch)).toEqual([0, 1]);
  });

  it("refuses incomplete rotations and preserves the last owner", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const editor = await createAccount("editor@example.com");
    const workspace = await createWorkspace(owner);
    const invitation = await invite(owner, workspace.id, editor, workspace.key, "editor");
    await accept(editor, invitation.id);
    const nextKey = await workspaceKey();

    const incomplete = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/key-epochs`,
      headers: headers(owner),
      payload: { expectedEpoch: 0, newEpoch: 1, wraps: [await recipientWrap(workspace.id, owner, nextKey, 1)], removeUserIds: [] },
    });
    expect(incomplete.statusCode).toBe(422);
    const lastOwner = await server.app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/key-epochs`,
      headers: headers(owner),
      payload: { expectedEpoch: 0, newEpoch: 1, wraps: [await recipientWrap(workspace.id, editor, nextKey, 1)], removeUserIds: [owner.userId] },
    });
    expect(lastOwner.statusCode).toBe(409);
    expect(server.ctx.auth.currentKeyEpoch(workspace.id)).toBe(0);
    expect(ctxMembership(workspace.id, owner.userId)).toBe("owner");
  });

  it("dual-reads the legacy creator wrap and deletes all custody and invitation records with the workspace", async () => {
    server = await makeTestServer({ signupEnabled: true });
    const owner = await createAccount("owner@example.com", true);
    const recipient = await createAccount("recipient@example.com");
    const created = await server.app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: headers(owner),
      payload: { wrappedKey: "legacy-wrapped-key" },
    });
    expect(created.statusCode).toBe(201);
    const workspaceId = created.json().id;
    const legacy = await server.app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/keys`, headers: headers(owner) });
    expect(legacy.json()).toEqual({
      workspaceId,
      currentEpoch: 0,
      wraps: [],
      legacyWrappedKey: { keyEpoch: 0, wrappedKey: "legacy-wrapped-key" },
    });
    const list = await server.app.inject({ method: "GET", url: "/api/workspaces", headers: headers(owner) });
    expect(list.json().workspaces.find((workspace: { id: string }) => workspace.id === workspaceId)).toMatchObject({ keyStatus: "legacy", currentKeyEpoch: 0 });

    const key = await workspaceKey();
    const invitation = await invite(owner, workspaceId, recipient, key, "reader");
    const deleted = await server.app.inject({ method: "DELETE", url: `/api/workspaces/${workspaceId}`, headers: headers(owner) });
    expect(deleted.statusCode).toBe(200);
    const db = new Database(`${server.dataDir}/relay.db`, { readonly: true });
    try {
      for (const table of ["workspace_key", "workspace_recipient_key", "workspace_invitation"]) {
        expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId) as { n: number }).n).toBe(0);
      }
    } finally {
      db.close();
    }
    expect(invitation.status).toBe("pending");
  });
});

function privateJwkMarker(account: Account): string {
  return account.privateJwk.d;
}

function ctxMembership(workspaceId: string, userId: string): string | null {
  return server!.ctx.auth.membership(workspaceId, userId);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for WebSocket frame");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function putSnapshot(account: Account, workspaceId: string, body: Buffer, keyEpoch: number) {
  const upToSeq = server!.ctx.relay.latestSeq(workspaceId);
  return server!.app.inject({
    method: "PUT",
    url: `/api/relay/v2/snapshot/data?workspaceId=${workspaceId}&physical=1&logical=0&upToSeq=${upToSeq}&keyEpoch=${keyEpoch}`,
    headers: { ...headers(account), "content-type": "application/octet-stream" },
    payload: body,
  });
}

async function uploadAsset(account: Account, workspaceId: string, keyEpoch: number, encrypted = "1") {
  const boundary = "----recipientcustody";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="encrypted"\r\n\r\n${encrypted}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="mimeType"\r\n\r\nimage/png\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="iv"\r\n\r\nAAECAwQFBgcICQoL\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="keyEpoch"\r\n\r\n${keyEpoch}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sealed.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from("opaque-sealed-asset"),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return server!.app.inject({
    method: "POST",
    url: "/api/assets",
    headers: { ...headers(account), "x-workspace-id": workspaceId, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
}
