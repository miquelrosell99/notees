/**
 * Share envelope tests — the consolidation's additive schema + audit +
 * dual-write + backfill (slice 1):
 *
 *  - the CHECK constraints make invalid kind/subject/capability/artifact
 *    combinations UNREPRESENTABLE (raw inserts rejected);
 *  - tokens are digest-only at rest: the raw token appears in NO column of
 *    the envelope or audit tables;
 *  - every legacy write path dual-writes the envelope and records audit
 *    (mint / refresh / revoke) from the first slice;
 *  - the backfill is idempotent (a re-run inserts nothing and records no
 *    duplicate audit events), reports per-kind invariant violations without
 *    inserting them, and supports a dry-run;
 *  - read-compare: after mixed operations the old and new stores agree;
 *  - a server reboot re-runs the boot backfill without duplicating anything.
 */

import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildServer } from "../src/index.js";
import { hashPassword } from "../src/auth.js";
import { digestShareToken, ShareEnvelopeStorage } from "../src/share-envelope.js";
import { closeTestServer, makeConfig, makeTestServer, pagePayload, seedSystem, testEnvelope, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

async function createNode(title: string): Promise<string> {
  await seedSystem(server!, server!.ctx.defaultWorkspace);
  const id = crypto.randomUUID();
  const { objectId: _dropped, ...rest } = pagePayload(title);
  await server!.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: { "content-type": "application/json", ...server!.authHeaders },
    payload: {
      envelopes: [
        testEnvelope({
          workspaceId: server!.ctx.defaultWorkspace,
          opType: "object.create",
          payload: { objectId: id, ...rest },
        }),
      ],
    },
  });
  return id;
}

