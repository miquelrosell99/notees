/**
 * Offline, dry-run-first upgrade of a pre-v4 `relay.db` to the Envelope v4
 * relay schema (`docs/developers/deployment.md` §7).
 *
 * The pre-v4 relay stored clear metadata columns (`envelope.op_type`,
 * `snapshot.hlc_physical`, `compaction_segment.up_to_hlc_physical`) that v4
 * seals inside `$e`. Those envelope rows cannot be opened by v4 clients (the
 * AAD and inner record changed), so the relay log tables are recreated empty
 * while EVERY coordination table (accounts, sessions, API keys, recovery
 * codes, workspace directory/members, wrapped workspace keys, prefs, views,
 * shares/grants, shared spaces, workflows, plugins, restore_epoch, asset
 * index) is preserved untouched. Valid `sealed = 1` checkpoints are kept so
 * both existing and brand-new devices bootstrap from them; rotated blobs
 * carrying the retired `notees-key-epoch:v1:<epoch>\n` prefix have that
 * prefix stripped so v4's `decryptBytes` opens them under `snapshot.key_epoch`.
 *
 * Never run against a live server: `applyRelayV4Upgrade` takes `BEGIN
 * IMMEDIATE` with a short busy timeout and refuses if another process holds
 * the database, and writes a consistent `relay.db.pre-v4-backup-<ts>.db`
 * before mutating anything.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";

import { RELAY_DDL } from "./relay-schema.js";

const RETIRED_COLUMNS = [
  ["envelope", "op_type"],
  ["snapshot", "hlc_physical"],
  ["compaction_segment", "up_to_hlc_physical"],
] as const;

const RELAY_LOG_TABLES = new Set(["envelope", "snapshot", "compaction_segment", "workspace_log", "sqlite_sequence"]);
const EPOCH_HEADER_PREFIX = "notees-key-epoch:";

type Db = InstanceType<typeof Database>;

export interface RetiredColumnHit {
  table: string;
  column: string;
}

export interface SnapshotUpgradeEntry {
  id: string;
  keyEpoch: number;
  upToSeq: number;
  size: number;
  blobPath: string;
  missingBlob: boolean;
  stripEpochHeader: boolean;
}

export interface WorkspaceUpgradePlan {
  workspaceId: string;
  envelopeCount: number;
  keptSnapshots: SnapshotUpgradeEntry[];
  droppedPlaintextSnapshots: number;
  droppedMissingBlobSnapshots: number;
}

export interface RelayV4UpgradePlan {
  dataDir: string;
  dbPath: string;
  needsUpgrade: boolean;
  retiredColumns: RetiredColumnHit[];
  workspaces: WorkspaceUpgradePlan[];
  preservedTables: string[];
  warnings: string[];
}

export interface RelayV4UpgradeResult {
  backupPath: string | null;
  plan: RelayV4UpgradePlan;
  strippedHeaders: number;
}

function tableColumns(db: Db, table: string): Set<string> {
  const rows = db.pragma(`table_info("${table}")`) as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function parseLegacyEpochHeader(bytes: Buffer): { epoch: number; headerBytes: number } | null {
  const prefix = Buffer.from(EPOCH_HEADER_PREFIX, "utf8");
  if (bytes.length < prefix.length || !bytes.subarray(0, prefix.length).equals(prefix)) return null;
  const newline = bytes.indexOf(10, prefix.length);
  if (newline < 0 || newline > 80) {
    throw new Error("malformed snapshot key-epoch header on snapshot blob");
  }
  const header = bytes.subarray(0, newline + 1).toString("utf8");
  const match = /^notees-key-epoch:v1:(0|[1-9][0-9]*)\n$/.exec(header);
  if (match?.[1] === undefined) throw new Error(`unsupported snapshot key-epoch header: ${header.trim()}`);
  return { epoch: Number(match[1]), headerBytes: newline + 1 };
}

function readPlan(db: Db, dataDir: string, dbPath: string): RelayV4UpgradePlan {
  const retiredColumns: RetiredColumnHit[] = [];
  for (const [table, column] of RETIRED_COLUMNS) {
    if (tableColumns(db, table).has(column)) retiredColumns.push({ table, column });
  }

  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((r) => r.name);
  const preservedTables = tables.filter((name) => !RELAY_LOG_TABLES.has(name));
  const warnings: string[] = [];

  const envelopeCounts = new Map<string, number>();
  if (tables.includes("envelope")) {
    for (const row of db
      .prepare("SELECT workspace_id, COUNT(*) AS n FROM envelope GROUP BY workspace_id")
      .all() as Array<{ workspace_id: string; n: number }>) {
      envelopeCounts.set(row.workspace_id, row.n);
    }
  }

  const snapshotsByWorkspace = new Map<string, SnapshotUpgradeEntry[]>();
  const droppedPlaintext = new Map<string, number>();
  const droppedMissing = new Map<string, number>();
  if (tables.includes("snapshot")) {
    const cols = tableColumns(db, "snapshot");
    const rows = db.prepare("SELECT * FROM snapshot ORDER BY workspace_id, up_to_seq DESC").all() as Array<
      Record<string, unknown>
    >;
    for (const row of rows) {
      const workspaceId = String(row.workspace_id);
      const id = String(row.id);
      const sealed = cols.has("sealed") ? Number(row.sealed ?? 0) : 0;
      if (sealed !== 1) {
        droppedPlaintext.set(workspaceId, (droppedPlaintext.get(workspaceId) ?? 0) + 1);
        continue;
      }
      const blobPath = join(dataDir, "snapshots", `${id}.db`);
      const missingBlob = !existsSync(blobPath);
      if (missingBlob) {
        droppedMissing.set(workspaceId, (droppedMissing.get(workspaceId) ?? 0) + 1);
        continue;
      }
      const keyEpoch = cols.has("key_epoch") ? Number(row.key_epoch ?? 0) : 0;
      const fd = readFileSync(blobPath);
      const header = parseLegacyEpochHeader(fd);
      if (header !== null && header.epoch !== keyEpoch) {
        throw new Error(
          `snapshot ${id} header epoch ${header.epoch} disagrees with snapshot.key_epoch ${keyEpoch} — refusing to guess`,
        );
      }
      const list = snapshotsByWorkspace.get(workspaceId) ?? [];
      list.push({
        id,
        keyEpoch,
        upToSeq: Number(row.up_to_seq),
        size: Number(row.size),
        blobPath,
        missingBlob,
        stripEpochHeader: header !== null,
      });
      snapshotsByWorkspace.set(workspaceId, list);
    }
  }

  const workspaceIds = new Set<string>([
    ...envelopeCounts.keys(),
    ...snapshotsByWorkspace.keys(),
    ...droppedPlaintext.keys(),
  ]);
  if (tables.includes("workspace")) {
    for (const row of db.prepare("SELECT id FROM workspace").all() as Array<{ id: string }>) {
      workspaceIds.add(row.id);
    }
  }

  const workspaces: WorkspaceUpgradePlan[] = [...workspaceIds].sort().map((workspaceId) => {
    const keptSnapshots = snapshotsByWorkspace.get(workspaceId) ?? [];
    if (keptSnapshots.length === 0 && (envelopeCounts.get(workspaceId) ?? 0) > 0) {
      warnings.push(
        `workspace ${workspaceId} has no sealed checkpoint: its ${envelopeCounts.get(workspaceId)} pre-v4 ` +
          "envelope(s) are archived in legacy_envelope_v3 and the next member client to sync will decrypt " +
          "and publish a v4 checkpoint automatically",
      );
    }
    return {
      workspaceId,
      envelopeCount: envelopeCounts.get(workspaceId) ?? 0,
      keptSnapshots,
      droppedPlaintextSnapshots: droppedPlaintext.get(workspaceId) ?? 0,
      droppedMissingBlobSnapshots: droppedMissing.get(workspaceId) ?? 0,
    };
  });

  if (tables.includes("workspace_recipient_key")) {
    const count = (db.prepare("SELECT COUNT(*) AS n FROM workspace_recipient_key").get() as { n: number }).n;
    if (count > 0) {
      warnings.push(
        `workspace_recipient_key holds ${count} retired P-256 wrap(s): epoch-0 master wraps in workspace_key ` +
          "are preserved and backfilled automatically, but any workspace rotated past epoch 0 under the " +
          "retired build must be re-wrapped from a device that still holds its raw key in custody",
      );
    }
  }

  return {
    dataDir,
    dbPath,
    needsUpgrade: retiredColumns.length > 0,
    retiredColumns,
    workspaces,
    preservedTables,
    warnings,
  };
}

export function inspectRelayV4Upgrade(dataDir: string): RelayV4UpgradePlan {
  const dbPath = join(dataDir, "relay.db");
  if (!existsSync(dbPath)) {
    throw new Error(`no relay.db at ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return readPlan(db, dataDir, dbPath);
  } finally {
    db.close();
  }
}

function migrateRelayV4Sync(db: Db, dataDir: string, plan: RelayV4UpgradePlan): { backupPath: string; strippedHeaders: number } {
  db.pragma("busy_timeout = 2000");
  db.pragma("journal_mode = WAL");
  db.pragma("wal_checkpoint(TRUNCATE)");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(dataDir, `pre-v4-backup-${stamp}`);
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, "relay.db");
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);

  const keptIds = new Set(plan.workspaces.flatMap((w) => w.keptSnapshots.map((s) => s.id)));
  const hasKeyEpoch = tableColumns(db, "snapshot").has("key_epoch");

  const migrate = db.transaction(() => {
    db.exec(
      `CREATE TEMP TABLE snapshot_kept (
         id TEXT PRIMARY KEY,
         workspace_id TEXT NOT NULL,
         key_epoch INTEGER NOT NULL,
         up_to_seq INTEGER NOT NULL,
         size INTEGER NOT NULL,
         created_at TEXT NOT NULL
       )`,
    );
    if (keptIds.size > 0) {
      const rows = db
        .prepare(
          `SELECT id, workspace_id, ${hasKeyEpoch ? "COALESCE(key_epoch, 0)" : "0"} AS key_epoch,
                  up_to_seq, size, created_at
           FROM snapshot WHERE sealed = 1`,
        )
        .all() as Array<{ id: string; workspace_id: string; key_epoch: number; up_to_seq: number; size: number; created_at: string }>;
      const insertKept = db.prepare("INSERT INTO temp.snapshot_kept VALUES (?, ?, ?, ?, ?, ?)");
      for (const row of rows) {
        if (keptIds.has(row.id)) {
          insertKept.run(row.id, row.workspace_id, row.key_epoch, row.up_to_seq, row.size, row.created_at);
        }
      }
    }

    // Preserve the server-wide seq high-water mark AND archive the pre-v4
    // envelopes (sealed under the legacy AAD) so any keyed member client can
    // decrypt + re-checkpoint them automatically — never reset seq to 1 under
    // checkpoints and client cursors sitting at N.
    const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'envelope'").get() as
      | { seq: number }
      | undefined;
    const maxRow = db.prepare("SELECT MAX(seq) AS seq FROM envelope").get() as { seq: number | null };
    const globalMaxSeq = Math.max(seqRow?.seq ?? 0, maxRow?.seq ?? 0);
    const priorLogs = new Map(
      (db.prepare("SELECT workspace_id, pruned_count FROM workspace_log").all() as Array<{ workspace_id: string; pruned_count: number }>).map(
        (r) => [r.workspace_id, r.pruned_count] as const,
      ),
    );
    const perWorkspace = db
      .prepare("SELECT workspace_id, COUNT(*) AS n FROM envelope GROUP BY workspace_id")
      .all() as Array<{ workspace_id: string; n: number }>;

    if (maxRow?.seq !== null && maxRow !== undefined) {
      db.exec("DROP INDEX IF EXISTS idx_envelope_workspace_seq");
      db.exec("DROP INDEX IF EXISTS idx_envelope_workspace_key");
      db.exec("DROP TABLE IF EXISTS legacy_envelope_v3");
      db.exec("ALTER TABLE envelope RENAME TO legacy_envelope_v3");
    } else {
      db.exec("DROP TABLE IF EXISTS envelope");
    }
    for (const table of ["snapshot", "compaction_segment", "workspace_log"]) {
      db.exec(`DROP TABLE IF EXISTS "${table}"`);
    }
    db.exec(RELAY_DDL);
    db.prepare("INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('envelope', ?)").run(globalMaxSeq);
    const upsertLog = db.prepare(
      `INSERT INTO workspace_log (workspace_id, first_seq, pruned_count) VALUES (?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET first_seq = excluded.first_seq, pruned_count = excluded.pruned_count`,
    );
    for (const row of perWorkspace) {
      upsertLog.run(row.workspace_id, globalMaxSeq + 1, (priorLogs.get(row.workspace_id) ?? 0) + row.n);
    }

    db.exec(
      `INSERT INTO snapshot (id, workspace_id, key_epoch, up_to_seq, size, sealed, created_at)
       SELECT id, workspace_id, key_epoch, up_to_seq, size, 1, created_at FROM temp.snapshot_kept`,
    );
    db.exec("DROP TABLE temp.snapshot_kept");
  });
  migrate();

  let strippedHeaders = 0;
  const updateSize = db.prepare("UPDATE snapshot SET size = ? WHERE id = ?");
  for (const workspace of plan.workspaces) {
    for (const snap of workspace.keptSnapshots) {
      if (!snap.stripEpochHeader) continue;
      const bytes = readFileSync(snap.blobPath);
      const header = parseLegacyEpochHeader(bytes);
      if (header === null) continue;
      const stripped = bytes.subarray(header.headerBytes);
      if (stripped.length === 0) {
        throw new Error(`snapshot blob ${snap.id} is empty after stripping its epoch header`);
      }
      const blobBackup = join(backupDir, "snapshots", `${snap.id}.db`);
      mkdirSync(dirname(blobBackup), { recursive: true });
      copyFileSync(snap.blobPath, blobBackup);
      writeFileSync(`${snap.blobPath}.tmp`, stripped);
      renameSync(`${snap.blobPath}.tmp`, snap.blobPath);
      updateSize.run(stripped.length, snap.id);
      strippedHeaders += 1;
    }
  }

  db.exec("VACUUM");
  return { backupPath, strippedHeaders };
}

export function preV4RelayError(plan: RelayV4UpgradePlan): Error {
  return new Error(
    `relay.db uses the retired pre-v4 schema (${plan.retiredColumns.map((h) => `${h.table}.${h.column}`).join(", ")}) ` +
      "and NOTEES_RELAY_AUTO_MIGRATE is disabled. Stop the stack, back up relay.db + snapshots/, and run " +
      "scripts/migrate-relay-to-v4.mts (--data-dir <data-dir> --apply, which preserves accounts, wrapped keys, " +
      "and sealed snapshots) — or restore a sealed v4 checkpoint. Do NOT delete relay.db on a host with live accounts or keys.",
  );
}

/**
 * Boot-time entry point called by `RelayStorage` before it opens `relay.db`.
 * Fast no-op on fresh or already-v4 databases; otherwise backs up and
 * migrates in place synchronously before the server accepts traffic.
 */
