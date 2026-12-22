/**
 * SyncEngine: the client/server sync engine — outbox push, seq-cursor
 * catch-up pull, snapshot shortcut, restoreEpoch wipe+park recovery, realtime
 * acceleration hook, and conflict reporting. Port of
 * `frontend/src/core/sync.ts` (the 968-line SyncEngine) adapted to WIRE.md:
 *  - seq is the only ordering authority (no HLC catch-up; HLC is the sealed
 *    LWW causality metadata, and snapshot decisions compare server seqs);
 *  - envelopes validated/applied via deterministic remote apply
 *    (`Store.applyRemoteDeterministic`) with durable `pending_dependency` parking,
 *    generation-end finalization, and `ProjectionHealth`;
 *  - the server seq cursor persists in app_meta (see meta.ts for why not
 *    sync_state.cursor_seq);
 *  - E2EE is REQUIRED (EnvelopeCrypto): the v4 wire and checkpoints carry
 *    only ciphertext (decrypt-before-apply); key custody lives in the client.
 *    The WS acceleration path is wired through Transport.subscribe
 *    (HttpTransport implements it).
 */

import {
  maxHlc,
  wireEnvelopeSchema,
  type Clock,
  type Envelope,
  type Hlc,
  type PresenceClientFrame,
  type WireEnvelope,
} from "@notees/protocol";
import {
  CANONICAL_SNAPSHOT_FORMAT_VERSION,
  CANONICAL_SNAPSHOT_STORE_SCHEMA_VERSION,
  CanonicalSnapshotError,
  SCHEMA_VERSION,
  validateEnvelope,
  type ChangeSummary,
  type Store,
} from "@notees/store";

import { detectConflicts, type SyncConflict } from "./conflicts.js";
import { summarizeAppliedChanges, summarizeEnvelopes, mergeChangeInfo, type BatchChangeInfo } from "./change-info.js";
import {
  FreshnessError,
  isBenignSyncDiagnostic,
  PrunedRebuildSkippedError,
  RemotePullHaltError,
  SnapshotCheckpointError,
  SnapshotUploadCapError,
  TransportError,
  type SnapshotCheckpointErrorCode,
} from "./errors.js";
import { SyncMeta } from "./meta.js";
import { Outbox, type OutboxEntry, type OutboxState } from "./outbox.js";
import {
  classifyPushError,
  type OutboxErrorClass,
  type OutboxPersistence,
} from "./outbox-persistence.js";
import {
  migrateLegacyLocalOpLog,
  readLegacyUnpushedEnvelopes,
} from "./outbox-migration.js";
import type {
  BlockSample,
  EnvelopeCrypto,
  OutboxStatusCounts,
  ProjectionHealth,
  SnapshotMeta,
  SnapshotUploadProgress,
  SyncEngineCallbacks,
  SyncPullOutcome,
  SyncPushOutcome,
  SyncPushProgress,
  SyncResult,
  SyncStatus,
  Transport,
} from "./types.js";

const SQLITE_MAGIC = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33,
  0x00,
]);

/** True when the bytes carry the SQLite header magic (a plaintext image). */
export function hasSqliteMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_MAGIC.length) return false;
  for (let i = 0; i < SQLITE_MAGIC.length; i++) {
    if (bytes[i] !== SQLITE_MAGIC[i]) return false;
  }
  return true;
}

/** SQLite database header byte offset of PRAGMA user_version (4-byte big-endian). */
const SQLITE_USER_VERSION_OFFSET = 60;

/**
 * Preflight a decrypted snapshot image before any local store swap. Images
 * with user_version = 0 (unversioned partial table exports) or a schema newer
 * than this build are refused explicitly — never partially migrated into a
 * clean-looking projection.
 */
export function inspectSnapshotImageHeader(
  bytes: Uint8Array,
  maxSchemaVersion: number = SCHEMA_VERSION,
): { ok: true; userVersion: number } | { ok: false; code: SnapshotCheckpointErrorCode; reason: string } {
  if (bytes.byteLength < 100 || !hasSqliteMagic(bytes)) {
    return {
      ok: false,
      code: "checkpoint_invalid_image",
      reason: "decrypted snapshot blob is not a complete SQLite database image",
    };
  }
  const userVersion = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    SQLITE_USER_VERSION_OFFSET,
    false,
  );
  if (userVersion === 0) {
    return {
      ok: false,
      code: "checkpoint_unsupported_schema",
      reason: "snapshot image carries no declared store schema version (user_version = 0)",
    };
  }
  if (userVersion > maxSchemaVersion) {
    return {
      ok: false,
      code: "checkpoint_unsupported_schema",
      reason: `snapshot store schema v${userVersion} is newer than this client supports (v${maxSchemaVersion})`,
    };
  }
  return { ok: true, userVersion };
}

/**
 * True when the relay log still holds every envelope from the workspace's
 * beginning, so wiping the local store and replaying from seq 0 rebuilds the
 * full graph. `prunedEnvelopeCount === 0` is authoritative when present
 * (envelope seqs are server-wide across workspaces, so `oldestSeq > 1` alone
 * does not imply pruning); a relay that only reports `oldestSeq` falls back
 * to `oldestSeq <= 1`, and a legacy relay reporting neither is treated as
 * unpruned (backward-compatible).
 */
export function isServerLogComplete(meta: SnapshotMeta): boolean {
  if (typeof meta.prunedEnvelopeCount === "number") return meta.prunedEnvelopeCount === 0;
  if (meta.oldestSeq !== undefined && meta.oldestSeq !== null) return meta.oldestSeq <= 1;
  return true;
}

/**
 * Transient backoff ladder (5s, 15s, 1m, 5m, 30m): retries continue forever
 * with the last rung as the cap and jitter — network/5xx/auth/key-missing
 * failures NEVER quarantine outbox entries. Only deterministic 4xx
 * rejections isolated by bisection quarantine a singleton.
 */
const RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000, 1_800_000] as const;
const MAX_PUSH_PASSES = 50;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_CATCH_UP_LIMIT = 1000;
/**
 * Catch-up pages apply in sub-batches of this many envelopes, with a
 * macrotask yield between sub-batches: one page is ONE store transaction of
 * up to catchUpLimit envelopes, and on the embedding worker that synchronous
 * stretch queues every read RPC behind it (the search-starvation pathology).
 * Sub-batching bounds the uninterruptible stretch; the page cursor still
 * advances once per page, so a crash mid-page replays idempotently.
 */
const DEFAULT_APPLY_SUB_BATCH = 100;
/**
 * Realtime-drain breathing: the drain loop yields a macrotask after this
 * many frames or this many ms of continuous applying, whichever comes
 * first. `await` on an already-resolved promise only reaches the microtask
 * queue — posted worker messages are macrotasks, so a long no-crypto drain
 * would otherwise starve queued read RPCs for its whole duration.
 */
const WS_DRAIN_YIELD_FRAMES = 8;
function deferredCount(items: ReadonlyArray<{ seq: number }>, maxSeq: number): number {
  let n = 0;
  for (const item of items) if (item.seq > maxSeq) n += 1;
  return n;
}

const WS_DRAIN_YIELD_MS = 8;
/** Block samples retained for the host's starvation instrumentation. */
const BLOCK_SAMPLE_CAP = 50;
/** Stretches at or above this log a console warning (the loud-surface rule). */
const BLOCK_WARN_MS = 100;
const ZERO_HLC: Hlc = { physical: 0, logical: 0 };