describe("the constrained envelope (CHECK contracts)", () => {
  it("makes invalid kind/subject/capability/artifact combinations unrepresentable", async () => {
    server = await makeTestServer();
    const db = new Database(join(server.dataDir, "relay.db"));
    const base = {
      workspace_id: server.ctx.defaultWorkspace,
      node_id: crypto.randomUUID(),
      created_by: "tester",
      created_at: Date.now(),
    };
    const insert = (cols: Record<string, unknown>) => {
      const merged = { id: crypto.randomUUID(), ...base, ...cols };
      const keys = Object.keys(merged);
      const values = keys.map((k) => (merged as Record<string, unknown>)[k]);
      return () =>
        db
          .prepare(`INSERT INTO share_envelope (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
          .run(...values);
    };
    // A link with a subject — unrepresentable.
    expect(insert({ kind: "link", capability: "read", token_digest: "ab".repeat(32), subject_email: "x@y.z" })).toThrow();
    // A link without its capability token digest — unrepresentable.
    expect(insert({ kind: "link", capability: "read" })).toThrow();
    // A link carrying KDF params (those belong to sealed) — unrepresentable.
    expect(
      insert({ kind: "link", capability: "read", token_digest: "cd".repeat(32), artifact_salt: "c2FsdA" }),
    ).toThrow();
    // An edit-capable link — unrepresentable (links are read-only).
    expect(insert({ kind: "link", capability: "edit", token_digest: "ef".repeat(32) })).toThrow();
    // A grant with no subject — unrepresentable.
    expect(insert({ kind: "grant", capability: "read" })).toThrow();
    // A grant with an artifact — unrepresentable.
    expect(
      insert({ kind: "grant", capability: "read", subject_email: "x@y.z", artifact: "YWFh" }),
    ).toThrow();
    // A grant with a token — unrepresentable.
    expect(
      insert({ kind: "grant", capability: "read", subject_email: "x@y.z", token_digest: "ab".repeat(32) }),
    ).toThrow();
    // A sealed share without its artifact — unrepresentable.
    expect(
      insert({ kind: "sealed", capability: "read", subject_email: "x@y.z", display_name: "L", artifact_salt: "c2FsdA", artifact_kdf: "{}" }),
    ).toThrow();
    // A sealed share without a subject email — unrepresentable.
    expect(
      insert({ kind: "sealed", capability: "read", display_name: "L", artifact: "YWFh", artifact_salt: "c2FsdA", artifact_kdf: "{}" }),
    ).toThrow();
    // A sealed share with edit capability — unrepresentable.
    expect(
      insert({ kind: "sealed", capability: "edit", subject_email: "x@y.z", display_name: "L", artifact: "YWFh", artifact_salt: "c2FsdA", artifact_kdf: "{}" }),
    ).toThrow();
    // The three valid shapes pass.
    expect(insert({ kind: "link", capability: "read", token_digest: "ab".repeat(32) })).not.toThrow();
    expect(insert({ kind: "grant", capability: "edit", subject_user_id: crypto.randomUUID() })).not.toThrow();
    expect(
      insert({ kind: "sealed", capability: "read", subject_email: "x@y.z", display_name: "L", artifact: "YWFh", artifact_salt: "c2FsdA", artifact_kdf: "{}" }),
    ).not.toThrow();
    db.close();
  });
});

describe("digest-only token storage", () => {
  it("the raw token appears in NO envelope or audit column — only its sha256 digest", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Digest me");
    const minted = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId },
    });
    const token = minted.json().share.token as string;

    const db = new Database(join(server.dataDir, "relay.db"));
    const envelopeRows = db.prepare("SELECT * FROM share_envelope").all() as Array<Record<string, unknown>>;
    expect(envelopeRows).toHaveLength(1);
    expect(envelopeRows[0]!["token_digest"]).toBe(digestShareToken(token));
    for (const row of envelopeRows) {
      for (const value of Object.values(row)) {
        expect(String(value ?? "")).not.toContain(token);
      }
    }
    const auditRows = db.prepare("SELECT * FROM share_audit").all() as Array<Record<string, unknown>>;
    expect(auditRows.length).toBeGreaterThan(0);
    for (const row of auditRows) {
      for (const value of Object.values(row)) {
        expect(String(value ?? "")).not.toContain(token);
      }
    }
    db.close();
  });
});

describe("dual-write + audit from the first slice", () => {
  it("share mint/artifact/revoke through the LEGACY routes lands in the envelope with mint/refresh/revoke audit", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Dual");
    const minted = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId },
    });
    const token = minted.json().share.token as string;

    const row = server.ctx.shareEnvelope.findByToken(token);
    expect(row).not.toBeNull();
    expect(row).toMatchObject({ kind: "link", nodeId, capability: "read", legacySource: "share_tokens" });
    expect(row!.artifact).toBeNull();

    await server.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(token)}/artifact`,
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { ciphertext: "YWFhLWl2LXRhZy1jdA" },
    });
    const withArtifact = server.ctx.shareEnvelope.findByToken(token);
    expect(withArtifact!.artifact).toBe("YWFhLWl2LXRhZy1jdA");
    expect(withArtifact!.sealedAt).not.toBeNull();

    await server.app.inject({
      method: "DELETE",
      url: `/api/shares/${encodeURIComponent(token)}`,
      headers: server.authHeaders,
    });
    expect(server.ctx.shareEnvelope.findByToken(token)!.revokedAt).not.toBeNull();

    const events = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: row!.id });
    expect(events.map((e) => e.event)).toEqual(["revoke", "refresh", "mint"]);
    expect(events.every((e) => e.outcome === "ok")).toBe(true);
  });

  it("grant and confidential mint/revoke through the LEGACY routes land in the envelope with audit", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Dual grants");
    const user = server.ctx.auth.createUser({ email: "g@example.com", passwordHash: await hashPassword("pw-123456") });

    const grant = await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId, granteeUserId: user.id, role: "edit" },
    });
    const grantId = grant.json().grant.id as string;
    const grantRow = server.ctx.shareEnvelope.get(grantId);
    expect(grantRow).toMatchObject({
      kind: "grant",
      capability: "edit",
      subjectUserId: user.id,
      legacySource: "node_grant",
    });

    const sealed = await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: {
        nodeId,
        recipientEmail: "r@example.com",
        displayName: "Label",
        artifact: "YWFh",
        salt: "c2FsdA",
        kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      },
    });
    const sealedId = sealed.json().share.id as string;
    const sealedRow = server.ctx.shareEnvelope.get(sealedId);
    expect(sealedRow).toMatchObject({
      kind: "sealed",
      capability: "read",
      subjectEmail: "r@example.com",
      displayName: "Label",
      artifact: "YWFh",
      legacySource: "confidential_share",
    });

    await server.app.inject({ method: "DELETE", url: `/api/grants/${grantId}`, headers: server.authHeaders });
    await server.app.inject({ method: "DELETE", url: `/api/confidential-shares/${sealedId}`, headers: server.authHeaders });
    expect(server.ctx.shareEnvelope.get(grantId)!.revokedAt).not.toBeNull();
    expect(server.ctx.shareEnvelope.get(sealedId)!.revokedAt).not.toBeNull();

    const grantEvents = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: grantId });
    expect(grantEvents.map((e) => e.event)).toEqual(["revoke", "mint"]);
    const sealedEvents = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { shareId: sealedId });
    expect(sealedEvents.map((e) => e.event)).toEqual(["revoke", "mint"]);
  });
});

