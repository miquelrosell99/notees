import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildServer } from "../src/index.js";
import { digestShareToken, ShareEnvelopeStorage } from "../src/share-envelope.js";
import { closeTestServer, makeConfig, makeTestServer, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

function mkTmp(): string {
  return mkdtempSync(join(tmpdir(), "notees-envelope-test-"));
}

describe("the constrained envelope", () => {
  it("makes invalid kind, subject, capability, artifact, and access-limit combinations unrepresentable", async () => {
    server = await makeTestServer();
    const db = new Database(join(server.dataDir, "relay.db"));
    const base = {
      workspace_id: server.ctx.defaultWorkspace,
      node_id: crypto.randomUUID(),
      created_by: "tester",
      created_at: Date.now(),
    };
    const insert = (columns: Record<string, unknown>) => {
      const merged: Record<string, unknown> = { id: crypto.randomUUID(), ...base, ...columns };
      const keys = Object.keys(merged);
      return () =>
        db.prepare(`INSERT INTO share_envelope (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
          ...keys.map((key) => merged[key]),
        );
    };

    expect(insert({ kind: "link", capability: "read", token_digest: "ab".repeat(32), subject_email: "x@y.z" })).toThrow();
    expect(insert({ kind: "link", capability: "read" })).toThrow();
    expect(insert({ kind: "link", capability: "edit", token_digest: "ef".repeat(32) })).toThrow();
    expect(insert({ kind: "grant", capability: "read" })).toThrow();
    expect(insert({ kind: "grant", capability: "read", subject_email: "x@y.z", artifact: "YWFh" })).toThrow();
    expect(insert({ kind: "sealed", capability: "read", subject_email: "x@y.z", display_name: "L", artifact_salt: "c2FsdA", artifact_kdf: "{}" })).toThrow();
    expect(insert({ kind: "sealed", capability: "edit", subject_email: "x@y.z", display_name: "L", artifact: "YWFh", artifact_salt: "c2FsdA", artifact_kdf: "{}" })).toThrow();
    expect(insert({ kind: "link", capability: "read", token_digest: "01".repeat(32), access_count: -1 })).toThrow();
    expect(insert({ kind: "link", capability: "read", token_digest: "02".repeat(32), max_accesses: 0 })).toThrow();

    expect(insert({ kind: "link", capability: "read", token_digest: "ab".repeat(32), artifact: "YWFh", max_accesses: 1 })).not.toThrow();
    expect(insert({ kind: "grant", capability: "edit", subject_user_id: crypto.randomUUID() })).not.toThrow();
    expect(insert({ kind: "sealed", capability: "read", subject_email: "x@y.z", display_name: "L", artifact: "YWFh", artifact_salt: "c2FsdA", artifact_kdf: "{}" })).not.toThrow();
    db.close();
  });
});

describe("digest-only token storage", () => {
  it("stores the raw token in no envelope, audit, or retired token table", async () => {
    server = await makeTestServer();
    const minted = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId: crypto.randomUUID(), artifact: "YWFhLXNlYWxlZA" },
    });
    expect(minted.statusCode).toBe(201);
    const token = minted.json().share.token as string;

    const db = new Database(join(server.dataDir, "relay.db"));
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'share_tokens'").get()).toBeUndefined();
    const envelopeRows = db.prepare("SELECT * FROM share_envelope").all() as Array<Record<string, unknown>>;
    expect(envelopeRows).toHaveLength(1);
    expect(envelopeRows[0]!["token_digest"]).toBe(digestShareToken(token));
    for (const table of ["share_envelope", "share_audit"]) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>) {
        for (const value of Object.values(row)) expect(String(value ?? "")).not.toContain(token);
      }
    }
    db.close();
  });
});

describe("grant dual-write and boot backfill", () => {
  it("dual-writes grant mint/revoke with audit and reboots without duplicate backfill", async () => {
    server = await makeTestServer();
    const grant = server.ctx.auth.createGrant({
      workspaceId: server.ctx.defaultWorkspace,
      nodeId: crypto.randomUUID(),
      granteeEmail: "pending@example.com",
      role: "edit",
      createdBy: server.ctx.actorId,
    });
    expect(server.ctx.shareEnvelope.get(grant.id)).toMatchObject({ kind: "grant", capability: "edit", legacySource: "node_grant" });
    server.ctx.auth.revokeGrant(grant.id);
    expect(server.ctx.shareEnvelope.get(grant.id)!.revokedAt).not.toBeNull();
    expect(server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: grant.id }).map((event) => event.event)).toEqual(["revoke", "mint"]);

    const dataDir = server.dataDir;
    const auditCount = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace).length;
    await server.app.close();
    server = null;
    const rebuilt = await buildServer(makeConfig(dataDir), { logger: false });
    try {
      expect(rebuilt.ctx.shareEnvelope.list(rebuilt.ctx.defaultWorkspace)).toHaveLength(1);
      expect(rebuilt.ctx.shareEnvelope.listAudit(rebuilt.ctx.defaultWorkspace)).toHaveLength(auditCount);
      expect(rebuilt.ctx.shareEnvelope.backfillGrants(rebuilt.ctx.auth.listAllGrants())).toMatchObject({ inserted: 0, skipped: 1 });
    } finally {
      await rebuilt.app.close();
    }
  });

  it("dry-runs and reports invalid legacy grants without inserting them", () => {
    const store = new ShareEnvelopeStorage(join(mkTmp(), "relay.db"));
    const valid = {
      id: crypto.randomUUID(),
      workspaceId: "ws-1",
      nodeId: crypto.randomUUID(),
      granteeUserId: null,
      granteeEmail: "p@example.com",
      role: "read",
      createdBy: "owner-1",
      createdAt: 1500,
      revokedAt: null,
    };
    expect(store.backfillGrants([valid], { dryRun: true })).toMatchObject({ inserted: 1, skipped: 0 });
    expect(store.list("ws-1")).toEqual([]);
    expect(store.backfillGrants([valid])).toMatchObject({ inserted: 1, skipped: 0 });
    expect(store.backfillGrants([{ ...valid, id: crypto.randomUUID(), granteeEmail: null }])).toMatchObject({ inserted: 0 });
    expect(store.backfillGrants([{ ...valid, id: crypto.randomUUID(), granteeEmail: null }]).violations).toHaveLength(1);
    store.close();
  });
});

describe("audit schema migration", () => {
  it("retains old audit rows while adding purge support", () => {
    const dbPath = join(mkTmp(), "relay.db");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE share_audit (
      id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('link', 'grant', 'sealed')),
      workspace_id TEXT NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('mint', 'refresh', 'revoke', 'expire', 'access_ok', 'access_denied', 'backfill', 'cutoff_revoke')),
      actor_id TEXT,
      at INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error'))
    )`);
    db.prepare("INSERT INTO share_audit (id, share_id, kind, workspace_id, event, at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "old-event",
      "old-share",
      "link",
      "ws-1",
      "mint",
      1,
      "ok",
    );
    db.close();

    const store = new ShareEnvelopeStorage(dbPath);
    const minted = store.mintLink({ workspaceId: "ws-1", nodeId: crypto.randomUUID(), createdBy: "owner", expiresAt: null, maxAccesses: null, artifact: "YWFh" });
    expect(store.purgeArtifact(minted.row.id, "owner")).toBe(true);
    expect(store.listAudit("ws-1").some((event) => event.id === "old-event")).toBe(true);
    expect(store.listAudit("ws-1").some((event) => event.event === "purge")).toBe(true);
    store.close();
  });
});
