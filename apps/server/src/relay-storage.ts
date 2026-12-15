/**
 * Relay envelope log on SQLite (better-sqlite3, one file per server:
 * <dataDir>/relay.db).
 *
 *  - envelope table: one row per accepted SEALED envelope. `seq` is the
 *    server-assigned ordering authority (INTEGER PRIMARY KEY AUTOINCREMENT);
 *    `id` is UNIQUE so INSERT OR IGNORE makes ingest idempotent (retry-safe).
 *    device_id/client are persisted alongside the spec'd columns so
 *    catch-up can return byte-faithful envelopes.
 *  - restore_epoch: per-workspace counter; a change tells clients to wipe
 *    local state and resync (backup restores bump it).
 *  - snapshot rows + blob files under <dataDir>/snapshots/<ws>/<id>.db:
 *    opaque SEALED client checkpoints (the server never opens or probes them).
 *  - compaction_segment rows: prune bookkeeping for POST /api/admin/prune.
 *  - workspace_log: per-workspace first_seq + pruned_count baseline (seqs are
 *    server-wide across workspaces) powering oldestSeq / prunedEnvelopeCount.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import type { Envelope, Hlc } from "@notees/protocol";

type Db = InstanceType<typeof Database>;

/** Thrown when a snapshot write is refused (empty image or stale watermark). */
export class SnapshotGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

const DDL = `
CREATE TABLE IF NOT EXISTS envelope (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    client TEXT,
    physical INTEGER NOT NULL,
    logical INTEGER NOT NULL,
    affected_node_ids TEXT NOT NULL DEFAULT '[]',
    op_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    protocol_version INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    key_epoch INTEGER
);
CREATE INDEX IF NOT EXISTS idx_envelope_workspace_seq ON envelope (workspace_id, seq);

CREATE TABLE IF NOT EXISTS restore_epoch (
    workspace_id TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL DEFAULT 0
);

-- Per-workspace log baseline: envelope.seq is a server-wide AUTOINCREMENT
-- shared by every workspace in relay.db, so MIN(seq) > 1 alone does NOT mean
-- a workspace was pruned (an earlier workspace may hold the lower seqs).
-- first_seq records this workspace's first envelope seq; pruned_count tracks
-- envelopes removed by compaction/prune. Together they tell clients whether
-- a from-scratch replay (ignoreSnapshot) can still rebuild the whole graph.
CREATE TABLE IF NOT EXISTS workspace_log (
    workspace_id TEXT PRIMARY KEY,
    first_seq INTEGER NOT NULL,
    pruned_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS snapshot (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    hlc_physical INTEGER NOT NULL,
    hlc_logical INTEGER NOT NULL,
    up_to_seq INTEGER NOT NULL,
    size INTEGER NOT NULL,
    -- Every new checkpoint is an opaque client-sealed image.
    sealed INTEGER NOT NULL DEFAULT 0,
    key_epoch INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshot_workspace ON snapshot (workspace_id, id);

CREATE TABLE IF NOT EXISTS compaction_segment (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    up_to_hlc_physical INTEGER NOT NULL,
    up_to_hlc_logical INTEGER NOT NULL,
    operation_count INTEGER NOT NULL,
    pruned INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_segment_workspace ON compaction_segment (workspace_id, id);

CREATE TABLE IF NOT EXISTS asset (
    asset_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    original_name TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    -- E2EE: b64u of the per-asset random 12-byte GCM nonce for
    -- sealed blobs (tag ‖ ct). NULL = plaintext asset — behaves as today.
    iv TEXT,
    key_epoch INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_asset_hash ON asset (hash);

CREATE TABLE IF NOT EXISTS asset_ref (
    hash TEXT PRIMARY KEY,
    refs_count INTEGER NOT NULL DEFAULT 0
);
`;

export interface StoredEnvelope {
  seq: number;
  id: string;
  workspace_id: string;
  actor_id: string;
  device_id: string;
  client: string | null;
  physical: number;
  logical: number;
  affected_node_ids: string;
  op_type: string;
  payload: string;
  protocol_version: number;
  timestamp: string;
  key_epoch: number | null;
}

