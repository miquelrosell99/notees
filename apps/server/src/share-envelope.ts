/**
 * Unified sharing coordination: public capability links, member grants, and
 * password-sealed confidential artifacts. Public tokens are returned once at
 * mint and stored only as SHA-256 digests. Artifact reads, expiry, access
 * limits, replacement, revocation, and purge are transactional.
 *
 * Audit rows deliberately carry only share id, kind, workspace, actor, event,
 * timestamp, and outcome. They cannot contain tokens, digests, ciphertext,
 * content, IP addresses, or user agents. Purging an envelope therefore leaves
 * a useful minimal audit trail without retaining its artifact.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";
import { uuidv7 } from "uuidv7";

const AUDIT_TABLE_DDL = `
CREATE TABLE share_audit (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('link', 'grant', 'sealed')),
    workspace_id TEXT NOT NULL,
    event TEXT NOT NULL CHECK (event IN (
        'mint', 'refresh', 'revoke', 'expire', 'purge',
        'access_ok', 'access_denied', 'backfill', 'cutoff_revoke'
    )),
    actor_id TEXT,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error'))
)`;

const AUDIT_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_share_audit_share ON share_audit (share_id, at);
CREATE INDEX IF NOT EXISTS idx_share_audit_ws ON share_audit (workspace_id, at);
`;

const DDL = `
CREATE TABLE IF NOT EXISTS share_envelope (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('link', 'grant', 'sealed')),
    workspace_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    capability TEXT NOT NULL CHECK (capability IN ('read', 'edit')),
    subject_user_id TEXT,
    subject_email TEXT,
    token_digest TEXT,
    artifact TEXT,
    artifact_salt TEXT,
    artifact_kdf TEXT,
    display_name TEXT,
    sealed_at INTEGER,
    replaces_id TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    access_count INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0),
    max_accesses INTEGER CHECK (max_accesses IS NULL OR max_accesses > 0),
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
        'mint', 'refresh', 'revoke', 'expire', 'purge',
        'access_ok', 'access_denied', 'backfill', 'cutoff_revoke'
    )),
    actor_id TEXT,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error'))
);
${AUDIT_INDEX_DDL}
`;

export type ShareKind = "link" | "grant" | "sealed";
export type ShareCapability = "read" | "edit";
export type ShareAuditEvent =
  | "mint"
  | "refresh"
  | "revoke"
  | "expire"
  | "purge"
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
  /** Internal only; never serialized onto an API surface. */
  tokenDigest: string | null;
  /** Internal only; API management rows expose hasArtifact instead. */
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
  accessCount: number;
  maxAccesses: number | null;
  legacySource: string | null;
  legacyId: string | null;
  mode: "snapshot" | "live";
  keyId: string | null;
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
  access_count: number;
  max_accesses: number | null;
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
    accessCount: raw.access_count,
    maxAccesses: raw.max_accesses,
    legacySource: raw.legacy_source,
    legacyId: raw.legacy_id,
    mode: raw.mode ?? "snapshot",
    keyId: raw.key_id ?? null,
    artifactSeq: raw.artifact_seq ?? null,
  };
}

export function digestShareToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Live for claiming: not revoked, expired, or exhausted. */
export function envelopeIsLive(row: ShareEnvelopeRow, now = Date.now()): boolean {
  return (
    row.revokedAt === null &&
    (row.expiresAt === null || row.expiresAt > now) &&
    (row.maxAccesses === null || row.accessCount < row.maxAccesses)
  );
}

export interface ShareDualWriteSink {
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
}

export interface LegacyGrantRow {
  id: string;
  workspaceId: string;
  nodeId: string;
  granteeUserId: string | null;
  granteeEmail: string | null;
  role: string;
  createdBy: string;
  createdAt: number;
  revokedAt: number | null;
}

interface LegacyLinkRaw {
  token: string;
  workspace_id: string;
  node_id: string;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  artifact: string | null;
}

interface LegacySealedRaw {
  id: string;
  workspace_id: string;
  node_id: string;
  recipient_email: string;
  display_name: string;
  artifact: string;
  salt: string;
  kdf: string;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
}

export interface GrantBackfillReport {
  dryRun: boolean;
  inserted: number;
  skipped: number;
  violations: string[];
}

interface InsertInput {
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
  createdAt?: number;
  expiresAt?: number | null;
  revokedAt?: number | null;
  accessCount?: number;
  maxAccesses?: number | null;
  legacySource?: string | null;
  legacyId?: string | null;
  mode?: "snapshot" | "live";
  keyId?: string | null;
  artifactSeq?: number | null;
}

