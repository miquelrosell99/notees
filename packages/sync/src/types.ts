/**
 * Sync engine shared types: the transport contract (per WIRE.md), the outbox
 * state machine shapes, and the engine callback surface. Ported from
 * `frontend/src/core/{sync.ts,transport.ts}`: seq-only cursor
 * (HLC is causality metadata, never a catch-up ordering), camelCase bodies.
 * E2EE is unconditional (see EnvelopeCrypto): the v4 wire carries only sealed
 * envelopes and sealed checkpoints.
 */

import type { Envelope, LegacyEnvelopeInput, PresenceClientFrame, RemotePresence, WireEnvelope } from "@notees/protocol";

import type { BatchChangeInfo } from "./change-info.js";
import type { SyncConflict } from "./conflicts.js";

export type SyncStatus = "idle" | "syncing" | "error";

// --- transport contract (WIRE.md) ------------------------------------------------

export interface SendBatchResult {
  savedCount: number;
  savedIds: string[];
}

export interface CatchUpResponse {
  envelopes: WireEnvelope[];
  /**
   * Exact server-assigned seq per envelope id (additive; same map WS ops frames
   * carry). Lets clients order/apply and park by exact relay seq without
   * assuming contiguous seqs across pruned gaps. Cursor advancement still
   * uses `nextAfterSeq` exclusively.
   */
  seqs?: Record<string, number>;
  /** Exclusive lower bound for the next page; covers the tail on the final page. */
  nextAfterSeq: number | null;
  hasMore: boolean;
  restoreEpoch: number;
  /** Envelopes with seq > afterSeq including this page (progress denominator). */
  totalRemaining: number;
}

export interface SnapshotMeta {
  snapshotId: string;
  hasSnapshot: boolean;
  restoreEpoch: number;
  upToSeq: number | null;
  /** Keyring epoch the snapshot blob was sealed under (default 0). */
  keyEpoch?: number;
  /** Always true on the v4 relay (every stored checkpoint is client-sealed). */
  sealed: boolean;
  /**
   * Canonical checkpoint format version (`1` = canonical semantic image at
   * `@notees/store` `SCHEMA_VERSION` with device bookkeeping stripped).
   * Null/undefined = pre-canonical checkpoint — refused before any restore.
   */
  storeSchemaVersion?: number | null;
  /** Oldest surviving envelope seq in the workspace log (null when empty). */
  oldestSeq?: number | null;
  /**
   * Envelopes pruned from this workspace's log. 0 means the log still replays
   * from its beginning; > 0 means a from-scratch replay (`ignoreSnapshot: true`)
   * cannot rebuild pre-prune state and MUST NOT wipe a valid restored snapshot.
   */
  prunedEnvelopeCount?: number;
  /** Pre-v4 envelopes archived by the relay migration awaiting client re-checkpoint. */
  legacyEnvelopeCount?: number;
  /** Highest server seq among archived pre-v4 envelopes (0 when none). */
  legacyMaxSeq?: number;
  /**
   * Newest server-assigned envelope seq for the workspace (0 when its log is
   * empty). A head below the client's cursor with an unchanged restoreEpoch
   * means the relay log was rewound without bumping the epoch.
   */
  latestSeq?: number;
}

export interface LegacyCatchUpResponse {
  envelopes: Array<{ seq: number } & LegacyEnvelopeInput>;
  nextAfterSeq: number | null;
  hasMore: boolean;
  totalRemaining: number;
}

export interface RealtimeHello {
  latestSeq: number;
  restoreEpoch: number;
}

/** Handlers for the realtime (WebSocket) acceleration path (WIRE.md). */
export interface RealtimeHandlers {
  onHello?: (hello: RealtimeHello) => void;
  onOps?: (envelopes: WireEnvelope[], seqs: Record<string, number>) => void;
  /** Server committed the ids of a client-sent `batch` frame. */
  onAck?: (savedIds: string[]) => void;
  /**
   * Server `error` frame or a local connection failure (including the
   * fail-loud newer-framing-version close).
   */
  onError?: (error: Error) => void;
  /** Ephemeral peer caret/selection update (never persisted to the op log). */
  onPresence?: (presence: RemotePresence) => void;
}

