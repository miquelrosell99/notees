/**
 * Advisory same-block edit leases — server coordination state, NEVER op-log
 * state (the prefs/shares/plugins ruling: relay.db rows, no envelope, no
 * fixture, no wire change).
 *
 * A lease is a HINT that one device of the account is editing a node right
 * now. It exists so a second device of the same user can show an honest
 * "also being edited elsewhere — last write wins" notice BEFORE the LWW
 * merge silently picks a winner. It is advisory by contract:
 *
 *  - writes are NEVER refused because of a lease — the op log stays the
 *    only authority and LWW-by-HLC stays the conflict semantic;
 *  - a lease carries no content (node id + device id + timestamps only), so
 *    keyed (E2EE) workspaces leak nothing beyond what sync metadata already
 *    reveals;
 *  - expiry is server-side: a crashed or closed device stops renewing and
 *    its lease simply ages out (TTL below), so a stale row can never
 *    masquerade as a live editor.
 *
 * One row per (workspace, node, device): a renew is an upsert that keeps the
 * original acquired_at and extends expires_at. Reads return only FRESH rows
 * (expires_at in the future) and exclude the caller's own device — a device
 * never warns about itself. Expired rows are swept opportunistically on
 * every acquire and batch read (the idx_edit_lease_expiry index keeps the
 * sweep O(expired)), so the table stays proportional to live editors.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

/** How long a lease stays fresh without a renew. */
export const EDIT_LEASE_TTL_MS = 45_000;
/** Batch-read cap (the nodes query parameter). */
export const EDIT_LEASE_MAX_BATCH = 100;

export interface EditLease {
  nodeId: string;
  deviceId: string;
  acquiredAt: number;
  expiresAt: number;
}

interface EditLeaseRaw {
  node_id: string;
  device_id: string;
  acquired_at: number;
  expires_at: number;
}

const DDL = `
CREATE TABLE IF NOT EXISTS edit_lease (
    workspace_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, node_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_edit_lease_expiry ON edit_lease (expires_at);
`;

function toLease(raw: EditLeaseRaw): EditLease {
  return {
    nodeId: raw.node_id,
    deviceId: raw.device_id,
    acquiredAt: raw.acquired_at,
    expiresAt: raw.expires_at,
  };
}

/** Edit-lease rows on the shared relay.db (coordination, not the object database). */
export class EditLeaseStorage {
  private readonly db: Database.Database;

  constructor(
    dbPath: string,
    private readonly ttlMs: number = EDIT_LEASE_TTL_MS,
  ) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    // Additive migration: CREATE-IF-NOT-EXISTS on the shared relay.db.
    this.db.exec(DDL);
  }

  /**
   * Acquire or renew: the upsert keeps the original acquired_at on renew and
   * extends expires_at to now + TTL. Sweeps expired rows first so a long-dead
   * lease on the same key never survives as the row's acquired_at.
   */
  acquire(workspaceId: string, nodeId: string, deviceId: string, now: number = Date.now()): EditLease {
    this.sweep(now);
    this.db
      .prepare(
        `INSERT INTO edit_lease (workspace_id, node_id, device_id, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, node_id, device_id)
         DO UPDATE SET expires_at = excluded.expires_at`,
      )
      .run(workspaceId, nodeId, deviceId, now, now + this.ttlMs);
    const row = this.db
      .prepare(
        `SELECT node_id, device_id, acquired_at, expires_at FROM edit_lease
         WHERE workspace_id = ? AND node_id = ? AND device_id = ?`,
      )
      .get(workspaceId, nodeId, deviceId) as EditLeaseRaw;
    return toLease(row);
  }

  /** Release one device's lease on a node. Releasing a lease that is not held is a no-op. */
  release(workspaceId: string, nodeId: string, deviceId: string): void {
    this.db
      .prepare("DELETE FROM edit_lease WHERE workspace_id = ? AND node_id = ? AND device_id = ?")
      .run(workspaceId, nodeId, deviceId);
  }

  /**
   * The fresh leases on the given nodes, EXCLUDING the caller's own device
   * (a device never warns about itself). Sweeps expired rows first.
   */
  freshFor(
    workspaceId: string,
    nodeIds: string[],
    excludeDeviceId: string,
    now: number = Date.now(),
  ): EditLease[] {
    if (nodeIds.length === 0) return [];
    this.sweep(now);
    const placeholders = nodeIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT node_id, device_id, acquired_at, expires_at FROM edit_lease
         WHERE workspace_id = ? AND device_id != ? AND expires_at > ?
           AND node_id IN (${placeholders})
         ORDER BY node_id, device_id`,
      )
      .all(workspaceId, excludeDeviceId, now, ...nodeIds) as EditLeaseRaw[];
    return rows.map(toLease);
  }

  /** Drop every expired row; returns the count (the TTL sweep). */
  sweep(now: number = Date.now()): number {
    return this.db.prepare("DELETE FROM edit_lease WHERE expires_at <= ?").run(now).changes;
  }

  close(): void {
    this.db.close();
  }
}