describe("backfill", () => {
  const LEGACY = {
    links: [
      {
        token: "t".repeat(32),
        workspaceId: "ws-1",
        nodeId: crypto.randomUUID(),
        createdBy: null,
        createdAt: 1000,
        expiresAt: null,
        revokedAt: null,
        artifact: null,
      },
      {
        token: "u".repeat(32),
        workspaceId: "ws-1",
        nodeId: crypto.randomUUID(),
        createdBy: "owner-1",
        createdAt: 2000,
        expiresAt: 9999,
        revokedAt: 3000,
        artifact: "YWFh",
      },
    ],
    grants: [
      {
        id: crypto.randomUUID(),
        workspaceId: "ws-1",
        nodeId: crypto.randomUUID(),
        granteeUserId: null,
        granteeEmail: "p@example.com",
        role: "read",
        createdBy: "owner-1",
        createdAt: 1500,
        revokedAt: null,
      },
    ],
    sealed: [
      {
        id: crypto.randomUUID(),
        workspaceId: "ws-1",
        nodeId: crypto.randomUUID(),
        recipientEmail: "r@example.com",
        displayName: "Label",
        artifact: "YWFh",
        salt: "c2FsdA",
        kdf: "{}",
        createdBy: "owner-1",
        createdAt: 2500,
        revokedAt: null,
      },
    ],
  };

  it("dry-run reports counts without writing; the real run inserts with backfill audit; a re-run is a no-op", async () => {
    const store = new ShareEnvelopeStorage(join(mkTmp(), "relay.db"));

    const dry = store.backfill(LEGACY, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, inserted: { link: 2, grant: 1, sealed: 1 }, violations: [] });
    expect(store.list("ws-1")).toHaveLength(0);
    expect(store.listAudit("ws-1")).toHaveLength(0);

    const real = store.backfill(LEGACY);
    expect(real.inserted).toEqual({ link: 2, grant: 1, sealed: 1 });
    expect(store.list("ws-1")).toHaveLength(4);
    const auditAfterFirst = store.listAudit("ws-1", { limit: 100 });
    expect(auditAfterFirst.filter((e) => e.event === "backfill")).toHaveLength(4);

    // Idempotent: nothing inserts, no duplicate audit events.
    const rerun = store.backfill(LEGACY);
    expect(rerun.inserted).toEqual({ link: 0, grant: 0, sealed: 0 });
    expect(rerun.skipped).toEqual({ link: 2, grant: 1, sealed: 1 });
    expect(store.list("ws-1")).toHaveLength(4);
    expect(store.listAudit("ws-1", { limit: 100 })).toHaveLength(auditAfterFirst.length);

    // Field fidelity: revoked state, expiry, artifact survive the carry.
    const revokedLink = store.findByToken("u".repeat(32));
    expect(revokedLink).toMatchObject({ revokedAt: 3000, expiresAt: 9999, artifact: "YWFh" });
    // A legacy artifact's attach time is unknowable — sealed_at stays NULL.
    expect(revokedLink!.sealedAt).toBeNull();
    const grantRow = store.get(LEGACY.grants[0]!.id);
    expect(grantRow).toMatchObject({ kind: "grant", subjectEmail: "p@example.com", capability: "read" });
    store.close();
  });

  it("reports per-kind invariant violations without inserting them", async () => {
    const store = new ShareEnvelopeStorage(join(mkTmp(), "relay.db"));
    const report = store.backfill({
      links: [],
      grants: [
        {
          id: crypto.randomUUID(),
          workspaceId: "ws-1",
          nodeId: crypto.randomUUID(),
          granteeUserId: null,
          granteeEmail: null,
          role: "read",
          createdBy: "o",
          createdAt: 1,
          revokedAt: null,
        },
      ],
      sealed: [],
    });
    expect(report.violations).toHaveLength(1);
    expect(report.inserted.grant).toBe(0);
    expect(store.list("ws-1")).toHaveLength(0);
    store.close();
  });
});

