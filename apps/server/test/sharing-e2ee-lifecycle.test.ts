import Database from "better-sqlite3";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { hashPassword } from "../src/auth.js";
import { buildServer } from "../src/index.js";
import {
  closeTestServer,
  ingest,
  makeConfig,
  makeTestServer,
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

const json = { "content-type": "application/json" };
const iv = Buffer.alloc(12, 1);
const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 2), iv);
const ciphertext = Buffer.concat([cipher.update("sealed-document"), cipher.final()]);
const ARTIFACT = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
const KDF = { algorithm: "scrypt", N: 16384, r: 8, p: 1 } as const;

async function mintLink(nodeId = crypto.randomUUID(), extra: Record<string, unknown> = {}) {
  return server!.app.inject({
    method: "POST",
    url: "/api/shares",
    headers: { ...json, ...server!.authHeaders },
    payload: { nodeId, artifact: ARTIFACT, ...extra },
  });
}

function confidentialBody(nodeId = crypto.randomUUID(), extra: Record<string, unknown> = {}) {
  return {
    nodeId,
    recipientEmail: "reader@example.com",
    displayName: "Sealed document",
    artifact: ARTIFACT,
    salt: "c2FsdA",
    kdf: KDF,
    ...extra,
  };
}

async function mintConfidential(extra: Record<string, unknown> = {}) {
  return server!.app.inject({
    method: "POST",
    url: "/api/confidential-shares",
    headers: { ...json, ...server!.authHeaders },
    payload: confidentialBody(crypto.randomUUID(), extra),
  });
}

async function readerSession() {
  const user = server!.ctx.auth.createUser({
    email: "reader@example.com",
    passwordHash: await hashPassword("reader-password"),
  });
  return { id: user.id, token: server!.ctx.auth.createSession(user.id).token };
}

