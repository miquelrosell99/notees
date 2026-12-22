/**
 * Transport-level error: the WIRE.md error envelope
 * `{"error": {"code", "message", "status"}}` surfaced as a typed Error.
 * A 429 may carry Retry-After in milliseconds for the outbox's delayed retry.
 */

export class TransportError extends Error {
  readonly retryAfterMs: number | undefined;

  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    options?: ErrorOptions & { retryAfterMs?: number },
  ) {
    super(message, options);
    this.name = "TransportError";
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/**
 * The server log was pruned after compaction, so a from-seq-0 verified
 * rebuild cannot reconstruct pre-prune state. Informational: the restored
 * snapshot + tail are intact and no action is required.
 */
export class PrunedRebuildSkippedError extends Error {
  readonly code = "server_log_pruned";
  readonly benign = true;

  constructor(message: string) {
    super(message);
    this.name = "PrunedRebuildSkippedError";
  }
}

/**
 * Client snapshot upload skipped (pre-flight cap or relay 413): sync itself
 * keeps working and a server-side snapshot covers restore, so this is an
 * advisory diagnostic, never a failing sync or push warning.
 */
export class SnapshotUploadCapError extends Error {
  readonly code = "snapshot_upload_cap";
  readonly benign = true;

  constructor(message: string) {
    super(message);
    this.name = "SnapshotUploadCapError";
  }
}

/** Non-failing sync notice that must never surface as a sync/push error (also matches across an RPC boundary that preserves `code`/`benign`). */
export function isBenignSyncDiagnostic(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { benign?: unknown; code?: unknown };
  return (
    error instanceof PrunedRebuildSkippedError ||
    candidate.benign === true ||
    candidate.code === "server_log_pruned" ||
    candidate.code === "snapshot_upload_cap"
  );
}

export type SnapshotCheckpointErrorCode =
  | "checkpoint_invalid_image"
  | "checkpoint_unsupported_schema"
  | "checkpoint_incompatible_pruned_log";

/**
 * A relay checkpoint or epoch target cannot be adopted without breaking
 * checkpoint purity, and falling back to log catch-up could skip envelopes.
 * Thrown BEFORE wiping local state or advancing the seq cursor.
 */
export class SnapshotCheckpointError extends Error {
  readonly detail: Record<string, unknown> | undefined;

  constructor(
    readonly code: SnapshotCheckpointErrorCode,
    message: string,
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SnapshotCheckpointError";
    this.detail = detail;
  }
}

/**
 * Deterministic remote-pull halt: ciphertext failed authentication/decryption
 * (`code: "decrypt_failed"`). Cursor stays at the last durable page boundary,
 * local store and outbox untouched by the failing page; never dispositioned.
 */
export class RemotePullHaltError extends Error {
  constructor(
    readonly code: "decrypt_failed",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RemotePullHaltError";
  }
}

/**
 * A freshness barrier could not establish `projectionHealth === "fresh"` at
 * the observed relay head. Carries the failing health plus the structured
 * detail surfaces need for `error.details` (cursor/head/epoch + counts).
 */
export class FreshnessError extends Error {
  constructor(
    readonly health: "fresh" | "behind" | "quarantined" | "restoring" | "unavailable",
    readonly detail: {
      cursorSeq: number;
      latestSeq: number;
      restoreEpoch: number;
      observedRestoreEpoch: number | null;
      pendingDependencyCount: number;
      remoteQuarantinedCount: number;
    },
    message: string,
  ) {
    super(message);
    this.name = "FreshnessError";
  }
}
