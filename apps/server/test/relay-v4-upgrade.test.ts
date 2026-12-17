import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

import {
  decryptBytes,
  encryptBytes,
  exportWorkspaceKey,
  generateWorkspaceKey,
  importWorkspaceKey,
} from "@notees/protocol";

import { RelayStorage } from "../src/relay-storage.js";
import {
  applyRelayV4Upgrade,
  inspectRelayV4Upgrade,
} from "../src/relay-v4-upgrade.js";

const WS_A = "0192a000-0000-7000-8000-0000000000a1";
const USER_ID = "0192a000-0000-7000-8000-0000000000u1".replace("u1", "b1");

const PRE_V4_DDL = `
CREATE TABLE envelope (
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
CREATE TABLE restore_epoch (workspace_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0);
CREATE TABLE workspace_log (workspace_id TEXT PRIMARY KEY, first_seq INTEGER NOT NULL, pruned_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE snapshot (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    hlc_physical INTEGER NOT NULL,
    hlc_logical INTEGER NOT NULL,
    up_to_seq INTEGER NOT NULL,
    size INTEGER NOT NULL,
    sealed INTEGER NOT NULL DEFAULT 0,
    key_epoch INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE compaction_segment (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    up_to_hlc_physical INTEGER NOT NULL,
    up_to_hlc_logical INTEGER NOT NULL,
    operation_count INTEGER NOT NULL,
    pruned INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE asset (
    asset_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, hash TEXT NOT NULL, mime_type TEXT NOT NULL,
    size INTEGER NOT NULL, original_name TEXT NOT NULL, uploaded_at TEXT NOT NULL, iv TEXT, key_epoch INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE asset_ref (hash TEXT PRIMARY KEY, refs_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE workspace (id TEXT PRIMARY KEY, name TEXT, created_by TEXT, created_at INTEGER NOT NULL);
CREATE TABLE workspace_member (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'owner', created_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, user_id));
CREATE TABLE workspace_key (workspace_id TEXT PRIMARY KEY, wrapped_key TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE user_prefs (user_id TEXT PRIMARY KEY, favorites TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL);
CREATE TABLE workspace_recipient_key (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, epoch INTEGER NOT NULL, wrap_json TEXT NOT NULL, PRIMARY KEY (workspace_id, user_id, epoch));
`;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function seedPreV4Stack() {
  const dataDir = mkdtempSync(join(tmpdir(), "notees-relay-v4-"));
  dirs.push(dataDir);
  const snapshotDir = join(dataDir, "snapshots");
  mkdirSync(snapshotDir, { recursive: true });
  const db = new Database(join(dataDir, "relay.db"));
  db.exec(PRE_V4_DDL);

  const epoch0Key = await generateWorkspaceKey();
  const epoch1Key = await generateWorkspaceKey();
  const image = Buffer.from("seeded-sqlite-image-bytes");

  const epoch0Blob = Buffer.from(await encryptBytes(epoch0Key, image));
  const epoch1Sealed = Buffer.from(await encryptBytes(epoch1Key, image));
  const epoch1Blob = Buffer.concat([Buffer.from("notees-key-epoch:v1:1\n", "utf8"), epoch1Sealed]);

  writeFileSync(join(snapshotDir, "snap-e0.db"), epoch0Blob);
  writeFileSync(join(snapshotDir, "snap-e1.db"), epoch1Blob);
  writeFileSync(join(snapshotDir, "snap-plain.db"), Buffer.from("plaintext-snapshot"));

  db.prepare("INSERT INTO user (id, email, password_hash, is_admin, created_at) VALUES (?, ?, ?, 1, 1)").run(USER_ID, "owner@example.com", "kdf-record");
  db.prepare("INSERT INTO workspace (id, name, created_by, created_at) VALUES (?, ?, ?, 1)").run(WS_A, "Notas", USER_ID);
  db.prepare("INSERT INTO workspace_member (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)").run(WS_A, USER_ID);
  db.prepare("INSERT INTO workspace_key (workspace_id, wrapped_key, updated_at) VALUES (?, ?, 1)").run(WS_A, "wrapped-master-key");
  db.prepare("INSERT INTO user_prefs (user_id, favorites, updated_at) VALUES (?, '[\"page-1\"]', 1)").run(USER_ID);
  db.prepare("INSERT INTO workspace_recipient_key (workspace_id, user_id, epoch, wrap_json) VALUES (?, ?, 1, '{}')").run(WS_A, USER_ID);
  db.prepare("INSERT INTO restore_epoch (workspace_id, epoch) VALUES (?, 0)").run(WS_A);

  const insertEnv = db.prepare(
    `INSERT INTO envelope (id, workspace_id, actor_id, device_id, physical, logical, affected_node_ids, op_type, payload, protocol_version, timestamp, key_epoch)
     VALUES (?, ?, ?, 'dev', 100, 0, '[]', 'object.update', '{"$e":{"iv":"a","ct":"b"}}', 3, '2026-12-01T00:00:00.000Z', 0)`,
  );
  for (let i = 1; i <= 5; i += 1) insertEnv.run(`env-${i}`, WS_A, USER_ID);

  const insertSnap = db.prepare(
    `INSERT INTO snapshot (id, workspace_id, hlc_physical, hlc_logical, up_to_seq, size, sealed, key_epoch, created_at)
     VALUES (?, ?, 100, 0, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
  );
  insertSnap.run("snap-plain", WS_A, 2, 19, 0, 0);
  insertSnap.run("snap-e0", WS_A, 3, epoch0Blob.length, 1, 0);
  insertSnap.run("snap-e1", WS_A, 4, epoch1Blob.length, 1, 1);
  insertSnap.run("snap-missing", WS_A, 5, 100, 1, 0);
  db.close();

  return {
    dataDir,
    snapshotDir,
    image,
    epoch0Blob,
    epoch1Sealed,
    epoch1RawKey: await exportWorkspaceKey(epoch1Key),
  };
}

describe("offline pre-v4 → v4 relay.db upgrade", () => {
  it("boot guard with autoMigrate: false refuses pre-v4 relay.db without touching it", async () => {
    const { dataDir, snapshotDir } = await seedPreV4Stack();
    const beforeBytes = readFileSync(join(dataDir, "relay.db"));
    let message = "";
    try {
      new RelayStorage(join(dataDir, "relay.db"), snapshotDir, undefined, { autoMigrate: false });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/migrate-relay-to-v4\.mts/);
    expect(message).not.toContain("reset the development relay");
    expect(readFileSync(join(dataDir, "relay.db")).equals(beforeBytes)).toBe(true);
  });

  it("default RelayStorage boot auto-migrates in place with a backup and keeps sealed snapshots decryptable", async () => {
    const { dataDir, snapshotDir, image, epoch1RawKey } = await seedPreV4Stack();
    const messages: string[] = [];
    const logSpy = vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      messages.push(String(msg));
    });
    let storage: RelayStorage;
    try {
      storage = new RelayStorage(join(dataDir, "relay.db"), snapshotDir);
    } finally {
      logSpy.mockRestore();
    }
    try {
      expect(messages.join("\n")).toContain("pre-v4 relay.db detected");
      expect(messages.join("\n")).toContain("relay.db v4 migration complete");
      expect(storage.envelopeCount(WS_A)).toBe(0);
      expect(storage.latestSnapshot(WS_A)).toMatchObject({ id: "snap-e1", key_epoch: 1, sealed: 1 });
      // Seq continuity + archived pre-v4 envelopes: new v4 writes continue at seq 6, never 1.
      expect(storage.latestSeq(WS_A)).toBe(5);
      expect(storage.legacyEnvelopeCount(WS_A)).toBe(5);
      expect(storage.prunedEnvelopeCount(WS_A)).toBe(5);
      const legacyPage = storage.catchUpLegacy(WS_A, 0, 10);
      expect(legacyPage.envelopes).toHaveLength(5);
      expect(legacyPage.envelopes[0]).toMatchObject({ seq: 1, opType: "object.update", actorId: USER_ID });
      const ingest = storage.ingest([
        {
          id: "0192a000-0000-7000-8000-0000000000f9",
          protocolVersion: 4,
          workspaceId: WS_A,
          keyEpoch: 0,
          payload: { $e: { iv: "AAECAwQFBgcICQoL", ct: "AAAAAAAAAAAAAAAAAAAAAA" } },
        },
      ]);
      expect(ingest.seqs["0192a000-0000-7000-8000-0000000000f9"]).toBe(6);
      const reopenedKey = await importWorkspaceKey(epoch1RawKey);
      const decrypted = await decryptBytes(reopenedKey, readFileSync(join(snapshotDir, "snap-e1.db")));
      expect(Buffer.from(decrypted).equals(image)).toBe(true);
      // A v4 checkpoint covering seq 5 clears the archive (and prunes snap-e1.db).
      storage.saveSnapshot(WS_A, "snap-v4", 0, 5, Buffer.from("sealed-v4-image"));
      expect(storage.legacyEnvelopeCount(WS_A)).toBe(0);
    } finally {
      storage!.close();
    }
    const backupDirs = readdirSync(dataDir).filter((name) => name.startsWith("pre-v4-backup-"));
    expect(backupDirs).toHaveLength(1);
    const backupDir = join(dataDir, backupDirs[0]!);
    expect(existsSync(join(backupDir, "relay.db"))).toBe(true);
    expect(readFileSync(join(backupDir, "snapshots", "snap-e1.db")).subarray(0, 17).toString("utf8")).toBe("notees-key-epoch:");
  });

  it("refuses to boot when a log reset rewinds the global seq below a stored checkpoint without an epoch bump", async () => {
    const { dataDir, snapshotDir } = await seedPreV4Stack();
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let storage: RelayStorage;
    try {
      storage = new RelayStorage(join(dataDir, "relay.db"), snapshotDir);
    } finally {
      logSpy.mockRestore();
    }
    storage.close();

    // Simulate the pre-fix v4 migration bug: drop the log and restart its
    // AUTOINCREMENT at 1 while keeping snap-e1 (up_to_seq = 4) and the epoch.
    const raw = new Database(join(dataDir, "relay.db"));
    raw.exec("DROP TABLE envelope");
    raw.exec("DROP TABLE legacy_envelope_v3");
    raw.exec(`CREATE TABLE envelope (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL,
      key_epoch INTEGER NOT NULL DEFAULT 0, key_id TEXT, payload TEXT NOT NULL,
      protocol_version INTEGER NOT NULL, received_at INTEGER NOT NULL, byte_size INTEGER NOT NULL
    )`);
    raw.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('envelope', 0)").run();
    raw.close();

    expect(() => new RelayStorage(join(dataDir, "relay.db"), snapshotDir)).toThrow(/rewound below a stored checkpoint/);
  });

  it("dry-run inspects without writing, then --apply preserves accounts/keys and keeps decryptable sealed snapshots", async () => {
    const { dataDir, snapshotDir, image, epoch0Blob, epoch1Sealed, epoch1RawKey } = await seedPreV4Stack();
    const beforeBytes = readFileSync(join(dataDir, "relay.db"));

    const plan = inspectRelayV4Upgrade(dataDir);
    expect(plan.needsUpgrade).toBe(true);
    expect(plan.retiredColumns).toEqual([
      { table: "envelope", column: "op_type" },
      { table: "snapshot", column: "hlc_physical" },
      { table: "compaction_segment", column: "up_to_hlc_physical" },
    ]);
    expect(plan.preservedTables).toEqual(
      expect.arrayContaining(["user", "workspace", "workspace_member", "workspace_key", "user_prefs", "restore_epoch", "asset"]),
    );
    const ws = plan.workspaces.find((w) => w.workspaceId === WS_A)!;
    expect(ws.envelopeCount).toBe(5);
    expect(ws.keptSnapshots.map((s) => s.id)).toEqual(["snap-e1", "snap-e0"]);
    expect(ws.keptSnapshots.find((s) => s.id === "snap-e1")?.stripEpochHeader).toBe(true);
    expect(ws.droppedPlaintextSnapshots).toBe(1);
    expect(ws.droppedMissingBlobSnapshots).toBe(1);
    expect(plan.warnings.join("\n")).toContain("workspace_recipient_key");
    expect(readFileSync(join(dataDir, "relay.db")).equals(beforeBytes)).toBe(true);
    expect(readFileSync(join(snapshotDir, "snap-e1.db")).length).toBe(epoch1Sealed.length + Buffer.byteLength("notees-key-epoch:v1:1\n"));

    const result = await applyRelayV4Upgrade(dataDir);
    expect(result.backupPath).not.toBeNull();
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(result.strippedHeaders).toBe(1);

    const storage = new RelayStorage(join(dataDir, "relay.db"), snapshotDir);
    expect(storage.envelopeCount(WS_A)).toBe(0);
    expect(storage.latestSnapshot(WS_A)).toMatchObject({ id: "snap-e1", key_epoch: 1, sealed: 1, up_to_seq: 4 });
    storage.close();

    expect(readFileSync(join(snapshotDir, "snap-e0.db")).equals(epoch0Blob)).toBe(true);
    expect(readFileSync(join(snapshotDir, "snap-e1.db")).equals(epoch1Sealed)).toBe(true);
    const reopenedKey = await importWorkspaceKey(epoch1RawKey);
    const decrypted = await decryptBytes(reopenedKey, readFileSync(join(snapshotDir, "snap-e1.db")));
    expect(Buffer.from(decrypted).equals(image)).toBe(true);

    const check = new Database(join(dataDir, "relay.db"), { readonly: true });
    expect(check.prepare("SELECT wrapped_key FROM workspace_key WHERE workspace_id = ?").get(WS_A)).toEqual({ wrapped_key: "wrapped-master-key" });
    expect(check.prepare("SELECT email FROM user WHERE id = ?").get(USER_ID)).toEqual({ email: "owner@example.com" });
    expect(check.prepare("SELECT favorites FROM user_prefs WHERE user_id = ?").get(USER_ID)).toEqual({ favorites: '["page-1"]' });
    expect(check.prepare("SELECT epoch FROM restore_epoch WHERE workspace_id = ?").get(WS_A)).toEqual({ epoch: 0 });
    check.close();

    const second = await applyRelayV4Upgrade(dataDir);
    expect(second.backupPath).toBeNull();
    expect(second.plan.needsUpgrade).toBe(false);
  });
});
