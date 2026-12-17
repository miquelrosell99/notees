/**
 * Transport-level error: the WIRE.md error envelope
 * `{"error": {"code", "message", "status"}}` surfaced as a typed Error.
 */

export class TransportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TransportError";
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