describe("read-compare old vs new", () => {
  it("after mixed operations through the legacy routes the stores agree", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Compare");
    // Mint two shares, revoke one, attach an artifact, mint + revoke a grant,
    // mint a confidential share — then the compare must come back empty.
    const a = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId },
    });
    const b = await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId, expiresAt: Date.now() + 60_000 },
    });
    await server.app.inject({
      method: "DELETE",
      url: `/api/shares/${encodeURIComponent(b.json().share.token as string)}`,
      headers: server.authHeaders,
    });
    await server.app.inject({
      method: "PUT",
      url: `/api/shares/${encodeURIComponent(a.json().share.token as string)}/artifact`,
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { ciphertext: "YWFh" },
    });
    const grant = await server.app.inject({
      method: "POST",
      url: "/api/grants",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId, granteeEmail: "pending@example.com" },
    });
    await server.app.inject({
      method: "DELETE",
      url: `/api/grants/${grant.json().grant.id}`,
      headers: server.authHeaders,
    });
    await server.app.inject({
      method: "POST",
      url: "/api/confidential-shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: {
        nodeId,
        recipientEmail: "r@example.com",
        displayName: "Label",
        artifact: "YWFh",
        salt: "c2FsdA",
        kdf: { algorithm: "scrypt", N: 16384, r: 8, p: 1 },
      },
    });

    const mismatches = server.ctx.shareEnvelope.compareWithLegacy({
      links: server.ctx.shares.listAll(),
      grants: server.ctx.auth.listAllGrants(),
      sealed: server.ctx.auth.listAllConfidentialShares(),
    });
    expect(mismatches).toEqual([]);
  });
});

describe("boot backfill", () => {
  it("a reboot over the same data dir re-runs the backfill without duplicating rows or audit", async () => {
    server = await makeTestServer();
    const nodeId = await createNode("Reboot");
    await server.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { nodeId },
    });
    const auditCount = server.ctx.shareEnvelope.listAudit(server.ctx.defaultWorkspace, { limit: 500 }).length;
    const envelopeCount = server.ctx.shareEnvelope.list(server.ctx.defaultWorkspace).length;
    const dataDir = server.dataDir;
    await server.app.close();
    server = null;

    const rebuilt = await buildServer(makeConfig(dataDir), { logger: false });
    try {
      expect(rebuilt.ctx.shareEnvelope.list(rebuilt.ctx.defaultWorkspace)).toHaveLength(envelopeCount);
      expect(
        rebuilt.ctx.shareEnvelope.listAudit(rebuilt.ctx.defaultWorkspace, { limit: 500 }),
      ).toHaveLength(auditCount);
      const mismatches = rebuilt.ctx.shareEnvelope.compareWithLegacy({
        links: rebuilt.ctx.shares.listAll(),
        grants: rebuilt.ctx.auth.listAllGrants(),
        sealed: rebuilt.ctx.auth.listAllConfidentialShares(),
      });
      expect(mismatches).toEqual([]);
    } finally {
      await rebuilt.app.close();
    }
  });
});

function mkTmp(): string {
  return mkdtempSync(join(tmpdir(), "notees-envelope-test-"));
}
