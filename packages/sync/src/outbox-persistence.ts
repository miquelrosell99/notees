/**
 * Durable outbox persistence seam: the outbox is durable local write intent
 * whose lifetime is INDEPENDENT of the derived projection. Projection resets,
 * snapshot restores, verified rebuilds, and projection-file deletion never
 * touch this store. Acknowledged rows are deleted in one local transaction.
 */

import type { Envelope } from "@notees/protocol";
import type { SqliteDB } from "@notees/store";
import { TransportError } from "./errors.js";

export type OutboxState = "pending" | "in_flight" | "acknowledged" | "failed" | "quarantined";

export type OutboxErrorClass =
  | "network"
  | "timeout"
  | "server_5xx"
  | "rate_limited"
  | "auth"
  | "custody_unavailable"
  | "validation"
  | "local_guard";

export interface PushErrorClassification {
  errorClass: OutboxErrorClass;
  /** True only for deterministic relay rejections eligible for bisection isolation + singleton quarantine. */
  deterministic: boolean;
  retryAfterMs?: number;
}

/**
 * Classify a push failure for the outbox state machine. Transient classes
 * (network, timeout, 5xx, 429 rate_limited, 401/403 auth, custody_unavailable)
 * NEVER quarantine and never set `deterministic`. Only non-auth, non-429,
 * non-408 4xx rejections (and explicit relay `validation_failed` codes) are
 * deterministic candidates for 4xx bisection. Unknown errors default to
 * transient `network` so an unfamiliar failure can never silently quarantine.
 */
