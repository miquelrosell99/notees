import { afterEach, describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";

import { hashPassword } from "../src/auth.js";
import { renderShareViewer } from "../src/share-viewer.js";
import { closeTestServer, makeTestServer, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

const ARTIFACT = Buffer.concat([Buffer.alloc(12, 1), Buffer.alloc(16, 2), Buffer.from("sealed-html")]).toString("base64url");
const json = { "content-type": "application/json" };

async function mintShare(
  nodeId = crypto.randomUUID(),
  headers: Record<string, string> = server!.authHeaders,
  extra: Record<string, unknown> = {},
) {
  return server!.app.inject({
    method: "POST",
    url: "/api/shares",
    headers: { ...json, ...headers },
    payload: { nodeId, artifact: ARTIFACT, ...extra },
  });
}

async function setupAdmin(): Promise<string> {
  const response = await server!.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email: "admin@example.com", password: "admin-password-1" },
  });
  return response.json().token as string;
}

async function mintUserSession(email: string, role: string | null): Promise<string> {
  const user = server!.ctx.auth.createUser({ email, passwordHash: await hashPassword(`${email}-password`) });
  if (role !== null) server!.ctx.auth.addMember(server!.ctx.defaultWorkspace, user.id, role);
  return server!.ctx.auth.createSession(user.id).token;
}

