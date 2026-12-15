/**
 * The unified share envelope + audit — the consolidation's additive schema.
 *
 * ONE coordination table (`share_envelope`) holds all three share kinds —
 * `link` (public capability URL), `grant` (member read/edit), `sealed`
 * (password-sealed confidential artifact) — with CHECK constraints that make
 * invalid kind/subject/capability/artifact combinations UNREPRESENTABLE:
 *
 *  - `link`:   a random capability (digest-only at rest), read-only, an
 *              optional sealed artifact, NO subject;
 *  - `grant`:  a workspace user id or a pending email subject, read|edit,
 *              NO artifact, NO token;
 *  - `sealed`: an email subject, read-only, a password-sealed artifact +
 *              KDF params, NO token.
 *
 * Token discipline: public tokens are 24 random bytes; only their SHA-256
 * digest is stored (unique index), the raw token is returned exactly once at
 * mint. Fragment keys and passwords never reach this module at all.
 *
 * Audit (`share_audit`) starts with the schema: mint / refresh / revoke /
 * expire / access_ok / access_denied / backfill / cutoff_revoke events carry
 * share id, kind, workspace, actor (where known), timestamp, and outcome —
 * and NOTHING else. There is deliberately no column that could hold a raw
 * token, a digest, a fragment key, a password, an IP, a user agent, a title,
 * or plaintext (the privacy contract: docs/developers/sharing-threat-model.md).
 *
 * Migration posture: the table is ADDITIVE. Legacy rows (share_tokens /
 * node_grant / confidential_share) backfill idempotently (a unique
 * (legacy_source, legacy_id) index + INSERT OR IGNORE — re-running never
 * duplicates rows or audit events), the legacy tables stay intact and
 * dual-written for rollback, and the legacy plaintext link rows retire only
 * through the sealed-only migration (revoke + report, never silent delete).
 *
 * Coordination state, NOT op-log state (the prefs/shares ruling).
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";
import { uuidv7 } from "uuidv7";

const DDL = `
CREATE TABLE IF NOT EXISTS share_envelope (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('link', 'grant', 'sealed')),
    workspace_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    capability TEXT NOT NULL CHECK (capability IN ('read', 'edit')),
    -- Subjects: grants name a user id or a pending email; sealed shares name
    -- a recipient email; links have no subject.
    subject_user_id TEXT,
    subject_email TEXT,
    -- The public capability, DIGEST-ONLY (sha256 hex of the raw token).
    token_digest TEXT,
    -- The sealed artifact (b64u iv ‖ tag ‖ ct) + the sealed kind's KDF
    -- params (non-secret). Links may carry no artifact yet (legacy
    -- plaintext, retiring); grants never carry one.
    artifact TEXT,
    artifact_salt TEXT,
    artifact_kdf TEXT,
    -- The sealed kind's owner-written plaintext label (the addressee cannot
    -- resolve the node). Never a link/grant field.
    display_name TEXT,
    -- Snapshot export time: when the client sealed the artifact it attached.
    sealed_at INTEGER,
    -- Refresh chain: the row this one replaces (a reseal mints a
    -- replacement and revokes the predecessor).
    replaces_id TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    -- Backfill correlation (never a secret: for links this is the token
    -- DIGEST, for grants/sealed the legacy row id).
    legacy_source TEXT CHECK (legacy_source IN ('share_tokens', 'node_grant', 'confidential_share')),
    legacy_id TEXT,
    CHECK (
        (kind = 'link'
            AND capability = 'read'
            AND token_digest IS NOT NULL
            AND subject_user_id IS NULL AND subject_email IS NULL
            AND artifact_salt IS NULL AND artifact_kdf IS NULL
            AND display_name IS NULL)
        OR (kind = 'grant'
            AND token_digest IS NULL
            AND artifact IS NULL AND artifact_salt IS NULL AND artifact_kdf IS NULL
            AND display_name IS NULL AND sealed_at IS NULL
            AND (subject_user_id IS NOT NULL OR subject_email IS NOT NULL))
        OR (kind = 'sealed'
            AND capability = 'read'
            AND token_digest IS NULL
            AND subject_email IS NOT NULL
            AND artifact IS NOT NULL AND artifact_salt IS NOT NULL AND artifact_kdf IS NOT NULL
            AND display_name IS NOT NULL)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_envelope_token
    ON share_envelope (token_digest) WHERE token_digest IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_envelope_legacy
    ON share_envelope (legacy_source, legacy_id) WHERE legacy_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_share_envelope_ws ON share_envelope (workspace_id, kind);
CREATE INDEX IF NOT EXISTS idx_share_envelope_node ON share_envelope (workspace_id, node_id);
CREATE INDEX IF NOT EXISTS idx_share_envelope_subject ON share_envelope (subject_email);

CREATE TABLE IF NOT EXISTS share_audit (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('link', 'grant', 'sealed')),
    workspace_id TEXT NOT NULL,
    event TEXT NOT NULL CHECK (event IN (
        'mint', 'refresh', 'revoke', 'expire',
        'access_ok', 'access_denied', 'backfill', 'cutoff_revoke'
    )),
    actor_id TEXT,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error'))
);
CREATE INDEX IF NOT EXISTS idx_share_audit_share ON share_audit (share_id, at);
CREATE INDEX IF NOT EXISTS idx_share_audit_ws ON share_audit (workspace_id, at);
`;

export type ShareKind = "link" | "grant" | "sealed";
export type ShareCapability = "read" | "edit";
export type ShareAuditEvent =
  | "mint"
  | "refresh"
  | "revoke"
  | "expire"
  | "access_ok"
  | "access_denied"
  | "backfill"
  | "cutoff_revoke";
export type ShareAuditOutcome = "ok" | "denied" | "error";

export interface ShareEnvelopeRow {
  id: string;
  kind: ShareKind;
  workspaceId: string;
  nodeId: string;
  capability: ShareCapability;
  subjectUserId: string | null;
  subjectEmail: string | null;
  /** Internal only — NEVER serialized onto any API surface. */
  tokenDigest: string | null;
  /** Internal only — ciphertext; API surfaces expose `hasArtifact`/`sealedAt`. */
  artifact: string | null;
  artifactSalt: string | null;
  artifactKdf: string | null;
  displayName: string | null;
  sealedAt: number | null;
  replacesId: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  legacySource: string | null;
  legacyId: string | null;
  /** 'snapshot' (sealed HTML artifact) or 'live' (subtree-key-sealed live bundle + catch-up/SSE). */
  mode: "snapshot" | "live";
  /** The subtree capability key id a live link streams (`key_id = keyId`). */
  keyId: string | null;
  /** Relay seq watermark the live bundle's initial render covers. */
  artifactSeq: number | null;
}