export function classifyPushError(error: unknown): PushErrorClassification {
  const record = (typeof error === "object" && error !== null ? error : {}) as {
    status?: unknown;
    code?: unknown;
    retryAfterMs?: unknown;
    cause?: unknown;
    details?: unknown;
  };
  const details = (typeof record.details === "object" && record.details !== null ? record.details : {}) as {
    code?: unknown;
  };
  const status = typeof record.status === "number" && Number.isFinite(record.status) ? record.status : undefined;
  const code =
    typeof record.code === "string"
      ? record.code
      : typeof details.code === "string"
        ? details.code
        : error instanceof TransportError
          ? error.code
          : undefined;
  const message = error instanceof Error ? error.message : String(error ?? "");
  const causeName =
    typeof record.cause === "object" && record.cause !== null
      ? (record.cause as { name?: unknown }).name
      : undefined;
  const retryAfterMs =
    typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs)
      ? record.retryAfterMs
      : error instanceof TransportError
        ? error.retryAfterMs
        : undefined;

  if (status === 429 || code === "rate_limited") {
    return {
      errorClass: "rate_limited",
      deterministic: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (status === 401 || status === 403 || code === "unauthenticated" || code === "forbidden") {
    return { errorClass: "auth", deterministic: false };
  }
  if (
    status === 408 ||
    code === "timeout" ||
    code === "network_timeout" ||
    code === "ETIMEDOUT" ||
    causeName === "AbortError"
  ) {
    return { errorClass: "timeout", deterministic: false };
  }
  if (code === "custody_unavailable" || code === "workspace_key_unavailable") {
    return { errorClass: "custody_unavailable", deterministic: false };
  }
  if (
    (status !== undefined && status >= 400 && status < 500) ||
    code === "validation_failed" ||
    code === "invalid_envelope"
  ) {
    return { errorClass: "validation", deterministic: true };
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return { errorClass: "server_5xx", deterministic: false };
  }
  if (/timed?\s*out|timeout/i.test(message)) {
    return { errorClass: "timeout", deterministic: false };
  }
  if (code === "local_guard") {
    return { errorClass: "local_guard", deterministic: false };
  }
  return { errorClass: "network", deterministic: false };
}

export interface PersistedOutboxRow {
  envelope: Envelope;
  state: OutboxState;
  attemptCount: number;
  nextRetryAt: number | null;
  lastError: string | null;
  errorClass: OutboxErrorClass | null;
  createdAt: number;
  parked: boolean;
}

export interface OutboxPersistence {
  loadAll(): PersistedOutboxRow[];
  /** Insert or replace rows (caller may wrap in `transaction`). */
  save(rows: readonly PersistedOutboxRow[]): void;
  /** `INSERT OR IGNORE` rows — never overwrites an existing row's state. */
  insertIgnore(rows: readonly PersistedOutboxRow[]): void;
  /** Delete rows by envelope id in one transaction. */
  delete(ids: readonly string[]): void;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  /** Run `fn` inside one SQLite transaction on this outbox store. */
  transaction<T>(fn: () => T): T;
  close?(): void;
}

interface RawOutboxRow {
  envelope_id: string;
  envelope_json: string;
  state: string;
  attempt_count: number;
  next_retry_at: number | null;
  last_error: string | null;
  error_class: string | null;
  created_at: number;
  parked: number;
}

function rowToPersisted(row: RawOutboxRow): PersistedOutboxRow {
  let envelope: Envelope;
  try {
    envelope = JSON.parse(row.envelope_json) as Envelope;
  } catch (error) {
    throw new Error(
      `outbox row ${row.envelope_id} has corrupt envelope_json — refusing to drop durable intent silently`,
      { cause: error },
    );
  }
  return {
    envelope,
    state: row.state as OutboxState,
    attemptCount: row.attempt_count,
    nextRetryAt: row.next_retry_at,
    lastError: row.last_error,
    errorClass: (row.error_class as OutboxErrorClass | null) ?? null,
    createdAt: row.created_at,
    parked: row.parked === 1,
  };
}

/**
 * SQLite-backed `OutboxPersistence` (standalone schema, independent of
 * `@notees/store` `SCHEMA_VERSION` and `user_version` so outbox files never
 * collide with projection migrations). Uses `synchronous = FULL` where
 * supported so an outbox commit is fsynced before local echo / ack return.
 */
export class SqliteOutboxPersistence implements OutboxPersistence {
  private readonly db: SqliteDB;
  private closed = false;

  constructor(db: SqliteDB) {
    this.db = db;
    try {
      this.db.pragma("journal_mode = WAL");
    } catch {
      // In-memory backends have no WAL — durability of the file backend is unaffected.
    }
    try {
      this.db.pragma("synchronous = FULL");
    } catch {
      // Best-effort pragma on backends without synchronous support.
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_outbox (
        envelope_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        state TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        last_error TEXT,
        error_class TEXT,
        created_at INTEGER NOT NULL,
        parked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_sync_outbox_ws_state ON sync_outbox(workspace_id, state);
      CREATE TABLE IF NOT EXISTS outbox_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  get database(): SqliteDB {
    return this.db;
  }

  loadAll(): PersistedOutboxRow[] {
    const rows = this.db
      .prepare("SELECT * FROM sync_outbox ORDER BY created_at ASC, rowid ASC")
      .all() as RawOutboxRow[];
    return rows.map(rowToPersisted);
  }

  private static readonly UPSERT_SQL = `
    INSERT INTO sync_outbox
      (envelope_id, workspace_id, envelope_json, state, attempt_count, next_retry_at, last_error, error_class, created_at, parked)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(envelope_id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      envelope_json = excluded.envelope_json,
      state = excluded.state,
      attempt_count = excluded.attempt_count,
      next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error,
      error_class = excluded.error_class,
      created_at = excluded.created_at,
      parked = excluded.parked
  `;

  private static readonly INSERT_IGNORE_SQL = `
    INSERT INTO sync_outbox
      (envelope_id, workspace_id, envelope_json, state, attempt_count, next_retry_at, last_error, error_class, created_at, parked)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(envelope_id) DO NOTHING
  `;

  private bindRow(row: PersistedOutboxRow): unknown[] {
    return [
      row.envelope.id,
      row.envelope.workspaceId,
      JSON.stringify(row.envelope),
      row.state,
      row.attemptCount,
      row.nextRetryAt,
      row.lastError,
      row.errorClass,
      row.createdAt,
      row.parked ? 1 : 0,
    ];
  }

  save(rows: readonly PersistedOutboxRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(SqliteOutboxPersistence.UPSERT_SQL);
    this.db.transaction(() => {
      for (const row of rows) stmt.run(...this.bindRow(row));
    })();
  }

  insertIgnore(rows: readonly PersistedOutboxRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(SqliteOutboxPersistence.INSERT_IGNORE_SQL);
    this.db.transaction(() => {
      for (const row of rows) stmt.run(...this.bindRow(row));
    })();
  }

  delete(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare("DELETE FROM sync_outbox WHERE envelope_id = ?");
    this.db.transaction(() => {
      for (const id of ids) stmt.run(id);
    })();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM outbox_meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO outbox_meta (key, value) VALUES (?, ?)")
      .run(key, value);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close?.();
  }
}
