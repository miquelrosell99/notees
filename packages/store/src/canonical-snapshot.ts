/**
 * Canonical checkpoint image contract (storeSchemaVersion = 1).
 *
 * A canonical snapshot is a pure materialization of the authoritative relay
 * log prefix `1..upToSeq` at `PRAGMA user_version = SCHEMA_VERSION`:
 *  - every semantic table and column comes from the live `schemaSql` DDL
 *    (introspected from a freshly migrated database, never hand-listed);
 *  - device-local bookkeeping (`local_op_log`, `sync_state`) and derived read
 *    caches (`search_index` + FTS shadow tables + `search_index_docid`,
 *    `node_stats`) are never serialized — `Store.adopt` rebuilds them exactly;
 *  - `app_meta` carries only workspace semantic watermarks matching
 *    `CANONICAL_APP_META_KEY_PATTERN` (`workspace:<id>:activeKeyEpoch`),
 *    never `sync:<id>:state` cursors, bulk-window markers, or latches;
 *  - `quarantined_envelope` exists and is empty (checkpoint purity).
 *
 * Dart and Python exporters/importers pin their table/column sets and DDL
 * against the checked-in `packages/protocol/conformance/snapshot/manifest-v1.json`
 * generated from `canonicalSnapshotManifest`.
 */

import { createHash } from "node:crypto";

import type { SqliteDB, StoreBackend } from "./db.js";
import { migrate, SCHEMA_VERSION } from "./schema.js";

export const CANONICAL_SNAPSHOT_FORMAT_VERSION = 1;
export const CANONICAL_SNAPSHOT_STORE_SCHEMA_VERSION = SCHEMA_VERSION;
export const CANONICAL_APP_META_KEY_PATTERN = "^workspace:[^:]+:activeKeyEpoch$";

export const CANONICAL_SNAPSHOT_EXCLUDED_TABLES = [
  "local_op_log",
  "sync_state",
  "search_index",
  "search_index_docid",
  "node_stats",
  "pending_dependency",
] as const;

const EXCLUDED_TABLE_SET = new Set<string>(CANONICAL_SNAPSHOT_EXCLUDED_TABLES);
const SEMANTIC_APP_META_RE = /^workspace:[^:]+:activeKeyEpoch$/;

export interface CanonicalTableSpec {
  name: string;
  columns: string[];
  primaryKey: string[];
  ddl: string;
}

export interface CanonicalSnapshotManifest {
  formatVersion: number;
  storeSchemaVersion: number;
  appMetaKeyPattern: string;
  excludedTables: readonly string[];
  tables: CanonicalTableSpec[];
}

export type CanonicalSnapshotRefusalCode = "checkpoint_invalid_image" | "checkpoint_unsupported_schema";

/** Thrown before any local store swap when a checkpoint fails canonical preflight. */
export class CanonicalSnapshotError extends Error {
  constructor(
    readonly code: CanonicalSnapshotRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalSnapshotError";
  }
}

export type CanonicalSnapshotInspection =
  | { ok: true; userVersion: number }
  | { ok: false; code: CanonicalSnapshotRefusalCode; reason: string };

function isExcludedTable(name: string): boolean {
  return EXCLUDED_TABLE_SET.has(name) || name.startsWith("search_index_") || name.startsWith("sqlite_");
}

interface MasterRow {
  name: string;
  sql: string | null;
}

interface TableInfoRow {
  name: string;
  pk: number;
}

