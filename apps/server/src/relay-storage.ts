/**
 * Relay envelope log on SQLite (better-sqlite3, one file per server:
 * <dataDir>/relay.db).
 *
 *  - envelope table: one row per accepted v4 SEALED envelope stub. `seq` is
 *    the server-assigned ordering authority (INTEGER PRIMARY KEY
 *    AUTOINCREMENT); `id` is UNIQUE so INSERT OR IGNORE makes ingest
 *    idempotent (retry-safe). Only { workspace_id, key_epoch, key_id?,
 *    payload: {$e}, protocol_version, received_at, byte_size } are stored —
 *    actor/device/HLC/opType/affectedNodeIds live inside the seal.
 *  - restore_epoch: per-workspace counter; a change tells clients to wipe
 *    local state and resync (backup restores bump it).
 *  - snapshot rows + blob files under <dataDir>/snapshots/<ws>/<id>.db:
 *    opaque SEALED client checkpoints stamped with key_epoch + up_to_seq.
 *  - compaction_segment rows: prune bookkeeping for POST /api/admin/prune.
 *  - workspace_log: per-workspace first_seq + pruned_count baseline (seqs are
 *    server-wide across workspaces) powering oldestSeq / prunedEnvelopeCount.
 */

import { createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished, pipeline } from "node:stream/promises";

import Database from "better-sqlite3";
import { PROTOCOL_VERSION, type WireEnvelope } from "@notees/protocol";

import { RELAY_DDL } from "./relay-schema.js";
import { ensureRelayV4SchemaSync } from "./relay-v4-upgrade.js";

type Db = InstanceType<typeof Database>;

/** Thrown when a snapshot write is refused (empty image). */
export class SnapshotGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export { RELAY_DDL } from "./relay-schema.js";

export interface StoredEnvelope {
  seq: number;
  id: string;
  workspace_id: string;
  key_epoch: number;
  key_id: string | null;
  payload: string;
  protocol_version: number;
  received_at: number;
  byte_size: number;
}

export interface SnapshotRow {
  id: string;
  workspace_id: string;
  key_epoch: number;
  up_to_seq: number;
  store_schema_version: number | null;
  size: number;
  sealed: number;
  created_at: string;
}

export interface IngestResult {
  savedIds: string[];
  /** envelope id → server-assigned seq (saved envelopes only). */
  seqs: Record<string, number>;
}

export interface CatchUpPage {
  envelopes: WireEnvelope[];
  /** Exact server-assigned seq per envelope id (same map WS ops frames carry). */
  seqs: Record<string, number>;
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
  /** Newest server-assigned seq for the workspace (0 when its log is empty). */
  latestSeq: number;
  /** Envelopes pruned from this workspace's log (> 0 means a from-scratch replay is incomplete). */
  prunedEnvelopeCount: number;
  restoreEpoch: number;
  latestSnapshotSeq: number | null;
  latestSnapshotKeyEpoch: number | null;
  /** Canonical checkpoint format version (null on pre-canonical checkpoints). */
  storeSchemaVersion: number | null;
  /** Pre-v4 envelopes archived by the relay migration awaiting client re-checkpoint. */
  legacyEnvelopeCount: number;
}