describe("sealed share management", () => {
  it("mints atomically, returns the capability once, and lists digest-only lifecycle rows", async () => {
    server = await makeTestServer();
    const nodeId = crypto.randomUUID();
    const minted = await mintShare(nodeId);
    expect(minted.statusCode).toBe(201);
    const share = minted.json().share;
    expect(share).toMatchObject({
      nodeId,
      workspaceId: server.ctx.defaultWorkspace,
      createdBy: server.ctx.actorId,
      expiresAt: null,
      revokedAt: null,
      accessCount: 0,
      maxAccesses: null,
      hasArtifact: true,
    });
    expect(share.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(share.urlPath).toBe(`/s/${share.token}`);

    const listed = await server.app.inject({ method: "GET", url: "/api/shares", headers: server.authHeaders });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().shares).toHaveLength(1);
    expect(listed.json().shares[0].id).toBe(share.id);
    expect(listed.json().shares[0].token).toBeUndefined();
    expect(listed.body).not.toContain(share.token);
  });

  it("accepts a versioned artifact, exposes its authenticated revision, and rejects metadata drift", async () => {
    server = await makeTestServer();
    const nodeId = crypto.randomUUID();
    const artifact = JSON.stringify({
      version: 2,
      workspaceId: server.ctx.defaultWorkspace,
      nodeId,
      sourceRevision: 7,
      sealedAt: 123,
      data: ARTIFACT,
    });
    const minted = await mintShare(nodeId, server.authHeaders, { artifact, sourceRevision: 7, sealedAt: 123 });
    expect(minted.statusCode).toBe(201);
    expect(minted.json().share.sourceRevision).toBe(7);
    expect(minted.json().share.sealedAt).toBe(123);
    const view = await server.app.inject({ method: "GET", url: minted.json().share.urlPath });
    expect(view.body).toContain("notees-share-v2:");
    expect(view.body).toContain("additionalData");

    expect((await mintShare(nodeId, server.authHeaders, { artifact, sourceRevision: 8, sealedAt: 123 })).statusCode).toBe(422);
  });

  it("records session minters and supports node filtering", async () => {
    server = await makeTestServer();
    const admin = await setupAdmin();
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const first = await mintShare(a, { authorization: `Bearer ${admin}` });
    expect(first.json().share.createdBy).not.toBe(server.ctx.actorId);
    await mintShare(a);
    await mintShare(b);

    const filtered = await server.app.inject({ method: "GET", url: `/api/shares?nodeId=${a}`, headers: server.authHeaders });
    expect(filtered.json().shares).toHaveLength(2);
    expect(filtered.json().shares.every((share: { nodeId: string }) => share.nodeId === a)).toBe(true);
  });

  it("validates the complete strict body and future expiry", async () => {
    server = await makeTestServer();
    expect((await mintShare(crypto.randomUUID(), server.authHeaders, { expiresAt: Date.now() + 60_000 })).statusCode).toBe(201);
    expect((await mintShare(crypto.randomUUID(), server.authHeaders, { expiresAt: Date.now() - 1 })).statusCode).toBe(422);
    expect((await mintShare(crypto.randomUUID(), server.authHeaders, { unexpected: true })).statusCode).toBe(422);
    expect((await mintShare(crypto.randomUUID(), server.authHeaders, { artifact: "not+base64url" })).statusCode).toBe(422);

<<<<<<< HEAD
    const all = await server.app.inject({ method: "GET", url: "/api/shares", headers: server.authHeaders });
    expect(all.statusCode).toBe(200);
    expect(all.json().shares).toHaveLength(3);

    const filtered = await server.app.inject({
      method: "GET",
      url: `/api/shares?nodeId=${a.id}`,
      headers: server.authHeaders,
    });
    expect(filtered.statusCode).toBe(200);
    const shares = filtered.json().shares;
    expect(shares).toHaveLength(2);
    expect(shares.every((s: { nodeId: string }) => s.nodeId === a.id)).toBe(true);
    // newest first
    expect(shares[0].createdAt).toBeGreaterThanOrEqual(shares[1].createdAt);
  });

  it("revocation is immediate and idempotent-listing keeps the history", async () => {
    server = await makeTestServer();
    const page = await createNode(pageBody("Revocable"));
    const minted = await mintShare(page.id, server.authHeaders);
    const token = minted.json().share.token as string;

    const revoked = await server.app.inject({
      method: "DELETE",
      url: `/api/shares/${token}`,
      headers: server.authHeaders,
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().ok).toBe(true);

    // The public view dies on the next request.
    const view = await server.app.inject({ method: "GET", url: `/s/${token}` });
    expect(view.statusCode).toBe(404);

    // A second revoke 404s; the list still carries the revoked row.
    const again = await server.app.inject({
      method: "DELETE",
      url: `/api/shares/${token}`,
      headers: server.authHeaders,
    });
    expect(again.statusCode).toBe(404);
    const list = await server.app.inject({
      method: "GET",
      url: `/api/shares?nodeId=${page.id}`,
      headers: server.authHeaders,
    });
    const shares = list.json().shares;
    expect(shares).toHaveLength(1);
    expect(shares[0].revokedAt).not.toBeNull();
  });

  it("accepts a future expiresAt and rejects a past one", async () => {
    server = await makeTestServer();
    const page = await createNode(pageBody("Expiring"));
    const future = await mintShare(page.id, server.authHeaders, {
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    expect(future.statusCode).toBe(201);
    expect(future.json().share.expiresAt).not.toBeNull();

    const past = await mintShare(page.id, server.authHeaders, { expiresAt: Date.now() - 1000 });
    expect(past.statusCode).toBe(422);
    expect(past.json().error.code).toBe("validation_failed");
  });

  it("trusts client-declared nodeIds (no server store) and rejects malformed bodies 422", async () => {
    server = await makeTestServer();
    const missing = await mintShare("0192a000-0000-7000-8000-000000000099", server.authHeaders);
    expect(missing.statusCode).toBe(201);

    const noBody = await server.app.inject({
=======
    const plaintext = await server.app.inject({
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
      method: "POST",
      url: "/api/shares",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId: crypto.randomUUID() },
    });
<<<<<<< HEAD
    expect(noBody.statusCode).toBe(422);

    const badExpiry = await mintShare(crypto.randomUUID(), server.authHeaders, { expiresAt: "tomorrow" });
    expect(badExpiry.statusCode).toBe(422);
=======
    expect(plaintext.statusCode).toBe(422);
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
  });
});

describe("share auth gates", () => {
  it("rejects missing credentials on management routes", async () => {
    server = await makeTestServer();
    expect((await mintShare(crypto.randomUUID(), {})).statusCode).toBe(401);
    expect((await server.app.inject({ method: "GET", url: "/api/shares" })).statusCode).toBe(401);
  });

  it("rejects strangers and plain members; owner, admin, and operator pass", async () => {
    server = await makeTestServer();
    const admin = await setupAdmin();
    const stranger = await mintUserSession("stranger@example.com", null);
    const member = await mintUserSession("member@example.com", "member");
    const owner = await mintUserSession("owner@example.com", "owner");

    expect((await mintShare(crypto.randomUUID(), { authorization: `Bearer ${stranger}` })).statusCode).toBe(403);
    expect((await mintShare(crypto.randomUUID(), { authorization: `Bearer ${member}` })).statusCode).toBe(403);
    expect((await mintShare(crypto.randomUUID(), { authorization: `Bearer ${owner}` })).statusCode).toBe(201);
    expect((await mintShare(crypto.randomUUID(), { authorization: `Bearer ${admin}` })).statusCode).toBe(201);
    expect((await mintShare()).statusCode).toBe(201);
  });
});

<<<<<<< HEAD
describe("the public share view", () => {
  it("is GET-only: other methods hit the 404 wall", async () => {
    server = await makeTestServer();
    const page = await createNode(pageBody("Read only"));
    const minted = await mintShare(page.id, server.authHeaders);
    const urlPath = minted.json().share.urlPath as string;
    expect((await server.app.inject({ method: "POST", url: urlPath, payload: {} })).statusCode).toBe(404);
    expect((await server.app.inject({ method: "DELETE", url: urlPath })).statusCode).toBe(404);
    expect((await server.app.inject({ method: "PATCH", url: urlPath, payload: {} })).statusCode).toBe(404);
  });

  it("answers the same indistinguishable 404 for unknown, revoked, and expired tokens", async () => {
    server = await makeTestServer();
    const page = await createNode(pageBody("Vanishing"));
    const minted = await mintShare(page.id, server.authHeaders);
    const live = minted.json().share.urlPath as string;

    const unknown = await server.app.inject({ method: "GET", url: "/s/nonexistent-token-0000000000000000" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe("not_found");

    await server.ctx.shares.revoke(minted.json().share.token as string);
    const revoked = await server.app.inject({ method: "GET", url: live });
    expect(revoked.statusCode).toBe(404);
    expect(revoked.json().error.code).toBe("not_found");

    const expiredRow = server.ctx.shares.create({
      workspaceId: server.ctx.defaultWorkspace,
      nodeId: page.id,
      createdBy: null,
      expiresAt: Date.now() - 1000,
    });
    const expired = await server.app.inject({ method: "GET", url: `/s/${expiredRow.token}` });
    expect(expired.statusCode).toBe(404);
    expect(expired.json().error.code).toBe("not_found");
  });

  it("needs no credentials on GET /s/:token for a sealed artifact", async () => {
    server = await makeTestServer();
    const page = await createNode(pageBody("Open"));
    const minted = await mintShare(page.id, server.authHeaders);
    const token = minted.json().share.token as string;
    await server.app.inject({
      method: "PUT",
      url: `/api/shares/${token}/artifact`,
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { ciphertext: Buffer.from("sealed").toString("base64url") },
    });
    const view = await server.app.inject({ method: "GET", url: minted.json().share.urlPath });
    expect(view.statusCode).toBe(200);
  });
});

describe("key-in-fragment share artifacts", () => {
  /** A stand-in sealed artifact: b64u of iv(12) ‖ tag(16) ‖ ct — opaque bytes. */
  const ARTIFACT = Buffer.concat([Buffer.alloc(12, 1), Buffer.alloc(16, 2), Buffer.from("sealed-html-bytes")])
    .toString("base64url");

  async function mintPageShare(): Promise<string> {
    const page = await createNode(pageBody("Artifact page"));
    const minted = await mintShare(page.id, server!.authHeaders);
    expect(minted.statusCode).toBe(201);
    return minted.json().share.token as string;
  }

  it("PUT stores the ciphertext verbatim; GET /s serves the viewer with the ciphertext embedded", async () => {
    server = await makeTestServer();
    const token = await mintPageShare();

    const put = await server.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(token)}/artifact`,
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { ciphertext: ARTIFACT },
    });
    expect(put.statusCode).toBe(204);

    const view = await server.app.inject({ method: "GET", url: `/s/${token}` });
    expect(view.statusCode).toBe(200);
    expect(view.headers["content-type"]).toContain("text/html");
    // The ciphertext is embedded; the viewer shell carries the error surface
    // and the sandboxed iframe (GCM failure renders the error, never partial).
=======
describe("the sealed public share view", () => {
  it("serves the viewer with ciphertext, security headers, and no plaintext store read", async () => {
    server = await makeTestServer();
    const share = (await mintShare()).json().share;
    const view = await server.app.inject({ method: "GET", url: share.urlPath });
    expect(view.statusCode).toBe(200);
    expect(view.headers["content-type"]).toContain("text/html");
    expect(view.headers["cache-control"]).toBe("no-store");
    expect(view.headers["x-content-type-options"]).toBe("nosniff");
    expect(view.headers["referrer-policy"]).toBe("no-referrer");
    expect(view.headers["content-security-policy"]).toContain("default-src 'none'");
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
    expect(view.body).toContain(ARTIFACT);
    expect(view.body).toContain('sandbox=""');
    expect(view.body).toContain("location.hash");
  });

  it("decrypts a versioned artifact through the standalone viewer", async () => {
    const context = { workspaceId: "ws1", nodeId: crypto.randomUUID(), sourceRevision: 7, sealedAt: 123 };
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
    const aad = new TextEncoder().encode(`notees-share-v2:${context.workspaceId}:${context.nodeId}:${context.sourceRevision}:${context.sealedAt}`);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, new TextEncoder().encode("<h1>Shared secret</h1>")));
    const raw = new Uint8Array(12 + sealed.length);
    raw.set(iv, 0);
    raw.set(sealed.slice(sealed.length - 16), 12);
    raw.set(sealed.slice(0, sealed.length - 16), 28);
    const artifact = JSON.stringify({ version: 2, ...context, data: Buffer.from(raw).toString("base64url") });
    const script = renderShareViewer(artifact).match(/<script>([\s\S]*?)<\/script>/)![1]!;
    const view = { style: { display: "" }, srcdoc: "" };
    const err = { style: { display: "none" } };
    const errmsg = { textContent: "" };
    const document = {
      title: "",
      getElementById: (id: string) => (id === "view" ? view : id === "err" ? err : errmsg),
    };
    runInNewContext(script, {
      document,
      location: { hash: `#${Buffer.from(keyBytes).toString("base64url")}` },
      crypto,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      atob,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.srcdoc).toBe("<h1>Shared secret</h1>");
    expect(err.style.display).toBe("none");
  });

  it("is GET-only and gives unknown tokens the same 404 as denied capabilities", async () => {
    server = await makeTestServer();
    const share = (await mintShare()).json().share;
    expect((await server.app.inject({ method: "POST", url: share.urlPath, payload: {} })).statusCode).toBe(404);
    expect((await server.app.inject({ method: "DELETE", url: share.urlPath })).statusCode).toBe(404);
    expect((await server.app.inject({ method: "PATCH", url: share.urlPath, payload: {} })).statusCode).toBe(404);

    const unknown = await server.app.inject({ method: "GET", url: "/s/nonexistent-token-0000000000000000" });
    expect(unknown.statusCode).toBe(404);
    await server.app.inject({ method: "DELETE", url: `/api/sharing/shares/${share.id}`, headers: server.authHeaders });
    const revoked = await server.app.inject({ method: "GET", url: share.urlPath });
    expect(revoked.statusCode).toBe(404);
    expect(revoked.body).toBe(unknown.body);
  });

<<<<<<< HEAD
  it("an artifact-less link 404s (server-rendered plaintext shares are retired)", async () => {
    server = await makeTestServer();
    const page = await createNode(pageBody("Legacy page"));
    const minted = await mintShare(page.id, server.authHeaders);
    const view = await server.app.inject({ method: "GET", url: minted.json().share.urlPath as string });
    expect(view.statusCode).toBe(404);
  });

  it("revoke 404s the artifact view exactly like the legacy view", async () => {
    server = await makeTestServer();
    const token = await mintPageShare();
    await server.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(token)}/artifact`,
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { ciphertext: ARTIFACT },
    });
    const revoke = await server.app.inject({
      method: "DELETE",
      url: `/api/shares/${encodeURIComponent(token)}`,
      headers: server.authHeaders,
    });
    expect(revoke.statusCode).toBe(200);
    const view = await server.app.inject({ method: "GET", url: `/s/${token}` });
    expect(view.statusCode).toBe(404);
  });

  it("PUT artifact fails loud: unknown token 404s, over-cap/empty bodies 422, anonymous 401", async () => {
    server = await makeTestServer();
    const headers = { "content-type": "application/json", ...server.authHeaders };
    const missing = await server.app.inject({
      method: "PUT",
      url: `/api/shares/${crypto.randomUUID()}/artifact`,
      headers,
      payload: { ciphertext: ARTIFACT },
    });
    expect(missing.statusCode).toBe(404);
    const oversized = await server.app.inject({
      method: "PUT",
      url: `/api/shares/${crypto.randomUUID()}/artifact`,
      headers,
      payload: { ciphertext: "x".repeat(5 * 1024 * 1024 + 1) },
    });
    expect(oversized.statusCode).toBe(422);
    const empty = await server.app.inject({
      method: "PUT",
      url: `/api/shares/${crypto.randomUUID()}/artifact`,
      headers,
      payload: { ciphertext: "" },
    });
    expect(empty.statusCode).toBe(422);
    const anon = await server.app.inject({
      method: "PUT",
      url: `/api/shares/${crypto.randomUUID()}/artifact`,
      headers: { "content-type": "application/json" },
      payload: { ciphertext: ARTIFACT },
    });
    expect(anon.statusCode).toBe(401);
=======
  it("reseal rotates the token, revokes the predecessor, and inherits or replaces lifecycle controls", async () => {
    server = await makeTestServer();
    const old = (await mintShare(crypto.randomUUID(), server.authHeaders, { maxAccesses: 3 })).json().share;
    const replacementArtifact = Buffer.from("replacement-artifact").toString("base64url");
    const resealed = await server.app.inject({
      method: "POST",
      url: `/api/sharing/shares/${old.id}/reseal`,
      headers: { ...json, ...server.authHeaders },
      payload: { artifact: replacementArtifact, maxAccesses: 1 },
    });
    expect(resealed.statusCode).toBe(201);
    const replacement = resealed.json().share;
    expect(replacement.token).not.toBe(old.token);
    expect(replacement.replacesId).toBe(old.id);
    expect(replacement.maxAccesses).toBe(1);
    expect(server.ctx.shareEnvelope.get(old.id)!.revokedAt).not.toBeNull();
    expect((await server.app.inject({ method: "GET", url: `/s/${old.token}` })).statusCode).toBe(404);
    const view = await server.app.inject({ method: "GET", url: `/s/${replacement.token}` });
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain(replacementArtifact);
    expect((await server.app.inject({ method: "GET", url: `/s/${replacement.token}` })).statusCode).toBe(404);
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
  });
});