export class ShareEnvelopeStorage implements ShareDualWriteSink {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.migrateAuditEvents();
    this.db.exec(DDL);
    this.migrateEnvelopeColumns();
    this.migrateLegacyArtifactTables();
  }

  private migrateAuditEvents(): void {
    const existing = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'share_audit'")
      .get() as { sql: string } | undefined;
    if (existing === undefined || existing.sql.includes("'purge'")) return;
    const run = this.db.transaction(() => {
      this.db.exec("ALTER TABLE share_audit RENAME TO share_audit_event_migration");
      this.db.exec(AUDIT_TABLE_DDL);
      this.db.exec(`INSERT INTO share_audit (id, share_id, kind, workspace_id, event, actor_id, at, outcome)
                    SELECT id, share_id, kind, workspace_id, event, actor_id, at, outcome
                    FROM share_audit_event_migration`);
      const before = (this.db.prepare("SELECT COUNT(*) AS n FROM share_audit_event_migration").get() as { n: number }).n;
      const after = (this.db.prepare("SELECT COUNT(*) AS n FROM share_audit").get() as { n: number }).n;
      if (before !== after) throw new Error("share audit migration verification failed: row count changed");
      this.db.exec("DROP TABLE share_audit_event_migration");
      this.db.exec(AUDIT_INDEX_DDL);
    });
    run.immediate();
  }

  private migrateEnvelopeColumns(): void {
    const columns = new Set(
      (this.db.pragma("table_info(share_envelope)") as Array<{ name: string }>).map((column) => column.name),
    );
    if (!columns.has("access_count")) {
      this.db.exec("ALTER TABLE share_envelope ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0)");
    }
    if (!columns.has("max_accesses")) {
      this.db.exec("ALTER TABLE share_envelope ADD COLUMN max_accesses INTEGER CHECK (max_accesses IS NULL OR max_accesses > 0)");
    }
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

  private tableExists(name: string): boolean {
    return this.db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  private compactForErasure(): void {
    this.db.pragma("secure_delete = ON");
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.exec("VACUUM");
  }

  /**
   * Carry raw-token links and confidential artifacts into the envelope, verify
   * every shared field through the digest/id read path, and only then drop the
   * source tables. Any malformed or disagreeing row aborts the whole migration.
   */
  private migrateLegacyArtifactTables(): void {
    const hasLinks = this.tableExists("share_tokens");
    const hasSealed = this.tableExists("confidential_share");
    if (!hasLinks && !hasSealed) return;
    this.db.pragma("secure_delete = ON");
    const run = this.db.transaction(() => {
      if (hasLinks) {
        const rows = this.db.prepare("SELECT * FROM share_tokens").all() as LegacyLinkRaw[];
        for (const link of rows) {
          if (typeof link.token !== "string" || link.token.length < 32) {
            throw new Error(`legacy share backfill failed: link for node ${link.node_id} has an undersized token`);
          }
          const digest = digestShareToken(link.token);
          const id = uuidv7();
          const inserted = this.insert({
            id,
            kind: "link",
            workspaceId: link.workspace_id,
            nodeId: link.node_id,
            capability: "read",
            tokenDigest: digest,
            artifact: link.artifact,
            sealedAt: null,
            createdBy: link.created_by,
            createdAt: link.created_at,
            expiresAt: link.expires_at,
            revokedAt: link.revoked_at,
            legacySource: "share_tokens",
            legacyId: digest,
          }, true);
          if (inserted) {
            this.recordAudit({
              shareId: id,
              kind: "link",
              workspaceId: link.workspace_id,
              event: "backfill",
              outcome: "ok",
            });
          }
          const migrated = this.findByToken(link.token);
          if (
            migrated === null ||
            migrated.kind !== "link" ||
            migrated.workspaceId !== link.workspace_id ||
            migrated.nodeId !== link.node_id ||
            migrated.createdBy !== link.created_by ||
            (inserted && migrated.createdAt !== link.created_at) ||
            migrated.expiresAt !== link.expires_at ||
            (inserted
              ? migrated.revokedAt !== link.revoked_at
              : (migrated.revokedAt === null) !== (link.revoked_at === null)) ||
            migrated.artifact !== link.artifact
          ) {
            throw new Error(`legacy share backfill verification failed for node ${link.node_id}`);
          }
        }
      }
      if (hasSealed) {
        const rows = this.db.prepare("SELECT * FROM confidential_share").all() as LegacySealedRaw[];
        for (const sealed of rows) {
          if (!sealed.artifact || !sealed.salt || !sealed.kdf || !sealed.display_name) {
            throw new Error(`legacy confidential share backfill failed: ${sealed.id} has an incomplete envelope`);
          }
          const inserted = this.insert({
            id: sealed.id,
            kind: "sealed",
            workspaceId: sealed.workspace_id,
            nodeId: sealed.node_id,
            capability: "read",
            subjectEmail: sealed.recipient_email,
            displayName: sealed.display_name,
            artifact: sealed.artifact,
            artifactSalt: sealed.salt,
            artifactKdf: sealed.kdf,
            sealedAt: sealed.created_at,
            createdBy: sealed.created_by,
            createdAt: sealed.created_at,
            revokedAt: sealed.revoked_at,
            legacySource: "confidential_share",
            legacyId: sealed.id,
          }, true);
          if (inserted) {
            this.recordAudit({
              shareId: sealed.id,
              kind: "sealed",
              workspaceId: sealed.workspace_id,
              event: "backfill",
              outcome: "ok",
            });
          }
          const migrated = this.get(sealed.id);
          if (
            migrated === null ||
            migrated.kind !== "sealed" ||
            migrated.workspaceId !== sealed.workspace_id ||
            migrated.nodeId !== sealed.node_id ||
            migrated.subjectEmail !== sealed.recipient_email ||
            migrated.displayName !== sealed.display_name ||
            migrated.artifact !== sealed.artifact ||
            migrated.artifactSalt !== sealed.salt ||
            migrated.artifactKdf !== sealed.kdf ||
            migrated.createdBy !== sealed.created_by ||
            (inserted && migrated.createdAt !== sealed.created_at) ||
            (inserted
              ? migrated.revokedAt !== sealed.revoked_at
              : (migrated.revokedAt === null) !== (sealed.revoked_at === null))
          ) {
            throw new Error(`legacy confidential share backfill verification failed for ${sealed.id}`);
          }
        }
      }
      if (hasLinks) this.db.exec("DROP TABLE share_tokens");
      if (hasSealed) this.db.exec("DROP TABLE confidential_share");
    });
    run.immediate();
    this.compactForErasure();
  }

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
      .prepare(`INSERT INTO share_audit (id, share_id, kind, workspace_id, event, actor_id, at, outcome)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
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

  hasEvent(shareId: string, event: ShareAuditEvent): boolean {
    return this.db.prepare("SELECT 1 AS one FROM share_audit WHERE share_id = ? AND event = ? LIMIT 1").get(shareId, event) !== undefined;
  }

  private recordExpireOnce(row: ShareEnvelopeRow, now: number): void {
    if (this.hasEvent(row.id, "expire")) return;
    this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId: row.workspaceId, event: "expire", outcome: "ok", at: now });
  }

  listAudit(workspaceId: string, filter: { shareId?: string; kind?: ShareKind; limit?: number } = {}): ShareAuditRow[] {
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
      .prepare(`SELECT id, share_id, kind, workspace_id, event, actor_id, at, outcome
                FROM share_audit WHERE ${clauses.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`)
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

  mintLink(input: {
    workspaceId: string;
    nodeId: string;
    createdBy: string | null;
    expiresAt: number | null;
    maxAccesses: number | null;
    artifact: string;
    sealedAt?: number | undefined;
    actorId?: string | null;
    mode?: "snapshot" | "live";
    keyId?: string | null;
    artifactSeq?: number | null;
  }): { row: ShareEnvelopeRow; token: string } {
    const token = randomBytes(24).toString("base64url");
    const run = this.db.transaction(() => {
      const row = this.insertRow({
        id: uuidv7(),
        kind: "link",
        workspaceId: input.workspaceId,
        nodeId: input.nodeId,
        capability: "read",
        tokenDigest: digestShareToken(token),
        artifact: input.artifact,
        sealedAt: input.sealedAt ?? Date.now(),
        createdBy: input.createdBy,
        expiresAt: input.expiresAt,
        maxAccesses: input.maxAccesses,
        mode: input.mode ?? "snapshot",
        keyId: input.keyId ?? null,
        artifactSeq: input.artifactSeq ?? null,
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
    });
    return run.immediate();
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
    const run = this.db.transaction(() => {
      const row = this.insertRow({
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
    });
    return run.immediate();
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
    expiresAt: number | null;
    maxAccesses: number | null;
    sealedAt?: number | undefined;
    actorId?: string | null;
  }): ShareEnvelopeRow {
    const run = this.db.transaction(() => {
      const row = this.insertRow({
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
        sealedAt: input.sealedAt ?? Date.now(),
        createdBy: input.createdBy,
        expiresAt: input.expiresAt,
        maxAccesses: input.maxAccesses,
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
    });
    return run.immediate();
  }

  private insert(input: InsertInput, ignore = false): boolean {
    const result = this.db
      .prepare(`INSERT ${ignore ? "OR IGNORE" : ""} INTO share_envelope (
          id, kind, workspace_id, node_id, capability,
          subject_user_id, subject_email, token_digest,
          artifact, artifact_salt, artifact_kdf, display_name,
          sealed_at, replaces_id, created_by, created_at, expires_at, revoked_at,
          access_count, max_accesses, legacy_source, legacy_id, mode, key_id, artifact_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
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
        input.createdAt ?? Date.now(),
        input.expiresAt ?? null,
        input.revokedAt ?? null,
        input.accessCount ?? 0,
        input.maxAccesses ?? null,
        input.legacySource ?? null,
        input.legacyId ?? null,
        input.mode ?? "snapshot",
        input.keyId ?? null,
        input.artifactSeq ?? null,
      );
    return result.changes > 0;
  }

  get(id: string): ShareEnvelopeRow | null {
    const raw = this.db.prepare("SELECT * FROM share_envelope WHERE id = ?").get(id) as EnvelopeRaw | undefined;
    return raw === undefined ? null : toRow(raw);
  }

  findByToken(token: string): ShareEnvelopeRow | null {
    const raw = this.db.prepare("SELECT * FROM share_envelope WHERE token_digest = ?").get(digestShareToken(token)) as EnvelopeRaw | undefined;
    return raw === undefined ? null : toRow(raw);
  }

  list(workspaceId: string, filter: { kind?: ShareKind; nodeId?: string } = {}): ShareEnvelopeRow[] {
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
      .prepare(`SELECT * FROM share_envelope WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC`)
      .all(...params) as EnvelopeRaw[];
    return rows.map(toRow);
  }

  resealLink(input: {
    id: string;
    artifact: string;
    actorId: string;
    expiresAt?: number;
    maxAccesses?: number;
    sealedAt?: number | undefined;
  }): { row: ShareEnvelopeRow; token: string } | null {
    const token = randomBytes(24).toString("base64url");
    const run = this.db.transaction(() => {
      const old = this.get(input.id);
      const now = Date.now();
      if (old === null || old.kind !== "link" || !envelopeIsLive(old, now)) return null;
      const row = this.insertRow({
        id: uuidv7(),
        kind: "link",
        workspaceId: old.workspaceId,
        nodeId: old.nodeId,
        capability: "read",
        tokenDigest: digestShareToken(token),
        artifact: input.artifact,
        sealedAt: input.sealedAt ?? now,
        replacesId: old.id,
        createdBy: input.actorId,
        expiresAt: input.expiresAt ?? old.expiresAt,
        maxAccesses: input.maxAccesses ?? old.maxAccesses,
        mode: old.mode,
        keyId: old.keyId,
        artifactSeq: old.mode === "live" ? Date.now() : null,
      });
      const revoked = this.db
        .prepare("UPDATE share_envelope SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(now, old.id);
      if (revoked.changes !== 1) throw new Error("link reseal lost its predecessor update");
      this.recordAudit({ shareId: old.id, kind: "link", workspaceId: old.workspaceId, event: "revoke", actorId: input.actorId, outcome: "ok", at: now });
      this.recordAudit({ shareId: row.id, kind: "link", workspaceId: row.workspaceId, event: "mint", actorId: input.actorId, outcome: "ok", at: now });
      return { row, token };
    });
    return run.immediate();
  }

  private insertRow(input: InsertInput): ShareEnvelopeRow {
    this.insert(input);
    return this.get(input.id) as ShareEnvelopeRow;
  }

  revoke(id: string, actorId?: string | null, event: ShareAuditEvent = "revoke"): boolean {
    const run = this.db.transaction(() => {
      const existing = this.get(id);
      if (existing === null || existing.revokedAt !== null) return false;
      const changed = this.db
        .prepare("UPDATE share_envelope SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(Date.now(), id).changes;
      if (changed !== 1) return false;
      this.recordAudit({ shareId: id, kind: existing.kind, workspaceId: existing.workspaceId, event, actorId: actorId ?? null, outcome: "ok" });
      return true;
    });
    return run.immediate();
  }

  revokeDeletedNodes(workspaceId: string, nodeIds: readonly string[], actorId?: string | null): number {
    const ids = [...new Set(nodeIds)];
    if (ids.length === 0) return 0;
    const run = this.db.transaction(() => {
      const placeholders = ids.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM share_envelope
                  WHERE workspace_id = ? AND revoked_at IS NULL AND kind IN ('link', 'sealed')
                    AND node_id IN (${placeholders})`)
        .all(workspaceId, ...ids) as EnvelopeRaw[];
      const now = Date.now();
      for (const raw of rows) {
        const row = toRow(raw);
        const changed = this.db
          .prepare("UPDATE share_envelope SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
          .run(now, row.id).changes;
        if (changed !== 1) continue;
        this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId, event: "revoke", actorId: actorId ?? null, outcome: "ok", at: now });
      }
      return rows.length;
    });
    return run.immediate();
  }

  private claimRow(id: string, actorId: string | null): ShareEnvelopeRow | null {
    const row = this.get(id);
    if (row === null) return null;
    const now = Date.now();
    const expired = row.expiresAt !== null && row.expiresAt <= now;
    const exhausted = row.maxAccesses !== null && row.accessCount >= row.maxAccesses;
    if (expired || exhausted) this.recordExpireOnce(row, now);
    if (!envelopeIsLive(row, now) || row.artifact === null) {
      this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId: row.workspaceId, event: "access_denied", actorId, outcome: "denied", at: now });
      return null;
    }
    const claimed = this.db
      .prepare(`UPDATE share_envelope SET access_count = access_count + 1
                WHERE id = ? AND revoked_at IS NULL AND artifact IS NOT NULL
                  AND (expires_at IS NULL OR expires_at > ?)
                  AND (max_accesses IS NULL OR access_count < max_accesses)`)
      .run(id, now);
    if (claimed.changes !== 1) {
      this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId: row.workspaceId, event: "access_denied", actorId, outcome: "denied", at: now });
      return null;
    }
    this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId: row.workspaceId, event: "access_ok", actorId, outcome: "ok", at: now });
    const updated = this.get(id) as ShareEnvelopeRow;
    if (updated.maxAccesses !== null && updated.accessCount >= updated.maxAccesses) {
      this.recordExpireOnce(updated, now);
    }
    return updated;
  }

  claimPublicArtifact(token: string): string | null {
    return this.claimPublicLink(token)?.artifact ?? null;
  }

  claimPublicLink(token: string): { row: ShareEnvelopeRow; artifact: string } | null {
    const run = this.db.transaction(() => {
      const row = this.findByToken(token);
      if (row === null || row.kind !== "link") return null;
      const claimed = this.claimRow(row.id, null);
      return claimed?.artifact == null ? null : { row: claimed, artifact: claimed.artifact };
    });
    return run.immediate();
  }

  claimConfidentialArtifact(id: string, userId: string): { artifact: string; salt: string; kdf: string } | null {
    const run = this.db.transaction(() => {
      const row = this.get(id);
      if (row === null || row.kind !== "sealed") return null;
      const user = this.db.prepare('SELECT email FROM "user" WHERE id = ?').get(userId) as { email: string } | undefined;
      if (user === undefined || user.email.toLowerCase() !== row.subjectEmail?.toLowerCase()) {
        this.recordAudit({ shareId: row.id, kind: "sealed", workspaceId: row.workspaceId, event: "access_denied", actorId: userId, outcome: "denied" });
        return null;
      }
      const claimed = this.claimRow(row.id, userId);
      if (claimed === null || claimed.artifact === null || claimed.artifactSalt === null || claimed.artifactKdf === null) return null;
      return { artifact: claimed.artifact, salt: claimed.artifactSalt, kdf: claimed.artifactKdf };
    });
    return run.immediate();
  }

  confidentialShareInbox(userId: string): Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    displayName: string;
    grantedByEmail: string | null;
    grantedByDisplayName: string | null;
    createdAt: number;
    expiresAt: number | null;
    accessCount: number;
    maxAccesses: number | null;
  }> {
    const rows = this.db
      .prepare(`SELECT s.id, s.workspace_id, s.node_id, s.display_name, s.created_at,
                       s.expires_at, s.access_count, s.max_accesses,
                       granter.email AS granter_email, granter.display_name AS granter_display_name
                FROM share_envelope s
                JOIN "user" u ON u.id = ?
                LEFT JOIN "user" granter ON granter.id = s.created_by
                WHERE s.kind = 'sealed' AND s.revoked_at IS NULL AND s.artifact IS NOT NULL
                  AND (s.expires_at IS NULL OR s.expires_at > ?)
                  AND (s.max_accesses IS NULL OR s.access_count < s.max_accesses)
                  AND s.subject_email = u.email COLLATE NOCASE
                ORDER BY s.created_at DESC, s.id DESC`)
      .all(userId, Date.now()) as Array<{
      id: string;
      workspace_id: string;
      node_id: string;
      display_name: string;
      created_at: number;
      expires_at: number | null;
      access_count: number;
      max_accesses: number | null;
      granter_email: string | null;
      granter_display_name: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      nodeId: row.node_id,
      displayName: row.display_name,
      grantedByEmail: row.granter_email,
      grantedByDisplayName: row.granter_display_name,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      accessCount: row.access_count,
      maxAccesses: row.max_accesses,
    }));
  }

  purgeArtifact(id: string, actorId: string): boolean {
    this.db.pragma("secure_delete = ON");
    const run = this.db.transaction(() => {
      const row = this.get(id);
      if (row === null || (row.kind !== "link" && row.kind !== "sealed") || row.artifact === null) return false;
      this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId: row.workspaceId, event: "purge", actorId, outcome: "ok" });
      this.db.prepare("DELETE FROM share_envelope WHERE id = ?").run(id);
      return true;
    });
    const purged = run.immediate();
    this.compactForErasure();
    return purged;
  }

  purgeWorkspace(workspaceId: string, actorId: string): number {
    this.db.pragma("secure_delete = ON");
    const run = this.db.transaction(() => {
      const rows = this.list(workspaceId);
      const now = Date.now();
      for (const row of rows) {
        if (row.revokedAt === null) {
          this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId, event: "revoke", actorId, outcome: "ok", at: now });
        }
        this.recordAudit({ shareId: row.id, kind: row.kind, workspaceId, event: "purge", actorId, outcome: "ok", at: now });
      }
      this.db.prepare("DELETE FROM share_envelope WHERE workspace_id = ?").run(workspaceId);
      return rows.length;
    });
    const purged = run.immediate();
    this.compactForErasure();
    return purged;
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
    const run = this.db.transaction(() => {
      this.insert({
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
      this.recordAudit({ shareId: input.id, kind: "grant", workspaceId: input.workspaceId, event: "mint", actorId: input.createdBy, outcome: "ok" });
    });
    run.immediate();
  }

  grantRevoked(id: string): void {
    this.revoke(id);
  }

  backfillGrants(grants: LegacyGrantRow[], options: { dryRun?: boolean } = {}): GrantBackfillReport {
    const report: GrantBackfillReport = { dryRun: options.dryRun === true, inserted: 0, skipped: 0, violations: [] };
    const run = this.db.transaction(() => {
      for (const grant of grants) {
        if (grant.granteeUserId === null && grant.granteeEmail === null) {
          report.violations.push(`grant ${grant.id} with no subject`);
          continue;
        }
        if (grant.role !== "read" && grant.role !== "edit") {
          report.violations.push(`grant ${grant.id} with unknown role "${grant.role}"`);
          continue;
        }
        if (this.get(grant.id) !== null) {
          report.skipped += 1;
          continue;
        }
        if (report.dryRun) {
          report.inserted += 1;
          continue;
        }
        this.insert({
          id: grant.id,
          kind: "grant",
          workspaceId: grant.workspaceId,
          nodeId: grant.nodeId,
          capability: grant.role,
          subjectUserId: grant.granteeUserId,
          subjectEmail: grant.granteeEmail,
          createdBy: grant.createdBy,
          createdAt: grant.createdAt,
          revokedAt: grant.revokedAt,
          legacySource: "node_grant",
          legacyId: grant.id,
        });
        this.recordAudit({ shareId: grant.id, kind: "grant", workspaceId: grant.workspaceId, event: "backfill", outcome: "ok" });
        report.inserted += 1;
      }
    });
    run.immediate();
    return report;
  }

  close(): void {
    this.db.close();
  }
}