/** One archived pre-v4 envelope row (clear v3 metadata + sealed `$e` payload). */
export interface LegacyEnvelopeRow {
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

export interface LegacyCatchUpEntry {
  seq: number;
  id: string;
  workspaceId: string;
  keyEpoch: number;
  actorId: string;
  deviceId: string;
  client?: string;
  hlc: { physical: number; logical: number };
  timestamp: string;
  opType: string;
  affectedNodeIds: string[];
  payload: unknown;
}

export function storedToLegacyEntry(row: LegacyEnvelopeRow): LegacyCatchUpEntry {
  return {
    seq: row.seq,
    id: row.id,
    workspaceId: row.workspace_id,
    keyEpoch: row.key_epoch ?? 0,
    actorId: row.actor_id,
    deviceId: row.device_id,
    ...(row.client !== null ? { client: row.client } : {}),
    hlc: { physical: row.physical, logical: row.logical },
    timestamp: row.timestamp,
    opType: row.op_type,
    affectedNodeIds: JSON.parse(row.affected_node_ids) as string[],
    payload: JSON.parse(row.payload) as unknown,
  };
}

export function storedToEnvelope(row: StoredEnvelope): WireEnvelope {
  if (row.protocol_version !== PROTOCOL_VERSION) {
    throw new Error(`envelope ${row.id} carries protocolVersion ${row.protocol_version}, expected ${PROTOCOL_VERSION}`);
  }
  return {
    id: row.id,
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: row.workspace_id,
    keyEpoch: row.key_epoch,
    ...(row.key_id !== null ? { keyId: row.key_id } : {}),
    payload: JSON.parse(row.payload) as WireEnvelope["payload"],
  };
}

export class RelayStorage {
  private readonly db: Db;
  private readonly snapshotDir: string;
  /** Staging area for multipart snapshot uploads (snapshot-parts/<upload>/<index>). */
  private readonly partsDir: string;