/** A macrotask yield — the ONLY await that releases posted worker messages. */
function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The default pre-flight snapshot-upload limit, below the relay's route-local
 * body cap (apps/server routes-relay.ts, 512 MiB). Not a mirror of it: the
 * cap exists to protect every observer of browser traffic, not just the
 * relay. A snapshot PUT's body rides CDP as a single Network frame (the
 * verify smoke drives the browser over a pipe), and V8 caps strings at
 * ~512 Mi chars — a ~510 MiB body already produced a 545 MB frame that
 * killed the smoke with ERR_STRING_TOO_LONG. Keep a wide margin.
 *
 * Streaming uploads (the OPFS-VFS backend's snapshotStream) apply this bound
 * to the RAW image size — a conservative upper bound on the compressed body
 * that actually crosses the wire.
 */
export const SNAPSHOT_UPLOAD_BODY_LIMIT = 256 * 1024 * 1024;
/** Raw-image floor for compacting before an upload (free pages don't ride along). */
export const SNAPSHOT_COMPACT_THRESHOLD = 32 * 1024 * 1024;
/** Sealed-image ceiling for the single-PUT path; above it the upload rides part+commit. */
export const SNAPSHOT_CHUNK_THRESHOLD = 48 * 1024 * 1024;
/**
 * Minimum wall-clock interval between client snapshot uploads (6 h). A sealed
 * workspace leaves the relay's snapshot watermark to client uploads, and
 * without a floor every sync cycle that applied new ops re-runs the
 * compact+seal+upload of the whole projection — on a large sealed workspace
 * that blocks the embedding thread for seconds per cycle (observed
 * on a ~160 MiB sealed workspace: uploads every 30–60 min, each
 * freezing the web client's worker — and every edit with it — for 5–30 s).
 */
export const SNAPSHOT_UPLOAD_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
/**
 * Escape hatch for the min-interval throttle: when the relay's snapshot
 * watermark trails the applied log head by at least this many envelopes, a
 * fresh client's restore would replay a painful tail, so the upload rides
 * even inside the interval.
 */
export const SNAPSHOT_UPLOAD_BEHIND_OPS = 50_000;
/**
 * Self-heal threshold (envelopes): when the relay's snapshot trails the log
 * head by more than this AND this device is upload-gated (it restored from a
 * snapshot, so verifiedSeq < cursorSeq), the engine schedules a verified
 * rebuild — a local wipe + full log replay — so the upload gate re-opens and
 * the stale server snapshot gets refreshed. Without it the gate is permanent
 * on a sealed workspace (every fresh client restores the snapshot, so no
 * device ever uploads again and the checkpoint stales without bound). The
 * rebuild costs one full replay on ONE device per crossing — after its
 * upload lands, every other device sees a fresh snapshot and never triggers.
 * Defaults to SNAPSHOT_SELF_HEAL_BEHIND_OPS (10_000); 0 disables the heal.
 */
export const SNAPSHOT_SELF_HEAL_BEHIND_OPS = 10_000;
/** Part size for the chunked path (the relay's per-part contract is ≤64 MiB). */
export const SNAPSHOT_PART_SIZE = 64 * 1024 * 1024;

/**
 * Fresh multipart-upload id (uuid where the runtime offers it, an RFC 4122
 * shape built from getRandomValues otherwise — mirrors the offline-id fallback).
 */
function newUploadId(): string {
  const webCrypto = globalThis.crypto as
    | { randomUUID?: () => string; getRandomValues?: (bytes: Uint8Array) => Uint8Array }
    | undefined;
  if (webCrypto !== undefined && typeof webCrypto.randomUUID === "function") {
    return webCrypto.randomUUID();
  }
  if (webCrypto !== undefined && typeof webCrypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * True when an upload failure is the relay's request-body cap (413) — the
 * one error that retrying can never heal. Accepts the typed
 * TransportError and any foreign error carrying a numeric `status`, so a
 * non-HTTP transport implementation can't smuggle a permanent failure past
 * the report latch.
 */
function isBodyTooLarge(error: unknown): boolean {
  if (error instanceof TransportError) return error.status === 413;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { status?: unknown }).status === 413
  );
}

export interface SyncEngineOptions {
  /** Workspace this engine syncs; keys the persisted watermarks. */
  workspaceId?: string;
  /** Wall clock (ms epoch) for backoff scheduling; defaults to Date.now. */
  now?: () => number;
  /** Push chunk size (WIRE.md caps batches at 1000). */
  batchSize?: number;
  /** Catch-up page size. */
  catchUpLimit?: number;
  /**
   * Sub-batch size for catch-up page applies (default 100): each sub-batch
   * is its own store transaction followed by a macrotask yield, so queued
   * read RPCs on the embedding worker interleave with a long replay. 0 or 1
   * restores the one-transaction-per-page behavior.
   */
  applySubBatchSize?: number;
  /**
   * Host-provided read-idle gate awaited ONCE before a snapshot seal starts
   * (the compact + export + encrypt stretch blocks the embedding thread for
   * seconds on a large workspace). The web worker resolves it when no read
   * RPC has run for a quiet window; absent → the seal runs inline (server,
   * CLI, tests).
   */
  waitForIdle?: () => Promise<void>;
  /**
   * Pre-flight snapshot-upload body limit (bytes): at or above this the
   * upload is skipped rather than transferred, mirroring the relay's own
   * body cap. Defaults to SNAPSHOT_UPLOAD_BODY_LIMIT (256 MiB — the tooling-safe margin, not the relay's 512 MiB cap).
   */
  snapshotUploadLimit?: number;
  /**
   * Auto-prune the server log after a successful snapshot upload (default
   * false): the engine calls transport.pruneLog, deleting envelopes the
   * just-uploaded snapshot covers while keeping autoPruneRetentionDays of
   * recent history readable. Best-effort — a prune failure never fails the
   * upload or the sync cycle.
   */
  autoPrune?: boolean;
  /** Retention tail for autoPrune (days, default 30). */
  autoPruneRetentionDays?: number;
  /**
   * Raw-image floor for compacting before an upload (bytes): at or above
   * this the image is VACUUMed before sealing so replay-derived free pages
   * don't ride along. Defaults to SNAPSHOT_COMPACT_THRESHOLD (32 MiB).
   */
  snapshotCompactThreshold?: number;
  /**
   * Sealed-image ceiling for the single-PUT path (bytes): above this the
   * upload rides the part+commit multipart flow instead. Defaults to
   * SNAPSHOT_CHUNK_THRESHOLD (48 MiB).
   */
  snapshotChunkThreshold?: number;
  /** Part size for the chunked path. Defaults to SNAPSHOT_PART_SIZE (64 MiB). */
  snapshotPartSize?: number;
  /**
   * Minimum wall-clock interval between client snapshot uploads (ms): within
   * the interval an otherwise-triggered upload rides out unless the relay's
   * snapshot has none at all or trails the log head by
   * `snapshotUploadBehindOps` envelopes. 0 disables the throttle. Defaults to
   * SNAPSHOT_UPLOAD_MIN_INTERVAL_MS (6 h) — see its comment for the pathology
   * this prevents on sealed workspaces.
   */
  snapshotUploadMinIntervalMs?: number;
  /**
   * Escape threshold for the min-interval throttle (envelopes): uploads ride
   * even inside the interval once the relay snapshot watermark trails the
   * applied log head by this much. Defaults to SNAPSHOT_UPLOAD_BEHIND_OPS
   * (50_000).
   */
  snapshotUploadBehindOps?: number;
  /**
   * Self-heal threshold (envelopes): an upload-gated device (restored from a
   * snapshot, verifiedSeq < cursorSeq) facing a relay snapshot this far
   * behind the log head schedules a verified rebuild — a local wipe + full
   * replay that re-opens the upload gate and refreshes the stale checkpoint.
   * 0 disables the heal. Defaults to SNAPSHOT_SELF_HEAL_BEHIND_OPS (10_000).
   */
  snapshotSelfHealBehindOps?: number;
  /**
   * Outbox transient backoff ladder (ms per failed-attempt rung, last rung =
   * cap for infinite retry with [0.8, 1.2) jitter): failed pushes retry
   * forever for transient classes; A 429 rides Retry-After without
   * quarantining. Never applies to deterministic 4xx bisection quarantine.
   * Defaults to [5s, 15s, 60s, 5m, 30m]; tests shorten it.
   */
  retryDelaysMs?: readonly number[];
  /** Durable outbox persistence store (separate from projection lifetime). */
  outboxPersistence?: OutboxPersistence;
  /** Random source in [0, 1) for backoff jitter (pass () => 0.5 for deterministic tests). */
  random?: () => number;
  /** Import legacy unpushed `local_op_log` rows into the durable outbox on open (default true). */
  migrateLocalOpLog?: boolean;
  callbacks?: SyncEngineCallbacks;
  /**
   * The E2EE boundary: encrypt at the push boundary, decrypt before apply,
   * seal snapshot blobs. REQUIRED — E2EE is the only mode; there is no
   * plaintext wire.
   */
  crypto: EnvelopeCrypto;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Extract the partial push outcome attached to a failed push rejection, if present. */
export function getPushOutcomeFromError(error: unknown): SyncPushOutcome | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = (error as { pushResult?: unknown }).pushResult;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const shape = candidate as Partial<SyncPushOutcome>;
  if (!Array.isArray(shape.acknowledgedIds) || !Array.isArray(shape.pendingIds)) return undefined;
  return shape as SyncPushOutcome;
}

interface PushAccumulator {
  acknowledgedIds: string[];
  ackSet: Set<string>;
  quarantinedIds: string[];
  quarSet: Set<string>;
  recordSuccess: (chunk: OutboxEntry[]) => void;
}

/**
 * Push the outbox for relay-ack results without throwing on transport failure:
 * returns a normalized `SyncPushOutcome` whose `acknowledgedIds` contains ONLY
 * server-acknowledged envelope ids (including partial acks completed before a
 * later chunk failed). Callers that require ack (CLI imperative writes,
 * explicit sync-now, workflow action audit) check `outcome.acknowledgedIds`
 * and `outcome.success` rather than treating local intent as saved.
 */
export interface FreshnessTarget {
  restoreEpoch: number;
  latestSeq: number;
  verifiedAtSeq: number;
}

export async function runPushForAck(engine: SyncEngine): Promise<SyncPushOutcome> {
  try {
    // The ack barrier force-drains: a write that just failed with a fresh
    // backoff must still be attempted now — the command's exit code reports
    // THIS command's relay acknowledgement, not a future retry's.
    return await engine.push(undefined, { force: true });
  } catch (error) {
    const err = asError(error);
    const attached = getPushOutcomeFromError(error) ?? engine.getLastPushOutcome();
    if (attached !== null && attached !== undefined) {
      return { ...attached, success: false, error: attached.error ?? err };
    }
    const entries = engine.getOutboxEntries();
    return {
      success: false,
      acknowledgedIds: [],
      pendingIds: entries.filter((e) => e.state !== "quarantined").map((e) => e.envelope.id),
      quarantinedIds: entries.filter((e) => e.state === "quarantined").map((e) => e.envelope.id),
      error: err,
    };
  }
}

export class SyncEngine {
  private readonly store: Store;
  private readonly transport: Transport;
  private readonly clock: Clock;
  private readonly outbox: Outbox;
  private readonly outboxPersistence: OutboxPersistence | undefined;
  private readonly meta: SyncMeta;
  private readonly workspaceId: string;
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly catchUpLimit: number;
  /** Catch-up sub-batch size; mirrors the SyncEngineOptions field. */
  private readonly applySubBatchSize: number;
  /** Host read-idle gate before a snapshot seal; mirrors SyncEngineOptions. */
  private readonly waitForIdle: (() => Promise<void>) | undefined;
  /** Measured synchronous stretches (apply transactions, snapshot seals) — the starvation instrumentation. */
  private readonly blockSamples: BlockSample[] = [];
  /**
   * Pre-flight snapshot-upload body limit (bytes): at or above this the
   * upload is skipped rather than transferred, mirroring the relay's own
   * body cap. Mirrors the SyncEngineOptions field.
   */
  private readonly snapshotUploadLimit: number;
  /** Raw-image compact floor; mirrors the SyncEngineOptions field. */
  private readonly snapshotCompactThreshold: number;
  /** Auto-prune after a successful snapshot upload; mirrors SyncEngineOptions. */
  private readonly autoPrune: boolean;
  private readonly autoPruneRetentionDays: number;
  /** Sealed-image single-PUT ceiling; above it the multipart flow rides. */
  private readonly snapshotChunkThreshold: number;
  /** Part size for the multipart flow. */
  private readonly snapshotPartSize: number;
  /** Min-interval throttle; mirrors the SyncEngineOptions field. */
  private readonly snapshotUploadMinIntervalMs: number;
  /** Behind-ops escape threshold; mirrors the SyncEngineOptions field. */
  private readonly snapshotUploadBehindOps: number;
  /** Self-heal trigger threshold; mirrors the SyncEngineOptions field. */
  private readonly snapshotSelfHealBehindOps: number;
  /** Outbox retry backoff schedule; mirrors the SyncEngineOptions field. */
  private readonly retryDelaysMs: readonly number[];
  private callbacks: SyncEngineCallbacks;
  /** The E2EE boundary (required — E2EE is the only mode). Swapped via setCrypto on key rotation. */
  private crypto: EnvelopeCrypto;

  private cursorSeq: number;
  /**
   * The server seq up to which the store's CONTENT is verified by local
   * apply — the snapshot-upload invariant's anchor (see maybeUploadSnapshot).
   * 0 = the content is upstream trust only (fresh store, epoch wipe, or a
   * snapshot restore): the image may lag the watermark it claims, so it must
   * not become a bootstrap source for other devices until the log has been
   * replayed locally.
   */
  private verifiedSeq: number;
  private receivedHlc: Hlc;
  private restoreEpoch: number;
  private status: SyncStatus = "idle";
  private lastError: Error | null = null;
  /** Server upToSeq of the last snapshot this device uploaded; avoids re-uploading. Durable (app_meta). */
  private uploadedSnapshotSeq: number | null = null;
  /**
   * Wall clock (this.now) of the last successful snapshot upload — the
   * min-interval throttle's durable anchor (an epoch bump resets it, same as
   * uploadedSnapshotSeq: the wiped relay needs the re-upload promptly).
   */
  private lastSnapshotUploadAt: number | null = null;
  /**
   * The in-flight client snapshot-upload progress, if any — mirrored to
   * callbacks.onSnapshotUpload and readable by the embedding client's
   * status() between callback firings.
   */
  private snapshotUploadProgress: SnapshotUploadProgress | null = null;
  /**
   * The server-side snapshot view from the most recent pull (hasSnapshot /
   * watermark seq) — the sync-details panel's "server snapshot" row and the
   * behind-threshold diagnostics. Reflects the pull that SAW it: an upload
   * this cycle advances the relay after the meta was read.
   */
  private lastServerSnapshot: { hasSnapshot: boolean; upToSeq: number | null } | null = null;

  private reportSnapshotUpload(progress: SnapshotUploadProgress | null): void {
    this.snapshotUploadProgress = progress;
    this.callbacks.onSnapshotUpload?.(progress);
  }

  /** The server-side snapshot view from the most recent pull (null before the first pull). */
  getServerSnapshot(): { hasSnapshot: boolean; upToSeq: number | null } | null {
    return this.lastServerSnapshot;
  }

  /** Wall clock (engine clock) of the last successful snapshot upload; null when none this epoch. */
  getLastSnapshotUploadAt(): number | null {
    return this.lastSnapshotUploadAt;
  }
  private snapshotQuarantineReported = false;
  /**
   * The unverified-content upload latch: a device whose store was built or
   * refreshed from a snapshot restore (verifiedSeq < cursorSeq) must not
   * upload — the image may lag the watermark it claims, and re-uploading it
   * would re-poison every fresh restore (lineage). Surfaced ONCE
   * per session; reset when an upload succeeds.
   */
  private snapshotUnverifiedReported = false;
  /** Once-per-session latch for skipping checkpoint upload over unacknowledged local intent. */
  private snapshotLocalIntentReported = false;
  /** Highest relay latestSeq observed from snapshot probes or WS hello frames. */
  private lastObservedHeadSeq: number | null = null;
  private lastObservedRestoreEpoch: number | null = null;
  private restoreInProgress = false;
  private snapshotHealthReported = false;
  /**
   * Verified-rebuild (self-heal) state. `rebuildPending` is durable: a heal
   * (local wipe + full replay) is mid-flight, so pulls ignore the server
   * snapshot — restoring it would discard the partial replay and re-pin
   * verifiedSeq at 0. `rebuildRequested` is the in-session schedule set by
   * the upload gate and consumed by the sync-cycle orchestrator.
   * `rebuildAttempts` bounds the heal to two runs per session (the initial
   * run plus one restart if a wedge — a realtime frame jumping the cursor
   * past unreplayed ranges — leaves verifiedSeq behind).
   */
  private rebuildPending = false;
  private rebuildRequested = false;
  private rebuildAttempts = 0;
  /**
   * Once-per-session latch for the pruned-log rebuild refusal: a restored
   * sealed snapshot on a pruned relay stays valid (snapshot + tail replay),
   * so skipping the destructive from-0 rebuild is reported once, never
   * escalated to a sync error or repeated every cycle.
   */
  private prunedRebuildReported = false;
  /**
   * The oversize-upload report latch: the relay answers an over-cap
   * snapshot PUT with 413, and unlike transient failures that never heals by
   * retrying, so it is surfaced ONCE per session (onDiagnostic, or log +
   * onError fallback) instead of being swallowed on every sync cycle. Reset
   * when an upload succeeds.
   */
  private snapshotOversizeReported = false;
  private inFlightSync: Promise<unknown> | null = null;
  private inFlightPush: Promise<SyncPushOutcome> | null = null;
  private pushAgain = false;
  private lastPushOutcome: SyncPushOutcome | null = null;
  private pullInFlight = false;
  private autoSyncTimer: ReturnType<typeof setInterval> | null = null;

  private readonly statusListeners = new Set<
    (status: SyncStatus, error: Error | null) => void
  >();
  private readonly conflictListeners = new Set<(conflicts: SyncConflict[]) => void>();
  private wsBuffer: Array<{ envelopes: WireEnvelope[]; seqs: Record<string, number> }> = [];
  /** Reentrancy latch: only one drain (sync or async) may own the buffer. */
  private wsDraining = false;
  /** The in-flight background drain, awaited directly by whenRealtimeIdle. */
  private wsDrainPromise: Promise<void> | null = null;
  private unsubscribeRealtime: (() => void) | null = null;

  constructor(store: Store, transport: Transport, clock: Clock, options: SyncEngineOptions) {
    this.store = store;
    this.transport = transport;
    this.clock = clock;
    this.workspaceId = options.workspaceId ?? "00000000-0000-0000-0000-000000000000";
    this.now = options.now ?? (() => Date.now());
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.catchUpLimit = options.catchUpLimit ?? DEFAULT_CATCH_UP_LIMIT;
    this.applySubBatchSize = options.applySubBatchSize ?? DEFAULT_APPLY_SUB_BATCH;
    this.waitForIdle = options.waitForIdle;
    this.snapshotUploadLimit = options.snapshotUploadLimit ?? SNAPSHOT_UPLOAD_BODY_LIMIT;
    this.autoPrune = options.autoPrune ?? false;
    this.autoPruneRetentionDays = options.autoPruneRetentionDays ?? 30;
    this.snapshotCompactThreshold = options.snapshotCompactThreshold ?? SNAPSHOT_COMPACT_THRESHOLD;
    this.snapshotUploadMinIntervalMs = options.snapshotUploadMinIntervalMs ?? SNAPSHOT_UPLOAD_MIN_INTERVAL_MS;
    this.snapshotUploadBehindOps = options.snapshotUploadBehindOps ?? SNAPSHOT_UPLOAD_BEHIND_OPS;
    this.snapshotSelfHealBehindOps =
      options.snapshotSelfHealBehindOps ?? SNAPSHOT_SELF_HEAL_BEHIND_OPS;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.snapshotChunkThreshold = options.snapshotChunkThreshold ?? SNAPSHOT_CHUNK_THRESHOLD;
    this.snapshotPartSize = options.snapshotPartSize ?? SNAPSHOT_PART_SIZE;
    this.callbacks = options.callbacks ?? {};
    this.crypto = options.crypto;
    this.meta = new SyncMeta(store, `sync:${this.workspaceId}:state`);
    const persisted = this.meta.load();
    this.cursorSeq = persisted?.cursorSeq ?? 0;
    this.verifiedSeq = persisted?.verifiedSeq ?? 0;
    this.receivedHlc = persisted?.receivedHlc ?? ZERO_HLC;
    this.restoreEpoch = persisted?.restoreEpoch ?? 0;
    this.uploadedSnapshotSeq = persisted?.uploadedSnapshotSeq ?? null;
    this.lastSnapshotUploadAt = persisted?.lastSnapshotUploadAt ?? null;
    this.rebuildPending = persisted?.rebuildPending ?? false;
    this.outboxPersistence = options.outboxPersistence;
    this.outbox = new Outbox({
      ...(options.outboxPersistence !== undefined ? { persistence: options.outboxPersistence } : {}),
      now: this.now,
      ...(options.random !== undefined ? { random: options.random } : {}),
    });
    this.rehydrateOutbox(options.migrateLocalOpLog !== false);
  }

  // --- status & subscriptions ---------------------------------------------------

  getStatus(): SyncStatus {
    return this.status;
  }

  getLastError(): Error | null {
    return this.lastError;
  }

  getCursorSeq(): number {
    return this.cursorSeq;
  }

  /** Highest relay seq whose content is locally verified by clean apply (never advances across dispositions/parks or from snapshot trust). */
  getVerifiedSeq(): number {
    return this.verifiedSeq;
  }

  /** Highest relay latestSeq seen in snapshot meta or WS hello (null before any observation). */
  getLastObservedHeadSeq(): number | null {
    return this.lastObservedHeadSeq;
  }

  getRestoreEpoch(): number {
    return this.restoreEpoch;
  }

  getOutboxCounts(): OutboxStatusCounts {
    return this.outbox.counts();
  }

  /**
   * The recorded synchronous stretches (newest last, capped): the host's
   * starvation instrumentation — WHICH apply/seal blocked the embedding
   * thread and for how long. Read-only copy.
   */
  blockStats(): BlockSample[] {
    return [...this.blockSamples];
  }

  /**
   * Record one measured synchronous stretch. Stretches at or above
   * BLOCK_WARN_MS also log loud — a silent multi-second block is how the
   * search-starvation pathology hid.
   */
  private noteBlock(kind: BlockSample["kind"], ms: number, detail?: string): void {
    const sample: BlockSample = { kind, ms, at: this.now(), ...(detail !== undefined ? { detail } : {}) };
    this.blockSamples.push(sample);
    if (this.blockSamples.length > BLOCK_SAMPLE_CAP) {
      this.blockSamples.splice(0, this.blockSamples.length - BLOCK_SAMPLE_CAP);
    }
    if (ms >= BLOCK_WARN_MS) {
      console.warn(
        `[notees-sync] ${kind} blocked the embedding thread for ${Math.round(ms)} ms` +
          (detail !== undefined ? ` (${detail})` : ""),
      );
    }
  }

  /**
   * Live outbox entries (envelope + state machine fields) for the sync-queue
   * UI — pending / in_flight / failed / quarantined with attempts, backoff,
   * and last error. Acknowledged envelopes leave the outbox; the embedding
   * client's done feed covers them.
   */
  getOutboxEntries(): OutboxEntry[] {
    return this.outbox.list();
  }

  getParkedCount(): number {
    return this.outbox.parkedCount();
  }

  /** Remote terminal dispositions (`quarantined_envelope`) — separate from local outbox quarantine. */
  getRemoteQuarantinedCount(): number {
    return this.store.remoteQuarantinedCount();
  }

  /** Parked unresolved remote dependencies (`pending_dependency`) awaiting drain or generation-end disposition. */
  getPendingDependencyCount(): number {
    return this.store.pendingDependencyCount();
  }

  /**
   * Remote materialization health of the local projection against an explicit
   * target relay head (or the last observed relay head). Evaluates pure local
   * state — callers that require a specific head H run a freshness barrier to
   * H first. Never folds local outbox state into projection health.
   */
  getProjectionHealth(targetHead?: number): ProjectionHealth {
    if (this.restoreInProgress || this.rebuildPending) return "restoring";
    if (this.store.isClosed) return "unavailable";
    try {
      const target = targetHead ?? this.lastObservedHeadSeq;
      if (this.lastObservedRestoreEpoch === null) return "behind";
      if (this.lastObservedRestoreEpoch !== this.restoreEpoch) return "behind";
      if (this.store.pendingDependencyCount() > 0) return "behind";
      if (target === null || this.cursorSeq < target) return "behind";
      if (this.store.remoteQuarantinedCount() > 0) return "quarantined";
      return "fresh";
    } catch {
      return "unavailable";
    }
  }

  /** Live outbox state for an envelope id ({ state, parked }), or null when no longer tracked (acked). */
  getOutboxState(id: string): { state: OutboxState; parked: boolean } | null {
    return this.outbox.stateOf(id);
  }

  setCallbacks(callbacks: SyncEngineCallbacks): void {
    this.callbacks = callbacks;
  }

  subscribeStatus(callback: (status: SyncStatus, error: Error | null) => void): () => void {
    callback(this.status, this.lastError);
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  subscribeConflicts(callback: (conflicts: SyncConflict[]) => void): () => void {
    this.conflictListeners.add(callback);
    return () => this.conflictListeners.delete(callback);
  }

  private setStatus(status: SyncStatus, error: Error | null = null): void {
    if (error !== null) {
      // Surface sync/realtime failures with their full stack: the UI footer
      // shows only the message, and the worker RPC boundary drops stacks
      // entirely (handleMessage serializes { error: message }), so without
      // this the original throw site is unrecoverable.
      console.error(`[notees-sync] status=${status}:`, (error.stack ?? error.message).slice(0, 4096));
    }
    this.status = status;
    this.lastError = error;
    this.callbacks.onStatusChange?.(status, error);
    for (const listener of this.statusListeners) listener(status, error);
  }

  private emitConflicts(conflicts: SyncConflict[]): void {
    if (conflicts.length === 0) return;
    this.callbacks.onConflict?.(conflicts);
    for (const listener of this.conflictListeners) listener(conflicts);
  }

  private reportPhase(phase: string, message: string): void {
    this.callbacks.onSyncPhase?.(phase, message);
  }

  private reportOutboxCounts(): void {
    this.callbacks.onOutboxCounts?.(this.outbox.counts());
  }

  private persistState(): void {
    this.meta.save({
      cursorSeq: this.cursorSeq,
      verifiedSeq: this.verifiedSeq,
      receivedHlc: this.receivedHlc,
      restoreEpoch: this.restoreEpoch,
      uploadedSnapshotSeq: this.uploadedSnapshotSeq,
      lastSnapshotUploadAt: this.lastSnapshotUploadAt,
      rebuildPending: this.rebuildPending,
    });
  }

  // --- outbox ----------------------------------------------------------------------

  /**
   * Unified session-open rehydration: migrate legacy unpushed `local_op_log`
   * rows into the durable outbox (copy → verify → marker → source cleanup),
   * then re-apply any outbox local echoes missing from the projection (after a
   * projection wipe/reset/snapshot restore or legacy import). Never throws on
   * a locally unapplicable backlog row — keeps the durable row and schedules
   * retry. Runs in the constructor after durable outbox load.
   */
  private rehydrateOutbox(migrateLocalOpLog: boolean): void {
    if (this.outboxPersistence !== undefined) {
      if (migrateLocalOpLog) {
        migrateLegacyLocalOpLog(this.store, this.outboxPersistence, this.workspaceId, this.now);
        this.outbox.reloadFromPersistence();
      }
    }
    const backlog = new Map<string, Envelope>();
    for (const env of readLegacyUnpushedEnvelopes(this.store, this.workspaceId)) backlog.set(env.id, env);
    for (const env of this.outbox.unacknowledgedEnvelopes()) {
      if (env.workspaceId === this.workspaceId) backlog.set(env.id, env);
    }
    for (const env of backlog.values()) this.applyOutboxEcho(env);
    if (backlog.size > 0) this.reportOutboxCounts();
  }

  /**
   * Track a backlog envelope durably (if not already tracked) and re-apply its
   * local echo when unapplied. Non-bricking on local guard failure (defers
   * retry while keeping the durable row). Kept for explicit callers; normal
   * session open rehydrates automatically in the constructor.
   */
  enqueueUnpushed(envelope: Envelope): void {
    this.outbox.add(envelope);
    this.applyOutboxEcho(envelope);
    this.reportOutboxCounts();
  }

  private applyOutboxEcho(envelope: Envelope): void {
    if (this.store.hasApplied(envelope.id)) return;
    try {
      const summary = this.store.apply(envelope);
      if (!summary.ignored) this.maybeNotifyKeyRotate(envelope);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.outbox.scheduleRetry([envelope.id], message, this.now() + 5_000, "local_guard");
      console.error(`[sync] unpushed backlog envelope ${envelope.id} deferred local re-apply: ${message}`);
    }
  }

  /** Union of legacy on-disk unpushed local_op_log rows and unacknowledged outbox entries, by id. */
  private captureUnpushedIntent(): Envelope[] {
    const byId = new Map<string, Envelope>();
    for (const raw of this.store.unpushedEnvelopes()) {
      const env = raw as Envelope;
      if (env !== null && typeof env === "object" && env.workspaceId === this.workspaceId && typeof env.id === "string") {
        byId.set(env.id, env);
      }
    }
    for (const env of this.outbox.unacknowledgedEnvelopes()) {
      if (env.workspaceId === this.workspaceId) byId.set(env.id, env);
    }
    return [...byId.values()];
  }

  /**
   * Ensure captured unacknowledged intent is persisted in the durable outbox
   * (committed BEFORE local echo re-application and BEFORE any network push),
   * then re-apply local echoes a wipe/restore removed. The outbox store itself
   * is never wiped or replaced by projection reset/restore.
   */
  private persistUnpushedIntent(envelopes: readonly Envelope[], clearExistingLog: boolean): void {
    this.outbox.addMany(envelopes);
    if (clearExistingLog || envelopes.length > 0) {
      const deleteLegacy = this.store.database.prepare("DELETE FROM local_op_log WHERE id = ?");
      const run = this.store.database.transaction(() => {
        if (clearExistingLog) {
          this.store.database.prepare("DELETE FROM local_op_log").run();
        } else {
          for (const env of envelopes) deleteLegacy.run(env.id);
        }
      });
      run();
    }
    for (const env of envelopes) {
      this.applyOutboxEcho(env);
    }
    this.reportOutboxCounts();
  }

  /**
   * Commit a local envelope: persist to the durable outbox FIRST (write intent
   * survives any crash from that point on), then apply the local echo in one
   * store transaction. A local authoring guard rejection removes the newly
   * inserted outbox row and rethrows loud to the caller — never leaves a
   * silently unapplied "pending" row reported as success.
   */
  enqueue(envelope: Envelope): ChangeSummary {
    // Validate WITHOUT substituting zod-parsed output: schema defaults must
    // never rewrite the authored wire payload stored in the outbox or pushed.
    validateEnvelope(envelope);
    const added = this.outbox.add(envelope);
    let summary: ChangeSummary;
    try {
      summary = this.store.hasApplied(envelope.id)
        ? { opType: envelope.opType, affectedNodeIds: [], ignored: true }
        : this.store.apply(envelope);
    } catch (error) {
      if (added) this.outbox.remove([envelope.id]);
      throw error;
    }
    this.callbacks.onEnqueued?.(envelope);
    if (!summary.ignored) this.maybeNotifyKeyRotate(envelope);
    return summary;
  }

  /**
   * Atomic bulk enqueue: persist intent to the durable outbox in one batch,
   * then validate and apply every envelope in ONE store transaction — a
   * single invalid op rolls back the store transaction AND removes the newly
   * inserted outbox rows, leaving zero partial writes in either store.
   * Returns the positional ChangeSummary list from store.applyMany.
   */
  enqueueMany(envelopes: Envelope[]): ChangeSummary[] {
    if (envelopes.length === 0) return [];
    for (const envelope of envelopes) validateEnvelope(envelope);
    const addedIds = this.outbox.addMany(envelopes);
    let summaries: ChangeSummary[];
    try {
      summaries = this.store.applyMany(envelopes);
    } catch (error) {
      this.outbox.remove(addedIds);
      throw error;
    }
    for (const envelope of envelopes) {
      this.callbacks.onEnqueued?.(envelope);
      this.maybeNotifyKeyRotate(envelope);
    }
    return summaries;
  }

  /**
   * Swap the E2EE provider after a keyring rotation (or padding change).
   * When the active epoch advanced, the durable snapshot-upload watermark
   * resets so this device seals a fresh checkpoint under the new epoch key
   * (snapshots never mix epochs).
   */
  setCrypto(crypto: EnvelopeCrypto): void {
    const epochChanged = (crypto.activeEpoch ?? 0) !== (this.crypto.activeEpoch ?? 0);
    this.crypto = crypto;
    if (epochChanged) {
      this.uploadedSnapshotSeq = null;
      this.lastSnapshotUploadAt = null;
      this.persistState();
    }
  }

  private maybeNotifyKeyRotate(envelope: Envelope): void {
    if (envelope.opType !== "workspace.key.rotate") return;
    const payload = envelope.payload as { newEpoch: number; reason: string };
    if (payload.newEpoch > (this.crypto.activeEpoch ?? 0)) {
      this.callbacks.onKeyEpochRotate?.(payload.newEpoch, payload.reason);
    }
  }

  /** Requeue quarantined local outbox ops (all or explicit ids) and push them. */
  async requeueQuarantined(options: { ids?: readonly string[] } = {}): Promise<void> {
    this.outbox.requeueQuarantined(options.ids);
    this.reportOutboxCounts();
    await this.syncOnce();
  }

  /** Explicit user discard of outbox-quarantined entries (by id, or all quarantined). */
  discardQuarantined(options: { ids?: readonly string[] } = {}): number {
    const discarded = this.outbox.discardQuarantined(options.ids);
    if (discarded > 0) this.reportOutboxCounts();
    return discarded;
  }

  /** Re-push ops parked by a server restore. */
  async recoverParkedChanges(): Promise<void> {
    const requeued = this.outbox.requeueParked();
    if (requeued > 0) this.callbacks.onParkedChanges?.(this.outbox.parkedCount());
    this.reportOutboxCounts();
    await this.syncOnce();
  }

  /** Most recent completed (or partially failed) push outcome snapshot. */
  getLastPushOutcome(): SyncPushOutcome | null {
    return this.lastPushOutcome === null ? null : { ...this.lastPushOutcome };
  }

  // --- push -------------------------------------------------------------------------

  /**
   * Serialized push with a dedicated in-flight latch (`inFlightPush`, separate
   * from `inFlightSync` so `syncOnce` awaiting `push` never deadlocks).
   * Concurrent callers coalesce onto the active flight, and `pushAgain` +
   * bounded passes guarantee envelopes enqueued mid-flight get a pass after
   * their arrival. Chunks are contiguous `keyId` runs in causal order; the
   * first transient chunk failure releases unsent `in_flight` leases and
   * stops the round (chunk N+1 never overtakes failed chunk N). Deterministic
   * non-auth/non-429 4xx failures bisect recursively in order, quarantining
   * ONLY individually rejected singletons.
   */
  push(onProgress?: (progress: SyncPushProgress) => void, options: { force?: boolean } = {}): Promise<SyncPushOutcome> {
    this.pushAgain = true;
    if (this.inFlightPush !== null) return this.inFlightPush;
    const flight = this.runPushLoop(onProgress, options)
      .catch((error: unknown) => {
        this.outbox.releaseInFlight();
        const err = asError(error);
        this.reportOutboxCounts();
        this.setStatus("error", err);
        this.callbacks.onError?.(err);
        throw err;
      })
      .finally(() => {
        this.inFlightPush = null;
      });
    this.inFlightPush = flight;
    return flight;
  }

  private async runPushLoop(onProgress?: (progress: SyncPushProgress) => void, options: { force?: boolean } = {}): Promise<SyncPushOutcome> {
    const acknowledgedIds: string[] = [];
    const ackSet = new Set<string>();
    const quarantinedThisRun: string[] = [];
    let changeInfo: BatchChangeInfo | undefined;
    let sentTotal = 0;
    let passes = 0;
    let dueTarget = 0;

    const acc: PushAccumulator = {
      acknowledgedIds,
      ackSet,
      quarantinedIds: quarantinedThisRun,
      quarSet: new Set(quarantinedThisRun),
      recordSuccess: (chunk) => {
        for (const entry of chunk) {
          if (!ackSet.has(entry.envelope.id)) {
            ackSet.add(entry.envelope.id);
            acknowledgedIds.push(entry.envelope.id);
          }
        }
        changeInfo = mergeChangeInfo(changeInfo, summarizeEnvelopes(chunk.map((entry) => entry.envelope)));
        sentTotal += chunk.length;
        onProgress?.({ sent: sentTotal, total: Math.max(sentTotal, dueTarget) });
      },
    };

    try {
      do {
        this.pushAgain = false;
        const due = this.outbox.due(this.now(), { ignoreRetryBackoff: options.force === true });
        if (due.length === 0) break;
        dueTarget = Math.max(dueTarget, sentTotal + due.length);
        for (let i = 0; i < due.length; ) {
          const firstKeyId = due[i]!.envelope.keyId;
          let end = i + 1;
          while (end < due.length && end - i < this.batchSize && due[end]!.envelope.keyId === firstKeyId) {
            end += 1;
          }
          const chunk = due.slice(i, end);
          i = end;
          await this.sendChunkWithBisection(chunk, acc, onProgress);
        }
        passes += 1;
      } while ((this.pushAgain || this.outbox.due(this.now(), { ignoreRetryBackoff: options.force === true }).length > 0) && passes < MAX_PUSH_PASSES);
    } catch (error) {
      const partial = this.buildPushOutcome({
        acknowledgedIds,
        error: asError(error),
      });
      this.lastPushOutcome = partial;
      try {
        (asError(error) as { pushResult?: SyncPushOutcome }).pushResult = partial;
      } catch {
        // Non-extensible error object: callers fall back to getLastPushOutcome().
      }
      throw error;
    }

    const outcome = this.buildPushOutcome({ acknowledgedIds });
    this.lastPushOutcome = outcome;
    this.reportOutboxCounts();
    const remaining = this.outbox.counts();
    if (
      this.status === "error" &&
      remaining.pending === 0 &&
      remaining.failed === 0 &&
      remaining.quarantined === 0
    ) {
      this.setStatus("idle", null);
    }
    if (sentTotal > 0) this.callbacks.onPush?.(sentTotal, changeInfo);
    return outcome;
  }

  private async sendChunkWithBisection(
    chunk: OutboxEntry[],
    acc: PushAccumulator,
    onProgress?: (progress: SyncPushProgress) => void,
  ): Promise<void> {
    const ids = chunk.map((entry) => entry.envelope.id);
    this.outbox.markInFlight(ids);
    let sealed = false;
    try {
      const wireEnvelopes = await Promise.all(
        chunk.map((entry) => this.crypto.encryptEnvelope(entry.envelope)),
      );
      sealed = true;
      const firstKeyId = chunk[0]!.envelope.keyId;
      const writeCapability =
        firstKeyId !== undefined ? this.crypto.writeCapabilityFor?.(firstKeyId) : undefined;
      await this.transport.sendBatch(wireEnvelopes, {
        actorId: chunk[0]!.envelope.actorId,
        ...(writeCapability !== undefined ? { writeCapability } : {}),
      });
      // Whole-chunk ack on HTTP 200 (server dedupes ids; duplicates still ack).
      this.outbox.markAcknowledged(ids);
      this.store.markLocalEnvelopesPushed(ids);
      this.store.prunePushedLocalEnvelopes();
      this.callbacks.onAcknowledged?.(ids);
      acc.recordSuccess(chunk);
    } catch (err) {
      const error = asError(err);
      const classification = sealed
        ? classifyPushError(error)
        : { errorClass: "custody_unavailable" as OutboxErrorClass, deterministic: false };

      if (classification.deterministic) {
        if (chunk.length > 1) {
          const mid = Math.floor(chunk.length / 2);
          // Preserve relative order: first half then second half. A transient
          // failure in either half throws straight out and stops the round.
          await this.sendChunkWithBisection(chunk.slice(0, mid), acc, onProgress);
          await this.sendChunkWithBisection(chunk.slice(mid), acc, onProgress);
          return;
        }
        const quarantined = this.outbox.markQuarantined(ids, error.message, classification.errorClass);
        for (const id of quarantined) {
          if (!acc.quarSet.has(id)) {
            acc.quarSet.add(id);
            acc.quarantinedIds.push(id);
          }
        }
        if (quarantined.length > 0) this.callbacks.onQuarantined?.(quarantined, error.message);
        this.reportOutboxCounts();
        return;
      }

      const rateLimited = classification.errorClass === "rate_limited";
      this.outbox.markFailed(ids, error.message, this.now(), this.retryDelaysMs, {
        errorClass: classification.errorClass,
        ...(rateLimited
          ? { rateLimited: true, ...(classification.retryAfterMs !== undefined ? { retryAfterMs: classification.retryAfterMs } : {}) }
          : {}),
      });
      throw error;
    }
  }

  private buildPushOutcome(input: { acknowledgedIds: string[]; error?: Error }): SyncPushOutcome {
    const pendingIds = this.outbox.pendingIds();
    const quarantinedIds = this.outbox.quarantinedIds();
    return {
      success: pendingIds.length === 0 && quarantinedIds.length === 0 && input.error === undefined,
      acknowledgedIds: [...new Set(input.acknowledgedIds)],
      pendingIds,
      quarantinedIds,
      ...(input.error !== undefined ? { error: input.error } : {}),
    };
  }

  // --- pull --------------------------------------------------------------------------

  private activePullPromise: Promise<void> | null = null;

  async pull(options: { ignoreSnapshot?: boolean; skipSnapshotUpload?: boolean } = {}): Promise<void> {
    const run = this.runPull(options);
    this.activePullPromise = run;
    try {
      await run;
    } finally {
      if (this.activePullPromise === run) this.activePullPromise = null;
    }
  }

  private async runPull(options: { ignoreSnapshot?: boolean; skipSnapshotUpload?: boolean } = {}): Promise<void> {
    this.pullInFlight = true;
    // A cursor-zero pull with no prior verified content is a full derived-store
    // rebuild even when no epoch reset requested it. Defer search/stats to the
    // same bulk tail as explicit rebuilds; when a snapshot restore adopts a new
    // connection mid-window, pullInternal re-opens bulk on the new connection
    // so the post-restore tail stays deferred too.
    const initialReplay = this.cursorSeq === 0 && this.verifiedSeq === 0 && !this.store.inBulk;
    if (initialReplay) this.store.beginBulk();
    try {
      await this.pullInternal({
        ...options,
        endBulkBeforeSnapshotUpload: initialReplay,
      });
      // The resume completed the replay: content verified through the head,
      // the upload gate is open (this pull's own maybeUploadSnapshot already
      // saw it), the flag retires.
      if (this.rebuildPending && this.verifiedSeq >= this.cursorSeq) {
        this.rebuildPending = false;
        this.persistState();
      }
    } finally {
      if (initialReplay && this.store.inBulk) this.store.endBulk();
      this.pullInFlight = false;
      // The progress contract's clearing signal: consumers (the sidebar bar,
      // the connecting screen, the sync modal's Receiving header) hold the
      // last fraction until a null lands — without it a finished pull leaves
      // the bar stuck at "N of N".
      this.callbacks.onPullProgress?.(null);
      this.kickWsDrain();
    }
  }

  private async pullInternal(options: {
    ignoreSnapshot?: boolean;
    skipSnapshotUpload?: boolean;
    replayingHistory?: boolean;
    endBulkBeforeSnapshotUpload?: boolean;
  }): Promise<void> {
    this.reportPhase("fetching-snapshot", "Fetching latest snapshot…");
    const meta = await this.transport.getSnapshotMeta();
    this.lastObservedRestoreEpoch = meta.restoreEpoch;
    if (meta.latestSeq !== undefined && meta.latestSeq !== null && Number.isFinite(meta.latestSeq)) {
      this.lastObservedHeadSeq = Math.max(this.lastObservedHeadSeq ?? 0, meta.latestSeq);
    }

    // Refuse plaintext snapshots BEFORE any epoch-change wipe or restore.
    if (meta.hasSnapshot && meta.sealed !== true) {
      throw new Error("relay served a plaintext (sealed=false) snapshot on an E2EE workspace — refusing to restore or skip");
    }

    // Server restored/rebuilt: park un-synced ops, wipe, and resync from seq 0.
    // On a pruned new-epoch log without a sealed checkpoint a from-0 pull would
    // produce a tail-only store — refuse BEFORE wiping the local store.
    if (meta.restoreEpoch !== this.restoreEpoch) {
      if (!isServerLogComplete(meta) && !(meta.hasSnapshot && (meta.upToSeq ?? 0) > 0)) {
        throw new SnapshotCheckpointError(
          "checkpoint_incompatible_pruned_log",
          `relay restoreEpoch changed to ${meta.restoreEpoch} on a pruned log without a sealed checkpoint ` +
            "— refusing to wipe local projection; local store and outbox left intact",
          { restoreEpoch: meta.restoreEpoch, cursorSeq: this.cursorSeq },
        );
      }
      // Preflight checkpoint compatibility BEFORE the epoch-change wipe: a
      // pre-canonical or corrupt checkpoint must never be restored over a
      // wiped store. Refusing before reset keeps local rows, cursor, and
      // outbox byte-identical. When the log is COMPLETE the refusal is
      // advisory only — the epoch wipe + contiguous from-0 replay rebuilds
      // everything the checkpoint covered, so the resync proceeds without
      // the checkpoint instead of bricking the device.
      const wouldRestoreSnapshot =
        options.ignoreSnapshot !== true &&
        !this.rebuildPending &&
        meta.hasSnapshot &&
        (meta.upToSeq ?? 0) > 0;
      if (wouldRestoreSnapshot) {
        try {
          await this.preflightCanonicalSnapshot(meta);
        } catch (error) {
          if (!this.checkpointRefusalAllowsLogReplay(meta, error)) throw error;
        }
      }
      await this.resyncFromEpochChange(meta.restoreEpoch);
      return;
    }
    if (meta.latestSeq !== undefined && meta.latestSeq < this.cursorSeq) {
      throw new Error(
        `relay log head (seq ${meta.latestSeq}) is behind this device's cursor (seq ${this.cursorSeq}) ` +
          `with restoreEpoch ${this.restoreEpoch} unchanged — the relay log was rewound without bumping restore_epoch. ` +
          "Refusing to report a false sync; bump restore_epoch on the relay so clients wipe and resync.",
      );
    }

    // A pending verified rebuild normally skips the server snapshot so a
    // crash mid-heal resumes the contiguous replay instead of re-pinning at
    // the restored watermark. On a PRUNED relay log that replay can never
    // rebuild pre-prune state — keeping the flag would skip a healthy sealed
    // checkpoint and leave only the post-prune tail. Drop the flag so the
    // checkpoint restores below, and surface the non-destructive diagnostic.
    if (this.rebuildPending && !isServerLogComplete(meta)) {
      this.rebuildPending = false;
      this.rebuildRequested = false;
      this.persistState();
      this.reportPrunedRebuildSkipped(meta);
    }
    const replaying = options.replayingHistory === true || this.rebuildPending;
    const ignoreSnapshot = options.ignoreSnapshot === true || this.rebuildPending;

    // Snapshot shortcut: restore the sealed blob only when its upToSeq is
    // ahead of our seq cursor, then catch up from upToSeq (envelope-id dedupe
    // protects the overlap).
    let reopenedBulkAfterRestore = false;
    const snapshotIsNewer =
      !ignoreSnapshot &&
      meta.hasSnapshot &&
      (meta.upToSeq ?? 0) > this.cursorSeq;
    if (snapshotIsNewer) {
      const upToSeq = meta.upToSeq ?? 0;
      let bytes: Uint8Array | null;
      try {
        bytes = await this.preflightCanonicalSnapshot(meta);
      } catch (error) {
        // A refused checkpoint is fatal ONLY when the log cannot rebuild the
        // state it covered (pruned). On a complete log the checkpoint is a
        // shortcut, not an authority: fall back to the contiguous replay
        // below (cursor stays put; the catch-up loop replays from it).
        if (!this.checkpointRefusalAllowsLogReplay(meta, error)) throw error;
        bytes = null;
      }
      if (bytes !== null) {
        const unpushedBefore = this.captureUnpushedIntent();
        const bulkBeforeRestore = this.store.inBulk;
        this.restoreInProgress = true;
        let restored = true;
        try {
          await this.store.restoreCanonicalAsync(bytes);
        } catch (error) {
          if (error instanceof CanonicalSnapshotError) {
            const wrapped = new SnapshotCheckpointError(
              error.code,
              `relay snapshot up to seq ${upToSeq} refused: ${error.message} — ` +
                "local store, cursor, and outbox left unchanged",
              { upToSeq, cursorSeq: this.cursorSeq, restoreEpoch: meta.restoreEpoch },
            );
            if (!this.checkpointRefusalAllowsLogReplay(meta, wrapped)) throw wrapped;
            restored = false;
          } else {
            throw error;
          }
        } finally {
          this.restoreInProgress = false;
        }
        if (restored) {
          // Canonical images omit our unacknowledged local echoes: ensure OUR
          // unpushed intent is in the durable outbox and re-apply its local echoes.
          this.persistUnpushedIntent(unpushedBefore, true);
          this.cursorSeq = upToSeq;
          // The restored image is UPSTREAM TRUST: its bytes may lag the
          // watermark they claim (a poisoned checkpoint restores stale content
          // with a current seq). Content stays unverified until the log is
          // replayed locally (an epoch wipe, a fresh store) — the upload gate
          // in maybeUploadSnapshot reads this.
          this.verifiedSeq = 0;
          this.persistState();
          // adopt() swaps the SQLite connection and abandons any open bulk
          // window. Re-open bulk on the new connection so a bulk rebuild's
          // post-restore tail keeps deferred search/stats and whole-page
          // transactions instead of falling back to online per-op indexing.
          if (bulkBeforeRestore) {
            this.store.beginBulk();
            reopenedBulkAfterRestore = true;
          }
        } else {
          this.reportPhase(
            "catching-up",
            `Relay checkpoint up to seq ${upToSeq} refused (incompatible image) — rebuilding from the log instead.`,
          );
        }
      } else {
        const prunedNote = isServerLogComplete(meta)
          ? "the log covers everything the checkpoint did"
          : `the log is PRUNED below seq ${meta.oldestSeq ?? "unknown"} — the rebuild is TAIL-ONLY; pre-prune history is unrecoverable (the only checkpoint covering it was refused)`;
        this.reportPhase(
          "catching-up",
          `Relay checkpoint up to seq ${upToSeq} is not canonical — ${prunedNote}; rebuilding from the log instead.`,
        );
      }
    }

    // Pre-v4 relay migration archive: any member client (existing or brand
    // new) holding the workspace key decrypts the archived pre-v4 envelopes
    // locally (legacy `${id}.${workspaceId}` AAD) and applies them from its
    // cursor up to legacyMaxSeq, then publishes a fresh v4 checkpoint below
    // which clears the server archive for every future device. Existing
    // devices whose cursor already covers legacyMaxSeq skip this entirely.
    const legacyMaxSeq = meta.legacyMaxSeq ?? 0;
    if ((meta.legacyEnvelopeCount ?? 0) > 0 && legacyMaxSeq > this.cursorSeq) {
      if (this.transport.catchUpLegacy === undefined || this.crypto.decryptLegacyEnvelope === undefined) {
        throw new Error(
          "relay holds archived pre-v4 envelopes for this workspace, but this client lacks legacy-envelope import support",
        );
      }
      this.reportPhase("catching-up", "Importing pre-upgrade encrypted history…");
      let legacyAfter = this.cursorSeq;
      for (;;) {
        const page = await this.transport.catchUpLegacy(legacyAfter, this.catchUpLimit);
        if (page.envelopes.length === 0) break;
        let opened: Envelope[];
        try {
          opened = await Promise.all(page.envelopes.map((entry) => this.crypto.decryptLegacyEnvelope!(entry)));
        } catch (error) {
          throw new RemotePullHaltError("decrypt_failed", `legacy envelope decryption failed: ${(error as Error).message}`, { cause: error });
        }
        const legacySeqs: Record<string, number> = {};
        page.envelopes.forEach((entry, index) => {
          legacySeqs[opened[index]!.id] = entry.seq;
        });
        this.applyRemotePlain(opened, legacySeqs, replaying, false);
        const pageStart = this.cursorSeq;
        const pageEnd = page.envelopes[page.envelopes.length - 1]!.seq;
        this.cursorSeq = pageEnd;
        if (
          this.verifiedSeq >= pageStart &&
          this.store.remoteQuarantinedCount() === 0 &&
          this.store.countPendingDependenciesUpTo(pageEnd) === 0
        ) {
          this.verifiedSeq = this.cursorSeq;
        }
        this.lastObservedHeadSeq = Math.max(this.lastObservedHeadSeq ?? 0, this.cursorSeq);
        this.persistState();
        if (!page.hasMore || page.nextAfterSeq === null) break;
        legacyAfter = page.nextAfterSeq;
      }
    }

    // Page by seq cursor; each page applied in one store transaction before
    // the next fetch, and the cursor advances per page so a crash mid-backlog
    // resumes from the last applied page.
    let afterSeq = this.cursorSeq;
    const catchUpStartCursor = this.cursorSeq;
    const catchUpStartVerified = this.verifiedSeq;
    let totalEnvelopes = 0;
    let appliedOps = 0;
    let changeInfo: BatchChangeInfo | undefined;
    const pageLimit = this.store.inBulk && this.catchUpLimit === DEFAULT_CATCH_UP_LIMIT
      ? 10_000
      : this.catchUpLimit;
    for (;;) {
      const page = await this.transport.catchUp(afterSeq, pageLimit);
      this.lastObservedRestoreEpoch = page.restoreEpoch;
      if (page.restoreEpoch !== this.restoreEpoch) {
        await this.resyncFromEpochChange(page.restoreEpoch);
        return;
      }
      totalEnvelopes += page.envelopes.length;
      this.reportPhase(
        "catching-up",
        `Catching up… ${totalEnvelopes} operations`,
      );

      if (page.envelopes.length > 0) {
        // Validation happens inside applyRemote, AFTER decryption — the
        // wire payloads are opaque $e slots that validateEnvelope rejects.
        // The locked branch needs the page's first seq: catch-up pages carry
        // no per-envelope seqs, and the rewind marker 
        // is recorded from it.
        // The page applies in sub-batches with a macrotask yield between:
        // one page is otherwise ONE store transaction of up to
        // catchUpLimit envelopes — an uninterruptible stretch that queues
        // every read RPC on the embedding worker behind it. The page cursor
        // still advances once, below, so a crash mid-page replays
        // idempotently from the last applied page.
        // A bulk rebuild already defers indexes and yields between relay pages;
        // use the whole page to avoid ten times the OPFS journal commits. Live
        // pulls keep the small sub-batch responsiveness bound.
        const pageWires = page.envelopes.map((entry) => wireEnvelopeSchema.parse(entry));
        // Whole-page preflight: decrypt + validate every wire envelope in the
        // page BEFORE any store write of the page, so a decrypt/schema halt
        // applies ZERO envelopes of the failing page and leaves cursor at
        // pageStartSeq regardless of applySubBatchSize. Sub-batches below are
        // pure store-transaction chunking of already-validated plaintext.
        const plainPage = await this.decryptWires(pageWires);
        const pageStartSeq = this.cursorSeq;
        const subBatch = this.store.inBulk
          ? plainPage.length
          : this.applySubBatchSize > 1 ? this.applySubBatchSize : plainPage.length;
        for (let offset = 0; offset < plainPage.length; offset += subBatch) {
          if (offset > 0) await yieldMacrotask();
          const subPlain = plainPage.slice(offset, offset + subBatch);
          const sliceSeqs: Record<string, number> = {};
          subPlain.forEach((env, j) => {
            sliceSeqs[env.id] = page.seqs?.[env.id] ?? (pageStartSeq + 1 + offset + j);
          });
          const pageResult = this.applyRemotePlain(subPlain, sliceSeqs, replaying, false);
          appliedOps += pageResult.applied;
          changeInfo = mergeChangeInfo(changeInfo, pageResult.info);
        }
      }
      // totalRemaining counts THIS page too (relay-storage contract), so the
      // honest denominator subtracts the page's own envelopes — otherwise the
      // fraction double-counts them (a single-page pull would cap at 50%). The
      // total still creeps upward when the log grows mid-replay; the UI clamps.
      this.callbacks.onPullProgress?.({
        applied: appliedOps,
        total: appliedOps + Math.max(0, page.totalRemaining - page.envelopes.length),
      });

      if (page.nextAfterSeq !== null && page.nextAfterSeq > this.cursorSeq) {
        const pageStart = this.cursorSeq;
        this.cursorSeq = page.nextAfterSeq;
        // The page's envelopes applied above (awaited before the cursor
        // advances) — but they verify content only as a CONTIGUOUS extension
        // of an already-verified base. After a snapshot restore the
        // sub-watermark bytes are upstream trust and pages above the
        // watermark verify only themselves: verifiedSeq stays where it was
        // (0) until a full local replay (an epoch wipe, a fresh store) — the
        // upload gate in maybeUploadSnapshot reads exactly this.
        if (
          this.verifiedSeq >= pageStart &&
          this.store.remoteQuarantinedCount() === 0 &&
          this.store.countPendingDependenciesUpTo(this.cursorSeq) === 0
        ) {
          this.verifiedSeq = this.cursorSeq;
        }
        this.lastObservedHeadSeq = Math.max(this.lastObservedHeadSeq ?? 0, this.cursorSeq);
        this.persistState();
      }
      if (!page.hasMore) break;
      if (page.nextAfterSeq === null) {
        // Defensive: a hasMore page without a cursor would loop forever.
        break;
      }
      afterSeq = page.nextAfterSeq;
    }

    // Generation-end deterministic finalization at achieved head H: one last
    // dependency drain to fixpoint, then every still-unresolved parked row
    // transitions atomically to a `not_found_unresolved` disposition (pure
    // function of relay prefix 1..H). Runs BEFORE buffered WS frames and
    // BEFORE any checkpoint upload decision.
    const fin = this.store.finalizeRemoteGeneration();
    if (fin.applied.length > 0) {
      const finFresh = fin.applied.filter((a) => !a.summary.ignored).map((a) => a.envelope);
      if (finFresh.length > 0) {
        this.callbacks.onBatchApplied?.(finFresh, { replay: replaying });
        for (const envelope of finFresh) this.maybeNotifyKeyRotate(envelope);
      }
      changeInfo = mergeChangeInfo(
        changeInfo,
        summarizeAppliedChanges(fin.applied.map((a) => ({ envelope: a.envelope, summary: a.summary }))),
      );
    }
    this.reportRemoteDispositions(fin.dispositions);

    // An epoch-resync replay wiped the store before pulling: when it restored
    // a sealed checkpoint and then applied every surviving post-checkpoint
    // envelope (legacy archive + v4 tail) with zero dispositions and zero
    // pending dependencies, the image is the exact product of that
    // checkpoint plus the full surviving log. Mark the head verified so this
    // device publishes a fresh checkpoint and retires the migration's legacy
    // archive instead of leaving every future device pinned to it.
    if (
      (replaying || catchUpStartVerified >= catchUpStartCursor) &&
      this.verifiedSeq < this.cursorSeq &&
      this.store.remoteQuarantinedCount() === 0 &&
      this.store.pendingDependencyCount() === 0
    ) {
      this.verifiedSeq = this.cursorSeq;
    }
    if (this.rebuildPending && this.verifiedSeq >= this.cursorSeq) {
      this.rebuildPending = false;
    }
    this.persistState();

    // A checkpoint must never capture deferred search/stats tables or the
    // open-window marker. The outer pull's finally remains the error path.
    if (options.endBulkBeforeSnapshotUpload === true || reopenedBulkAfterRestore) {
      this.store.endBulk();
      reopenedBulkAfterRestore = false;
    }
    this.callbacks.onPull?.(totalEnvelopes, changeInfo ?? { affectedNodeIds: [], structural: false });
    await this.maybeUploadSnapshot(meta, options.skipSnapshotUpload === true);
    const health = this.getProjectionHealth();
    this.reportPhase(
      "synced",
      health === "fresh" ? "Synced" : health === "quarantined" ? "Synced with remote dispositions" : "Sync pass finished (projection not fresh)",
    );
    this.reportOutboxCounts();
  }

  /** Verify storeSchemaVersion, download/decrypt, and check canonical header/user_version — pure, zero local mutation. */
  /**
   * A checkpoint refusal always allows falling back to log replay: a refused
   * checkpoint (pre-canonical, unsupported schema, incompatible or poisoned
   * image) contributes nothing — dying preserves nothing, since pre-prune
   * state behind a pruned log is unrecoverable either way when the only
   * checkpoint that covered it cannot be read. The replay rebuilds whatever
   * the log still serves; when the log is pruned the projection is honestly
   * tail-only (meta prunedEnvelopeCount/oldestSeq say so, and the fallback
   * diagnostic says it loudly).
   */
  private checkpointRefusalAllowsLogReplay(_meta: SnapshotMeta, error: unknown): boolean {
    return error instanceof SnapshotCheckpointError;
  }

  private async preflightCanonicalSnapshot(meta: SnapshotMeta): Promise<Uint8Array> {
    const upToSeq = meta.upToSeq ?? 0;
    const detail = { upToSeq, cursorSeq: this.cursorSeq, restoreEpoch: meta.restoreEpoch };
    if (meta.storeSchemaVersion === undefined || meta.storeSchemaVersion === null) {
      throw new SnapshotCheckpointError(
        "checkpoint_unsupported_schema",
        `relay snapshot up to seq ${upToSeq} is a pre-canonical checkpoint (no storeSchemaVersion) — ` +
          "refusing to restore; local store, cursor, and outbox left unchanged",
        detail,
      );
    }
    if (meta.storeSchemaVersion !== CANONICAL_SNAPSHOT_FORMAT_VERSION) {
      throw new SnapshotCheckpointError(
        "checkpoint_unsupported_schema",
        `relay snapshot up to seq ${upToSeq} declares storeSchemaVersion ${meta.storeSchemaVersion} ` +
          `(this client supports ${CANONICAL_SNAPSHOT_FORMAT_VERSION}) — refusing to restore; ` +
          "local store, cursor, and outbox left unchanged",
        detail,
      );
    }
    const data = await this.transport.getSnapshotData(meta.snapshotId || undefined);
    const bytes = await this.decryptSnapshotOrThrow(data, meta.keyEpoch);
    const header = inspectSnapshotImageHeader(bytes);
    if (!header.ok) {
      throw new SnapshotCheckpointError(
        header.code,
        `relay snapshot up to seq ${upToSeq} refused: ${header.reason} — ` +
          "local store, cursor, and outbox left unchanged",
        detail,
      );
    }
    if (header.userVersion !== CANONICAL_SNAPSHOT_STORE_SCHEMA_VERSION) {
      throw new SnapshotCheckpointError(
        "checkpoint_unsupported_schema",
        `relay snapshot up to seq ${upToSeq} declares store user_version ${header.userVersion}, ` +
          `expected ${CANONICAL_SNAPSHOT_STORE_SCHEMA_VERSION} for canonical format v${CANONICAL_SNAPSHOT_FORMAT_VERSION} — ` +
          "local store, cursor, and outbox left unchanged",
        detail,
      );
    }
    return bytes;
  }

  /** Server restoreEpoch changed: park unsent ops, wipe, full pull, requeue. */
  private async resyncFromEpochChange(newEpoch: number): Promise<void> {
    const unpushedBefore = this.captureUnpushedIntent();
    const parked = this.outbox.parkUnsent();
    if (parked > 0) this.callbacks.onParkedChanges?.(parked);
    this.restoreInProgress = true;
    try {
      this.store.reset();
    } finally {
      this.restoreInProgress = false;
    }
    this.cursorSeq = 0;
    this.verifiedSeq = 0;
    this.receivedHlc = ZERO_HLC;
    this.restoreEpoch = newEpoch;
    // The server-side wipe voids any snapshot this device uploaded — the
    // watermark resets with the rest of the state, durably (a persisted
    // uploadedSnapshotHlc would otherwise suppress the re-upload the wiped
    // relay needs).
    this.uploadedSnapshotSeq = null;
    this.lastSnapshotUploadAt = null;
    // The epoch replay is itself a contiguous from-0 rebuild — any pending
    // verified rebuild is subsumed by it.
    this.rebuildPending = false;
    this.rebuildRequested = false;
    this.persistState();

    // The full replay runs inside the store's bulk window (the wipe-rebuild
    // cost the server-side hydrate also pays): per-op node_stats/search
    // maintenance defers to one end-of-rebuild pass. The window survives
    // page-by-page applyMany calls (nesting is depth-counted); an internal
    // snapshot restore re-opens the window on its new connection and
    // pullInternal closes it before snapshot upload.
    this.store.beginBulk();
    try {
      await this.pullInternal({ replayingHistory: true });
    } finally {
      if (this.store.inBulk) this.store.endBulk();
    }
    const requeued = this.outbox.requeueParked();
    if (requeued > 0) this.callbacks.onParkedChanges?.(this.outbox.parkedCount());
    // Ensure unpushed intent is in the durable outbox and re-apply wiped local
    // echoes BEFORE any push that could fail and leave a post-wipe store behind.
    this.persistUnpushedIntent(unpushedBefore, false);
    this.persistState();
    if (requeued > 0 || this.outbox.counts().pending > 0) {
      await this.push();
      await this.pullInternal({});
    }
  }

  /** Open a sealed snapshot, translating any decrypt failure into a clear error. */
  private async decryptSnapshotOrThrow(data: Uint8Array, keyEpoch?: number): Promise<Uint8Array> {
    try {
      return await this.crypto.decryptSnapshot(data, keyEpoch);
    } catch (error) {
      throw new Error(
        `snapshot decryption failed: wrong workspace key or corrupted snapshot (${(error as Error).message})`,
      );
    }
  }

  /** Best-effort snapshot upload when the server has none or an older one. */
  private async maybeUploadSnapshot(meta: SnapshotMeta, skip: boolean): Promise<void> {
    const upload = this.transport.uploadSnapshot?.bind(this.transport);
    if (!upload || skip) return;
    this.lastServerSnapshot = { hasSnapshot: meta.hasSnapshot, upToSeq: meta.upToSeq };
    // A store that skipped ops (a non-empty quarantine table) must not become
    // the bootstrap source for other devices: the divergence would ride into
    // every fresh client's restore, and ops referencing the skipped state
    // would then fail on those clients in turn (the poisoned-
    // snapshot lineage). The full replay converges honestly; the server-side
    // snapshot covers restore meanwhile.
    if (this.getProjectionHealth() !== "fresh") {
      if (!this.snapshotHealthReported) {
        this.snapshotHealthReported = true;
        console.error(
          `[sync] snapshot upload skipped: projection health is ${this.getProjectionHealth()} (requires fresh) — ` +
            "checkpoints publish only from a projection proven caught up at head with zero unresolved dependencies or dispositions.",
        );
      }
      return;
    }
    this.snapshotHealthReported = false;
    if (this.store.quarantinedEnvelopes().length > 0) {
      if (!this.snapshotQuarantineReported) {
        this.snapshotQuarantineReported = true;
        console.error(
          "[sync] snapshot upload skipped: the local projection carries quarantined " +
            "envelopes — uploading would spread the divergence. Wipe the local store to " +
            "rehydrate cleanly; the upload resumes once the quarantine table is empty.",
        );
      }
      return;
    }
    // Checkpoint purity over local intent: a checkpoint at upToSeq must be a
    // pure function of relay envelopes with seq <= upToSeq. Unacknowledged
    // local writes (durable outbox or legacy local_op_log) are not in the
    // relay log at upToSeq — publishing them would inject state into other
    // replicas' snapshots that from-0 replay can never reproduce.
    const unackedOutbox = this.outbox.unacknowledgedEnvelopes().length;
    const unpushedLocal = this.store.unpushedEnvelopeCount();
    if (unackedOutbox > 0 || unpushedLocal > 0) {
      if (!this.snapshotLocalIntentReported) {
        this.snapshotLocalIntentReported = true;
        console.error(
          `[sync] snapshot upload skipped: local projection carries ${unackedOutbox} unacknowledged outbox envelope(s) ` +
            `and ${unpushedLocal} unpushed local log row(s) — checkpoints must reflect only the relay log.`,
        );
      }
      return;
    }
    // Content-verification invariant: a snapshot is a promise that its image
    // reflects every envelope ≤ its watermark. Only locally applied content
    // is verified (the seq catch-up advances verifiedSeq); a snapshot
    // RESTORE resets it — the restored bytes are upstream trust and may lag
    // the watermark they claim. Without this gate a device that restored a
    // lagging checkpoint re-uploads the stale bytes under a fresh id and
    // re-poisons every fresh restore (the lineage); the upload
    // resumes once this device has replayed the log itself (an epoch wipe, a
    // fresh store). Snapshots are an optimization, never authority.
    if (this.verifiedSeq < this.cursorSeq) {
      this.maybeScheduleVerifiedRebuild(meta);
      return;
    }
    // A non-canonical checkpoint never counts as covering the head: a fresh
    // canonical image at the SAME watermark strictly supersedes it (the
    // owner-incident shape — a pre-canonical checkpoint parked at the head
    // would otherwise block its own replacement forever).
    const serverCheckpointUsable =
      meta.hasSnapshot &&
      meta.storeSchemaVersion !== undefined &&
      meta.storeSchemaVersion !== null &&
      meta.storeSchemaVersion === CANONICAL_SNAPSHOT_FORMAT_VERSION;
    const newerThanServer = !serverCheckpointUsable || this.cursorSeq > (meta.upToSeq ?? 0);
    const newerThanUploaded =
      this.uploadedSnapshotSeq === null || this.cursorSeq > this.uploadedSnapshotSeq;
    if (!newerThanServer || !newerThanUploaded) return;
    // Min-interval throttle: on a sealed workspace the relay's snapshot
    // watermark only advances when a client uploads, so every sync cycle
    // that applied new ops would otherwise re-run compact+seal+upload of the
    // whole projection — seconds of blocked embedding thread per cycle on a
    // large sealed workspace. Ride out the interval unless the relay has no
    // snapshot at all (a fresh client's restore would replay the whole log)
    // or its watermark trails the applied log head by snapshotUploadBehindOps
    // (the restore tail would be painful). Snapshots are an optimization,
    // never authority — the seq catch-up covers everything a skipped upload
    // would have.
    if (
      this.snapshotUploadMinIntervalMs > 0 &&
      this.lastSnapshotUploadAt !== null &&
      meta.hasSnapshot &&
      this.now() - this.lastSnapshotUploadAt < this.snapshotUploadMinIntervalMs
    ) {
      const behind = meta.upToSeq === null ? Number.POSITIVE_INFINITY : this.cursorSeq - meta.upToSeq;
      if (behind < this.snapshotUploadBehindOps) return;
    }
    // The seal below (compact + whole-image export + encrypt) is the
    // engine's longest synchronous stretch — seconds on a large workspace.
    // The host's read-idle gate holds it until queued read RPCs have drained
    // (the web worker's search/read path shares this thread); absent a gate
    // it runs inline, exactly as before.
    if (this.waitForIdle !== undefined) await this.waitForIdle();
    try {
      // Clean any legacy acknowledged local_op_log leftovers (canonical export
      // omits local_op_log and all device bookkeeping regardless).
      this.store.prunePushedLocalEnvelopes();
      // OPFS can report the raw image size without exporting it. Sealing adds
      // overhead, so an image already at the cap is certainly unuploadable;
      // skip before a whole-image allocation drops the worker.
      const byteLength = await this.store.snapshotSize();
      if (byteLength !== null && byteLength >= this.snapshotUploadLimit) {
        this.reportOversizeSnapshot(byteLength);
        return;
      }
      {
        // E2EE-only: seal before upload — the streaming source would upload
        // the RAW image (the OPFS stream is unsealed), so buffer, seal, and
        // upload the sealed snapshot instead. Large images get two shrink
        // passes before any size decision: compact first (VACUUM drops the
        // replay's free pages), then seal; when the sealed bytes still
        // exceed the single-body threshold the upload rides the part+commit
        // multipart flow.
        const sealStart = this.now();
        // Canonical image: semantic tables only at SCHEMA_VERSION, device
        // bookkeeping stripped, VACUUMed on a scratch connection (the live
        // store is never VACUUMed mid-session).
        const bytes = this.store.canonicalSnapshot();
        this.reportSnapshotUpload({ phase: "sealing", sentBytes: 0, totalBytes: bytes.byteLength });
        const sealed = await this.crypto.encryptSnapshot(bytes);
        this.noteBlock("snapshot-seal", this.now() - sealStart, `${sealed.byteLength} bytes sealed`);
        if (sealed.byteLength >= this.snapshotUploadLimit) {
          this.reportOversizeSnapshot(sealed.byteLength);
          return;
        }
        this.reportSnapshotUpload({ phase: "uploading", sentBytes: 0, totalBytes: sealed.byteLength });
        const partUpload = this.transport.uploadSnapshotPart?.bind(this.transport);
        const commitParts = this.transport.commitSnapshot?.bind(this.transport);
        if (sealed.byteLength > this.snapshotChunkThreshold && partUpload && commitParts) {
          const uploadId = newUploadId();
          const partCount = Math.ceil(sealed.byteLength / this.snapshotPartSize);
          for (let index = 0; index < partCount; index += 1) {
            const start = index * this.snapshotPartSize;
            await partUpload(
              sealed.subarray(start, Math.min(start + this.snapshotPartSize, sealed.byteLength)),
              uploadId,
              index,
            );
            this.reportSnapshotUpload({
              phase: "uploading",
              sentBytes: Math.min((index + 1) * this.snapshotPartSize, sealed.byteLength),
              totalBytes: sealed.byteLength,
            });
          }
          await commitParts(uploadId, partCount, this.cursorSeq, this.crypto.activeEpoch ?? 0, CANONICAL_SNAPSHOT_FORMAT_VERSION);
        } else {
          await upload(sealed, this.cursorSeq, this.crypto.activeEpoch ?? 0, CANONICAL_SNAPSHOT_FORMAT_VERSION);
        }
      }
      this.uploadedSnapshotSeq = this.cursorSeq;
      this.lastSnapshotUploadAt = this.now();
      this.snapshotOversizeReported = false;
      this.snapshotQuarantineReported = false;
      this.snapshotLocalIntentReported = false;
      this.snapshotUnverifiedReported = false;
      this.reportSnapshotUpload(null);
      // Auto-prune rides a SUCCESSFUL upload only: the snapshot that now
      // covers the log is the prune's safety proof. Best-effort — a failure
      // (offline, forbidden, old server) must never fail the sync cycle.
      // A watermark-0 upload (an empty relay log) covers nothing, so there is
      // nothing to prune: skip the call — the relay rightly refuses a prune
      // with no covering snapshot (409 no_snapshot), and a doomed request on
      // every fresh workspace boot is pure console noise.
      if (this.autoPrune && this.transport.pruneLog !== undefined && this.cursorSeq > 0) {
        try {
          await this.transport.pruneLog(this.autoPruneRetentionDays);
        } catch (error) {
          console.warn(
            "[sync] log prune after snapshot upload failed (best-effort):",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      // Durable, not just session state: a short-lived client (a fresh engine
      // per invocation, CLI-style) restarts with this watermark intact, so a
      // relay checkpoint that carries a LOWER hlc than this device's watermark
      // (a lagging compaction, a backup restore) does not trigger a full
      // re-upload on every invocation. Snapshots are an optimization, never
      // authority — skipping the re-upload loses nothing the seq catch-up
      // does not cover.
      this.persistState();
    } catch (error) {
      // Best-effort: a failed upload must not fail sync — and must not leave
      // a stale progress bar behind either. The ONE failure that never heals
      // by retrying — the relay's body cap (413 Request
      // entity too large; the route-raised 512 MiB ceiling, but a projection
      // can outgrow any cap) — is surfaced once per
      // session, loudly, instead of silently retried forever: the user
      // learns the client upload is disabled while the server-side
      // snapshot keeps covering restore.
      this.reportSnapshotUpload(null);
      if (!this.snapshotOversizeReported && isBodyTooLarge(error)) {
        this.snapshotOversizeReported = true;
        const message =
          "snapshot upload rejected: the local projection exceeds the relay's size cap " +
          "(413). A server-side snapshot covers restore; the client upload stays skipped " +
          "this session.";
        this.reportDiagnostic(new SnapshotUploadCapError(message), message, error);
      }
    }
  }

  private reportOversizeSnapshot(byteLength: number): void {
    this.reportSnapshotUpload(null);
    if (this.snapshotOversizeReported) return;
    this.snapshotOversizeReported = true;
    const message =
      `snapshot upload skipped: the local projection (${Math.round(byteLength / 1048576)} MiB) ` +
      "meets the relay's body cap — uploading would be rejected. A server-side snapshot covers " +
      "restore; the client upload stays skipped this session.";
    this.reportDiagnostic(new SnapshotUploadCapError(message), message);
  }

  /** Advisory sink: `onDiagnostic` owns its presentation when wired; bare embedders keep the console + `onError` fallback. */
  private reportDiagnostic(error: Error, message: string, cause?: unknown): void {
    if (this.callbacks.onDiagnostic !== undefined) {
      this.callbacks.onDiagnostic(error);
      return;
    }
    if (cause !== undefined) console.error(`[sync] ${message}`, cause);
    else console.error(`[sync] ${message}`);
    this.callbacks.onError?.(error);
  }

  /**
   * The upload gate's self-heal scheduler. An upload-gated device
   * (verifiedSeq < cursorSeq — it restored from a snapshot) facing a relay
   * snapshot that trails the log head by more than snapshotSelfHealBehindOps
   * schedules a verified rebuild: without it the gate is permanent on a
   * sealed workspace (every fresh client restores the checkpoint, so no
   * device ever uploads and the staleness grows without bound). Eligibility
   * excludes devices that already spent the session's attempt budget. Below
   * the threshold the gate keeps its once-per-session report.
   */
  private maybeScheduleVerifiedRebuild(meta: SnapshotMeta): void {
    const behind = this.cursorSeq - (meta.upToSeq ?? 0);
    const pastThreshold =
      this.snapshotSelfHealBehindOps > 0 &&
      behind > this.snapshotSelfHealBehindOps &&
      this.transport.uploadSnapshot !== undefined &&
      this.rebuildAttempts < 2;
    if (pastThreshold && !isServerLogComplete(meta)) {
      this.reportPrunedRebuildSkipped(meta);
      return;
    }
    if (pastThreshold) {
      if (!this.rebuildRequested) {
        this.rebuildRequested = true;
        console.error(
          `[sync] server snapshot is ${behind} ops behind and this device restored from a ` +
            "snapshot (upload-gated) — scheduling a verified rebuild (local wipe + full log " +
            "replay) so the checkpoint can be refreshed.",
        );
      }
      return;
    }
    if (!this.snapshotUnverifiedReported) {
      this.snapshotUnverifiedReported = true;
      console.error(
        `[sync] snapshot upload skipped: store content verified through seq ${this.verifiedSeq} ` +
          `but the cursor is at ${this.cursorSeq} (restored from a snapshot — the image is upstream ` +
          "trust). Re-uploading it could spread stale content; the upload resumes after the log is " +
          "replayed locally (a restore-epoch wipe, a fresh store, or the verified-rebuild self-heal).",
      );
    }
  }

  private prunedRebuildError(meta: SnapshotMeta): Error {
    const detail =
      meta.prunedEnvelopeCount !== undefined
        ? `${meta.prunedEnvelopeCount} pruned envelope(s), oldest surviving seq ${meta.oldestSeq ?? "none"}`
        : `oldest surviving seq ${meta.oldestSeq ?? "none"}`;
    return new PrunedRebuildSkippedError(
      `verified rebuild skipped: the server log is pruned (${detail}), so replaying from seq 0 ` +
        "cannot rebuild pre-prune state. The local store and restored snapshot were left intact " +
        "(snapshot + tail replay); a full-log rebuild requires an unpruned log.",
    );
  }

  private reportPrunedRebuildSkipped(meta: SnapshotMeta): void {
    if (this.prunedRebuildReported) return;
    this.prunedRebuildReported = true;
    const error = this.prunedRebuildError(meta);
    if (this.callbacks.onDiagnostic !== undefined) {
      this.callbacks.onDiagnostic(error);
      return;
    }
    console.warn(`[sync] ${error.message}`);
    this.callbacks.onError?.(error);
  }

  /**
   * The verified rebuild: park unsent ops, wipe the derived store, replay
   * the log from seq 0 with the snapshot shortcut disabled (the contiguous
   * replay is what re-verifies the content), requeue, and let the replay
   * pull's own maybeUploadSnapshot refresh the relay checkpoint now that the
   * gate is open. Mirrors resyncFromEpochChange — minus the epoch bump — and
   * like it never loses local work: the outbox parks and requeues around the
   * wipe; outbox rows stay durable in the separate outbox store throughout,
   * and `persistUnpushedIntent` re-applies local echoes before any post-rebuild push. The
   * pullInFlight latch buffers realtime frames for the whole replay so they
   * drain as a contiguous extension of the verified head instead of jumping
   * the cursor mid-replay. rebuildPending persists from the wipe until the
   * verified watermark catches the cursor, so a crash mid-heal resumes the
   * replay (pull ignores the snapshot) instead of restoring the stale
   * checkpoint over the partial work.
   */
  private async runVerifiedRebuild(manual = false): Promise<void> {
    this.rebuildRequested = false;
    // Fail closed BEFORE the wipe: replaying a pruned relay log from seq 0
    // cannot rebuild pre-prune state, so wiping a valid restored snapshot
    // here would destroy the only complete copy of the pre-prune graph.
    const meta = await this.transport.getSnapshotMeta();
    if (meta.restoreEpoch === this.restoreEpoch && !isServerLogComplete(meta)) {
      if (this.rebuildPending) {
        // A crashed heal left the store partially replayed: clear the flag so
        // the next pull restores the sealed checkpoint + tail instead of
        // resuming a from-0 replay that can never converge on a pruned log.
        this.rebuildPending = false;
        this.persistState();
      }
      const error = this.prunedRebuildError(meta);
      if (manual) throw error;
      this.reportPrunedRebuildSkipped(meta);
      return;
    }
    this.rebuildAttempts += 1;
    this.reportPhase("rebuilding", "Rebuilding the local store to refresh the server snapshot…");
    const unpushedBefore = this.captureUnpushedIntent();
    const parked = this.outbox.parkUnsent();
    if (parked > 0) this.callbacks.onParkedChanges?.(parked);
    this.restoreInProgress = true;
    try {
      this.store.reset();
    } finally {
      this.restoreInProgress = false;
    }
    this.cursorSeq = 0;
    this.verifiedSeq = 0;
    this.receivedHlc = ZERO_HLC;
    this.rebuildPending = true;
    this.persistState();

    this.pullInFlight = true;
    this.store.beginBulk();
    try {
      await this.pullInternal({ ignoreSnapshot: true });
    } finally {
      if (this.store.inBulk) this.store.endBulk();
      this.pullInFlight = false;
    }
    if (this.verifiedSeq >= this.cursorSeq) {
      this.rebuildPending = false;
      this.persistState();
    }
    const requeued = this.outbox.requeueParked();
    if (requeued > 0) this.callbacks.onParkedChanges?.(this.outbox.parkedCount());
    this.persistUnpushedIntent(unpushedBefore, false);
    this.persistState();
    if (requeued > 0 || this.outbox.counts().pending > 0) {
      await this.push();
      await this.pull({ skipSnapshotUpload: unpushedBefore.length === 0 });
    }
    // The replay ran through pullInternal directly (outside pull()'s
    // finally), so the progress clearing signal fires here.
    this.callbacks.onPullProgress?.(null);
    void this.drainWsBuffer();
  }

  // --- shared remote apply path (catch-up pages + realtime frames) -------------------

  /**
   * Apply a remote batch: decrypt first under E2EE (wire payloads are opaque
   * $e slots — the store's validateEnvelope rejects them by design, and
   * everything below reads plaintext: applyMany, the summaries zip, conflict
   * detection, the HLC and seq loops all operate on the opened envelopes, so
   * conflict detection and structural classification stay exact), then one
   * store transaction, conflict detection against local un-acknowledged ops
   * (reported, never blocking), HLC watermark + device clock merge, and (when
   * seqs are known) cursor advancement.
   * Returns the number of newly applied envelopes plus the batch's change
   * info for incremental UI invalidation.
   */
  private async decryptWires(envelopes: readonly WireEnvelope[]): Promise<Envelope[]> {
    try {
      return await Promise.all(envelopes.map((envelope) => this.crypto.decryptEnvelope(envelope)));
    } catch (error) {
      if (error instanceof RemotePullHaltError) throw error;
      throw new RemotePullHaltError(
        "decrypt_failed",
        `remote envelope decryption failed: ${(error as Error).message}`,
        { cause: error },
      );
    }
  }

  private async applyRemote(
    envelopes: WireEnvelope[],
    seqs: Record<string, number> | null,
    replay = false,
    advanceCursor = true,
  ): Promise<{ applied: number; info: BatchChangeInfo }> {
    const wires = envelopes.map((envelope) => wireEnvelopeSchema.parse(envelope));
    const opened = await this.decryptWires(wires);
    return this.applyRemotePlain(opened, seqs, replay, advanceCursor);
  }

  private reportRemoteDispositions(
    dispositions: ReadonlyArray<{ envelope: Envelope; message: string }>,
  ): void {
    if (dispositions.length === 0) return;
    this.callbacks.onError?.(
      new Error(
        dispositions
          .map((d) => `quarantined remote ${d.envelope.opType}: ${d.message}`)
          .join("; "),
      ),
    );
  }

  /**
   * The synchronous core of applyRemote, run on PLAINTEXT envelopes
   * (decryption happens in the async wrapper before this is called). Applies
   * through `Store.applyRemoteDeterministic` in server seq order: validation
   * or decrypt or programming failures halt fail-loud (cursor unchanged at
   * last durable page boundary); `NotFoundError` parks durably in
   * `pending_dependency` with event-driven fixpoint drain after every clean
   * apply; other semantic `StoreError`s disposition deterministically.
   */
  private applyRemotePlain(
    opened: Envelope[],
    seqs: Record<string, number> | null,
    replay = false,
    advanceCursor = true,
  ): { applied: number; info: BatchChangeInfo } {
    const plain = opened.map((envelope) => validateEnvelope(envelope));
    const effSeqs: Record<string, number> = {};
    plain.forEach((envelope, i) => {
      effSeqs[envelope.id] = seqs?.[envelope.id] ?? this.cursorSeq + 1 + i;
    });
    const ordered = [...plain].sort(
      (a, b) => effSeqs[a.id]! - effSeqs[b.id]! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

    if (!replay) this.callbacks.onBeforeRemoteApply?.(ordered);
    const applyStart = this.now();
    const outcome = this.store.applyRemoteDeterministic(ordered, {
      seqs: effSeqs,
      generation: this.restoreEpoch,
    });
    this.noteBlock("apply", this.now() - applyStart, `${ordered.length} envelopes`);
    const freshApplied = outcome.applied.filter((a) => !a.summary.ignored).map((a) => a.envelope);
    if (freshApplied.length > 0) this.callbacks.onBatchApplied?.(freshApplied, { replay });
    for (const envelope of freshApplied) this.maybeNotifyKeyRotate(envelope);
    const info = summarizeAppliedChanges(
      outcome.applied.map((a) => ({ envelope: a.envelope, summary: a.summary })),
    );
    this.reportRemoteDispositions(outcome.dispositions);

    const conflicts = detectConflicts(plain, this.outbox.unacknowledgedEnvelopes());
    this.emitConflicts(conflicts);

    let maxIncoming: Hlc | null = null;
    for (const envelope of plain) {
      this.receivedHlc = maxHlc(this.receivedHlc, envelope.hlc);
      maxIncoming = maxIncoming === null ? envelope.hlc : maxHlc(maxIncoming, envelope.hlc);
    }
    if (maxIncoming !== null) this.clock.update(maxIncoming);

    if (seqs !== null && advanceCursor) {
      const priorCursor = this.cursorSeq;
      let maxSeq = priorCursor;
      let minNewSeq = Number.POSITIVE_INFINITY;
      for (const envelope of plain) {
        const seq = effSeqs[envelope.id]!;
        if (seq > maxSeq) maxSeq = seq;
        if (seq > priorCursor && seq < minNewSeq) minNewSeq = seq;
      }
      if (maxSeq > this.cursorSeq) {
        this.cursorSeq = maxSeq;
        if (
          Number.isFinite(minNewSeq) &&
          minNewSeq <= this.verifiedSeq + 1 &&
          this.verifiedSeq < maxSeq &&
          this.store.remoteQuarantinedCount() === 0 &&
          this.store.pendingDependencyCount() === 0
        ) {
          this.verifiedSeq = maxSeq;
        }
        this.lastObservedHeadSeq = Math.max(this.lastObservedHeadSeq ?? 0, this.cursorSeq);
      }
    }
    this.persistState();
    return { applied: freshApplied.length, info };
  }

  // --- realtime hook surface (WS acceleration path) -------------------------------------

  /**
   * Apply a realtime ops frame (WIRE.md). Strictly an accelerator: frames
   * buffer while a pull runs so the seq cursor cannot regress past applied
   * frames, and any drop is recovered by the cursor on the next pull.
   */
  onRemoteBatch(envelopes: WireEnvelope[], seqs: Record<string, number>): void {
    if (envelopes.length === 0) return;
    this.wsBuffer.push({ envelopes, seqs });
    this.kickWsDrain();
  }

  private kickWsDrain(): void {
    if (this.pullInFlight || this.wsDrainPromise !== null) return;
    this.wsDrainPromise = this.drainWsBuffer().finally(() => {
      this.wsDrainPromise = null;
      if (!this.pullInFlight && this.wsBuffer.length > 0) this.kickWsDrain();
    });
  }

  /**
   * Await quiescence of the realtime path: every buffered frame applied and
   * any in-flight drain finished. Awaits the drain promise directly (no
   * timer poll while a drain is active, so fake-timer hosts resolve it too).
   */
  async whenRealtimeIdle(): Promise<void> {
    for (;;) {
      if (!this.pullInFlight && this.wsDrainPromise === null && this.wsBuffer.length > 0) {
        this.kickWsDrain();
      }
      if (this.wsDrainPromise !== null) {
        await this.wsDrainPromise;
        continue;
      }
      if (!this.pullInFlight && this.wsBuffer.length === 0) return;
      await yieldMacrotask();
    }
  }

  /**
   * Wire the transport's realtime channel (subscribe), if it has one. Every
   * (re)connect sends a fresh `hello`, so a pull from the seq cursor covers
   * anything missed while the socket was down; `ack` frames acknowledge
   * outbox entries pushed over the socket (a no-op for HTTP-pushed ids).
   */
  startRealtime(): () => void {
    if (!this.transport.subscribe) return () => {};
    this.stopRealtime();
    this.unsubscribeRealtime = this.transport.subscribe({
      onOps: (envelopes, seqs) => this.onRemoteBatch(envelopes, seqs),
      onHello: (hello) => {
        this.lastObservedRestoreEpoch = hello.restoreEpoch;
        if (Number.isFinite(hello.latestSeq)) {
          this.lastObservedHeadSeq = Math.max(this.lastObservedHeadSeq ?? 0, hello.latestSeq);
        }
        if (
          hello.latestSeq > this.cursorSeq ||
          hello.restoreEpoch !== this.restoreEpoch
        ) {
          // Behind (or the server restored): catch up over HTTP — pull also
          // handles restoreEpoch changes.
          void this.pull().catch(() => {});
        } else {
          this.kickWsDrain();
        }
      },
      onAck: (savedIds) => {
        this.outbox.markAcknowledged(savedIds);
        this.store.markLocalEnvelopesPushed(savedIds);
        this.store.prunePushedLocalEnvelopes();
        this.reportOutboxCounts();
      },
      onError: (error) => {
        this.setStatus("error", error);
        this.callbacks.onError?.(error);
      },
      onPresence: (presence) => this.callbacks.onPresence?.(presence),
    });
    return () => this.stopRealtime();
  }

  /** Send an ephemeral presence frame over the live realtime channel (false when offline). */
  sendPresence(frame: PresenceClientFrame): boolean {
    return this.transport.sendPresence?.(frame) ?? false;
  }

  stopRealtime(): void {
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = null;
    this.wsBuffer = [];
  }

  private async drainWsBuffer(): Promise<void> {
    if (this.pullInFlight || this.wsDraining) return;
    this.wsDraining = true;
    let framesSinceYield = 0;
    let drainStartedAt = this.now();
    let lastGapRetryCursor: number | null = null;
    try {
      while (this.wsBuffer.length > 0 && !this.pullInFlight) {
        if (framesSinceYield >= WS_DRAIN_YIELD_FRAMES || this.now() - drainStartedAt >= WS_DRAIN_YIELD_MS) {
          await yieldMacrotask();
          framesSinceYield = 0;
          drainStartedAt = this.now();
          if (this.pullInFlight) break;
        }
        framesSinceYield += 1;

        const frames = this.wsBuffer.splice(0);
        const byId = new Map<string, { wire: WireEnvelope; seq: number }>();
        const unsequenced: WireEnvelope[] = [];
        for (const frame of frames) {
          for (const wire of frame.envelopes) {
            const seq = frame.seqs[wire.id];
            if (typeof seq !== "number" || !Number.isFinite(seq)) {
              unsequenced.push(wire);
              continue;
            }
            const prior = byId.get(wire.id);
            if (prior === undefined || seq < prior.seq) byId.set(wire.id, { wire, seq });
          }
        }
        const sorted = [...byId.values()].sort((a, b) => a.seq - b.seq || (a.wire.id < b.wire.id ? -1 : a.wire.id > b.wire.id ? 1 : 0));
        const futureSeqs = [...new Set(sorted.map((item) => item.seq).filter((seq) => seq > this.cursorSeq))].sort((a, b) => a - b);
        let expected = this.cursorSeq + 1;
        for (const seq of futureSeqs) {
          if (seq < expected) continue;
          if (seq !== expected) break;
          expected += 1;
        }
        const contiguousMax = expected - 1;
        const ready = sorted.filter((item) => item.seq <= contiguousMax);
        const deferred = sorted.filter((item) => item.seq > contiguousMax);
        const hasGap = deferred.length > 0;

        try {
          if (ready.length > 0) {
            const readySeqs: Record<string, number> = {};
            for (const item of ready) readySeqs[item.wire.id] = item.seq;
            const { applied, info } = await this.applyRemote(
              ready.map((item) => item.wire),
              readySeqs,
              false,
              true,
            );
            if (applied > 0 || info.structural || info.affectedNodeIds.length > 0) {
              this.callbacks.onRemoteBatch?.(applied, info);
            }
          }
          if (unsequenced.length > 0) {
            const { applied, info } = await this.applyRemote(unsequenced, null, false, false);
            if (applied > 0 || info.structural || info.affectedNodeIds.length > 0) {
              this.callbacks.onRemoteBatch?.(applied, info);
            }
          }
        } catch (err) {
          this.wsBuffer = [];
          this.callbacks.onError?.(asError(err));
          return;
        }

        if (!hasGap) {
          lastGapRetryCursor = null;
          continue;
        }

        // Keep gapped accelerator frames buffered while HTTP catch-up fills the
        // missing seqs — a pull already in flight may have snapshotted its page
        // BEFORE these envelopes landed on the relay, so dropping them here
        // could strand them. Retry budget: one pass per distinct cursor — if a
        // pull made no cursor progress over an unclosable gap, drop the gap
        // frames rather than spin (relay catch-up is authoritative anyway).
        const deferredSeqs: Record<string, number> = {};
        for (const item of deferred) deferredSeqs[item.wire.id] = item.seq;
        this.wsBuffer.unshift({ envelopes: deferred.map((item) => item.wire), seqs: deferredSeqs });
        if (lastGapRetryCursor !== null && lastGapRetryCursor === this.cursorSeq) {
          this.wsBuffer = [];
          return;
        }
        lastGapRetryCursor = this.cursorSeq;

        try {
          const inFlight = this.activePullPromise;
          if (inFlight !== null) {
            await inFlight.catch(() => {});
          } else if (!this.pullInFlight) {
            await this.pull().catch((err) => {
              this.callbacks.onError?.(asError(err));
            });
          } else {
            await yieldMacrotask();
          }
        } catch (err) {
          this.callbacks.onError?.(asError(err));
          return;
        }
      }
    } finally {
      this.wsDraining = false;
    }
  }

  // --- sync cycle ------------------------------------------------------------------------

  async sync(
    options: { ignoreSnapshot?: boolean; skipSnapshotUpload?: boolean; forceRetry?: boolean } = {},
  ): Promise<SyncResult> {
    return this.syncOnce(options);
  }

  /**
   * One independent push+pull cycle; concurrent callers share the in-flight
   * run. Push failure NEVER suppresses pull. Resolves `SyncResult` when pull
   * succeeded (even when push failed or partially quarantined — inspect
   * `result.push.success` / `push.error` / `push.pendingIds`). Rejects with
   * the pull error (carrying `.syncResult`) when pull itself failed, because
   * a failed pull cannot claim fresh reads. Outbox/push status stays `"error"`
   * until both dimensions and outbox quarantine clear.
   */
  syncOnce(
    options: { ignoreSnapshot?: boolean; skipSnapshotUpload?: boolean; forceRetry?: boolean } = {},
  ): Promise<SyncResult> {
    if (this.inFlightSync !== null) return this.inFlightSync as Promise<SyncResult>;
    const flight = (async (): Promise<SyncResult> => {
      this.setStatus("syncing");
      if (options.forceRetry === true && this.outbox.retryFailedNow() > 0) {
        this.reportOutboxCounts();
      }
      let pushOutcome: SyncPushOutcome;
      try {
        pushOutcome = await this.push();
      } catch (err) {
        const error = asError(err);
        pushOutcome =
          getPushOutcomeFromError(error) ??
          this.lastPushOutcome ?? {
            success: false,
            acknowledgedIds: [],
            pendingIds: this.outbox.pendingIds(),
            quarantinedIds: this.outbox.quarantinedIds(),
            error,
          };
        pushOutcome = { ...pushOutcome, success: false, error: pushOutcome.error ?? error };
      }

      let pullError: Error | undefined;
      try {
        await this.pull({
          ...(options.ignoreSnapshot !== undefined ? { ignoreSnapshot: options.ignoreSnapshot } : {}),
          ...(options.skipSnapshotUpload !== undefined ? { skipSnapshotUpload: options.skipSnapshotUpload } : {}),
        });
        if (this.rebuildRequested) await this.runVerifiedRebuild();
      } catch (err) {
        pullError = asError(err);
      }

      const pullOutcome: SyncPullOutcome = {
        success: pullError === undefined,
        cursorSeq: this.cursorSeq,
        latestSeq: this.lastObservedHeadSeq ?? this.cursorSeq,
        quarantinedCount: this.store.quarantinedEnvelopeCount(),
        projectionHealth: this.getProjectionHealth(),
        pendingDependencyCount: this.store.pendingDependencyCount(),
        ...(pullError !== undefined ? { error: pullError } : {}),
      };
      const result: SyncResult = { pull: pullOutcome, push: pushOutcome };
      this.callbacks.onSyncResult?.(result);

      if (pullError !== undefined) {
        try {
          (pullError as { syncResult?: SyncResult }).syncResult = result;
        } catch {
          // Non-extensible error: onError/status still report the pull failure.
        }
        this.setStatus("error", pullError);
        this.callbacks.onError?.(pullError);
        throw pullError;
      }
      if (!result.push.success) {
        this.setStatus("error", pushOutcome.error ?? new Error("push did not acknowledge all local envelopes"));
        return result;
      }
      this.setStatus("idle", null);
      return result;
    })();
    const tracked: Promise<SyncResult> = flight.finally(() => {
      if (this.inFlightSync === tracked) this.inFlightSync = null;
    });
    this.inFlightSync = tracked;
    return tracked;
  }

  // --- freshness barriers (verified read/write planning boundaries) -----------------

  /**
   * Barrier target: the stable `(restoreEpoch, latestSeq)` observed at the
   * relay and the local cursor that satisfied it. `verifiedAtSeq` is the
   * cursorSeq the barrier achieved (callers thread it into read responses).
   */
  async ensureFresh(options: { metaPolls?: number; pollDelayMs?: number; maxRounds?: number } = {}): Promise<FreshnessTarget> {
    const metaPolls = Math.max(1, options.metaPolls ?? 2);
    const pollDelayMs = Math.max(0, options.pollDelayMs ?? 25);
    const maxRounds = Math.max(1, options.maxRounds ?? 3);
    let lastMeta: SnapshotMeta | null = null;
    for (let round = 0; round < maxRounds; round++) {
      // Epoch/head stability: the barrier target must not move underneath
      // the verification — read the meta `metaPolls` times and require an
      // identical (restoreEpoch, latestSeq) pair before pulling.
      let stable: { restoreEpoch: number; latestSeq: number } | null = null;
      for (let poll = 0; poll < metaPolls; poll++) {
        const meta = await this.transport.getSnapshotMeta();
        lastMeta = meta;
        const candidate = { restoreEpoch: meta.restoreEpoch ?? 0, latestSeq: meta.latestSeq ?? 0 };
        if (stable !== null && (stable.restoreEpoch !== candidate.restoreEpoch || stable.latestSeq !== candidate.latestSeq)) {
          stable = null;
          break;
        }
        stable = candidate;
        if (poll + 1 < metaPolls && pollDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
        }
      }
      if (stable === null) continue;
      await this.pull();
      const health = this.getProjectionHealth(stable.latestSeq);
      if (health === "fresh" && this.cursorSeq >= stable.latestSeq && this.restoreEpoch === stable.restoreEpoch) {
        return { restoreEpoch: stable.restoreEpoch, latestSeq: stable.latestSeq, verifiedAtSeq: this.cursorSeq };
      }
    }
    const health = this.getProjectionHealth(lastMeta?.latestSeq ?? undefined);
    throw new FreshnessError(
      health,
      {
        cursorSeq: this.cursorSeq,
        latestSeq: lastMeta?.latestSeq ?? this.cursorSeq,
        restoreEpoch: this.restoreEpoch,
        observedRestoreEpoch: this.lastObservedRestoreEpoch,
        pendingDependencyCount: this.getPendingDependencyCount(),
        remoteQuarantinedCount: this.getRemoteQuarantinedCount(),
      },
      `freshness barrier failed: projection health is ${health} at relay head ${lastMeta?.latestSeq ?? "unknown"}`,
    );
  }

  /**
   * Synchronous read critical section: asserts the projection is `fresh`
   * (optionally at an explicit barrier target) BEFORE running `work`. The
   * callback MUST NOT perform network I/O — it is the critical section the
   * barrier protects; any await inside can observe post-barrier state.
   */
  withFreshRead<T>(work: () => T, target?: FreshnessTarget): T {
    const health = this.getProjectionHealth(target?.latestSeq);
    if (health !== "fresh") {
      throw new FreshnessError(
        health,
        {
          cursorSeq: this.cursorSeq,
          latestSeq: target?.latestSeq ?? this.lastObservedHeadSeq ?? this.cursorSeq,
          restoreEpoch: this.restoreEpoch,
          observedRestoreEpoch: this.lastObservedRestoreEpoch,
          pendingDependencyCount: this.getPendingDependencyCount(),
          remoteQuarantinedCount: this.getRemoteQuarantinedCount(),
        },
        `fresh read refused: projection health is ${health}`,
      );
    }
    if (target !== undefined && (this.cursorSeq < target.latestSeq || this.restoreEpoch !== target.restoreEpoch)) {
      throw new FreshnessError(
        "behind",
        {
          cursorSeq: this.cursorSeq,
          latestSeq: target.latestSeq,
          restoreEpoch: this.restoreEpoch,
          observedRestoreEpoch: this.lastObservedRestoreEpoch,
          pendingDependencyCount: this.getPendingDependencyCount(),
          remoteQuarantinedCount: this.getRemoteQuarantinedCount(),
        },
        "fresh read refused: cursor/epoch moved past the barrier target",
      );
    }
    return work();
  }

  /** Enqueue a locally-authored envelope: durable outbox row + local echo. */
  submitLocal(envelope: Envelope): void {
    this.enqueue(envelope);
    this.reportOutboxCounts();
  }

  /**
   * Author → relay-acknowledgement seam for imperative tools: submits every
   * envelope locally, pushes until the relay acknowledges (or the outcome is
   * deterministic), and optionally throws when unacknowledged intent remains.
   */
  async submitAndAwaitAck(
    envelopes: Envelope | readonly Envelope[],
    options: { requireAcked?: boolean } = {},
  ): Promise<SyncPushOutcome & { verified: boolean }> {
    const list = Array.isArray(envelopes) ? [...envelopes] : [envelopes];
    for (const envelope of list) this.submitLocal(envelope);
    const outcome = await runPushForAck(this);
    const verified = outcome.success;
    if (options.requireAcked !== false && !verified) {
      const error = new Error(
        outcome.error?.message ?? `push did not acknowledge ${outcome.pendingIds.length} envelope(s)`,
      ) as Error & { pushOutcome?: SyncPushOutcome };
      error.pushOutcome = outcome;
      throw error;
    }
    return { ...outcome, verified };
  }

  /**
   * Manual full rebuild (the sync modal's Resync): the verified-rebuild heal
   * on demand — park unsent ops, wipe the derived store, replay the log from
   * seq 0 with the snapshot shortcut disabled, requeue, push. Unlike a plain
   * push+pull cycle this cures a WEDGED cursor: a pull stuck forever on an
   * envelope the local projection cannot apply (the contiguous replay
   * re-creates the referenced state before the referencing op arrives, and
   * never trusts a checkpoint whose lineage may carry the same hole).
   * Serialized with the sync cycle through the same in-flight latch — the
   * wipe must never interleave an apply.
   */
  rebuildFromServer(): Promise<void> {
    if (this.inFlightSync !== null) {
      return this.inFlightSync.catch(() => {}).then(() => this.rebuildFromServer());
    }
    const run = (async (): Promise<void> => {
      this.setStatus("syncing");
      try {
        await this.runVerifiedRebuild(true);
        if (this.status !== "error") this.setStatus("idle", null);
      } catch (err) {
        const error = asError(err);
        if (isBenignSyncDiagnostic(error)) {
          // A refused manual rebuild leaves the restored snapshot + tail
          // intact and sync healthy — never flip status/lastError to error
          // or fan out to onError, just hand the typed refusal to the caller.
          this.setStatus("idle", null);
        } else {
          this.setStatus("error", error);
          this.callbacks.onError?.(error);
        }
        throw error;
      }
    })();
    const tracked: Promise<void> = run.finally(() => {
      if (this.inFlightSync === tracked) this.inFlightSync = null;
    });
    this.inFlightSync = tracked;
    return tracked;
  }

  startAutoSync(intervalMs: number): void {
    this.stopAutoSync();
    this.autoSyncTimer = setInterval(() => {
      void this.syncOnce().catch(() => {});
    }, intervalMs);
  }

  stopAutoSync(): void {
    if (this.autoSyncTimer !== null) {
      clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }
}