/** Read the canonical table/column/PK/DDL specs from a migrated database. */
export function readCanonicalTables(db: SqliteDB): CanonicalTableSpec[] {
  const masters = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as MasterRow[];
  const tables: CanonicalTableSpec[] = [];
  for (const master of masters) {
    if (isExcludedTable(master.name) || master.sql === null) continue;
    const info = db
      .prepare("SELECT name, pk FROM pragma_table_info(?) ORDER BY cid")
      .all(master.name) as TableInfoRow[];
    tables.push({
      name: master.name,
      columns: info.map((row) => row.name),
      primaryKey: info
        .filter((row) => row.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((row) => row.name),
      ddl: master.sql.trim(),
    });
  }
  return tables;
}

export function buildCanonicalManifestFromDb(db: SqliteDB): CanonicalSnapshotManifest {
  return {
    formatVersion: CANONICAL_SNAPSHOT_FORMAT_VERSION,
    storeSchemaVersion: SCHEMA_VERSION,
    appMetaKeyPattern: CANONICAL_APP_META_KEY_PATTERN,
    excludedTables: [...CANONICAL_SNAPSHOT_EXCLUDED_TABLES],
    tables: readCanonicalTables(db),
  };
}

/** Introspect the canonical manifest from a freshly migrated scratch database. */
export function canonicalSnapshotManifest(backend: StoreBackend): CanonicalSnapshotManifest {
  const scratch = backend.openScratch();
  try {
    migrate(scratch, backend.ftsModule);
    return buildCanonicalManifestFromDb(scratch);
  } finally {
    scratch.close?.();
  }
}

/** Standalone canonical DDL (no FTS module required — FTS tables are rebuilt on adopt). */
export function canonicalSnapshotDdl(manifest: CanonicalSnapshotManifest): string {
  return [
    `PRAGMA user_version = ${manifest.storeSchemaVersion};`,
    ...manifest.tables.map((table) => `${table.ddl};`),
  ].join("\n");
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`unsafe SQL identifier: ${name}`);
  return `"${name}"`;
}

/**
 * Copy the pure semantic projection from `source` into `target` (created via
 * `canonicalSnapshotDdl`). Refuses non-empty quarantine; `app_meta` is
 * filtered to the semantic allowlist and every copied key is re-checked.
 */
