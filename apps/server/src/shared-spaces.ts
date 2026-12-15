import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";
import { uuidv7 } from "uuidv7";

export const SHARED_SPACE_LEASE_TTL_MS = 30_000;
export const SHARED_SPACE_HISTORY_LIMIT = 500;

export interface SharedSpaceRecord {
  id: string;
  sourceWorkspaceId: string;
  rootNodeId: string;
  sharedWorkspaceId: string;
  ownerUserId: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface SharedSpaceLeaderLease {
  leaderId: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface SharedSpaceState {
  sharedSpace: SharedSpaceRecord;
  leader: SharedSpaceLeaderLease | null;
}

export type SharedSpaceHistoryEvent =
  | "created"
  | "revoked"
  | "leader_acquired"
  | "leader_renewed"
  | "leader_released";

export interface SharedSpaceHistoryEntry {
  sequence: number;
  sharedSpaceId: string;
  event: SharedSpaceHistoryEvent;
  actorUserId: string | null;
  leaderId: string | null;
  createdAt: number;
  expiresAt: number | null;
}

export type SharedSpaceStorageErrorCode =
  | "not_found"
  | "revoked"
  | "duplicate_source"
  | "duplicate_target"
  | "leader_conflict";

export class SharedSpaceStorageError extends Error {
  constructor(
    readonly code: SharedSpaceStorageErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

interface SharedSpaceRaw {
  id: string;
  source_workspace_id: string;
  root_node_id: string;
  shared_workspace_id: string;
  owner_user_id: string;
  created_at: number;
  revoked_at: number | null;
  leader_id: string | null;
  leader_acquired_at: number | null;
  leader_expires_at: number | null;
}

interface SharedSpaceHistoryRaw {
  sequence: number;
  shared_space_id: string;
  event: SharedSpaceHistoryEvent;
  actor_user_id: string | null;
  leader_id: string | null;
  created_at: number;
  expires_at: number | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS shared_space (
    id TEXT PRIMARY KEY,
    source_workspace_id TEXT NOT NULL,
    root_node_id TEXT NOT NULL,
    shared_workspace_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    leader_id TEXT,
    leader_acquired_at INTEGER,
    leader_expires_at INTEGER,
    CHECK (
        (leader_id IS NULL AND leader_acquired_at IS NULL AND leader_expires_at IS NULL)
        OR
        (leader_id IS NOT NULL AND leader_acquired_at IS NOT NULL AND leader_expires_at IS NOT NULL)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_space_active_source_root
    ON shared_space (source_workspace_id, root_node_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_space_active_target
    ON shared_space (shared_workspace_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_shared_space_source
    ON shared_space (source_workspace_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_shared_space_target
    ON shared_space (shared_workspace_id);

CREATE TABLE IF NOT EXISTS shared_space_history (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    shared_space_id TEXT NOT NULL,
    event TEXT NOT NULL CHECK (event IN (
        'created', 'revoked', 'leader_acquired', 'leader_renewed', 'leader_released'
    )),
    actor_user_id TEXT,
    leader_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shared_space_history_space
    ON shared_space_history (shared_space_id, sequence);
`;

function toRecord(raw: SharedSpaceRaw): SharedSpaceRecord {
  return {
    id: raw.id,
    sourceWorkspaceId: raw.source_workspace_id,
    rootNodeId: raw.root_node_id,
    sharedWorkspaceId: raw.shared_workspace_id,
    ownerUserId: raw.owner_user_id,
    createdAt: raw.created_at,
    revokedAt: raw.revoked_at,
  };
}

function toHistory(raw: SharedSpaceHistoryRaw): SharedSpaceHistoryEntry {
  return {
    sequence: raw.sequence,
    sharedSpaceId: raw.shared_space_id,
    event: raw.event,
    actorUserId: raw.actor_user_id,
    leaderId: raw.leader_id,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
  };
}

function liveLeader(raw: SharedSpaceRaw, now: number): SharedSpaceLeaderLease | null {
  if (
    raw.revoked_at !== null ||
    raw.leader_id === null ||
    raw.leader_acquired_at === null ||
    raw.leader_expires_at === null ||
    raw.leader_expires_at <= now
  ) {
    return null;
  }
  return {
    leaderId: raw.leader_id,
    acquiredAt: raw.leader_acquired_at,
    expiresAt: raw.leader_expires_at,
  };
}

export class SharedSpaceStorage {
  private readonly db: Database.Database;

  constructor(
    dbPath: string,
    private readonly leaseTtlMs: number = SHARED_SPACE_LEASE_TTL_MS,
  ) {
    if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs <= 0 || leaseTtlMs > SHARED_SPACE_LEASE_TTL_MS) {
      throw new RangeError(`shared-space lease TTL must be between 1 and ${SHARED_SPACE_LEASE_TTL_MS} ms`);
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(DDL);
  }

  create(input: {
    sourceWorkspaceId: string;
    rootNodeId: string;
    sharedWorkspaceId: string;
    ownerUserId: string;
    actorUserId?: string | null;
  }, now: number = Date.now()): SharedSpaceRecord {
    const id = uuidv7();
    const run = this.db.transaction(() => {
      const sourceDuplicate = this.db
        .prepare(
          `SELECT id FROM shared_space
           WHERE source_workspace_id = ? AND root_node_id = ? AND revoked_at IS NULL`,
        )
        .get(input.sourceWorkspaceId, input.rootNodeId);
      if (sourceDuplicate !== undefined) {
        throw new SharedSpaceStorageError(
          "duplicate_source",
          "an active shared space already exists for this source subtree",
        );
      }
      const targetDuplicate = this.db
        .prepare("SELECT id FROM shared_space WHERE shared_workspace_id = ? AND revoked_at IS NULL")
        .get(input.sharedWorkspaceId);
      if (targetDuplicate !== undefined) {
        throw new SharedSpaceStorageError(
          "duplicate_target",
          "the target workspace is already linked to an active shared space",
        );
      }
      this.db
        .prepare(
          `INSERT INTO shared_space
             (id, source_workspace_id, root_node_id, shared_workspace_id, owner_user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.sourceWorkspaceId,
          input.rootNodeId,
          input.sharedWorkspaceId,
          input.ownerUserId,
          now,
        );
      this.recordHistory(id, "created", input.actorUserId ?? input.ownerUserId, null, now, null);
    });
    try {
      run.immediate();
    } catch (error) {
      if (error instanceof SharedSpaceStorageError) throw error;
      if ((error as { code?: string }).code?.startsWith("SQLITE_CONSTRAINT") === true) {
        throw new SharedSpaceStorageError("duplicate_target", "the shared-space link conflicts with an active link");
      }
      throw error;
    }
    return this.get(id)!;
  }

  get(id: string): SharedSpaceRecord | null {
    const raw = this.raw(id);
    return raw === undefined ? null : toRecord(raw);
  }

  list(sourceWorkspaceId: string): SharedSpaceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM shared_space WHERE source_workspace_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(sourceWorkspaceId) as SharedSpaceRaw[];
    return rows.map(toRecord);
  }

  listTarget(sharedWorkspaceId: string): SharedSpaceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM shared_space WHERE shared_workspace_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(sharedWorkspaceId) as SharedSpaceRaw[];
    return rows.map(toRecord);
  }

  revoke(id: string, actorUserId: string | null, now: number = Date.now()): SharedSpaceRecord {
    const run = this.db.transaction(() => {
      const raw = this.requireRaw(id);
      if (raw.revoked_at !== null) return;
      this.db
        .prepare(
          `UPDATE shared_space
           SET revoked_at = ?, leader_id = NULL, leader_acquired_at = NULL, leader_expires_at = NULL
           WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(now, id);
      this.recordHistory(id, "revoked", actorUserId, raw.leader_id, now, null);
    });
    run.immediate();
    return this.get(id)!;
  }

  state(id: string, now: number = Date.now()): SharedSpaceState {
    const raw = this.requireRaw(id);
    return { sharedSpace: toRecord(raw), leader: liveLeader(raw, now) };
  }

  history(
    id: string,
    limit: number = SHARED_SPACE_HISTORY_LIMIT,
  ): SharedSpaceHistoryEntry[] {
    this.requireRaw(id);
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > SHARED_SPACE_HISTORY_LIMIT) {
      throw new RangeError(`shared-space history limit must be between 1 and ${SHARED_SPACE_HISTORY_LIMIT}`);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM shared_space_history WHERE shared_space_id = ?
           ORDER BY sequence DESC LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(id, limit) as SharedSpaceHistoryRaw[];
    return rows.map(toHistory);
  }

  acquireLeader(
    id: string,
    leaderId: string,
    actorUserId: string | null,
    now: number = Date.now(),
  ): SharedSpaceLeaderLease {
    return this.writeLeader(id, leaderId, actorUserId, now, false);
  }

  renewLeader(
    id: string,
    leaderId: string,
    actorUserId: string | null,
    now: number = Date.now(),
  ): SharedSpaceLeaderLease {
    return this.writeLeader(id, leaderId, actorUserId, now, true);
  }

  releaseLeader(
    id: string,
    leaderId: string,
    actorUserId: string | null,
    now: number = Date.now(),
  ): boolean {
    let released = false;
    const run = this.db.transaction(() => {
      const raw = this.requireActiveRaw(id);
      const current = liveLeader(raw, now);
      if (current !== null && current.leaderId !== leaderId) {
        throw new SharedSpaceStorageError("leader_conflict", "a different leader holds the shared-space lease");
      }
      if (raw.leader_id !== leaderId) return;
      this.db
        .prepare(
          `UPDATE shared_space
           SET leader_id = NULL, leader_acquired_at = NULL, leader_expires_at = NULL
           WHERE id = ?`,
        )
        .run(id);
      this.recordHistory(id, "leader_released", actorUserId, leaderId, now, null);
      released = true;
    });
    run.immediate();
    return released;
  }

  cleanupWorkspace(workspaceId: string): number {
    let removed = 0;
    const run = this.db.transaction(() => {
      const ids = this.db
        .prepare(
          `SELECT id FROM shared_space WHERE source_workspace_id = ? OR shared_workspace_id = ?`,
        )
        .all(workspaceId, workspaceId) as Array<{ id: string }>;
      if (ids.length === 0) return;
      const placeholders = ids.map(() => "?").join(", ");
      const values = ids.map((row) => row.id);
      this.db.prepare(`DELETE FROM shared_space_history WHERE shared_space_id IN (${placeholders})`).run(...values);
      removed = this.db.prepare(`DELETE FROM shared_space WHERE id IN (${placeholders})`).run(...values).changes;
    });
    run.immediate();
    return removed;
  }

  close(): void {
    this.db.close();
  }

  private writeLeader(
    id: string,
    leaderId: string,
    actorUserId: string | null,
    now: number,
    renewOnly: boolean,
  ): SharedSpaceLeaderLease {
    const expiresAt = now + this.leaseTtlMs;
    const run = this.db.transaction(() => {
      const raw = this.requireActiveRaw(id);
      const current = liveLeader(raw, now);
      if (renewOnly && (current === null || current.leaderId !== leaderId)) {
        throw new SharedSpaceStorageError(
          "leader_conflict",
          "only the current live leader can renew the shared-space lease",
        );
      }
      if (current !== null && current.leaderId !== leaderId) {
        throw new SharedSpaceStorageError("leader_conflict", "a different leader holds the shared-space lease");
      }
      const acquiredAt = current?.leaderId === leaderId ? current.acquiredAt : now;
      const event = current?.leaderId === leaderId ? "leader_renewed" : "leader_acquired";
      this.db
        .prepare(
          `UPDATE shared_space
           SET leader_id = ?, leader_acquired_at = ?, leader_expires_at = ?
           WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(leaderId, acquiredAt, expiresAt, id);
      this.recordHistory(id, event, actorUserId, leaderId, now, expiresAt);
    });
    run.immediate();
    return { leaderId, acquiredAt: this.raw(id)!.leader_acquired_at!, expiresAt };
  }

  private raw(id: string): SharedSpaceRaw | undefined {
    return this.db.prepare("SELECT * FROM shared_space WHERE id = ?").get(id) as SharedSpaceRaw | undefined;
  }

  private requireRaw(id: string): SharedSpaceRaw {
    const raw = this.raw(id);
    if (raw === undefined) throw new SharedSpaceStorageError("not_found", "no such shared space");
    return raw;
  }

  private requireActiveRaw(id: string): SharedSpaceRaw {
    const raw = this.requireRaw(id);
    if (raw.revoked_at !== null) {
      throw new SharedSpaceStorageError("revoked", "the shared space is revoked");
    }
    return raw;
  }

  private recordHistory(
    sharedSpaceId: string,
    event: SharedSpaceHistoryEvent,
    actorUserId: string | null,
    leaderId: string | null,
    createdAt: number,
    expiresAt: number | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO shared_space_history
           (shared_space_id, event, actor_user_id, leader_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sharedSpaceId, event, actorUserId, leaderId, createdAt, expiresAt);
  }
}