describe("atomic sealed publication", () => {
  it("mints public and confidential artifacts without reading a node from the empty server store", async () => {
    server = await makeTestServer();
    const nodeId = crypto.randomUUID();

    const link = await mintLink(nodeId, { maxAccesses: 2, expiresAt: Date.now() + 60_000 });
    expect(link.statusCode).toBe(201);
    expect(link.json().share).toMatchObject({
      nodeId,
      maxAccesses: 2,
      accessCount: 0,
      hasArtifact: true,
    });
    expect(link.json().share.token).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const confidential = await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { ...json, ...server.authHeaders },
      payload: confidentialBody(nodeId, { maxAccesses: 3, expiresAt: Date.now() + 60_000 }),
    });
    expect(confidential.statusCode).toBe(201);
    expect(confidential.json().share).toMatchObject({ maxAccesses: 3, accessCount: 0 });

    expect(server.ctx.shareEnvelope.list(server.ctx.defaultWorkspace)).toHaveLength(2);
  });

  it("rejects plaintext mints, retired artifact replacement, invalid limits, and oversized artifacts", async () => {
    server = await makeTestServer();
    const nodeId = crypto.randomUUID();
    const plaintext = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeId },
    });
    expect(plaintext.statusCode).toBe(422);
    expect((await mintLink(nodeId, { maxAccesses: 0 })).statusCode).toBe(422);
    expect((await mintLink(nodeId, { maxAccesses: 1.5 })).statusCode).toBe(422);
    expect((await mintLink(nodeId, { artifact: "x".repeat(5 * 1024 * 1024 + 1) })).statusCode).toBe(422);

    const minted = await mintLink(nodeId);
    const token = minted.json().share.token as string;
    expect(
      (
        await server.app.inject({
          method: "PUT",
          url: `/api/shares/${token}/artifact`,
          headers: { ...json, ...server.authHeaders },
          payload: { ciphertext: ARTIFACT },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("keeps the predecessor and replacement consistent when a reseal insert fails", async () => {
    server = await makeTestServer();
    const minted = await mintLink();
    const old = minted.json().share;
    const db = new Database(join(server.dataDir, "relay.db"));
    db.exec(`CREATE TRIGGER reject_reseal BEFORE INSERT ON share_envelope
             WHEN NEW.replaces_id IS NOT NULL
             BEGIN SELECT RAISE(ABORT, 'forced reseal failure'); END`);
    db.close();

    const failed = await server.app.inject({
      method: "POST",
      url: `/api/sharing/shares/${old.id}/reseal`,
      headers: { ...json, ...server.authHeaders },
      payload: { artifact: Buffer.from("replacement").toString("base64url") },
    });
    expect(failed.statusCode).toBe(500);
    expect(server.ctx.shareEnvelope.get(old.id)).toMatchObject({ revokedAt: null });
    expect(server.ctx.shareEnvelope.list(server.ctx.defaultWorkspace)).toHaveLength(1);
    expect(
      server.ctx.shareEnvelope
        .listAudit(server.ctx.defaultWorkspace, { shareId: old.id })
        .some((event) => event.event === "revoke"),
    ).toBe(false);
    expect((await server.app.inject({ method: "GET", url: `/s/${old.token}` })).statusCode).toBe(200);
  });
});

describe("transactional artifact claims", () => {
  it("allows exactly one of two concurrent public reads when maxAccesses is one", async () => {
    server = await makeTestServer();
    const minted = await mintLink(crypto.randomUUID(), { maxAccesses: 1 });
    const share = minted.json().share;

    const responses = await Promise.all([
      server.app.inject({ method: "GET", url: `/s/${share.token}` }),
      server.app.inject({ method: "GET", url: `/s/${share.token}` }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 404]);

    const row = server.ctx.shareEnvelope.get(share.id)!;
    expect(row.accessCount).toBe(1);
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: share.id });
    expect(events.filter((event) => event.event === "access_ok")).toHaveLength(1);
    expect(events.filter((event) => event.event === "access_denied")).toHaveLength(1);
    expect(events.filter((event) => event.event === "expire")).toHaveLength(1);

    await server.app.inject({ method: "GET", url: `/s/${share.token}` });
    expect(server.ctx.shareEnvelope.get(share.id)!.accessCount).toBe(1);
    expect(
      server.ctx.shareEnvelope
        .listAudit(server.ctx.defaultWorkspace, { shareId: share.id })
        .filter((event) => event.event === "expire"),
    ).toHaveLength(1);
  });

  it("uses the same concurrent limit and expiry rules for confidential reads", async () => {
    server = await makeTestServer();
    const reader = await readerSession();
    const minted = await mintConfidential({ maxAccesses: 1 });
    const shareId = minted.json().share.id as string;
    const headers = { authorization: `Bearer ${reader.token}` };
    const read = () =>
      server!.app.inject({ method: "GET", url: `/api/confidential-shares/${shareId}/artifact`, headers });

    const responses = await Promise.all([read(), read()]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 404]);
    expect(server.ctx.shareEnvelope.get(shareId)!.accessCount).toBe(1);
    expect(
      server.ctx.shareEnvelope
        .listAudit(server.ctx.defaultWorkspace, { shareId })
        .filter((event) => event.event === "expire"),
    ).toHaveLength(1);

    const db = new Database(join(server.dataDir, "relay.db"));
    db.prepare("UPDATE share_envelope SET expires_at = ?, access_count = 0, max_accesses = NULL WHERE id = ?").run(
      Date.now() - 1_000,
      shareId,
    );
    db.close();
    expect((await read()).statusCode).toBe(404);
    expect((await read()).statusCode).toBe(404);
    expect(server.ctx.shareEnvelope.get(shareId)!.accessCount).toBe(0);
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId });
    expect(events.filter((event) => event.event === "expire")).toHaveLength(1);
    expect(events.filter((event) => event.event === "access_denied" && event.at > Date.now() - 10_000)).toHaveLength(3);
    const inbox = await server.app.inject({ method: "GET", url: "/api/sharing/inbox", headers });
    expect(inbox.json().confidential).toEqual([]);
  });
});