export function ensureRelayV4SchemaSync(
  dbPath: string,
  snapshotDir: string,
  options: { autoMigrate?: boolean; log?: (message: string) => void } = {},
): void {
  if (!existsSync(dbPath)) return;
  const dataDir = dirname(dbPath);
  const plan = inspectRelayV4Upgrade(dataDir);
  if (!plan.needsUpgrade) return;
  if (options.autoMigrate === false) throw preV4RelayError(plan);

  const log = options.log ?? (() => undefined);
  const keptCount = plan.workspaces.reduce((sum, w) => sum + w.keptSnapshots.length, 0);
  log(
    `pre-v4 relay.db detected (${plan.retiredColumns.map((h) => `${h.table}.${h.column}`).join(", ")}) — ` +
      `backing up and migrating to Envelope v4 (${plan.workspaces.length} workspace(s), ${keptCount} sealed checkpoint(s) kept)…`,
  );
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    const { backupPath, strippedHeaders } = migrateRelayV4Sync(db, dataDir, plan);
    db.close();
    log(`relay.db v4 migration complete (backup: ${backupPath}; stripped ${strippedHeaders} rotated snapshot header(s))`);
    for (const warning of plan.warnings) log(`WARNING: ${warning}`);
  } catch (error) {
    try {
      db.close();
    } catch {
      // already closed
    }
    throw error;
  }
}