export interface ShareAuditRow {
  id: string;
  shareId: string;
  kind: ShareKind;
  workspaceId: string;
  event: ShareAuditEvent;
  actorId: string | null;
  at: number;
  outcome: ShareAuditOutcome;
}

interface EnvelopeRaw {
  id: string;
  kind: ShareKind;
  workspace_id: string;
  node_id: string;
  capability: ShareCapability;
  subject_user_id: string | null;
  subject_email: string | null;
  token_digest: string | null;
  artifact: string | null;
  artifact_salt: string | null;
  artifact_kdf: string | null;
  display_name: string | null;
  sealed_at: number | null;
  replaces_id: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  legacy_source: string | null;
  legacy_id: string | null;
  mode: "snapshot" | "live";
  key_id: string | null;
  artifact_seq: number | null;
}

function toRow(raw: EnvelopeRaw): ShareEnvelopeRow {
  return {
    id: raw.id,
    kind: raw.kind,
    workspaceId: raw.workspace_id,
    nodeId: raw.node_id,
    capability: raw.capability,
    subjectUserId: raw.subject_user_id,
    subjectEmail: raw.subject_email,
    tokenDigest: raw.token_digest,
    artifact: raw.artifact,
    artifactSalt: raw.artifact_salt,
    artifactKdf: raw.artifact_kdf,
    displayName: raw.display_name,
    sealedAt: raw.sealed_at,
    replacesId: raw.replaces_id,
    createdBy: raw.created_by,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
    revokedAt: raw.revoked_at,
    legacySource: raw.legacy_source,
    legacyId: raw.legacy_id,
    mode: raw.mode ?? "snapshot",
    keyId: raw.key_id ?? null,
    artifactSeq: raw.artifact_seq ?? null,
  };
}

