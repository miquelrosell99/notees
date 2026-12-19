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