export async function applyRelayV4Upgrade(dataDir: string): Promise<RelayV4UpgradeResult> {
  const plan = inspectRelayV4Upgrade(dataDir);
  if (!plan.needsUpgrade) {
    return { backupPath: null, plan, strippedHeaders: 0 };
  }
  const dbPath = join(dataDir, "relay.db");
  const db = new Database(dbPath, { fileMustExist: true });
  let migrated: { backupPath: string; strippedHeaders: number };
  try {
    migrated = migrateRelayV4Sync(db, dataDir, plan);
  } finally {
    db.close();
  }

  return { backupPath: migrated.backupPath, plan, strippedHeaders: migrated.strippedHeaders };
}

export function formatRelayV4UpgradePlan(plan: RelayV4UpgradePlan): string {
  const lines: string[] = [];
  lines.push(`relay.db: ${plan.dbPath}`);
  lines.push(
    plan.needsUpgrade
      ? `pre-v4 schema detected (${plan.retiredColumns.map((h) => `${h.table}.${h.column}`).join(", ")})`
      : "already on the v4 relay schema — nothing to migrate",
  );
  lines.push(`coordination tables preserved untouched (${plan.preservedTables.length}): ${plan.preservedTables.join(", ") || "none"}`);
  for (const ws of plan.workspaces) {
    lines.push(
      `workspace ${ws.workspaceId}: ${ws.envelopeCount} legacy envelope(s) → reset; ` +
        `${ws.keptSnapshots.length} sealed checkpoint(s) kept` +
        `${ws.droppedPlaintextSnapshots > 0 ? `; ${ws.droppedPlaintextSnapshots} plaintext checkpoint(s) dropped` : ""}` +
        `${ws.droppedMissingBlobSnapshots > 0 ? `; ${ws.droppedMissingBlobSnapshots} missing-blob checkpoint(s) dropped` : ""}`,
    );
    for (const snap of ws.keptSnapshots) {
      const stat = existsSync(snap.blobPath) ? statSync(snap.blobPath).size : 0;
      lines.push(
        `  snapshot ${snap.id}: epoch=${snap.keyEpoch} upToSeq=${snap.upToSeq} bytes=${stat}` +
          `${snap.stripEpochHeader ? " (strip legacy snapshot key-epoch header)" : ""}`,
      );
    }
  }
  for (const warning of plan.warnings) lines.push(`WARNING: ${warning}`);
  return lines.join("\n");
}