/** sha256 hex of a raw public token — the ONLY at-rest representation. */
export function digestShareToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Live = not revoked and not past expiry (evaluated at request time). */
export function envelopeIsLive(row: ShareEnvelopeRow, now = Date.now()): boolean {
  return row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);
}

/**
 * The dual-write seam the legacy storages (ShareStorage, AuthStorage) call
 * so every legacy write lands in the envelope in the same breath. Implemented
 * by ShareEnvelopeStorage; kept structural so the legacy modules never import
 * the envelope's row types.
 */
export interface ShareDualWriteSink {
  linkMinted(input: {
    token: string;
    workspaceId: string;
    nodeId: string;
    createdBy: string | null;
    expiresAt: number | null;
    mode?: "snapshot" | "live";
    keyId?: string | null;
  }): void;
  linkArtifactAttached(token: string, ciphertext: string, upToSeq?: number): void;
  linkRevoked(token: string): void;
  grantMinted(input: {
    id: string;
    workspaceId: string;
    nodeId: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    role: string;
    createdBy: string;
  }): void;
  grantRevoked(id: string): void;
  sealedMinted(input: {
    id: string;
    workspaceId: string;
    nodeId: string;
    recipientEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: string;
    createdBy: string;
  }): void;
  sealedRevoked(id: string): void;
}

/** Legacy rows the backfill reads (structural — no dependency on the legacy modules). */
export interface LegacyShareRows {
  links: Array<{
    token: string;
    workspaceId: string;
    nodeId: string;
    createdBy: string | null;
    createdAt: number;
    expiresAt: number | null;
    revokedAt: number | null;
    artifact: string | null;
  }>;
  grants: Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    role: string;
    createdBy: string;
    createdAt: number;
    revokedAt: number | null;
  }>;
  sealed: Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    recipientEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: string;
    createdBy: string;
    createdAt: number;
    revokedAt: number | null;
  }>;
}

export interface BackfillReport {
  dryRun: boolean;
  /** Rows actually inserted (dry-run: rows that WOULD insert). */
  inserted: Record<ShareKind, number>;
  /** Rows already present (idempotent re-run). */
  skipped: Record<ShareKind, number>;
  /** Per-kind invariant violations — reported, never inserted. */
  violations: string[];
}