export function populateCanonicalImage(
  source: SqliteDB,
  target: SqliteDB,
  manifest: CanonicalSnapshotManifest,
): void {
  const quarantined = source.prepare("SELECT COUNT(*) AS n FROM quarantined_envelope").get() as { n: number };
  if (quarantined.n > 0) {
    throw new Error(`canonical snapshot refused: ${quarantined.n} quarantined remote envelope(s) present`);
  }
  const pending = source.prepare("SELECT COUNT(*) AS n FROM pending_dependency").get() as { n: number };
  if (pending.n > 0) {
    throw new Error(`canonical snapshot refused: ${pending.n} pending remote dependency(ies) present`);
  }
  target.exec(canonicalSnapshotDdl(manifest));
  const run = target.transaction(() => {
    for (const table of manifest.tables) {
      if (table.name === "quarantined_envelope") continue;
      const cols = table.columns.map(quoteIdent).join(", ");
      const rows =
        table.name === "app_meta"
          ? (source.prepare("SELECT key, value FROM app_meta ORDER BY key").all() as Array<{ key: string; value: string }>)
              .filter((row) => SEMANTIC_APP_META_RE.test(row.key))
              .map((row) => [row.key, row.value])
          : (source
              .prepare(
                `SELECT ${cols} FROM ${quoteIdent(table.name)}${
                  table.primaryKey.length > 0
                    ? ` ORDER BY ${table.primaryKey.map(quoteIdent).join(", ")}`
                    : ""
                }`,
              )
              .all() as unknown[][]);
      if (rows.length === 0) continue;
      const placeholders = `(${table.columns.map(() => "?").join(", ")})`;
      const insert = target.prepare(`INSERT INTO ${quoteIdent(table.name)} (${cols}) VALUES ${placeholders}`);
      for (const row of rows) insert.run(...(Array.isArray(row) ? row : Object.values(row as Record<string, unknown>)));
    }
  });
  run();
  target.exec("VACUUM");
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Strict pre-adoption verification of a canonical checkpoint image. Any
 * missing/extra table, column-order/column-set drift (including the retired
 * `property_schema.scope` column or a missing `scope_class_ids`), wrong
 * `user_version`, non-allowlisted `app_meta` key, or non-empty quarantine is
 * refused explicitly — never silently subset-adopted.
 */
export function inspectCanonicalSnapshotDb(
  db: SqliteDB,
  reference: CanonicalSnapshotManifest,
): CanonicalSnapshotInspection {
  let userVersion: number;
  try {
    const row = db.prepare("SELECT * FROM pragma_user_version").get() as { user_version?: number } | undefined;
    userVersion = Number(row?.user_version ?? 0);
  } catch (error) {
    return {
      ok: false,
      code: "checkpoint_invalid_image",
      reason: `cannot read snapshot user_version: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (userVersion !== reference.storeSchemaVersion) {
    return {
      ok: false,
      code: "checkpoint_unsupported_schema",
      reason: `canonical snapshot format v${reference.formatVersion} requires store user_version ${reference.storeSchemaVersion} (image declares ${userVersion})`,
    };
  }
  let actual: CanonicalTableSpec[];
  try {
    actual = readCanonicalTables(db);
  } catch (error) {
    return {
      ok: false,
      code: "checkpoint_invalid_image",
      reason: `cannot read snapshot table manifest: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const actualByName = new Map(actual.map((table) => [table.name, table]));
  for (const expected of reference.tables) {
    const found = actualByName.get(expected.name);
    if (found === undefined) {
      return {
        ok: false,
        code: "checkpoint_unsupported_schema",
        reason: `snapshot is missing canonical table "${expected.name}"`,
      };
    }
    if (!sameStringList(found.columns, expected.columns)) {
      return {
        ok: false,
        code: "checkpoint_unsupported_schema",
        reason: `snapshot table "${expected.name}" columns [${found.columns.join(", ")}] do not match canonical [${expected.columns.join(", ")}]`,
      };
    }
    actualByName.delete(expected.name);
  }
  if (actualByName.size > 0) {
    return {
      ok: false,
      code: "checkpoint_unsupported_schema",
      reason: `snapshot carries non-canonical table(s): ${[...actualByName.keys()].join(", ")}`,
    };
  }
  for (const table of ["quarantined_envelope", "pending_dependency", "local_op_log", "sync_state"]) {
    const exists = db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { x: number } | undefined;
    if (exists === undefined) continue;
    const count = (db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get() as { n: number }).n;
    if (count > 0) {
      return {
        ok: false,
        code: "checkpoint_invalid_image",
        reason: `snapshot carries ${count} row(s) in non-checkpoint table "${table}"`,
      };
    }
  }
  const metaKeys = db.prepare("SELECT key FROM app_meta").all() as Array<{ key: string }>;
  const foreign = metaKeys.filter((row) => !SEMANTIC_APP_META_RE.test(row.key));
  if (foreign.length > 0) {
    return {
      ok: false,
      code: "checkpoint_invalid_image",
      reason: `snapshot app_meta carries non-semantic key(s): ${foreign.slice(0, 5).map((row) => row.key).join(", ")}`,
    };
  }
  return { ok: true, userVersion };
}

/** Full ISO-8601 datetime with time-of-day and zone offset (bare YYYY-MM-DD dates stay strings). */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function normalizeInstant(value: string): { $ts: number } | null {
  if (!ISO_INSTANT_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? { $ts: ms } : null;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === "string") return normalizeInstant(value) ?? value;
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function normalizeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    if (typeof value === "string") {
      if (value.startsWith("{") || value.startsWith("[")) {
        try {
          return canonicalizeJsonValue(JSON.parse(value) as unknown);
        } catch {
          return value;
        }
      }
      return normalizeInstant(value) ?? value;
    }
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) {
    return { $blob: Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("") };
  }
  return String(value);
}

/**
 * Language-neutral semantic digest over the canonical tables (SHA-256 hex).
 * Rows sort by primary key (tables without a PK — `card_review` — sort by
 * their full canonical tuple); JSON cells parse and recursively sort keys;
 * `applied_envelope` digests its sorted envelope-id set because its `seq`
 * and `applied_at` columns are local apply bookkeeping, not semantic state.
 */
export function canonicalSemanticDigest(
  db: SqliteDB,
  manifest: CanonicalSnapshotManifest,
): string {
  const tables: Record<string, unknown> = {};
  for (const table of manifest.tables) {
    if (table.name === "quarantined_envelope") {
      tables[table.name] = [];
      continue;
    }
    if (table.name === "applied_envelope") {
      const ids = (db.prepare("SELECT id FROM applied_envelope ORDER BY id").all() as Array<{ id: string }>).map(
        (row) => row.id,
      );
      tables[table.name] = ids;
      continue;
    }
    if (table.name === "app_meta") {
      const rows = (db.prepare("SELECT key, value FROM app_meta ORDER BY key").all() as Array<{ key: string; value: string }>)
        .filter((row) => SEMANTIC_APP_META_RE.test(row.key))
        .map((row) => [row.key, row.value]);
      tables[table.name] = rows;
      continue;
    }
    const cols = table.columns.map(quoteIdent).join(", ");
    const orderBy =
      table.primaryKey.length > 0 ? ` ORDER BY ${table.primaryKey.map(quoteIdent).join(", ")}` : "";
    const raw = db.prepare(`SELECT ${cols} FROM ${quoteIdent(table.name)}${orderBy}`).all() as unknown[];
    let rows = raw.map((row) => {
      const values = Array.isArray(row) ? row : table.columns.map((col) => (row as Record<string, unknown>)[col]);
      return values.map(normalizeCell);
    });
    if (table.primaryKey.length === 0) {
      rows = rows.sort((a, b) => {
        const left = JSON.stringify(a);
        const right = JSON.stringify(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
    }
    tables[table.name] = rows;
  }
  return createHash("sha256").update(JSON.stringify(tables)).digest("hex");
}

/**
 * Language-neutral projection semantic digest for sync/replay conformance:
 * hashes the canonical manifest's SEMANTIC tables only — excluding the
 * device-local ledger/disposition tables `applied_envelope` and
 * `quarantined_envelope` (verified separately via disposition lists) and
 * non-semantic `app_meta` keys, with `pending_dependency` already excluded
 * from the canonical manifest. Uses the exact same cell normalization and
 * primary-key row ordering as `canonicalSemanticDigest`, so TS and Dart
 * compute byte-identical digests on their local projection DBs regardless of
 * local-author dedupe bookkeeping shape.
 */
export function computeProjectionSemanticDigest(
  db: SqliteDB,
  manifest: CanonicalSnapshotManifest,
): string {
  const tables: Record<string, unknown> = {};
  for (const table of manifest.tables) {
    if (table.name === "applied_envelope" || table.name === "quarantined_envelope") continue;
    if (table.name === "app_meta") {
      const rows = (db.prepare("SELECT key, value FROM app_meta ORDER BY key").all() as Array<{ key: string; value: string }>)
        .filter((row) => SEMANTIC_APP_META_RE.test(row.key))
        .map((row) => [row.key, row.value]);
      tables[table.name] = rows;
      continue;
    }
    const cols = table.columns.map(quoteIdent).join(", ");
    const orderBy =
      table.primaryKey.length > 0 ? ` ORDER BY ${table.primaryKey.map(quoteIdent).join(", ")}` : "";
    const raw = db.prepare(`SELECT ${cols} FROM ${quoteIdent(table.name)}${orderBy}`).all() as unknown[];
    let rows = raw.map((row) => {
      const values = Array.isArray(row) ? row : table.columns.map((col) => (row as Record<string, unknown>)[col]);
      return values.map(normalizeCell);
    });
    if (table.primaryKey.length === 0) {
      rows = rows.sort((a, b) => {
        const left = JSON.stringify(a);
        const right = JSON.stringify(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
    }
    tables[table.name] = rows;
  }
  return createHash("sha256").update(JSON.stringify(tables)).digest("hex");
}
