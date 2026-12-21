/**
 * Legacy `local_op_log` ↔ durable outbox bridge (expand-contract migration).
 *
 * Copy-then-verify-then-switch:
 *  1. Read unpushed `local_op_log` rows in the projection DB (never mutated
 *     before destination commit).
 *  2. In ONE destination outbox transaction: `insertIgnore` all of them (never
 *     overwriting an existing outbox row's state), re-read persisted rows and
 *     verify EVERY source unpushed id is present, and write the
 *     `outboxMigratedTo` marker in `outbox_meta`.
 *  3. Only after destination commit, delete those migrated source rows from
 *     projection `local_op_log` in one transaction.
 *
 * Crash at ANY cut preserves `source ∪ destination` unpushed id set:
 * before commit destination rolls back; after commit before source delete the
 * destination already holds every id and `insertIgnore` makes the next run's
 * re-copy a no-op (already-acked deleted rows re-import harmlessly — relay and
 * `applied_envelope` id dedupe make re-push a no-op). Re-running on a process
 * that also ran a pre-separate-outbox binary (mixed-version window) picks up any newer
 * `local_op_log` rows the same idempotent way.
 */

import type { Envelope } from "@notees/protocol";
import type { Store } from "@notees/store";

import type { OutboxPersistence, PersistedOutboxRow } from "./outbox-persistence.js";

export const OUTBOX_MIGRATED_META_KEY = "outboxMigratedTo";

export interface LocalOpLogMigrationResult {
  imported: number;
  cleanedSource: number;
}

export function readLegacyUnpushedEnvelopes(store: Store, workspaceId: string): Envelope[] {
  const out: Envelope[] = [];
  const rows = store.database
    .prepare("SELECT envelope FROM local_op_log WHERE pushed_at IS NULL ORDER BY created_at ASC")
    .all() as Array<{ envelope: string }>;
  for (const row of rows) {
    try {
      const env = JSON.parse(row.envelope) as Envelope | null;
      if (env !== null && typeof env === "object" && env.workspaceId === workspaceId && typeof env.id === "string") {
        out.push(env);
      }
    } catch {
      // Leave unparseable legacy rows untouched in local_op_log for inspection.
    }
  }
  return out;
}

export type OutboxMigrationCut =
  | "before-copy"
  | "after-copy-before-verify"
  | "after-verify-before-marker"
  | "after-marker-commit-before-source-cleanup";

export function migrateLegacyLocalOpLog(
  store: Store,
  persistence: OutboxPersistence,
  workspaceId: string,
  now: () => number = () => Date.now(),
  onCut?: (cut: OutboxMigrationCut) => void,
): LocalOpLogMigrationResult {
  const source = readLegacyUnpushedEnvelopes(store, workspaceId);
  if (source.length === 0) return { imported: 0, cleanedSource: 0 };

  const sourceIds = new Set(source.map((env) => env.id));
  const nowMs = now();
  const candidateRows: PersistedOutboxRow[] = source.map((envelope) => ({
    envelope,
    state: "pending",
    attemptCount: 0,
    nextRetryAt: null,
    lastError: null,
    errorClass: null,
    createdAt: nowMs,
    parked: false,
  }));

  onCut?.("before-copy");
  persistence.transaction(() => {
    const COPY_CHUNK = 250;
    for (let start = 0; start < candidateRows.length; start += COPY_CHUNK) {
      persistence.insertIgnore(candidateRows.slice(start, start + COPY_CHUNK));
    }
    onCut?.("after-copy-before-verify");
    const persistedIds = new Set(persistence.loadAll().map((row) => row.envelope.id));
    for (const id of sourceIds) {
      if (!persistedIds.has(id)) {
        throw new Error(`outbox migration verification failed: missing envelope id ${id}`);
      }
    }
    onCut?.("after-verify-before-marker");
    persistence.setMeta(
      OUTBOX_MIGRATED_META_KEY,
      JSON.stringify({
        version: 1,
        lastRunAt: nowMs,
        lastBatchCount: source.length,
        cumulativeCheck: "id-set-verified",
      }),
    );
  });
  onCut?.("after-marker-commit-before-source-cleanup");

  // Post-verify source cleanup in a separate projection transaction.
  const deleteStmt = store.database.prepare("DELETE FROM local_op_log WHERE id = ? AND pushed_at IS NULL");
  store.database.transaction(() => {
    for (const id of sourceIds) deleteStmt.run(id);
  })();

  return { imported: source.length, cleanedSource: sourceIds.size };
}

/**
 * Downgrade / rollback helper: write every unacknowledged outbox row back into
 * the projection's `local_op_log` as unpushed (`pushed_at = NULL`) so a legacy pre-separate-outbox
 * binary (which reads `local_op_log`) never loses intent. Includes quarantined
 * rows — a rolled-back binary treats them as unpushed retries, never drops
 * them. Verifies the full id set before returning.
 */
export function exportOutboxToLocalOpLog(
  store: Store,
  persistence: OutboxPersistence,
): { exported: number } {
  const rows = persistence.loadAll();
  const upsert = store.database.prepare(`
    INSERT INTO local_op_log (id, envelope, created_at, pushed_at)
    VALUES (?, ?, ?, NULL)
    ON CONFLICT(id) DO UPDATE SET envelope = excluded.envelope, pushed_at = NULL
  `);
  store.database.transaction(() => {
    for (const row of rows) {
      upsert.run(row.envelope.id, JSON.stringify(row.envelope), row.createdAt);
    }
  })();

  const unpushedIds = new Set(
    (store.unpushedEnvelopes() as Array<{ id?: string }>).map((env) => env?.id).filter((id): id is string => typeof id === "string"),
  );
  for (const row of rows) {
    if (!unpushedIds.has(row.envelope.id)) {
      throw new Error(`downgrade export verification failed: envelope ${row.envelope.id} missing from local_op_log`);
    }
  }
  return { exported: rows.length };
}