  constructor(dbPath: string, snapshotDir: string, partsDir?: string, options: { autoMigrate?: boolean } = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    mkdirSync(snapshotDir, { recursive: true });
    ensureRelayV4SchemaSync(dbPath, snapshotDir, {
      autoMigrate: options.autoMigrate ?? true,
      log: (message) => console.error(`[notees-sync] ${message}`),
    });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    for (const [table, retiredColumn] of [
      ["envelope", "op_type"],
      ["snapshot", "hlc_physical"],
      ["compaction_segment", "up_to_hlc_physical"],
    ] as const) {
      const columns = this.db.pragma(`table_info("${table}")`) as { name: string }[];
      if (columns.some((column) => column.name === retiredColumn)) {
        this.db.close();
        throw new Error(
          `relay.db uses the retired pre-v4 ${table} schema (${retiredColumn}) — protocol v4 has no automatic in-place migration. ` +
            "Stop the stack, back up relay.db + snapshots/, and run scripts/migrate-relay-to-v4.mts " +
            "(--data-dir <data-dir> --apply, which preserves accounts, wrapped keys, and sealed snapshots) — " +
            "or restore a sealed v4 checkpoint. Do NOT delete relay.db on a host with live accounts or keys.",
        );
      }
    }
    this.db.exec(RELAY_DDL);
    // A stored checkpoint watermark proves the server-wide envelope seq once
    // reached that number. If the global sequence counter now sits below a
    // checkpoint, the log was reset/rewound without a restore_epoch bump —
    // every client past the new head would pull zero rows and stall silently.
    const rewound = this.db
      .prepare(
        `WITH known AS (
           SELECT MAX(
             COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'envelope'), 0),
             COALESCE((SELECT MAX(seq) FROM envelope), 0),
             COALESCE((SELECT MAX(seq) FROM legacy_envelope_v3), 0)
           ) AS maxSeq
         )
         SELECT s.workspace_id AS workspaceId, s.up_to_seq AS upToSeq, known.maxSeq AS maxSeq
         FROM snapshot s, known
         WHERE s.up_to_seq > known.maxSeq
         ORDER BY s.up_to_seq DESC LIMIT 1`,
      )
      .get() as { workspaceId: string; upToSeq: number; maxSeq: number } | undefined;
    if (rewound !== undefined) {
      this.db.close();
      throw new Error(
        `relay envelope log was rewound below a stored checkpoint: workspace ${rewound.workspaceId} has a snapshot at seq ${rewound.upToSeq}, ` +
          `but the relay's highest envelope seq is ${rewound.maxSeq}. ` +
          "Restoring or resetting the log without bumping restore_epoch silently stalls every client past the new head. " +
          "Restore the missing log or bump restore_epoch (dropping the stale checkpoint) before starting the server.",
      );
    }
    const assetColumns = new Set(
      (this.db.pragma('table_info("asset")') as { name: string }[]).map((c) => c.name),
    );
    if (!assetColumns.has("iv")) {
      this.db.exec("ALTER TABLE asset ADD COLUMN iv TEXT");
    }
    if (!assetColumns.has("key_epoch")) {
      this.db.exec("ALTER TABLE asset ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0");
    }
    const snapshotColumns = new Set(
      (this.db.pragma('table_info("snapshot")') as { name: string }[]).map((c) => c.name),
    );
    if (!snapshotColumns.has("store_schema_version")) {
      this.db.exec("ALTER TABLE snapshot ADD COLUMN store_schema_version INTEGER");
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
  ingest(envelopes: WireEnvelope[], receivedAt = Date.now()): IngestResult {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO envelope
         (id, workspace_id, key_epoch, key_id, payload, protocol_version, received_at, byte_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
        const payloadJson = JSON.stringify(env.payload);
        const result = insert.run(
          env.id,
          env.workspaceId,
          env.keyEpoch,
          env.keyId ?? null,
          payloadJson,
          env.protocolVersion,
          receivedAt,
          Buffer.byteLength(payloadJson),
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
    const envelopes = rows.map(storedToEnvelope);
    return {
      envelopes,
      seqs: Object.fromEntries(envelopes.map((env, i) => [env.id, rows[i]!.seq])),
      nextAfterSeq: last ? last.seq : null,
      hasMore: totalRemaining > rows.length,
      totalRemaining,
    };
  }

  /**
   * Key-scoped catch-up for live read-only subtree share links: returns ONLY
   * envelopes whose clear `key_id` names the shared subtree key, in ascending
   * seq order. Out-of-subtree (workspace-epoch) envelopes never leave the relay.
   */
  catchUpByKeyId(workspaceId: string, keyId: string, afterSeq: number, limit: number): CatchUpPage {
    const totalRemaining = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM envelope WHERE workspace_id = ? AND key_id = ? AND seq > ?")
        .get(workspaceId, keyId, afterSeq) as { n: number }
    ).n;
    const rows = this.db
      .prepare(
        "SELECT * FROM envelope WHERE workspace_id = ? AND key_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(workspaceId, keyId, afterSeq, limit) as unknown as StoredEnvelope[];
    const last = rows[rows.length - 1];
    const envelopes = rows.map(storedToEnvelope);
    return {
      envelopes,
      seqs: Object.fromEntries(envelopes.map((env, i) => [env.id, rows[i]!.seq])),
      nextAfterSeq: last ? last.seq : null,
      hasMore: totalRemaining > rows.length,
      totalRemaining,
    };
  }

  /** All envelopes of a workspace in seq order. */
  allEnvelopes(workspaceId: string): WireEnvelope[] {
    const rows = this.db
      .prepare("SELECT * FROM envelope WHERE workspace_id = ? ORDER BY seq ASC")
      .all(workspaceId) as unknown as StoredEnvelope[];
    return rows.map(storedToEnvelope);
  }

  latestSeq(workspaceId: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(seq) AS seq FROM (
           SELECT seq FROM envelope WHERE workspace_id = ?
           UNION ALL
           SELECT seq FROM legacy_envelope_v3 WHERE workspace_id = ?
         )`,
      )
      .get(workspaceId, workspaceId) as { seq: number | null };
    return row.seq ?? 0;
  }

  /** Pre-v4 envelopes archived by the v4 migration (awaiting client re-checkpoint). */
  legacyEnvelopeCount(workspaceId: string): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS n FROM legacy_envelope_v3 WHERE workspace_id = ?").get(workspaceId) as {
        n: number;
      }
    ).n;
  }

  legacyMaxSeq(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT MAX(seq) AS seq FROM legacy_envelope_v3 WHERE workspace_id = ?")
      .get(workspaceId) as { seq: number | null };
    return row.seq ?? 0;
  }

  /** Member-only page of archived pre-v4 envelopes in ascending seq order. */
  catchUpLegacy(
    workspaceId: string,
    afterSeq: number,
    limit: number,
  ): { envelopes: LegacyCatchUpEntry[]; nextAfterSeq: number | null; hasMore: boolean; totalRemaining: number } {
    const totalRemaining = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM legacy_envelope_v3 WHERE workspace_id = ? AND seq > ?")
        .get(workspaceId, afterSeq) as { n: number }
    ).n;
    const rows = this.db
      .prepare("SELECT * FROM legacy_envelope_v3 WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(workspaceId, afterSeq, limit) as unknown as LegacyEnvelopeRow[];
    const last = rows[rows.length - 1];
    return {
      envelopes: rows.map(storedToLegacyEntry),
      nextAfterSeq: last ? last.seq : null,
      hasMore: rows.length < totalRemaining,
      totalRemaining,
    };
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

  /** Every workspace id the relay log carries. */
  listWorkspaceIds(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT workspace_id FROM envelope ORDER BY workspace_id")
      .all() as Array<{ workspace_id: string }>;
    return rows.map((row) => row.workspace_id);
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
    keyEpoch: number,
    upToSeq: number,
    bytes: Buffer,
    storeSchemaVersion: number | null = null,
  ): void {
    if (bytes.length === 0) {
      throw new SnapshotGuardError("refusing to save an empty snapshot image");
    }

    const path = this.snapshotPath(snapshotId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    this.recordSnapshotRow(workspaceId, snapshotId, keyEpoch, upToSeq, bytes.length, storeSchemaVersion);
  }

  /** Atomic file-based snapshot save: moves a staged image into place without loading it into RAM. */
  async saveSnapshotFromFile(
    workspaceId: string,
    snapshotId: string,
    keyEpoch: number,
    upToSeq: number,
    sourcePath: string,
    storeSchemaVersion: number | null = null,
  ): Promise<void> {
    const info = await stat(sourcePath);
    if (info.size === 0) {
      throw new SnapshotGuardError("refusing to save an empty snapshot image");
    }
    const path = this.snapshotPath(snapshotId);
    mkdirSync(dirname(path), { recursive: true });
    await rename(sourcePath, path);
    this.recordSnapshotRow(workspaceId, snapshotId, keyEpoch, upToSeq, info.size, storeSchemaVersion);
  }

  /** Temp staging path inside the snapshot directory (same filesystem as final snapshots). */
  stagingSnapshotPath(token: string): string {
    return join(this.snapshotDir, `.staging-${token}.sealed`);
  }

  /** Path + byte size of a stored snapshot image, or null when missing. */
  snapshotFileInfo(snapshotId: string): { path: string; size: number } | null {
    const path = this.snapshotPath(snapshotId);
    if (!existsSync(path)) return null;
    return { path, size: statSync(path).size };
  }

  private recordSnapshotRow(
    workspaceId: string,
    snapshotId: string,
    keyEpoch: number,
    upToSeq: number,
    size: number,
    storeSchemaVersion: number | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO snapshot (id, workspace_id, key_epoch, up_to_seq, size, sealed, store_schema_version, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(snapshotId, workspaceId, keyEpoch, upToSeq, size, storeSchemaVersion, new Date().toISOString());
    // A sealed checkpoint covering the archived pre-v4 range supersedes those
    // rows: any member client re-checkpointed the workspace, so every future
    // device bootstraps from this checkpoint instead.
    if (upToSeq >= this.legacyMaxSeq(workspaceId)) {
      this.db.prepare("DELETE FROM legacy_envelope_v3 WHERE workspace_id = ? AND seq <= ?").run(workspaceId, upToSeq);
    }
    // Snapshot retention:
    // a snapshot is a FULL derived checkpoint and only the newest per
    // workspace is ever served (latestSnapshot hydration); older ones are
    // pure waste (418 personal snapshots had piled up; nothing references
    // them — the log is the authority). Prune them at save time, in the same
    // transaction, rows + files together — ONLY after the incoming image
    // passed the sealed-lineage and sanity gates above.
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

  snapshotCount(workspaceId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM snapshot WHERE workspace_id = ?")
        .get(workspaceId) as { n: number }
    ).n;
  }

  // --- multipart snapshot uploads (part + commit, WIRE.md) ------------------------

  /**
   * PUT /snapshot/data/part: stage one chunk under the upload id. The
   * 'wx' flag makes a duplicate index fail loud (EEXIST) — a committed
   * window must never be silently overwritten.
   */
  /** Publishes a fully streamed temp part exclusively (duplicate index fails EEXIST). */
  publishSnapshotPart(uploadId: string, index: number, tempPath: string): void {
    const dir = join(this.partsDir, uploadId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, String(index));
    linkSync(tempPath, target);
  }

  /** Streams parts 0..count-1 sequentially into destinationPath and returns total size. */
  async concatenateSnapshotPartsToFile(uploadId: string, count: number, destinationPath: string): Promise<number> {
    const dir = join(this.partsDir, uploadId);
    if (!existsSync(dir)) throw new Error(`unknown upload ${uploadId}`);
    const out = createWriteStream(destinationPath);
    try {
      for (let index = 0; index < count; index += 1) {
        const path = join(dir, String(index));
        if (!existsSync(path)) throw new Error(`missing snapshot part ${index} for upload ${uploadId}`);
        await pipeline(createReadStream(path), out, { end: false });
      }
      out.end();
      await finished(out);
    } catch (error) {
      out.destroy();
      try {
        rmSync(destinationPath, { force: true });
      } catch {
        // Best-effort partial cleanup.
      }
      throw error;
    }
    return (await stat(destinationPath)).size;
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

  deleteSnapshotParts(uploadId: string): void {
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
   * retention tail: only rows with seq <= upToSeq AND received_at < cutoffReceivedAt
   * are removed (the tail keeps recent history readable). The snapshot
   * row is the safety proof — its sealed bytes rebuild everything pruned —
   * so the caller (the admin route) must resolve the watermark from
   * latestSnapshot, never from client input. Records a compaction_segment
   * row for the prune ledger.
   */
  pruneEnvelopes(
    workspaceId: string,
    segmentId: string,
    upToSeq: number,
    cutoffReceivedAt: number,
  ): { prunedCount: number; keptCount: number } {
    const covered = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM envelope WHERE workspace_id = ? AND seq <= ? AND received_at <= ?",
      )
      .get(workspaceId, upToSeq, cutoffReceivedAt) as { n: number };
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO compaction_segment
             (id, workspace_id, up_to_seq, cutoff_received_at, operation_count, pruned, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(segmentId, workspaceId, upToSeq, cutoffReceivedAt, covered.n, new Date().toISOString());
      this.recordPruned(workspaceId, covered.n);
      this.db
        .prepare("DELETE FROM envelope WHERE workspace_id = ? AND seq <= ? AND received_at <= ?")
        .run(workspaceId, upToSeq, cutoffReceivedAt);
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
      latestSeq: this.latestSeq(workspaceId),
      prunedEnvelopeCount: this.prunedEnvelopeCount(workspaceId),
      restoreEpoch: this.restoreEpoch(workspaceId),
      latestSnapshotSeq: snap?.up_to_seq ?? null,
      latestSnapshotKeyEpoch: snap?.key_epoch ?? null,
      storeSchemaVersion: snap?.store_schema_version ?? null,
      legacyEnvelopeCount: this.legacyEnvelopeCount(workspaceId),
    };
  }

  // --- asset index (CAS bookkeeping) -------------------------------------------------

  /** True once the workspace holds v4 sealed envelopes or a sealed checkpoint. */
  isSealedWorkspace(workspaceId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM envelope WHERE workspace_id = ? AND protocol_version = 4 LIMIT 1")
      .get(workspaceId);
    if (row !== undefined) return true;
    return this.latestSnapshot(workspaceId)?.sealed === 1;
  }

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
      originalName: row.original_name as string,
      keyEpoch: (row.key_epoch as number | undefined) ?? 0,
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
      keyEpoch: (row.key_epoch as number | undefined) ?? 0,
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