export interface Transport {
  /**
   * POST /batch (v4 sealed envelopes); duplicate ids are silently ignored
   * server-side. `actorId` optionally attributes the sending device's actor
   * via X-Actor-Id without exposing per-op authorship on the wire.
   */
  sendBatch(
    envelopes: WireEnvelope[],
    options?: { actorId?: string; writeCapability?: string },
  ): Promise<SendBatchResult>;
  /** POST /catch-up; pages ascending by server-assigned seq. */
  catchUp(afterSeq: number, limit?: number): Promise<CatchUpResponse>;
  /** POST /legacy-catch-up — member-only archived pre-v4 envelopes (v4 migration). */
  catchUpLegacy?(afterSeq: number, limit?: number): Promise<LegacyCatchUpResponse>;
  /** GET /snapshot (metadata probe; fetch the blob only when newer). */
  getSnapshotMeta(): Promise<SnapshotMeta>;
  /**
   * GET /snapshot/data (404 when absent). `snapshotId` pins the fetch to the
   * meta's snapshot: the relay serves THAT image or 404s (superseded by
   * retention or an epoch bump) — the caller retries from a fresh meta.
   */
  getSnapshotData(snapshotId?: string): Promise<Uint8Array>;
  /** PUT /snapshot/data — upload a client-sealed checkpoint covering `upToSeq` under `keyEpoch`. */
  uploadSnapshot?(bytes: Uint8Array, upToSeq: number, keyEpoch?: number, storeSchemaVersion?: number): Promise<void>;
  /** PUT /snapshot/data/part — one chunk of a multipart snapshot upload. */
  uploadSnapshotPart?(bytes: Uint8Array, uploadId: string, index: number): Promise<void>;
  /** POST /snapshot/data/commit — concatenate parts and store the sealed checkpoint. */
  commitSnapshot?(uploadId: string, parts: number, upToSeq: number, keyEpoch?: number, storeSchemaVersion?: number): Promise<void>;
  /** Streaming variant of `uploadSnapshot` (OPFS-VFS clients avoid materializing the image). */
  uploadSnapshotStream?(upToSeq: number, keyEpoch: number, open: () => ReadableStream<Uint8Array>, storeSchemaVersion?: number): Promise<void>;
  /** POST /api/admin/prune — prune snapshot-covered envelopes past the retention tail (days). */
  pruneLog?(retentionDays: number): Promise<void>;
  /** Optional realtime channel (WIRE.md); HttpTransport implements it over WebSocket. */
  subscribe?(handlers: RealtimeHandlers): () => void;
  /** Send an ephemeral presence frame over the open realtime socket (false when offline). */
  sendPresence?(frame: PresenceClientFrame): boolean;
}

// --- engine callbacks (SyncEngineCallbacks, minus E2EE/presence) -----------------

export interface OutboxStatusCounts {
  pending: number;
  failed: number;
  quarantined: number;
}

export interface SyncPushProgress {
  sent: number;
  total: number;
}

/** Remote materialization health of the local derived projection (never conflated with outbox state). */
export type ProjectionHealth =
  | "fresh"
  | "behind"
  | "quarantined"
  | "restoring"
  | "unavailable";

/** Pull dimension of a sync cycle (remote materialization + remote quarantine count). */
export interface SyncPullOutcome {
  success: boolean;
  cursorSeq: number;
  /** Relay latestSeq observed during this cycle (falls back to cursorSeq if unobserved). */
  latestSeq: number;
  /** Remote materialization quarantine count (quarantined_envelope) — never mixed with outbox quarantine. */
  quarantinedCount: number;
  /** Derived projection health against the observed relay head. */
  projectionHealth: ProjectionHealth;
  /** Unresolved parked remote dependencies (pending_dependency count). */
  pendingDependencyCount: number;
  error?: Error;
}

/** Push dimension of a sync cycle (local outbox acknowledgement). */
export interface SyncPushOutcome {
  /** True iff no unacknowledged non-quarantined ids and no outbox quarantined ids remain. */
  success: boolean;
  /** Envelope ids acknowledged by the relay during this push run (accumulated across serialized passes). */
  acknowledgedIds: string[];
  /** Still-unacknowledged, non-quarantined outbox envelope ids after this run. */
  pendingIds: string[];
  /** Local outbox quarantined envelope ids (deterministic 4xx isolated singletons). */
  quarantinedIds: string[];
  error?: Error;
}

/** Independent push/pull outcomes of one sync cycle. */
export interface SyncResult {
  pull: SyncPullOutcome;
  push: SyncPushOutcome;
}

/**
 * One measured synchronous stretch on the embedding thread (the worker, in
 * the web client): an apply transaction, a snapshot seal. The engine records
 * these so the host can surface WHICH stretch starves queued read RPCs —
 * the measured-first contract for sync-side latency work.
 */
export interface BlockSample {
  /**
   * What ran: "apply" (a remote-apply transaction), "snapshot-seal"
   * (compact + export + encrypt), "persist-export" (the host's whole-file
   * OPFS save — recorded by the embedding worker, not the engine),
   * "reader-bootstrap" (the read replica's bootstrap export — the
   * writer-side serialize the replica's relay path exists to avoid).
   */
  kind: "apply" | "snapshot-seal" | "persist-export" | "reader-bootstrap";
  /** Wall duration of the synchronous stretch (ms). */
  ms: number;
  /** Wall clock (engine clock) when the stretch ended. */
  at: number;
  /** Stretch-specific context (envelope count, byte size). */
  detail?: string;
}

export interface SyncPullProgress {
  /** Running count of applied envelopes across the pull's pages. */
  applied: number;
  /** The projected final count (applied + still-remaining after this page); creeps upward when the log grows mid-replay. */
  total: number;
}

