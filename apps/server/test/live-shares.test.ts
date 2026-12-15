import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import {
  b64uEncode,
  decryptEnvelope,
  encryptBytes,
  encryptEnvelope,
  generateSubtreeKeyBytes,
  importWorkspaceKey,
  subtreeKeyIdOf,
} from "@notees/protocol";

import { closeTestServer, makeTestServer, pagePayload, testEnvelope, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

async function setupLiveShare(srv: TestServer) {
  const setup = await srv.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email: "owner@example.com", password: "admin-password-1" },
  });
  const token = setup.json().token as string;
  const userId = setup.json().user.id as string;
  const ws = srv.ctx.defaultWorkspace;
  const rootId = crypto.randomUUID();
  const subtreeBytes = generateSubtreeKeyBytes();
  const keyId = subtreeKeyIdOf(subtreeBytes);
  const subtreeKey = await importWorkspaceKey(subtreeBytes);

  const mint = await srv.app.inject({
    method: "PUT",
    url: `/api/workspaces/${ws}/subtree-keys/${keyId}`,
    headers: { authorization: `Bearer ${token}` },
    payload: {
      rootNodeId: rootId,
      wraps: [{ userId, wrappedKey: "sealed-subtree-wrap", role: "read" }],
    },
  });
  expect(mint.statusCode).toBe(200);

  const create = await srv.app.inject({
    method: "POST",
    url: "/api/shares",
    headers: { authorization: `Bearer ${token}` },
    payload: { nodeId: rootId, mode: "live", keyId },
  });
  expect(create.statusCode).toBe(201);
  const share = create.json().share as { token: string; id: string; mode: string; keyId: string };
  expect(share.mode).toBe("live");
  expect(share.keyId).toBe(keyId);

  // Seal the initial live bundle at seq 0 (no ops yet).
  const bundle = {
    v: 1,
    rootNodeId: rootId,
    html: "<!doctype html><html><body><h1>Live root</h1></body></html>",
    nodes: [{ id: rootId, parentId: null, contentAst: [{ type: "text", text: "Live root" }], isEmbedded: false, isActive: true }],
  };
  const sealedBundle = await encryptBytes(subtreeKey, new TextEncoder().encode(JSON.stringify(bundle)));
  const attach = await srv.app.inject({
    method: "PUT",
    url: `/api/shares/${share.token}/artifact`,
    headers: { authorization: `Bearer ${token}` },
    payload: { ciphertext: b64uEncode(sealedBundle), upToSeq: 0 },
  });
  expect(attach.statusCode).toBe(204);
  return { token, userId, ws, rootId, subtreeBytes, keyId, subtreeKey, share };
}

describe("live E2EE share links", () => {
  it("requires an active subtree grant bound to the shared node", async () => {
    server = await makeTestServer();
    const setup = await server.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { email: "owner@example.com", password: "admin-password-1" },
    });
    const token = setup.json().token as string;
    const res = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { authorization: `Bearer ${token}` },
      payload: { nodeId: crypto.randomUUID(), mode: "live", keyId: "A".repeat(32) },
    });
    expect(res.statusCode).toBe(422);
  });

  it("serves only keyId-scoped envelopes over public catch-up and pushes live ops over SSE until revoked", async () => {
    server = await makeTestServer();
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (server.app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const { ws, rootId, keyId, subtreeKey, share } = await setupLiveShare(server);

    // The public /s/:token route serves the live viewer.
    const page = await server.app.inject({ method: "GET", url: `/s/${share.token}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("EventSource");
    expect(page.body).toContain("/catch-up");
    expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");

    // One scoped envelope (sealed under subtreeKey) + one unscoped envelope (workspace key).
    const childId = crypto.randomUUID();
    const scoped = await encryptEnvelope(subtreeKey, {
      ...testEnvelope({
        workspaceId: ws,
        opType: "object.create",
        payload: { ...pagePayload("scoped block"), objectId: childId, parentId: rootId },
      }),
      keyId,
    });
    const wsKey = await importWorkspaceKey(new Uint8Array(32).fill(0x42));
    const unscoped = await encryptEnvelope(
      wsKey,
      testEnvelope({ workspaceId: ws, opType: "object.create", payload: pagePayload("workspace secret") }),
    );
    const batch1 = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: server.authHeaders,
      payload: { envelopes: [scoped, unscoped] },
    });
    expect(batch1.statusCode).toBe(200);

    // Public catch-up returns ONLY the scoped envelope, which opens under subtreeKey.
    const catchUp = await fetch(`${base}/api/shares/${share.token}/catch-up`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ afterSeq: 0 }),
    });
    expect(catchUp.status).toBe(200);
    const caught = (await catchUp.json()) as { envelopes: Array<Parameters<typeof decryptEnvelope>[1]> };
    expect(caught.envelopes.map((e) => e.id)).toEqual([scoped.id]);
    expect(JSON.stringify(caught)).not.toContain(unscoped.id);
    const opened = await decryptEnvelope(subtreeKey, caught.envelopes[0]!);
    expect(opened.payload).toMatchObject({ objectId: childId });

    // Open the SSE stream and ingest a second scoped envelope — it arrives live.
    const controller = new AbortController();
    const sse = await fetch(`${base}/api/shares/${share.token}/events`, { signal: controller.signal });
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    const readChunk = async (): Promise<string> => {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      return decoder.decode(value);
    };
    expect(await readChunk()).toContain(": connected");

    const liveChild = crypto.randomUUID();
    const liveEnv = await encryptEnvelope(subtreeKey, {
      ...testEnvelope({
        workspaceId: ws,
        opType: "object.create",
        payload: { ...pagePayload("live pushed"), objectId: liveChild, parentId: rootId },
      }),
      keyId,
    });
    await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: server.authHeaders,
      payload: { envelopes: [liveEnv] },
    });
    let sseText = "";
    for (let i = 0; i < 4 && !sseText.includes(liveEnv.id); i += 1) {
      sseText += await readChunk();
    }
    expect(sseText).toContain("event: ops");
    expect(sseText).toContain(liveEnv.id);
    expect(sseText).not.toContain(unscoped.id);

    // Revoking the link kills the stream and 404s catch-up immediately.
    const revoke = await server.app.inject({
      method: "DELETE",
      url: `/api/shares/${share.token}`,
      headers: server.authHeaders,
    });
    expect(revoke.statusCode).toBe(200);
    let afterRevoke = "";
    for (let i = 0; i < 4 && !afterRevoke.includes("revoked"); i += 1) {
      afterRevoke += await readChunk();
    }
    expect(afterRevoke).toContain("event: revoked");
    controller.abort();

    const afterCatchUp = await fetch(`${base}/api/shares/${share.token}/catch-up`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ afterSeq: 0 }),
    });
    expect(afterCatchUp.status).toBe(404);
    const afterPage = await server.app.inject({ method: "GET", url: `/s/${share.token}` });
    expect(afterPage.statusCode).toBe(404);
  });
});