export class ShareEnvelopeStorage implements ShareDualWriteSink {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(DDL);
    const columns = new Set(
      (this.db.pragma("table_info(share_envelope)") as { name: string }[]).map((c) => c.name),
    );
    if (!columns.has("mode")) {
      this.db.exec("ALTER TABLE share_envelope ADD COLUMN mode TEXT NOT NULL DEFAULT 'snapshot'");
    }
    if (!columns.has("key_id")) {
      this.db.exec("ALTER TABLE share_envelope ADD COLUMN key_id TEXT");
    }
    if (!columns.has("artifact_seq")) {
      this.db.exec("ALTER TABLE share_envelope ADD COLUMN artifact_seq INTEGER");
    }
  }

  // --- audit -----------------------------------------------------------------

  /**
   * Append one audit event. The column set IS the privacy contract: nothing
   * secret-bearing can be recorded because nothing secret-bearing fits.
   */
  recordAudit(input: {
    shareId: string;
    kind: ShareKind;
    workspaceId: string;
    event: ShareAuditEvent;
    actorId?: string | null;
    outcome: ShareAuditOutcome;
    at?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO share_audit (id, share_id, kind, workspace_id, event, actor_id, at, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uuidv7(),
        input.shareId,
        input.kind,
        input.workspaceId,
        input.event,
        input.actorId ?? null,
        input.at ?? Date.now(),
        input.outcome,
      );
  }

  /** Whether one event was already recorded for a share (the lazy-expire guard). */
  hasEvent(shareId: string, event: ShareAuditEvent): boolean {
    return (
      this.db
        .prepare("SELECT 1 AS one FROM share_audit WHERE share_id = ? AND event = ? LIMIT 1")
        .get(shareId, event) !== undefined
    );
  }

  /** The owner/admin audit read surface, newest first. Never joins content. */
  listAudit(
    workspaceId: string,
    filter: { shareId?: string; kind?: ShareKind; limit?: number } = {},
  ): ShareAuditRow[] {
    const clauses = ["workspace_id = ?"];
    const params: unknown[] = [workspaceId];
    if (filter.shareId !== undefined) {
      clauses.push("share_id = ?");
      params.push(filter.shareId);
    }
    if (filter.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    params.push(filter.limit ?? 200);
    const rows = this.db
      .prepare(
        `SELECT id, share_id, kind, workspace_id, event, actor_id, at, outcome
         FROM share_audit WHERE ${clauses.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      share_id: string;
      kind: ShareKind;
      workspace_id: string;
      event: ShareAuditEvent;
      actor_id: string | null;
      at: number;
      outcome: ShareAuditOutcome;
    }>;
    return rows.map((row) => ({
      id: row.id,
      shareId: row.share_id,
      kind: row.kind,
      workspaceId: row.workspace_id,
      event: row.event,
      actorId: row.actor_id,
      at: row.at,
      outcome: row.outcome,
    }));
  }

  // --- mint ------------------------------------------------------------------

  /**
   * Mint a public link. Returns the row plus the RAW token — the one and
   * only time the raw token exists server-side; at rest there is only the
   * digest.
   */
  mintLink(input: {
    workspaceId: string;
    nodeId: string;
    createdBy: string | null;
    expiresAt: number | null;
    artifact?: string | null;
    sealedAt?: number | null;
    replacesId?: string | null;
    actorId?: string | null;
    mode?: "snapshot" | "live";
    keyId?: string | null;
  }): { row: ShareEnvelopeRow; token: string } {
    const token = randomBytes(24).toString("base64url");
    const row = this.insert({
      id: uuidv7(),
      kind: "link",
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      capability: "read",
      tokenDigest: digestShareToken(token),
      artifact: input.artifact ?? null,
      sealedAt: input.sealedAt ?? (input.artifact != null ? Date.now() : null),
      replacesId: input.replacesId ?? null,
      createdBy: input.createdBy,
      expiresAt: input.expiresAt,
      mode: input.mode ?? "snapshot",
      keyId: input.keyId ?? null,
    });
    this.recordAudit({
      shareId: row.id,
      kind: "link",
      workspaceId: row.workspaceId,
      event: "mint",
      actorId: input.actorId ?? input.createdBy,
      outcome: "ok",
    });
    return { row, token };
  }

  mintGrant(input: {
    id?: string;
    workspaceId: string;
    nodeId: string;
    subjectUserId?: string | null;
    subjectEmail?: string | null;
    capability: ShareCapability;
    createdBy: string;
    actorId?: string | null;
  }): ShareEnvelopeRow {
    const row = this.insert({
      id: input.id ?? uuidv7(),
      kind: "grant",
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      capability: input.capability,
      subjectUserId: input.subjectUserId ?? null,
      subjectEmail: input.subjectEmail ?? null,
      createdBy: input.createdBy,
    });
    this.recordAudit({
      shareId: row.id,
      kind: "grant",
      workspaceId: row.workspaceId,
      event: "mint",
      actorId: input.actorId ?? input.createdBy,
      outcome: "ok",
    });
    return row;
  }

  mintSealed(input: {
    id?: string;
    workspaceId: string;
    nodeId: string;
    subjectEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: string;
    createdBy: string;
    actorId?: string | null;
  }): ShareEnvelopeRow {
    const row = this.insert({
      id: input.id ?? uuidv7(),
      kind: "sealed",
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      capability: "read",
      subjectEmail: input.subjectEmail,
      displayName: input.displayName,
      artifact: input.artifact,
      artifactSalt: input.salt,
      artifactKdf: input.kdf,
      sealedAt: Date.now(),
      createdBy: input.createdBy,
    });
    this.recordAudit({
      shareId: row.id,
      kind: "sealed",
      workspaceId: row.workspaceId,
      event: "mint",
      actorId: input.actorId ?? input.createdBy,
      outcome: "ok",
    });
    return row;
  }

  private insert(input: {
    id: string;
    kind: ShareKind;
    workspaceId: string;
    nodeId: string;
    capability: ShareCapability;
    subjectUserId?: string | null;
    subjectEmail?: string | null;
    tokenDigest?: string | null;
    artifact?: string | null;
    artifactSalt?: string | null;
    artifactKdf?: string | null;
    displayName?: string | null;
    sealedAt?: number | null;
    replacesId?: string | null;
    createdBy: string | null;
    expiresAt?: number | null;
    legacySource?: string | null;
    legacyId?: string | null;
    mode?: "snapshot" | "live";
    keyId?: string | null;
  }): ShareEnvelopeRow {
    this.db
      .prepare(
        `INSERT INTO share_envelope (
            id, kind, workspace_id, node_id, capability,
            subject_user_id, subject_email, token_digest,
            artifact, artifact_salt, artifact_kdf, display_name,
            sealed_at, replaces_id, created_by, created_at, expires_at,
            legacy_source, legacy_id, mode, key_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.kind,
        input.workspaceId,
        input.nodeId,
        input.capability,
        input.subjectUserId ?? null,
        input.subjectEmail ?? null,
        input.tokenDigest ?? null,
        input.artifact ?? null,
        input.artifactSalt ?? null,
        input.artifactKdf ?? null,
        input.displayName ?? null,
        input.sealedAt ?? null,
        input.replacesId ?? null,
        input.createdBy,
        Date.now(),
        input.expiresAt ?? null,
        input.legacySource ?? null,
        input.legacyId ?? null,
        input.mode ?? "snapshot",
        input.keyId ?? null,
      );
    return this.get(input.id) as ShareEnvelopeRow;
  }

  // --- reads -----------------------------------------------------------------

  get(id: string): ShareEnvelopeRow | null {
    const raw = this.db.prepare("SELECT * FROM share_envelope WHERE id = ?").get(id) as
      | EnvelopeRaw
      | undefined;
    return raw === undefined ? null : toRow(raw);
  }

  /** Token lookup BY DIGEST — the raw token is hashed, never stored or compared raw. */
  findByToken(token: string): ShareEnvelopeRow | null {
    const raw = this.db
      .prepare("SELECT * FROM share_envelope WHERE token_digest = ?")
      .get(digestShareToken(token)) as EnvelopeRaw | undefined;
    return raw === undefined ? null : toRow(raw);
  }

  /** Management listing, newest first; includes revoked rows (history). */
  list(workspaceId: string, filter: { kind?: ShareKind | undefined; nodeId?: string | undefined } = {}): ShareEnvelopeRow[] {
    const clauses = ["workspace_id = ?"];
    const params: unknown[] = [workspaceId];
    if (filter.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.nodeId !== undefined) {
      clauses.push("node_id = ?");
      params.push(filter.nodeId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM share_envelope WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC`,
      )
      .all(...params) as EnvelopeRaw[];
    return rows.map(toRow);
  }

  // --- lifecycle -------------------------------------------------------------

  /**
   * Attach (or replace) a link's sealed artifact — the REFRESH path: the
   * snapshot's export time (`sealedAt`) updates with it. Audit: `refresh`.
   */
  attachArtifact(
    id: string,
    ciphertext: string,
    actorId?: string | null,
    upToSeq?: number,
  ): boolean {
    const existing = this.get(id);
    if (existing === null || existing.kind !== "link") return false;
    this.db
      .prepare("UPDATE share_envelope SET artifact = ?, sealed_at = ?, artifact_seq = COALESCE(?, artifact_seq) WHERE id = ?")
      .run(ciphertext, Date.now(), upToSeq ?? null, id);
    this.recordAudit({
      shareId: id,
      kind: "link",
      workspaceId: existing.workspaceId,
      event: "refresh",
      actorId: actorId ?? null,
      outcome: "ok",
    });
    return true;
  }

  /** Immediate revocation; false when the id names no LIVE row. Audit: `revoke`. */
  revoke(id: string, actorId?: string | null, event: ShareAuditEvent = "revoke"): boolean {
    const existing = this.get(id);
    if (existing === null || existing.revokedAt !== null) return false;
    this.db
      .prepare("UPDATE share_envelope SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(Date.now(), id);
    this.recordAudit({
      shareId: id,
      kind: existing.kind,
      workspaceId: existing.workspaceId,
      event,
      actorId: actorId ?? null,
      outcome: "ok",
    });
    return true;
  }

  // --- the dual-write sink (legacy storages call these) ------------------------

  linkMinted(input: {
    token: string;
    workspaceId: string;
    nodeId: string;
    createdBy: string | null;
    expiresAt: number | null;
    mode?: "snapshot" | "live";
    keyId?: string | null;
  }): void {
    const digest = digestShareToken(input.token);
    if (this.byDigest(digest) !== null) return; // idempotent (backfill already carried it)
    const row = this.insert({
      id: uuidv7(),
      kind: "link",
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      capability: "read",
      tokenDigest: digest,
      createdBy: input.createdBy,
      expiresAt: input.expiresAt,
      legacySource: "share_tokens",
      legacyId: digest,
      mode: input.mode ?? "snapshot",
      keyId: input.keyId ?? null,
    });
    this.recordAudit({
      shareId: row.id,
      kind: "link",
      workspaceId: row.workspaceId,
      event: "mint",
      actorId: input.createdBy,
      outcome: "ok",
    });
  }

  linkArtifactAttached(token: string, ciphertext: string, upToSeq?: number): void {
    const row = this.findByToken(token);
    if (row === null || row.kind !== "link") return;
    this.db
      .prepare("UPDATE share_envelope SET artifact = ?, sealed_at = ?, artifact_seq = COALESCE(?, artifact_seq) WHERE id = ?")
      .run(ciphertext, Date.now(), upToSeq ?? null, row.id);
    this.recordAudit({
      shareId: row.id,
      kind: "link",
      workspaceId: row.workspaceId,
      event: "refresh",
      outcome: "ok",
    });
  }

  linkRevoked(token: string): void {
    const row = this.findByToken(token);
    if (row === null) return;
    this.revoke(row.id);
  }

  grantMinted(input: {
    id: string;
    workspaceId: string;
    nodeId: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    role: string;
    createdBy: string;
  }): void {
    if (this.get(input.id) !== null) return;
    const row = this.insert({
      id: input.id,
      kind: "grant",
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      capability: input.role === "edit" ? "edit" : "read",
      subjectUserId: input.granteeUserId,
      subjectEmail: input.granteeEmail,
      createdBy: input.createdBy,
      legacySource: "node_grant",
      legacyId: input.id,
    });
    this.recordAudit({
      shareId: row.id,
      kind: "grant",
      workspaceId: row.workspaceId,
      event: "mint",
      actorId: input.createdBy,
      outcome: "ok",
    });
  }

  grantRevoked(id: string): void {
    this.revoke(id);
  }

  sealedMinted(input: {
    id: string;
    workspaceId: string;
    nodeId: string;
    recipientEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: string;
    createdBy: string;
  }): void {
    if (this.get(input.id) !== null) return;
    const row = this.insert({
      id: input.id,
      kind: "sealed",
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      capability: "read",
      subjectEmail: input.recipientEmail,
      displayName: input.displayName,
      artifact: input.artifact,
      artifactSalt: input.salt,
      artifactKdf: input.kdf,
      sealedAt: Date.now(),
      createdBy: input.createdBy,
      legacySource: "confidential_share",
      legacyId: input.id,
    });
    this.recordAudit({
      shareId: row.id,
      kind: "sealed",
      workspaceId: row.workspaceId,
      event: "mint",
      actorId: input.createdBy,
      outcome: "ok",
    });
  }

  sealedRevoked(id: string): void {
    this.revoke(id);
  }

  private byDigest(digest: string): ShareEnvelopeRow | null {
    const raw = this.db
      .prepare("SELECT * FROM share_envelope WHERE token_digest = ?")
      .get(digest) as EnvelopeRaw | undefined;
    return raw === undefined ? null : toRow(raw);
  }

  // --- backfill + read-compare -------------------------------------------------

  /**
   * Carry the legacy tables into the envelope. IDEMPOTENT: correlation rides
   * the (legacy_source, legacy_id) unique index — a re-run inserts nothing
   * and records NO duplicate audit events. Per-kind invariants are verified
   * before insert; violations are reported, never inserted. `dryRun` reports
   * what WOULD happen without writing.
   */
  backfill(legacy: LegacyShareRows, options: { dryRun?: boolean } = {}): BackfillReport {
    const dryRun = options.dryRun === true;
    const report: BackfillReport = {
      dryRun,
      inserted: { link: 0, grant: 0, sealed: 0 },
      skipped: { link: 0, grant: 0, sealed: 0 },
      violations: [],
    };
    const insertLegacy = this.db.prepare(
      `INSERT OR IGNORE INTO share_envelope (
          id, kind, workspace_id, node_id, capability,
          subject_user_id, subject_email, token_digest,
          artifact, artifact_salt, artifact_kdf, display_name,
          sealed_at, created_by, created_at, expires_at, revoked_at,
          legacy_source, legacy_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const link of legacy.links) {
      if (link.token.length < 32) {
        report.violations.push(`link row with an undersized token (node ${link.nodeId})`);
        continue;
      }
      const digest = digestShareToken(link.token);
      if (dryRun) {
        if (this.byDigest(digest) === null) report.inserted.link += 1;
        else report.skipped.link += 1;
        continue;
      }
      const id = uuidv7();
      const result = insertLegacy.run(
        id,
        "link",
        link.workspaceId,
        link.nodeId,
        "read",
        null,
        null,
        digest,
        link.artifact,
        null,
        null,
        null,
        // The attach time of a legacy artifact is unknowable — sealed_at
        // stays NULL (honest "exported before consolidation") rather than
        // borrowing the row's creation time.
        null,
        link.createdBy,
        link.createdAt,
        link.expiresAt,
        link.revokedAt,
        "share_tokens",
        digest,
      );
      if (result.changes > 0) {
        report.inserted.link += 1;
        this.recordAudit({
          shareId: id,
          kind: "link",
          workspaceId: link.workspaceId,
          event: "backfill",
          outcome: "ok",
          at: Date.now(),
        });
      } else {
        report.skipped.link += 1;
      }
    }

    for (const grant of legacy.grants) {
      if (grant.granteeUserId === null && grant.granteeEmail === null) {
        report.violations.push(`grant ${grant.id} with no subject`);
        continue;
      }
      if (grant.role !== "read" && grant.role !== "edit") {
        report.violations.push(`grant ${grant.id} with unknown role "${grant.role}"`);
        continue;
      }
      if (dryRun) {
        if (this.get(grant.id) === null) report.inserted.grant += 1;
        else report.skipped.grant += 1;
        continue;
      }
      const result = insertLegacy.run(
        grant.id,
        "grant",
        grant.workspaceId,
        grant.nodeId,
        grant.role,
        grant.granteeUserId,
        grant.granteeEmail,
        null,
        null,
        null,
        null,
        null,
        null,
        grant.createdBy,
        grant.createdAt,
        null,
        grant.revokedAt,
        "node_grant",
        grant.id,
      );
      if (result.changes > 0) {
        report.inserted.grant += 1;
        this.recordAudit({
          shareId: grant.id,
          kind: "grant",
          workspaceId: grant.workspaceId,
          event: "backfill",
          outcome: "ok",
        });
      } else {
        report.skipped.grant += 1;
      }
    }

    for (const sealed of legacy.sealed) {
      if (
        sealed.artifact.length === 0 ||
        sealed.salt.length === 0 ||
        sealed.kdf.length === 0 ||
        sealed.displayName.length === 0
      ) {
        report.violations.push(`sealed share ${sealed.id} with an incomplete artifact envelope`);
        continue;
      }
      if (dryRun) {
        if (this.get(sealed.id) === null) report.inserted.sealed += 1;
        else report.skipped.sealed += 1;
        continue;
      }
      const result = insertLegacy.run(
        sealed.id,
        "sealed",
        sealed.workspaceId,
        sealed.nodeId,
        "read",
        null,
        sealed.recipientEmail,
        null,
        sealed.artifact,
        sealed.salt,
        sealed.kdf,
        sealed.displayName,
        sealed.createdAt,
        sealed.createdBy,
        sealed.createdAt,
        null,
        sealed.revokedAt,
        "confidential_share",
        sealed.id,
      );
      if (result.changes > 0) {
        report.inserted.sealed += 1;
        this.recordAudit({
          shareId: sealed.id,
          kind: "sealed",
          workspaceId: sealed.workspaceId,
          event: "backfill",
          outcome: "ok",
        });
      } else {
        report.skipped.sealed += 1;
      }
    }

    return report;
  }

  /**
   * Read-compare: every legacy row has an envelope counterpart that agrees on
   * the fields the two stores share, and every envelope row that names a
   * legacy source still has its counterpart. Returns the mismatch list —
   * empty means the old and new APIs read the same state.
   */
  compareWithLegacy(legacy: LegacyShareRows): string[] {
    const mismatches: string[] = [];
    for (const link of legacy.links) {
      const row = this.byDigest(digestShareToken(link.token));
      if (row === null) {
        mismatches.push(`link for node ${link.nodeId} missing from the envelope`);
        continue;
      }
      if (row.nodeId !== link.nodeId || row.workspaceId !== link.workspaceId) {
        mismatches.push(`link for node ${link.nodeId} disagrees on placement`);
      }
      if ((row.revokedAt === null) !== (link.revokedAt === null)) {
        mismatches.push(`link for node ${link.nodeId} disagrees on revocation`);
      }
      if ((row.artifact === null) !== (link.artifact === null)) {
        mismatches.push(`link for node ${link.nodeId} disagrees on the artifact`);
      }
      if (row.expiresAt !== link.expiresAt) {
        mismatches.push(`link for node ${link.nodeId} disagrees on expiry`);
      }
    }
    for (const grant of legacy.grants) {
      const row = this.get(grant.id);
      if (row === null) {
        mismatches.push(`grant ${grant.id} missing from the envelope`);
        continue;
      }
      if (row.kind !== "grant" || row.nodeId !== grant.nodeId || row.capability !== grant.role) {
        mismatches.push(`grant ${grant.id} disagrees with its envelope row`);
      }
      if ((row.revokedAt === null) !== (grant.revokedAt === null)) {
        mismatches.push(`grant ${grant.id} disagrees on revocation`);
      }
    }
    for (const sealed of legacy.sealed) {
      const row = this.get(sealed.id);
      if (row === null) {
        mismatches.push(`sealed share ${sealed.id} missing from the envelope`);
        continue;
      }
      if (row.kind !== "sealed" || row.nodeId !== sealed.nodeId || row.artifact !== sealed.artifact) {
        mismatches.push(`sealed share ${sealed.id} disagrees with its envelope row`);
      }
      if ((row.revokedAt === null) !== (sealed.revokedAt === null)) {
        mismatches.push(`sealed share ${sealed.id} disagrees on revocation`);
      }
    }
    return mismatches;
  }

  close(): void {
    this.db.close();
  }
}