export interface SyncEngineCallbacks {
  onPush?: (envelopeCount: number, info?: BatchChangeInfo) => void;
  onPull?: (envelopeCount: number, info?: BatchChangeInfo) => void;
  onPullProgress?: (progress: SyncPullProgress | null) => void;
  /**
   * The envelopes of a remote batch that actually applied (idempotent
   * replays excluded) — the workflow evaluator's hook (issue #13).
   * `meta.replay` is true while a local wipe-rebuild (resync / verified
   * heal / epoch reset) replays historical log pages into an empty store.
   */
  onBatchApplied?: (envelopes: Envelope[], meta?: { replay: boolean }) => void;
  /**
   * Pre-apply snapshot hook for LIVE remote batches (`replay: false` only —
   * never fired during a wipe-rebuild replay), letting the host read prior
   * values before the batch's transaction overwrites them.
   */
  onBeforeRemoteApply?: (envelopes: Envelope[]) => void;
  onError?: (error: Error) => void;
  /**
   * Non-failing informational/advisory diagnostics (a pruned-log verified
   * rebuild skip after compaction, or an over-cap client snapshot upload
   * skip while a server-side checkpoint covers restore). Never carries a
   * failing sync or push error. Falls back to `onError` when unprovided.
   */
  onDiagnostic?: (error: Error) => void;
  onStatusChange?: (status: SyncStatus, error: Error | null) => void;
  /** Ephemeral peer caret/selection update from the realtime channel. */
  onPresence?: (presence: RemotePresence) => void;
  /** Honest backlog after pushes/pulls so the UI can show quarantined ops. */
  onOutboxCounts?: (counts: OutboxStatusCounts) => void;
  /** Un-synced ops parked by a server restore (count 0 once recovered). */
  onParkedChanges?: (count: number) => void;
  /** Semantic conflicts between remote batches and local pending ops; never blocks apply. */
  onConflict?: (conflicts: SyncConflict[]) => void;
  /**
   * A fresh `workspace.key.rotate` op advanced the workspace's active key
   * epoch past the crypto provider's current epoch. The host fetches the new
   * epoch wrap (`GET /api/workspaces/:id/keys`) and calls `engine.setCrypto`.
   */
  onKeyEpochRotate?: (newEpoch: number, reason: string) => void;
  onSyncPhase?: (phase: string, message: string) => void;
  /** A realtime (WS) frame was applied to the store; the embedding client refreshes. */
  onRemoteBatch?: (appliedCount: number, info?: BatchChangeInfo) => void;
  /** A local envelope was enqueued (durable local-op-log hook). */
  onEnqueued?: (envelope: Envelope) => void;
  /** A chunk of local envelopes was acknowledged by the server (durable-log hook). */
  onAcknowledged?: (ids: string[]) => void;
  /** Outbox entries that quarantined on a deterministic 4xx rejection after bisection (durable diagnostics hook). */
  onQuarantined?: (ids: string[], error: string) => void;
  /** Fired once per sync cycle with independent pull and push outcomes. */
  onSyncResult?: (result: SyncResult) => void;
  /**
   * Client snapshot-upload progress (the footer bar / sync-details modal):
   * emitted on phase transitions and byte counts while a client-produced
   * snapshot uploads, null when it finishes or fails. The upload runs on the
   * embedding thread's behalf and can block the worker for seconds on a
   * large sealed workspace — surfacing it is what turns "the app froze" into
   * "it is uploading 161 MiB, 60% done".
   */
  onSnapshotUpload?: (progress: SnapshotUploadProgress | null) => void;
}

/**
 * One snapshot-upload progress sample. `sealing` = compact + encrypt running
 * (the bytes are being produced, not yet sent — sentBytes stays 0); `uploading`
 * = bytes on the wire (sentBytes advanced per uploaded part/chunk).
 */
export interface SnapshotUploadProgress {
  phase: "sealing" | "uploading";
  sentBytes: number;
  totalBytes: number;
}

// --- E2EE boundary --------------------------------------------------------

/**
 * E2EE boundary (required): seal v4 wire envelopes at push, open them before
 * apply, seal/open checkpoint blobs by epoch, and seal/open CAS asset bytes.
 * Implemented by a workspace keyring (epoch keys + optional subtree keys).
 */
export interface EnvelopeCrypto {
  /** The epoch new envelopes/snapshots seal under (default 0 for single-key providers). */
  readonly activeEpoch?: number;
  encryptEnvelope(envelope: Envelope): Promise<WireEnvelope>;
  decryptEnvelope(envelope: WireEnvelope): Promise<Envelope>;
  /** Open an archived pre-v4 envelope (legacy `${id}.${workspaceId}` AAD) during migration. */
  decryptLegacyEnvelope?(legacy: LegacyEnvelopeInput): Promise<Envelope>;
  encryptSnapshot(bytes: Uint8Array): Promise<Uint8Array>;
  decryptSnapshot(bytes: Uint8Array, keyEpoch?: number): Promise<Uint8Array>;
  encryptAsset(bytes: Uint8Array): Promise<{ iv: Uint8Array; blob: Uint8Array; keyEpoch?: number }>;
  decryptAsset(iv: Uint8Array, blob: Uint8Array, keyEpoch?: number): Promise<Uint8Array>;
  /** Bearer write-capability token for a subtree keyId (restricted writers). */
  writeCapabilityFor?(keyId: string): string | undefined;
}