describe("source and workspace lifecycle", () => {
  it("revokes public and sealed shares via the keyed-client revoke-deleted call (v4 seals opType + affectedNodeIds)", async () => {
    server = await makeTestServer();
    const nodeId = crypto.randomUUID();
    const link = (await mintLink(nodeId)).json().share;
    const confidential = await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { ...json, ...server.authHeaders },
      payload: confidentialBody(nodeId),
    });
    const sealedId = confidential.json().share.id as string;
    const deletion = testEnvelope({
      workspaceId: server.ctx.defaultWorkspace,
      opType: "object.delete",
      payload: { objectId: nodeId },
    });
    deletion.affectedNodeIds = [nodeId];

    expect((await ingest(server, [deletion])).statusCode).toBe(200);
    // The blind relay cannot read the sealed opType/affectedNodeIds — shares stay live
    // until the keyed client (which authored the delete) calls revoke-deleted.
    expect(server.ctx.shareEnvelope.get(link.id)!.revokedAt).toBeNull();
    const revoke = await server.app.inject({
      method: "POST",
      url: "/api/sharing/revoke-deleted",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeIds: [nodeId] },
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().revoked).toBe(2);
    expect(server.ctx.shareEnvelope.get(link.id)!.revokedAt).not.toBeNull();
    expect(server.ctx.shareEnvelope.get(sealedId)!.revokedAt).not.toBeNull();
    await server.app.inject({
      method: "POST",
      url: "/api/sharing/revoke-deleted",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeIds: [nodeId] },
    });

    for (const id of [link.id, sealedId]) {
      const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: id });
      expect(events.filter((event) => event.event === "revoke")).toHaveLength(1);
    }
    expect((await server.app.inject({ method: "GET", url: `/s/${link.token}` })).statusCode).toBe(404);
  });

  it("applies the same client-driven revocation to trash.empty using the pre-empty subtree ids", async () => {
    server = await makeTestServer();
    const nodeId = crypto.randomUUID();
    const link = (await mintLink(nodeId)).json().share;
    const emptied = testEnvelope({
      workspaceId: server.ctx.defaultWorkspace,
      opType: "trash.empty",
      payload: {},
    });
    emptied.affectedNodeIds = [nodeId];

    expect((await ingest(server, [emptied])).statusCode).toBe(200);
    const revoke = await server.app.inject({
      method: "POST",
      url: "/api/sharing/revoke-deleted",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeIds: [nodeId] },
    });
    expect(revoke.statusCode).toBe(200);
    expect(server.ctx.shareEnvelope.get(link.id)!.revokedAt).not.toBeNull();
    expect((await server.app.inject({ method: "GET", url: `/s/${link.token}` })).statusCode).toBe(404);
    await server.app.inject({
      method: "POST",
      url: "/api/sharing/revoke-deleted",
      headers: { ...json, ...server.authHeaders },
      payload: { nodeIds: [nodeId] },
    });
    expect(server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: link.id }).filter((event) => event.event === "revoke")).toHaveLength(1);
  });

  it("workspace deletion purges share rows and artifacts while retaining minimal audit", async () => {
    server = await makeTestServer();
    const setup = await server.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { email: "owner@example.com", password: "owner-password-1" },
    });
    const ownerHeaders = { authorization: `Bearer ${setup.json().token as string}` };
    const link = (await mintLink()).json().share;
    const confidential = await mintConfidential();
    const sealedId = confidential.json().share.id as string;
    const workspaceId = server.ctx.defaultWorkspace;

    const deleted = await server.app.inject({
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}`,
      headers: ownerHeaders,
    });
    expect(deleted.statusCode).toBe(200);
    expect(server.ctx.shareEnvelope.list(workspaceId)).toEqual([]);
    expect((await server.app.inject({ method: "GET", url: `/s/${link.token}` })).statusCode).toBe(404);

    const audit = server.ctx.shareEnvelope.listAudit(workspaceId, { limit: 100 });
    expect(audit.some((event) => event.shareId === link.id && event.event === "purge")).toBe(true);
    expect(audit.some((event) => event.shareId === sealedId && event.event === "purge")).toBe(true);
    const db = new Database(join(server.dataDir, "relay.db"));
    expect((db.prepare("SELECT COUNT(*) AS n FROM share_envelope WHERE workspace_id = ?").get(workspaceId) as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM share_audit WHERE workspace_id = ?").get(workspaceId) as { n: number }).n).toBeGreaterThan(0);
    db.close();
  });

  it("owner purge deletes ciphertext and the envelope but preserves its audit", async () => {
    server = await makeTestServer();
    const share = (await mintLink()).json().share;
    const purged = await server.app.inject({
      method: "DELETE",
      url: `/api/sharing/shares/${share.id}/artifact`,
      headers: server.authHeaders,
    });
    expect(purged.statusCode).toBe(204);
    expect(server.ctx.shareEnvelope.get(share.id)).toBeNull();
    expect(readFileSync(join(server.dataDir, "relay.db")).includes(ARTIFACT)).toBe(false);
    expect(readFileSync(join(server.dataDir, "relay.db-wal")).includes(ARTIFACT)).toBe(false);
    expect((await server.app.inject({ method: "GET", url: `/s/${share.token}` })).statusCode).toBe(404);
    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: share.id });
    expect(events.map((event) => event.event)).toEqual(["purge", "mint"]);
    expect(events.every((event) => !("artifact" in event) && !("token" in event))).toBe(true);
  });
});

describe("digest-only legacy migration", () => {
  it("verifies a raw-token backfill before dropping the table and preserves the existing link", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "notees-share-migration-test-"));
    const token = "legacy-token-abcdefghijklmnopqrstuvwxyz";
    const nodeId = crypto.randomUUID();
    const db = new Database(join(dataDir, "relay.db"));
    db.exec(`CREATE TABLE share_tokens (
      token TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      artifact TEXT
    )`);
    db.prepare("INSERT INTO share_tokens (token, workspace_id, node_id, created_by, created_at, artifact) VALUES (?, ?, ?, ?, ?, ?)").run(
      token,
      "11111111-2222-4333-8444-555555555555",
      nodeId,
      null,
      Date.now(),
      ARTIFACT,
    );
    db.close();

    const built = await buildServer(makeConfig(dataDir), { logger: false });
    server = { ...built, dataDir, apiKey: "unused", workspaceId: built.ctx.defaultWorkspace, authHeaders: {} };
    const migrated = built.ctx.shareEnvelope.findByToken(token);
    expect(migrated).toMatchObject({ nodeId, artifact: ARTIFACT, accessCount: 0, maxAccesses: null });
    expect((await built.app.inject({ method: "GET", url: `/s/${token}` })).statusCode).toBe(200);

    const migratedDb = new Database(join(dataDir, "relay.db"));
    expect(migratedDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'share_tokens'").get()).toBeUndefined();
    const tables = migratedDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    for (const table of tables) {
      for (const row of migratedDb.prepare(`SELECT * FROM "${table.name}"`).all() as Array<Record<string, unknown>>) {
        for (const value of Object.values(row)) expect(String(value ?? "")).not.toContain(token);
      }
    }
    migratedDb.close();
    expect(readFileSync(join(dataDir, "relay.db")).includes(token)).toBe(false);
    expect(readFileSync(join(dataDir, "relay.db-wal")).includes(token)).toBe(false);
  });

  it("fails loud on an unverifiable legacy row without dropping its source table", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "notees-share-migration-invalid-"));
    const db = new Database(join(dataDir, "relay.db"));
    db.exec(`CREATE TABLE share_tokens (
      token TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      artifact TEXT
    )`);
    db.prepare("INSERT INTO share_tokens (token, workspace_id, node_id, created_at) VALUES (?, ?, ?, ?)").run(
      "short",
      "11111111-2222-4333-8444-555555555555",
      crypto.randomUUID(),
      Date.now(),
    );
    db.close();

    try {
      await expect(buildServer(makeConfig(dataDir), { logger: false })).rejects.toThrow(/legacy|token|backfill/i);
      const retained = new Database(join(dataDir, "relay.db"));
      expect(retained.prepare("SELECT COUNT(*) AS n FROM share_tokens").get()).toEqual({ n: 1 });
      retained.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