export interface SnapshotRow {
  id: string;
  workspace_id: string;
  hlc_physical: number;
  hlc_logical: number;
  up_to_seq: number;
  size: number;
  sealed: number;
  key_epoch: number;
  created_at: string;
}

export interface SnapshotUploadBinding {
  workspaceId: string;
  principalId: string;
  upToSeq: number;
}

export class SnapshotUploadError extends Error {
  constructor(readonly code: "duplicate_part" | "binding_mismatch", message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export interface IngestResult {
  savedIds: string[];
  /** envelope id → server-assigned seq (saved envelopes only). */
  seqs: Record<string, number>;
}

export interface CatchUpPage {
  envelopes: Envelope[];
  nextAfterSeq: number | null;
  hasMore: boolean;
  totalRemaining: number;
}

export interface RelayStats {
  envelopeCount: number;
  snapshotCount: number;
  compactedOperationCount: number;
  /** Oldest surviving envelope seq for the workspace (null when its log is empty). */
  oldestSeq: number | null;
  /** Envelopes pruned from this workspace's log (> 0 means a from-scratch replay is incomplete). */
  prunedEnvelopeCount: number;
  maxHlc: Hlc;
  restoreEpoch: number;
  latestSnapshotHlc: Hlc | null;
}

export function storedToEnvelope(row: StoredEnvelope): Envelope {
  const base = {
    id: row.id,
    protocolVersion: row.protocol_version,
    workspaceId: row.workspace_id,
    actorId: row.actor_id,
    deviceId: row.device_id,
    hlc: { physical: row.physical, logical: row.logical },
    affectedNodeIds: JSON.parse(row.affected_node_ids) as string[],
    opType: row.op_type,
    timestamp: row.timestamp,
    payload: JSON.parse(row.payload) as Envelope["payload"],
    ...(row.key_epoch === null ? {} : { keyEpoch: row.key_epoch }),
  };
  return (row.client === null ? base : { ...base, client: row.client }) as Envelope;
}

export class RelayStorage {
  private readonly db: Db;
  private readonly snapshotDir: string;
  /** Staging area for multipart snapshot uploads (snapshot-parts/<upload>/<index>). */
  private readonly partsDir: string;
  private readonly snapshotUploads = new Map<string, SnapshotUploadBinding>();

  constructor(dbPath: string, snapshotDir: string, partsDir?: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    mkdirSync(snapshotDir, { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(DDL);
    // Additive column migrations: relay.db may predate a column (CREATE TABLE
    // IF NOT EXISTS never alters an existing table).
    const assetColumns = new Set(
      (this.db.pragma('table_info("asset")') as { name: string }[]).map((c) => c.name),
    );
    if (!assetColumns.has("iv")) {
      this.db.exec("ALTER TABLE asset ADD COLUMN iv TEXT");
    }
    if (!assetColumns.has("key_epoch")) {
      this.db.exec("ALTER TABLE asset ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0");
    }
    const envelopeColumns = new Set(
      (this.db.pragma("table_info(envelope)") as { name: string }[]).map((c) => c.name),
    );
    if (!envelopeColumns.has("key_epoch")) {
      this.db.exec("ALTER TABLE envelope ADD COLUMN key_epoch INTEGER");
    }
    const snapshotColumns = new Set(
      (this.db.pragma('table_info("snapshot")') as { name: string }[]).map((c) => c.name),
    );
    if (!snapshotColumns.has("sealed")) {
      this.db.exec("ALTER TABLE snapshot ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0");
    }
    if (!snapshotColumns.has("key_epoch")) {
      this.db.exec("ALTER TABLE snapshot ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0");
    }
    // Backfill the first-seq baseline for workspaces that predate workspace_log.
    this.db.exec(
      `INSERT OR IGNORE INTO workspace_log (workspace_id, first_seq)
       SELECT workspace_id, MIN(seq) FROM envelope GROUP BY workspace_id`,
    );
    this.snapshotDir = snapshotDir;
    // Multipart-upload staging: wipe any stale part dirs left by a torn
    // upload (the commit never landed; the parts can never be addressed
    // again). Boot hygiene, mirroring the snapshot retention prune.
    this.partsDir = partsDir ?? join(dirname(snapshotDir), "snapshot-parts");
    mkdirSync(this.partsDir, { recursive: true });
    for (const entry of readdirSync(this.partsDir)) {
      rmSync(join(this.partsDir, entry), { recursive: true, force: true });
    }
  }

  // --- ingest ------------------------------------------------------------------

  /** Idempotent ingest: duplicate ids are silently ignored (WIRE.md POST /batch). */
  ingest(envelopes: Envelope[]): IngestResult {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO envelope
         (id, workspace_id, actor_id, device_id, client, physical, logical,
          affected_node_ids, op_type, payload, protocol_version, timestamp, key_epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const selectSeq = this.db.prepare("SELECT seq FROM envelope WHERE id = ?");
    const recordFirstSeq = this.db.prepare(
      `INSERT OR IGNORE INTO workspace_log (workspace_id, first_seq)
       SELECT workspace_id, MIN(seq) FROM envelope WHERE workspace_id = ? GROUP BY workspace_id`,
    );
    const savedIds: string[] = [];
    const seqs: Record<string, number> = {};
    const run = this.db.transaction(() => {
      for (const env of envelopes) {
        const result = insert.run(
          env.id,
          env.workspaceId,
          env.actorId,
          env.deviceId,
          env.client ?? null,
          env.hlc.physical,
          env.hlc.logical,
          JSON.stringify(env.affectedNodeIds),
          env.opType,
          JSON.stringify(env.payload),
          env.protocolVersion,
          env.timestamp,
          env.keyEpoch ?? null,
        );
        if (result.changes === 0) continue;
        const row = selectSeq.get(env.id) as { seq: number };
        savedIds.push(env.id);
        seqs[env.id] = row.seq;
      }
      for (const workspaceId of new Set(envelopes.map((env) => env.workspaceId))) {
        recordFirstSeq.run(workspaceId);
      }
    });
    run();
    return { savedIds, seqs };
  }

  hasEnvelope(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM envelope WHERE id = ?").get(id) !== undefined;
  }

  // --- catch-up ------------------------------------------------------------------

  /**
   * Envelopes with seq > afterSeq, ascending. `nextAfterSeq` covers the tail
   * of every page (the final page advances HTTP-only clients past the tail);
   * `totalRemaining` counts all rows after afterSeq, this page included.
   */
  catchUp(workspaceId: string, afterSeq: number, limit: number): CatchUpPage {
    const totalRemaining = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM envelope WHERE workspace_id = ? AND seq > ?")
        .get(workspaceId, afterSeq) as { n: number }
    ).n;
    const rows = this.db
      .prepare(
        "SELECT * FROM envelope WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(workspaceId, afterSeq, limit) as unknown as StoredEnvelope[];
    const last = rows[rows.length - 1];
    return {
      envelopes: rows.map(storedToEnvelope),
      nextAfterSeq: last ? last.seq : null,
      hasMore: totalRemaining > rows.length,
      totalRemaining,
    };
  }

  /** All envelopes of a workspace in seq order (hydration replay). */
  allEnvelopes(workspaceId: string): Envelope[] {
    const rows = this.db
      .prepare("SELECT * FROM envelope WHERE workspace_id = ? ORDER BY seq ASC")
      .all(workspaceId) as unknown as StoredEnvelope[];
    return rows.map(storedToEnvelope);
  }

  latestSeq(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT MAX(seq) AS seq FROM envelope WHERE workspace_id = ?")
      .get(workspaceId) as { seq: number | null };
    return row.seq ?? 0;
  }

  envelopeCount(workspaceId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM envelope WHERE workspace_id = ?")
        .get(workspaceId) as { n: number }
    ).n;
  }

  /** Oldest surviving envelope seq for the workspace (null when its log is empty). */
  oldestSeq(workspaceId: string): number | null {
    const row = this.db
      .prepare("SELECT MIN(seq) AS seq FROM envelope WHERE workspace_id = ?")
      .get(workspaceId) as { seq: number | null };
    return row.seq ?? null;
  }

  /**
   * Envelopes pruned from this workspace's log. Combines the compaction
   * ledger (`pruned = 1` segments) with head-gap detection against the
   * workspace's recorded first_seq, so a direct-SQL head prune that bypassed
   * compaction_segment is still reported. Zero means nothing was pruned.
   */
  prunedEnvelopeCount(workspaceId: string): number {
    const state = this.db
      .prepare("SELECT first_seq, pruned_count FROM workspace_log WHERE workspace_id = ?")
      .get(workspaceId) as { first_seq: number; pruned_count: number } | undefined;
    if (state === undefined) return 0;
    const oldest = this.oldestSeq(workspaceId);
    const headLoss = oldest === null ? 1 : Math.max(0, oldest - state.first_seq);
    return Math.max(state.pruned_count, headLoss);
  }

  /** True when any surviving log envelope carries the E2EE `$e` payload slot. */
  hasEncryptedEnvelopes(workspaceId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM envelope WHERE workspace_id = ? AND substr(payload, 1, 6) = '{"$e":' LIMIT 1`,
        )
        .get(workspaceId) !== undefined
    );
  }

  private hasWorkspaceKey(workspaceId: string): boolean {
    const table = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_key'")
      .get();
    if (table === undefined) return false;
    return (
      this.db.prepare("SELECT 1 FROM workspace_key WHERE workspace_id = ?").get(workspaceId) !==
      undefined
    );
  }

  /** True when the workspace carries a custody key, sealed checkpoint, or sealed envelopes. */
  isSealedWorkspace(workspaceId: string): boolean {
    return (
      this.hasWorkspaceKey(workspaceId) ||
      this.latestSnapshot(workspaceId)?.sealed === 1 ||
      this.hasEncryptedEnvelopes(workspaceId)
    );
  }

  /** Every workspace id the relay log carries (the --all migrations' target set). */
  listWorkspaceIds(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT workspace_id FROM envelope ORDER BY workspace_id")
      .all() as Array<{ workspace_id: string }>;
    return rows.map((row) => row.workspace_id);
  }

  /** Highest HLC observed in the workspace log. */
  maxHlc(workspaceId: string): Hlc {
    const row = this.db
      .prepare(
        `SELECT physical, logical FROM envelope WHERE workspace_id = ?
         ORDER BY physical DESC, logical DESC LIMIT 1`,
      )
      .get(workspaceId) as { physical: number; logical: number } | undefined;
    return row ?? { physical: 0, logical: 0 };
  }

  /** Highest HLC observed across the whole log (server clock seeding). */
  globalMaxHlc(): Hlc {
    const row = this.db
      .prepare("SELECT physical, logical FROM envelope ORDER BY physical DESC, logical DESC LIMIT 1")
      .get() as { physical: number; logical: number } | undefined;
    return row ?? { physical: 0, logical: 0 };
  }

  // --- restore epoch --------------------------------------------------------------

  restoreEpoch(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT epoch FROM restore_epoch WHERE workspace_id = ?")
      .get(workspaceId) as { epoch: number } | undefined;
    return row?.epoch ?? 0;
  }

  /** Simulated backup restore: bumps the epoch (clients wipe + resync) and
   *  voids the workspace's snapshots — a bumped epoch means the log no longer
   *  matches the checkpoints (the repair's whole point), and a stale image
   * kept in place would be re-restored after every client wipe (   *  an epoch bump alone left a poisoned checkpoint being served, and the
   *  wipe+restore cycle re-poisoned every client). Rows + files together, the
   *  saveSnapshot retention idiom. */
  bumpRestoreEpoch(workspaceId: string): number {
    this.db
      .prepare(
        `INSERT INTO restore_epoch (workspace_id, epoch) VALUES (?, 1)
         ON CONFLICT(workspace_id) DO UPDATE SET epoch = epoch + 1`,
      )
      .run(workspaceId);
    const stale = this.db
      .prepare("SELECT id FROM snapshot WHERE workspace_id = ?")
      .all(workspaceId) as Array<{ id: string }>;
    const dropRow = this.db.prepare("DELETE FROM snapshot WHERE id = ?");
    for (const row of stale) {
      dropRow.run(row.id);
      try {
        unlinkSync(this.snapshotPath(row.id));
      } catch {
        // File already gone — the row was the last reference.
      }
    }
    return this.restoreEpoch(workspaceId);
  }

  // --- snapshots --------------------------------------------------------------

  private snapshotPath(snapshotId: string): string {
    return join(this.snapshotDir, `${snapshotId}.db`);
  }

  saveSnapshot(
    workspaceId: string,
    snapshotId: string,
    hlc: Hlc,
    upToSeq: number,
    bytes: Buffer,
    keyEpoch = 0,
  ): void {
    if (bytes.length === 0) {
      throw new SnapshotGuardError("refusing to save an empty snapshot image");
    }
    const previous = this.latestSnapshot(workspaceId);
    if (previous !== null && upToSeq < previous.up_to_seq) {
      throw new SnapshotGuardError(
        `refusing to replace snapshot ${previous.id} at sequence ${previous.up_to_seq} with an older checkpoint at sequence ${upToSeq}`,
      );
    }

    const path = this.snapshotPath(snapshotId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    this.db
      .prepare(
        `INSERT INTO snapshot (id, workspace_id, hlc_physical, hlc_logical, up_to_seq, size, sealed, key_epoch, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(snapshotId, workspaceId, hlc.physical, hlc.logical, upToSeq, bytes.length, keyEpoch, new Date().toISOString());
    // Snapshot retention:
    // a snapshot is a FULL derived checkpoint and only the newest per
    // workspace is ever served (latestSnapshot hydration); older ones are
    // pure waste (418 personal snapshots had piled up; nothing references
    // them — the log is the authority). Prune them at save time, in the same
    // transaction, rows + files together — only after the incoming image
    // passed the empty-image and monotonic-watermark guards above.
    const stale = this.db
      .prepare("SELECT id FROM snapshot WHERE workspace_id = ? AND id != ?")
      .all(workspaceId, snapshotId) as Array<{ id: string }>;
    const dropRow = this.db.prepare("DELETE FROM snapshot WHERE id = ?");
    for (const row of stale) {
      dropRow.run(row.id);
      try {
        unlinkSync(this.snapshotPath(row.id));
      } catch {
        // File already gone — the row was the last reference.
      }
    }
  }

  latestSnapshot(workspaceId: string): SnapshotRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM snapshot WHERE workspace_id = ? ORDER BY up_to_seq DESC, id DESC LIMIT 1`,
      )
      .get(workspaceId) as SnapshotRow | undefined;
    return row ?? null;
  }

  snapshotById(snapshotId: string): SnapshotRow | null {
    const row = this.db
      .prepare("SELECT * FROM snapshot WHERE id = ?")
      .get(snapshotId) as SnapshotRow | undefined;
    return row ?? null;
  }

  readSnapshotData(snapshotId: string): Buffer | null {
    const path = this.snapshotPath(snapshotId);
    if (!existsSync(path)) return null;
    return readFileSync(path);
  }

  snapshotCount(workspaceId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM snapshot WHERE workspace_id = ?")
        .get(workspaceId) as { n: number }
    ).n;
  }

  // --- multipart snapshot uploads (part + commit, WIRE.md) ------------------------

  snapshotUploadBinding(uploadId: string): SnapshotUploadBinding | null {
    return this.snapshotUploads.get(uploadId) ?? null;
  }

  /**
   * PUT /snapshot/data/part: stage one chunk under the upload id. The first
   * part binds the upload to its producer; later parts must repeat that exact
   * binding. The 'wx' flag makes a duplicate index fail loud (EEXIST).
   */
  saveSnapshotPart(uploadId: string, binding: SnapshotUploadBinding, index: number, bytes: Buffer): void {
    const existing = this.snapshotUploads.get(uploadId);
    if (
      existing !== undefined &&
      (existing.workspaceId !== binding.workspaceId ||
        existing.principalId !== binding.principalId ||
        existing.upToSeq !== binding.upToSeq)
    ) {
      throw new SnapshotUploadError("binding_mismatch", "snapshot upload binding does not match its first part");
    }
    if (existing === undefined) this.snapshotUploads.set(uploadId, binding);
    const dir = join(this.partsDir, uploadId);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, String(index)), bytes, { flag: "wx" });
    } catch (error) {
      if (existing === undefined) {
        this.snapshotUploads.delete(uploadId);
        rmSync(dir, { recursive: true, force: true });
      }
      if ((error as { code?: string }).code === "EEXIST") {
        throw new SnapshotUploadError("duplicate_part", `duplicate snapshot part ${index} for upload ${uploadId}`);
      }
      throw error;
    }
  }

  /** The staged part indexes for an upload (empty when unknown/torn). */
  listSnapshotPartIndexes(uploadId: string): number[] {
    const dir = join(this.partsDir, uploadId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .map((name) => Number(name))
      .filter((n) => Number.isInteger(n) && n >= 0)
      .sort((a, b) => a - b);
  }

  /** The upload's parts 0..count-1 in order; throws when a part is missing. */
  readSnapshotParts(uploadId: string, count: number): Buffer[] {
    const dir = join(this.partsDir, uploadId);
    if (!existsSync(dir)) throw new Error(`unknown upload ${uploadId}`);
    const chunks: Buffer[] = [];
    for (let index = 0; index < count; index += 1) {
      const path = join(dir, String(index));
      if (!existsSync(path)) throw new Error(`missing snapshot part ${index} for upload ${uploadId}`);
      chunks.push(readFileSync(path));
    }
    return chunks;
  }

  deleteSnapshotParts(uploadId: string): void {
    this.snapshotUploads.delete(uploadId);
    rmSync(join(this.partsDir, uploadId), { recursive: true, force: true });
  }

  private recordPruned(workspaceId: string, count: number): void {
    if (count <= 0) return;
    this.db
      .prepare(
        `INSERT INTO workspace_log (workspace_id, first_seq, pruned_count)
         VALUES (?, COALESCE((SELECT MIN(seq) FROM envelope WHERE workspace_id = ?), 0), ?)
         ON CONFLICT(workspace_id) DO UPDATE SET pruned_count = pruned_count + excluded.pruned_count`,
      )
      .run(workspaceId, workspaceId, count);
  }

  // --- operator prune (admin route) ------------------------------------------------

  /**
   * Delete envelopes covered by a stored snapshot's watermark, keeping a
   * retention tail: only rows with seq <= upToSeq AND physical < cutoffPhysical
   * are removed (the tail keeps recent value-history readable). The snapshot
   * row is the safety proof — its sealed bytes rebuild everything pruned —
   * so the caller (the admin route) must resolve the watermark from
   * latestSnapshot, never from client input. Records a compaction_segment
   * row like the WIRE.md compact path.
   */
  pruneEnvelopes(
    workspaceId: string,
    segmentId: string,
    upToSeq: number,
    cutoffPhysical: number,
  ): { prunedCount: number; keptCount: number } {
    const covered = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM envelope WHERE workspace_id = ? AND seq <= ? AND physical < ?",
      )
      .get(workspaceId, upToSeq, cutoffPhysical) as { n: number };
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO compaction_segment
             (id, workspace_id, up_to_hlc_physical, up_to_hlc_logical, operation_count, pruned, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(segmentId, workspaceId, cutoffPhysical, 0, covered.n, new Date().toISOString());
      this.recordPruned(workspaceId, covered.n);
      this.db
        .prepare("DELETE FROM envelope WHERE workspace_id = ? AND seq <= ? AND physical < ?")
        .run(workspaceId, upToSeq, cutoffPhysical);
    });
    run();
    return { prunedCount: covered.n, keptCount: this.envelopeCount(workspaceId) };
  }

  /** Reclaim free pages after a prune (delete alone never shrinks the file). */
  vacuum(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.exec("VACUUM");
  }

  // --- stats ----------------------------------------------------------------------

  stats(workspaceId: string): RelayStats {
    const max = this.maxHlc(workspaceId);
    const snap = this.latestSnapshot(workspaceId);
    const compacted = (
      this.db
        .prepare(
          "SELECT COALESCE(SUM(operation_count), 0) AS n FROM compaction_segment WHERE workspace_id = ?",
        )
        .get(workspaceId) as { n: number }
    ).n;
    return {
      envelopeCount: this.envelopeCount(workspaceId),
      snapshotCount: this.snapshotCount(workspaceId),
      compactedOperationCount: compacted,
      oldestSeq: this.oldestSeq(workspaceId),
      prunedEnvelopeCount: this.prunedEnvelopeCount(workspaceId),
      maxHlc: max,
      restoreEpoch: this.restoreEpoch(workspaceId),
      latestSnapshotHlc: snap ? { physical: snap.hlc_physical, logical: snap.hlc_logical } : null,
    };
  }

  // --- asset index (CAS bookkeeping) -------------------------------------------------

  recordAsset(asset: {
    assetId: string;
    workspaceId: string;
    hash: string;
    mimeType: string;
    size: number;
    originalName: string;
    uploadedAt: string;
    /** b64u 12-byte GCM nonce for sealed blobs; null = plaintext. */
    iv?: string | null;
    keyEpoch?: number;
  }): void {
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO asset (asset_id, workspace_id, hash, mime_type, size, original_name, uploaded_at, iv, key_epoch)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          asset.assetId,
          asset.workspaceId,
          asset.hash,
          asset.mimeType,
          asset.size,
          asset.originalName,
          asset.uploadedAt,
          asset.iv ?? null,
          asset.keyEpoch ?? 0,
        );
      this.db
        .prepare(
          `INSERT INTO asset_ref (hash, refs_count) VALUES (?, 1)
           ON CONFLICT(hash) DO UPDATE SET refs_count = refs_count + 1`,
        )
        .run(asset.hash);
    });
    run();
  }

  assetById(assetId: string):
    | {
        assetId: string;
        workspaceId: string;
        hash: string;
        mimeType: string;
        size: number;
        originalName: string;
        iv: string | null;
        keyEpoch: number;
      }
    | null {
    const row = this.db
      .prepare("SELECT * FROM asset WHERE asset_id = ?")
      .get(assetId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      assetId: row.asset_id as string,
      workspaceId: row.workspace_id as string,
      hash: row.hash as string,
      mimeType: row.mime_type as string,
      size: row.size as number,
      iv: (row.iv as string | null | undefined) ?? null,
      keyEpoch: (row.key_epoch as number | null | undefined) ?? 0,
      originalName: row.original_name as string,
    };
  }

  assetRefs(hash: string): number {
    const row = this.db.prepare("SELECT refs_count FROM asset_ref WHERE hash = ?").get(hash) as
      | { refs_count: number }
      | undefined;
    return row?.refs_count ?? 0;
  }

  listAssets(workspaceId: string, limit: number): Array<{
    assetId: string;
    hash: string;
    mimeType: string;
    size: number;
    originalName: string;
    uploadedAt: string;
    keyEpoch: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT asset_id, hash, mime_type, size, original_name, uploaded_at, key_epoch
         FROM asset WHERE workspace_id = ? ORDER BY uploaded_at DESC, asset_id DESC LIMIT ?`,
      )
      .all(workspaceId, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      assetId: row.asset_id as string,
      hash: row.hash as string,
      mimeType: row.mime_type as string,
      size: row.size as number,
      originalName: row.original_name as string,
      uploadedAt: row.uploaded_at as string,
      keyEpoch: (row.key_epoch as number | null | undefined) ?? 0,
    }));
  }

  assetCount(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM asset WHERE workspace_id = ?")
      .get(workspaceId) as { n: number };
    return row.n;
  }

  /** Wipe everything stored for a workspace (workspace deletion). */
  deleteWorkspaceData(workspaceId: string): void {
    const snapshots = this.db
      .prepare("SELECT id FROM snapshot WHERE workspace_id = ?")
      .all(workspaceId) as { id: string }[];
    for (const snapshot of snapshots) {
      try {
        unlinkSync(this.snapshotPath(snapshot.id));
      } catch {
        // Blob already gone.
      }
    }
    // asset_ref is keyed by hash globally (no workspace_id): collect the
    // hashes this workspace referenced so their ref counts can be recomputed
    // after its asset rows go away.
    const hashes = (
      this.db
        .prepare("SELECT DISTINCT hash FROM asset WHERE workspace_id = ?")
        .all(workspaceId) as { hash: string }[]
    ).map((row) => row.hash);
    const run = this.db.transaction(() => {
      for (const table of [
        "envelope",
        "snapshot",
        "compaction_segment",
        "asset",
        "restore_epoch",
        "workspace_log",
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(workspaceId);
      }
      for (const hash of hashes) {
        const remaining = (
          this.db.prepare("SELECT COUNT(*) AS n FROM asset WHERE hash = ?").get(hash) as {
            n: number;
          }
        ).n;
        if (remaining === 0) {
          this.db.prepare("DELETE FROM asset_ref WHERE hash = ?").run(hash);
        }
      }
    });
    run();
  }

  close(): void {
    this.db.close();
  }
}
