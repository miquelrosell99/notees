/**
 * WorkerCore — framework-agnostic core of the store Web Worker (browser
 * persistence slice). Given an initialized sql.js module, an OpfsStore, a
 * file name, and (optionally) a Transport, it:
 *
 *  - opens the Store (the sql.js backend over the init's module, or a caller
 *    backend — the web entry passes the sqlite-wasm OPFS-VFS backend when the
 *    VFS is available), restoring saved OPFS bytes when present (an
 *    unreachable relay never blocks boot — local-first);
 *  - bootstraps the WorkspaceClient sync engine for the workspace;
 *  - exposes the worker API: applyBatch (remote frames), the read surface
 *    (getPage / listPages / getBlockTree / search / getBacklinks /
 *    resolveAlias / aliasNodesOf /
 *    getLinkedReferences / getReferences / getReferenceCount /
 *    getUnlinkedReferences / getChildPages / getChildren / listTrashed
 *    / runQueryAst / runAggregateAst / getBacklinkCount / getChildPageCount / getDisplayName /
 *    getNode / getNodeRaw / getEffectiveProperties / getAssetInfo /
 *    getAnnotationsForAsset / listPropertySchemas / isFeatureEnabled /
 *    listFeatureRows / getFeatureInstanceCount / recentLinkTargets /
 *    resolveExternalRef / externalRefsOf), the batched read surface
 *    (multiRead — one round-trip per cache refresh), the write
 *    surface (createObject / updateObject / deleteObject / restoreObject /
 *    emptyTrash / moveObject /
 *    setClassProperty / unsetClassProperty / createPropertySchema /
 *    setProperty / unsetProperty / attachAsset /
 *    setExternalRef / removeExternalRef / recordCardReview /
 *    applyWorkflowSteps — the workflow-toggle gesture, journaled as ONE
 *    undo batch worker-side), the session undo journal
 *    (undoState / undo / redo), syncOnce, the realtime
 *    acceleration path (startRealtime / stopRealtime), status, exportBytes,
 *    stats, the per-user UI prefs reads/writes (getPrefs / patchPrefs), the
 *    hosted section views surface (listSectionViews / createSectionView /
 *    renameSectionView / reorderSectionViews / deleteSectionView — the
 *    prefs-channel custom tabs), and flush;
 *  - persists db.export() bytes to OPFS debounced (~500 ms, coalesced) after
 *    every mutation, each save awaiting the previous one (serialized chain);
 *    flush() forces the pending write now (close path, tests).
 *
 * No Worker globals in this file: the worker entry (store-worker.ts) and the
 * Node tests both drive the same code through handleMessage().
 */

import type { SqlJsStatic } from "sql.js";

import { wireEnvelopeSchema, type ContentAst, type Envelope, type OpPayload, type WorkspaceFeature } from "@notees/protocol";
import type { CardSrsState, SrsAlgorithm, WorkflowOpStep } from "@notees/domain";
import type { CompileOptions } from "@notees/query";

import { Store, validateEnvelope, type StoreBackend } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";
import { createOpfsPersistedOutbox, type OpfsPersistedOutbox } from "./outbox-persistence.js";
import { SqliteOutboxPersistence, type CatchUpResponse, type SendBatchResult, type SnapshotMeta, type SyncConflict, type Transport } from "@notees/sync";
import type { BlockSample } from "@notees/sync";

import {
  WorkspaceClient,
  type AssetInfo,
  type AssetUploadResult,
  type BlockTreeNode,
  type ChangeNotification,
  type ClientEdge,
  type ClientNode,
  type ClientPropertySchema,
  type ClientWriteOp,
  type CreateObjectInput,
  type CreatePropertySchemaInput,
  type DeleteObjectOptions,
  type DatetimeValueInput,
  type EffectiveProperty,
  type MoveBoardCardInput,
  type PageSummary,
  type PrefsPatch,
  type PropertyRowShell,
  type ReferenceEntry,
  type SetClassPropertyInput,
  type SyncStatusSnapshot,
  type ArchivedEntry,
  type TrashedEntry,
  type UpdateObjectInput,
  type UpdatePropertySchemaInput,
} from "../core/workspace-client/index.js";
import type { OpfsStore } from "./opfs.js";
import { createSyncActivityLog } from "../core/sync-activity-log.js";
import { dispatchRead, isReadMethod, ReadServer } from "./read-dispatch.js";

// The read-method set lives in read-dispatch.ts (shared with the read
// replica); re-exported here so existing imports (the read-delta coverage
// test) keep working.
export { READ_METHODS } from "./read-dispatch.js";

// --- wire protocol (shared by the worker entry, the main-thread proxy, tests) -

export interface WorkerInitMessage {
  sqlWasmUrl: string;
  /**
   * The sqlite-wasm asset URL. When present AND the OPFS VFS initializes, the
   * worker uses the sqlite-wasm backend (pages in OPFS, staged restores);
   * otherwise it falls back to sql.js over `sqlWasmUrl`.
   */
  sqliteWasmUrl?: string;
  workspaceId: string;
  serverUrl: string;
  apiKey: string;
  /** Offline-first mode: no server calls at all; edits stay on the device. */
  offline?: boolean;
  /** Raw 32-byte workspace key (required in production — E2EE is the only mode). */
  workspaceKey?: Uint8Array;
  /** Multi-epoch keyring (defaults to epoch 0 over `workspaceKey`). */
  workspaceKeyring?: import("@notees/sync").SerializedWorkspaceKeyring;
  /** This device's persistent identity (the envelope deviceId stamp); defaults to "web". */
  deviceId?: string;
}

export interface WorkerRequestMessage {
  id: number;
  method: string;
  args: unknown[];
}

/**
 * Read-your-writes payload stapled to a local-write RPC response: the change
 * notification the apply produced (folded out of the coalescing window — the
 * ack IS the notification) plus the fresh values of every served cache key
 * whose revision stamp the apply moved. The proxy applies it before resolving
 * the write's promise, so an awaited write reads fresh and a fire-and-forget
 * write converges in one round trip instead of notify-coalesce → macrotask →
 * multiRead.
 */
export interface WorkerWriteAck {
  change: ChangeNotification;
  refreshed: Array<[string, unknown]>;
  /** Replication feed position that includes this write's forwarded channel messages. */
  channelSeq?: number;
}

export interface WorkerResponseMessage {
  id: number;
  result?: unknown;
  error?: string;
  /** Optional typed-error fields preserved alongside `error` so the main thread can classify non-failing refusals. */
  errorCode?: string;
  errorBenign?: boolean;
  ack?: WorkerWriteAck;
}

/** Everything handleMessage needs beyond the core; init wiring (sql.js init, OPFS, transport) lives in the caller. */
export interface WorkerContext {
  core: WorkerCoreLike | null;
  init: (init: WorkerInitMessage, port?: MessagePort) => Promise<void>;
}

/**
 * The handleMessage-facing surface of a store worker's core — satisfied by
 * both the writer (WorkerCore) and the read-replica worker (ReaderCore).
 */
export interface WorkerCoreLike {
  invoke(method: string, args: unknown[]): Promise<unknown>;
  readonly notifyRevision: number;
  takeWriteAck(method: string, baseline: number): Promise<WorkerWriteAck | null>;
  whenRealtimeIdle?(): Promise<void>;
}

/**
 * Dispatch one `{id, method, args}` message to `{id, result}` / `{id, error}`.
 * Shared verbatim by the worker entry and the protocol tests so both exercise
 * the same shapes; "init" is special — it builds the core via ctx.init.
 * `port` is the init event's transferred MessagePort (the replication
 * channel), present only on the reader worker's init.
 */
export async function handleMessage(
  ctx: WorkerContext,
  message: WorkerRequestMessage,
  port?: MessagePort,
): Promise<WorkerResponseMessage> {
  try {
    if (message.method === "init") {
      await ctx.init(message.args[0] as WorkerInitMessage, port);
      return { id: message.id, result: null };
    }
    if (ctx.core === null) {
      throw new Error(`worker: init required before "${message.method}"`);
    }
    const baseline = ctx.core.notifyRevision;
    const result = await ctx.core.invoke(message.method, message.args);
    const ack = await ctx.core.takeWriteAck(message.method, baseline);
    return { id: message.id, result, ...(ack !== null ? { ack } : {}) };
  } catch (error) {
    const meta =
      typeof error === "object" && error !== null
        ? (error as { code?: unknown; benign?: unknown })
        : undefined;
    return {
      id: message.id,
      error: error instanceof Error ? error.message : String(error),
      ...(meta !== undefined && typeof meta.code === "string" ? { errorCode: meta.code } : {}),
      ...(meta !== undefined && typeof meta.benign === "boolean" ? { errorBenign: meta.benign } : {}),
    };
  }
}

// --- core ----------------------------------------------------------------------

const DEFAULT_DEBOUNCE_MS = 500;
/**
 * Persist read-idle discipline (the sql.js whole-file export blocks the
 * worker for seconds on a large workspace): the debounced save defers while
 * read RPCs were served within this quiet window, so the export never jumps
 * ahead of an active search/read stream. Deferral is bounded by
 * PERSIST_MAX_DEFERRAL_MS — the local op log rides the same DB, so the
 * durability window must stay small.
 */
const PERSIST_READ_QUIET_MS = 250;
const PERSIST_MAX_DEFERRAL_MS = 5_000;
/** Read-idle gate tuning for the snapshot seal (engine waitForIdle). */
const IDLE_POLL_MS = 100;
const IDLE_MAX_WAIT_MS = 30_000;
/** Persist-export samples retained for the starvation instrumentation. */
const PERSIST_SAMPLE_CAP = 50;
/** Stretches at or above this log a console warning (the loud-surface rule). */
const BLOCK_WARN_MS = 100;

/**
 * Replication flow control (the bounded-channel contract): the writer asks
 * the replica to re-bootstrap when the unacked backlog crosses any of these
 * bounds — envelopes, forwarded bytes, or ack staleness while a backlog
 * exists. A dropped queue must never mean "accepting envelopes against a
 * half-restored state": the replica's recovery is a full re-bootstrap.
 */
const REPLICATION_MAX_UNACKED_ENVELOPES = 5_000;
const REPLICATION_MAX_UNACKED_BYTES = 64 * 1024 * 1024;
const REPLICATION_ACK_STALE_MS = 30_000;
const REPLICATION_ACK_CHECK_MS = 10_000;
/**
 * Notification coalescing window: the client notifies per applied
 * batch, and a sync burst (local apply + push + echo + ack) can fire hundreds
 * of notifications per second — each of which used to make the main thread
 * refetch its whole read cache. One trailing emission per window (see
 * WorkerCore.scheduleNotify) caps the message rate at 1/window: the merged
 * payload covers the whole burst, and the second emission the old
 * leading+trailing pair sent per multi-op gesture only re-fetched identical
 * data. Payloads merge (affected-union, structural-OR).
 */
const DEFAULT_NOTIFY_DEBOUNCE_MS = 50;

/**
 * Methods whose applies never ride a write-through ack: remote/import bulk
 * paths (sync catch-up, snapshot bootstrap, log imports) apply unbounded
 * envelope sets where the coalesced notify + delta multiRead is the right
 * shape — the ack exists for the bounded local gestures (editor flushes,
 * creates, undo) whose latency the user feels.
 */
const ACK_EXCLUDED_METHODS: ReadonlySet<string> = new Set([
  "syncOnce",
  "push",
  "pull",
  "rebuildFromServer",
  "requeueQuarantined",
  "bootstrapWorkspace",
  "applyBatch",
]);

const REPLAY_PERSIST_SKIP_METHODS: ReadonlySet<string> = new Set([
  ...ACK_EXCLUDED_METHODS,
  "exportForReader",
  "exportBytes",
  "stats",
  "status",
  "blockStats",
  "getPrefs",
  "listSectionViews",
  "flush",
  "close",
  "startRealtime",
  "stopRealtime",
  "isRealtimeActive",
  "subscribePresence",
  "sendPresence",
  "storageHealth",
  "detachReader",
]);

/** Default when no transport is configured: sync attempts fail without blocking local boot. */
export class NullTransport implements Transport {
  private fail(): never {
    throw new Error("worker-core: no transport configured");
  }
  async sendBatch(): Promise<SendBatchResult> {
    this.fail();
  }
  async catchUp(): Promise<CatchUpResponse> {
    this.fail();
  }
  async getSnapshotMeta(): Promise<SnapshotMeta> {
    this.fail();
  }
  async getSnapshotData(): Promise<Uint8Array> {
    this.fail();
  }
}

export interface WorkerCoreOptions {
  /**
   * Pre-initialized sql.js module (the entry inits it with locateFile).
   * Required when no `backend` is passed.
   */
  SQL?: SqlJsStatic;
  /**
   * Store backend override (the web entry passes the sqlite-wasm OPFS-VFS
   * backend when the VFS is available). Defaults to the sql.js backend over
   * `SQL`.
   */
  backend?: StoreBackend;
  /**
   * True when the backend persists itself (the OPFS VFS writes pages through)
   * — the whole-file export persist is skipped entirely; `opfs` is then only
   * the restore staging target inside the backend.
   */
  persistent?: boolean;
  /** Persistence target; the entry passes opfsStore(), tests a Map-backed fake. */
  opfs: OpfsStore;
  /**
   * Separate durable outbox store outside projection lifecycle. Injected by
   * the OPFS-VFS worker entry (a second sqlite-wasm OPFS DB).
   */
  outboxPersistence?: import("@notees/sync").OutboxPersistence;
  /**
   * Separate OPFS storage seam for the outbox sidecar (sql.js fallback mode;
   * entry passes a `notees-outbox/` OPFS directory store). Used only when
   * `outboxPersistence` is omitted. When neither is passed (bare tests), the
   * outbox runs on an in-memory SQLite DB and never touches `opfs`.
   */
  outboxStorage?: OpfsStore;
  /** File name within the opfs root (e.g. `<workspaceId>.db`). */
  fileName: string;
  workspaceId: string;
  transport?: Transport;
  actorId?: string;
  deviceId?: string;
  /**
   * REST config for the client (per-user prefs). The entry forwards
   * the init message's serverUrl/apiKey; tests omit it (local fallback).
   */
  serverUrl?: string;
  apiKey?: string;
  /** Raw 32-byte workspace key (required in production — E2EE is the only mode). */
  workspaceKey?: Uint8Array;
  workspaceKeyring?: import("@notees/sync").SerializedWorkspaceKeyring;
  onKeyEpochRotate?: (newEpoch: number, reason: string) => void;
  /** Persist debounce after mutations; defaults to 500 ms. */
  debounceMs?: number;
  /** Notification coalescing window; defaults to 50 ms. */
  notifyDebounceMs?: number;
  /** Outbox transient backoff ladder override (forwarded to SyncEngineOptions.retryDelaysMs; tests pass [0]). */
  retryDelaysMs?: readonly number[];
  /**
   * The replication channel to the read-replica worker (the main thread
   * transfers the other end to the reader). When present, every
   * freshly-applied envelope batch — plus reset/restore control messages —
   * is forwarded over it BEFORE the change notification reaches the main
   * thread, so a read drained in response to a notify finds the replica
   * converged (posted-message tasks are FIFO across sources).
   */
  readerPort?: MessagePort;
  /** Fired on local apply and sync completion (the payload is coalesced — see scheduleNotify). */
  onNotify?: (change: ChangeNotification) => void;
  onConflict?: (conflicts: SyncConflict[]) => void;
  onSyncError?: (error: Error) => void;
  /**
   * Engine sync-phase messages — NOT consumed by the core; forwarded to the
   * wrapped WorkspaceClient (the store-worker entry postMessages them to the
   * main thread as {type:"syncPhase"}).
   */
  onSyncPhase?: (phase: string, message: string) => void;
  /**
   * Engine catch-up progress ({applied, total} per page): a nonzero total
   * marks the replay's whole-file-export deferral window; zero clears it.
   * Forwarded to the wrapped WorkspaceClient (the store-worker entry
   * postMessages it to the main thread as {type:"syncProgress"}).
   */
  onSyncProgress?: (applied: number, total: number) => void;
  /** Local envelopes enqueued while a shared-space mirror listener is attached. */
  onSharedSpaceEnvelope?: (envelope: Envelope) => void;
  /** Ephemeral peer presence frames received over the realtime socket. */
  onPresence?: (presence: import("@notees/protocol").RemotePresence) => void;
}

export interface WorkerCoreStats {
  nodes: number;
  activeNodes: number;
  edges: number;
  appliedEnvelopes: number;
  cursorSeq: number;
  dirty: boolean;
  lastPersistError: string | null;
}

export class WorkerCore {
  private readonly client: WorkspaceClient;
  private readonly opfs: OpfsStore;
  private readonly fileName: string;
  private readonly debounceMs: number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly onNotify: ((change: ChangeNotification) => void) | undefined;
  private readonly onSharedSpaceEnvelope: ((envelope: Envelope) => void) | undefined;
  private readonly onPresence: ((presence: import("@notees/protocol").RemotePresence) => void) | undefined;
  private readonly notifyDebounceMs: number;
  private readonly readServer: ReadServer;
  private readonly readerPort: MessagePort | undefined;
  private readonly outboxPersistence: import("@notees/sync").OutboxPersistence;
  private readonly outboxSidecar: OpfsPersistedOutbox | undefined;
  private stopReplication: (() => void) | undefined;
  private replicationChannelSeq: () => number = () => 0;
  private replicationPost: ((body: Record<string, unknown>) => number) | null = null;

  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Coalescing window timer; non-null from the first notify of a burst until the single trailing emit. */
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Payload merged from notifications that arrived inside the current window. */
  private notifyPending: ChangeNotification | null = null;
  private dirty = false;
  private replayActive = false;
  private closed = false;
  private lastPersistError: Error | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  /** Wall clock of the last served read RPC — the persist/seal read-idle probe. */
  private lastReadServedAt = 0;
  /** Wall clock of the first deferred persist attempt in the current deferral run (null when none). */
  private persistDeferredSince: number | null = null;
  /** Measured persist-export stretches (newest last, capped). */
  private readonly persistSamples: BlockSample[] = [];

  private constructor(
    client: WorkspaceClient,
    options: WorkerCoreOptions,
    setTimer: typeof setTimeout,
    clearTimer: typeof clearTimeout,
    outboxPersistence: import("@notees/sync").OutboxPersistence,
    outboxSidecar: OpfsPersistedOutbox | undefined,
  ) {
    this.client = client;
    this.outboxPersistence = outboxPersistence;
    this.outboxSidecar = outboxSidecar;
    this.opfs = options.opfs;
    this.fileName = options.fileName;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.notifyDebounceMs = options.notifyDebounceMs ?? DEFAULT_NOTIFY_DEBOUNCE_MS;
    this.onNotify = options.onNotify;
    this.onSharedSpaceEnvelope = options.onSharedSpaceEnvelope;
    this.onPresence = options.onPresence;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.readServer = new ReadServer(client);
    this.readerPort = options.readerPort;
  }

  /** Open (restoring saved bytes when present) and bootstrap the workspace. */
  static async create(options: WorkerCoreOptions): Promise<WorkerCore> {
    const persistent = options.persistent === true;
    const storeBackend =
      options.backend ??
      (options.SQL !== undefined
        ? sqljsBackend(options.SQL)
        : (() => {
            throw new Error("worker-core: either SQL (sql.js) or a StoreBackend is required");
          })());
    // Separate outbox store BEFORE opening the client/engine: outbox intent
    // never lives in the projection Store connection or its snapshot image.
    const outboxSidecar =
      options.outboxPersistence === undefined && options.outboxStorage !== undefined
        ? await createOpfsPersistedOutbox(storeBackend, options.outboxStorage, `${options.fileName}.outbox`)
        : undefined;
    const outboxPersistence =
      options.outboxPersistence ??
      outboxSidecar?.persistence ??
      new SqliteOutboxPersistence(storeBackend.openScratch());
    // Stale-while-revalidate boot: a device WITH a local copy renders it
    // immediately and syncs in the background; a device with NO local copy
    // keeps the open blocking through the cold restore — there is nothing
    // to render yet. The self-persisting (OPFS VFS) backend is treated as
    // "has local state": a genuinely first-ever device renders the empty
    // chrome with the sync hero while the restore runs behind it, instead
    // of the connecting screen — the same end state, one modal less.
    let hadLocal = persistent;
    const store = Store.open(storeBackend);
    const replication = options.readerPort !== undefined
      ? WorkerCore.installReplication(store, options.readerPort)
      : undefined;
    if (!persistent) {
      // Whole-file persistence (sql.js): restore the saved OPFS bytes. A
      // self-persisting backend (OPFS VFS) opens its file directly — no
      // byte-level restore at boot.
      const saved = await options.opfs.loadFile(options.fileName);
      if (saved !== null && saved.byteLength > 0) {
        hadLocal = true;
        await store.restoreAsync(saved);
      }
    }
    // Late-bound: the engine's snapshot-seal gate reads the core's read-idle
    // probe, but the core exists only after the client does.
    let coreRef: WorkerCore | null = null;
    const client = WorkspaceClient.wrap(store, {
      transport: options.transport ?? new NullTransport(),
      ...(options.actorId !== undefined ? { actorId: options.actorId } : {}),
      ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
      ...(options.serverUrl !== undefined ? { serverUrl: options.serverUrl } : {}),
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      outboxPersistence,
      ...(options.workspaceKey !== undefined ? { workspaceKey: options.workspaceKey } : {}),
      ...(options.workspaceKeyring !== undefined ? { workspaceKeyring: options.workspaceKeyring } : {}),
      ...(options.onKeyEpochRotate !== undefined ? { onKeyEpochRotate: options.onKeyEpochRotate } : {}),
      ...(options.onConflict !== undefined ? { onConflict: options.onConflict } : {}),
      ...(options.onSyncError !== undefined ? { onSyncError: options.onSyncError } : {}),
      ...(options.onSyncPhase !== undefined ? { onSyncPhase: options.onSyncPhase } : {}),
      onSyncProgress: (applied, total) => {
        if (coreRef !== null) {
          coreRef.replayActive = total > 0;
        }
        options.onSyncProgress?.(applied, total);
      },
      // The durable per-workspace sync activity journal (Settings → Sync →
      // Activity log) — a sidecar file next to the store image, written by
      // the writer session only (the replica never journals).
      activityLog: createSyncActivityLog(options.opfs, `${options.workspaceId}-sync-activity.json`),
      sync: {
        waitForIdle: () => coreRef?.waitForReadIdle() ?? Promise.resolve(),
        ...(options.retryDelaysMs !== undefined ? { retryDelaysMs: options.retryDelaysMs } : {}),
      },
    });
    const core = new WorkerCore(
      client,
      options,
      // Bind the host timers: these are stored and called later as plain
      // functions, and DOM-defined timers (WorkerGlobalScope.setTimeout)
      // throw "Illegal invocation" when detached from their `this` — Node's
      // timers don't, which is why no in-process test ever caught it.
      setTimeout.bind(globalThis),
      clearTimeout.bind(globalThis),
      outboxPersistence,
      outboxSidecar,
    );
    coreRef = core;
    core.stopReplication = replication?.stop;
    if (replication !== undefined) {
      core.replicationChannelSeq = replication.currentChannelSeq;
      core.replicationPost = replication.post;
    }
    client.subscribe((change) => {
      core.seenRevision = change.revision;
      // A self-persisting backend (OPFS VFS) needs no whole-file export save.
      if (!persistent) core.schedulePersist();
      core.scheduleNotify(change);
    });
    // The boot flavor: local copy present → the background sync resolves
    // this create once the engine exists and the cycle runs detached; the
    // rendered app converges through the normal live-sync surfaces. Cold →
    // the full cycle (snapshot restore / log replay) blocks the open, and
    // the connecting screen carries the progress phases.
    const boot = hadLocal
      ? client.startBackgroundSync(options.workspaceId)
      : client.bootstrapWorkspace(options.workspaceId);
    try {
      await boot;
    } catch {
      // Local-first: an unreachable relay must not block boot from local
      // bytes; the failure surfaces via onSyncError / engine status and the
      // next syncOnce() retries. (The background path never rejects here —
      // it resolves once the engine exists.)
    }
    return core;
  }

  // --- persistence ---------------------------------------------------------------

  /**
   * The replication forwarders (the read-replica worker's feed): wrap the
   * store's applyMany/applyRemoteDeterministic/finalizeRemoteGeneration/reset/restore seams so
   * every envelope newly recorded in applied_envelope (fresh applies, LWW
   * losers, re-create carriers, quarantined and deferred-healed envelopes —
   * never pre-applied duplicates) and every wholesale state change reaches
   * the replica in order over the channel. Every channel message gets a
   * writer-assigned channelSeq that the replica echoes in acks; `multiRead`
   * uses it as a causal barrier across separate worker message ports.
   *
   * Flow control (the bounded-replication contract): the writer compares
   * cumulative forwarded envelope/byte counters and channelSeq acks against
   * the replica's echoed counters — never local applied_envelope.seq values.
   * When the unacked backlog crosses REPLICATION_MAX_UNACKED_ENVELOPES or
   * REPLICATION_MAX_UNACKED_BYTES (or no ack lands for REPLICATION_ACK_STALE_MS
   * while a backlog exists AND the replica reports itself streaming), the
   * writer asks the replica to re-bootstrap (drop + relay snapshot) rather
   * than letting the channel queue grow without bound. One request per
   * recovery: the flag clears when the acks catch up.
   */
  private static installReplication(store: Store, port: MessagePort): {
    stop: () => void;
    currentChannelSeq: () => number;
    post: (body: Record<string, unknown>) => number;
  } {
    let active = true;
    // Shared channel cursors: every channel message carries a monotonic
    // channelSeq and replica acks echo it; envelope/byte backlog compares
    // writer-assigned cumulative forwarded counters that the replica echoes
    // back — never the two databases' local applied_envelope.seq values
    // (each store numbers its own apply order from its own snapshot image).
    let nextChannelSeq = 0;
    let forwardedCount = 0;
    let forwardedBytes = 0;
    let lastAckedChannelSeq = 0;
    let lastAckedCount = 0;
    let lastAckedBytes = 0;
    let lastAckAt = Date.now();
    let rebootRequested = false;
    let replicaStreaming = true;

    const send = (body: Record<string, unknown>): number => {
      nextChannelSeq += 1;
      port.postMessage({ ...body, channelSeq: nextChannelSeq });
      return nextChannelSeq;
    };

    const checkLag = (): void => {
      // While the replica bootstraps or re-bootstraps it buffers channel
      // messages by design — never stack another rebuild on top of one.
      if (!active || rebootRequested || !replicaStreaming) return;
      const unackedEnvelopes = forwardedCount - lastAckedCount;
      const unackedBytes = forwardedBytes - lastAckedBytes;
      const unackedMessages = nextChannelSeq - lastAckedChannelSeq;
      const stale = unackedMessages > 0 && Date.now() - lastAckAt > REPLICATION_ACK_STALE_MS;
      if (
        unackedEnvelopes > REPLICATION_MAX_UNACKED_ENVELOPES ||
        unackedBytes > REPLICATION_MAX_UNACKED_BYTES ||
        stale
      ) {
        rebootRequested = true;
        console.warn(
          `[notees-worker] read replica lagging (${unackedEnvelopes} envelopes / ${unackedBytes} bytes unacked)` +
            " — requesting a re-bootstrap instead of queueing without bound",
        );
        send({ type: "rebootstrap" });
      }
    };
    const ackTimer = setInterval(checkLag, REPLICATION_ACK_CHECK_MS);
    // The timer must not keep a closing worker alive.
    (ackTimer as unknown as { unref?: () => void }).unref?.();

    port.onmessage = (event: MessageEvent) => {
      const message = event.data as {
        type?: string;
        state?: string;
        channelSeq?: number;
        appliedCount?: number;
        appliedBytes?: number;
      };
      if (message?.type === "replicaState") {
        replicaStreaming = message.state === "streaming";
        return;
      }
      if (message?.type !== "applied") return;
      lastAckedChannelSeq = Math.max(lastAckedChannelSeq, message.channelSeq ?? lastAckedChannelSeq);
      lastAckedCount = Math.max(lastAckedCount, message.appliedCount ?? lastAckedCount);
      lastAckedBytes = Math.max(lastAckedBytes, message.appliedBytes ?? lastAckedBytes);
      lastAckAt = Date.now();
      if (rebootRequested && nextChannelSeq - lastAckedChannelSeq === 0) {
        rebootRequested = false;
      }
    };

    const forwardCleanEnvelopes = (envelopes: readonly Envelope[]): void => {
      if (!active || envelopes.length === 0) return;
      const list = envelopes.slice();
      forwardedBytes += JSON.stringify(list).length;
      forwardedCount += list.length;
      send({
        type: "envelopes",
        envelopes: list,
        forwardedCount,
        forwardedBytes,
      });
      checkLag();
    };
    const originalApplyMany = store.applyMany.bind(store);
    store.applyMany = (
      inputs: unknown[],
      opts?: { quarantinePoisonOps?: boolean; prevalidated?: boolean; deferNotFoundOps?: boolean },
    ) => {
      const validated = inputs.map((input) => validateEnvelope(input));
      const alreadyApplied = new Set<string>();
      for (let offset = 0; offset < validated.length; offset += 500) {
        const chunk = validated.slice(offset, offset + 500).map((env) => env.id);
        if (chunk.length === 0) continue;
        const rows = store.database
          .prepare(`SELECT id FROM applied_envelope WHERE id IN (${chunk.map(() => "?").join(",")})`)
          .all(...chunk) as Array<{ id: string }>;
        for (const row of rows) alreadyApplied.add(row.id);
      }
      const summaries = originalApplyMany(validated, { ...opts, prevalidated: true });
      const seen = new Set<string>();
      const fresh: Envelope[] = [];
      for (const env of validated) {
        if (alreadyApplied.has(env.id) || seen.has(env.id)) continue;
        seen.add(env.id);
        fresh.push(env);
      }
      forwardCleanEnvelopes(fresh);
      return summaries;
    };
    // Deterministic remote apply: forward every envelope the writer actually
    // clean-applied in EXACT apply order (direct + event-driven drains), so the
    // replica replays the exact clean sequence and reaches identical semantic
    // tables. Parked rows are not forwarded until they drain; terminal
    // dispositions write zero semantic rows and are never forwarded.
    const originalApplyRemoteDeterministic = store.applyRemoteDeterministic.bind(store);
    store.applyRemoteDeterministic = (inputs, opts) => {
      const outcome = originalApplyRemoteDeterministic(inputs, opts);
      forwardCleanEnvelopes(outcome.applied.map((a) => a.envelope));
      return outcome;
    };
    const originalDrainPendingDependencies = store.drainPendingDependencies.bind(store);
    store.drainPendingDependencies = () => {
      const out = originalDrainPendingDependencies();
      forwardCleanEnvelopes(out.applied.map((a) => a.envelope));
      return out;
    };
    const originalFinalizeRemoteGeneration = store.finalizeRemoteGeneration.bind(store);
    store.finalizeRemoteGeneration = () => {
      const out = originalFinalizeRemoteGeneration();
      forwardCleanEnvelopes(out.applied.map((a) => a.envelope));
      return out;
    };
    const originalReset = store.reset.bind(store);
    store.reset = () => {
      const result = originalReset();
      if (active) send({ type: "reset" });
      return result;
    };
    const originalRestoreAsync = store.restoreAsync.bind(store);
    store.restoreAsync = async (bytes: Uint8Array) => {
      const result = await originalRestoreAsync(bytes);
      if (active) send({ type: "restore", bytes: bytes.slice(), canonical: false });
      return result;
    };
    const originalRestoreCanonicalAsync = store.restoreCanonicalAsync.bind(store);
    store.restoreCanonicalAsync = async (bytes: Uint8Array) => {
      const result = await originalRestoreCanonicalAsync(bytes);
      if (active) send({ type: "restore", bytes: bytes.slice(), canonical: true });
      return result;
    };
    const originalRetryQuarantined = store.retryQuarantinedEnvelopes.bind(store);
    store.retryQuarantinedEnvelopes = (maxAttempts?: number): number => {
      const recovered = originalRetryQuarantined(maxAttempts);
      // Legacy `retryQuarantinedEnvelopes` wrapper retained for direct callers;
      // SyncEngine pull no longer invokes it (deterministic drain/finalize run
      // inside store transactions and are forwarded via their clean applies).
      if (active && recovered > 0) send({ type: "retryQuarantined" });
      return recovered;
    };
    return {
      stop: () => {
        if (!active) return;
        active = false;
        clearInterval(ackTimer);
        store.applyMany = originalApplyMany;
        store.applyRemoteDeterministic = originalApplyRemoteDeterministic;
        store.drainPendingDependencies = originalDrainPendingDependencies;
        store.finalizeRemoteGeneration = originalFinalizeRemoteGeneration;
        store.reset = originalReset;
        store.restoreAsync = originalRestoreAsync;
        store.restoreCanonicalAsync = originalRestoreCanonicalAsync;
        store.retryQuarantinedEnvelopes = originalRetryQuarantined;
        port.onmessage = null;
        port.close();
      },
      currentChannelSeq: () => nextChannelSeq,
      post: send,
    };
  }

  /**
   * The replica's fallback bootstrap: export the current image (read-idle
   * gated — the export is the worker's longest stretch) and post it over
   * the replication channel. Envelopes applied after the export ride the
   * channel behind it (FIFO), so the replica converges with no gap and no
   * double-apply (replays are idempotent). The relay-snapshot bootstrap is
   * the primary path; this export is the offline/fallback one, and it is
   * measured like every other blocking stretch.
   */
  async exportForReader(): Promise<void> {
    if (this.readerPort === undefined) {
      throw new Error("worker-core: no reader port configured");
    }
    await this.waitForReadIdle();
    const exportStart = Date.now();
    const bytes = this.exportBytes();
    this.notePersistBlock("reader-bootstrap", Date.now() - exportStart, bytes.byteLength);
    if (this.replicationPost !== null) {
      this.replicationPost({ type: "bootstrap", bytes });
    } else {
      this.readerPort.postMessage({ type: "bootstrap", bytes });
    }
  }

  /** Debounced, coalescing persist: call after any mutation (local or remote). */
  private schedulePersist(): void {
    this.dirty = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.persistNow();
    }, this.debounceMs);
  }

  /**
   * Queue a save of the current db bytes. Chained behind every previous save
   * so OPFS writes never overlap; bytes are captured when the write starts,
   * so a queued write always persists the newest state.
   *
   * Read-idle discipline: the export is a whole-DB serialization that blocks
   * the worker for seconds on a large workspace, so while read RPCs are
   * being served (an active search/read stream) the save re-arms instead of
   * jumping the queue. Catch-up defers wholesale until it settles — a giant
   * replay must not repeatedly allocate the whole image; local writes and
   * `force` (flush) always persist immediately. Other deferral is bounded —
   * the local op log rides the same DB, so that durability window stays small.
   */
  private persistNow(force = false): void {
    if (!this.dirty) return;
    if (!force && this.replayActive) {
      this.dirty = true;
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.persistNow();
      }, this.debounceMs);
      return;
    }
    if (!force) {
      const now = Date.now();
      const readsActive = now - this.lastReadServedAt < PERSIST_READ_QUIET_MS;
      const deferredTooLong =
        this.persistDeferredSince !== null && now - this.persistDeferredSince >= PERSIST_MAX_DEFERRAL_MS;
      if (readsActive && !deferredTooLong) {
        this.persistDeferredSince ??= now;
        this.timer = this.setTimer(() => {
          this.timer = null;
          this.persistNow();
        }, PERSIST_READ_QUIET_MS);
        return;
      }
    }
    this.persistDeferredSince = null;
    this.dirty = false;
    this.saveChain = this.saveChain.then(async () => {
      const exportStart = Date.now();
      const bytes = this.exportBytes();
      this.notePersistBlock("persist-export", Date.now() - exportStart, bytes.byteLength);
      await this.opfs.saveFile(this.fileName, bytes);
      this.lastPersistError = null;
    });
    this.saveChain = this.saveChain.catch((error: unknown) => {
      // Keep the chain alive; stay dirty so a later flush() retries.
      this.lastPersistError = error instanceof Error ? error : new Error(String(error));
      this.dirty = true;
    });
  }

  /** Record one measured persist-export stretch (the starvation instrumentation). */
  private notePersistBlock(kind: BlockSample["kind"], ms: number, byteLength: number): void {
    const sample: BlockSample = { kind, ms, at: Date.now(), detail: `${byteLength} bytes` };
    this.persistSamples.push(sample);
    if (this.persistSamples.length > PERSIST_SAMPLE_CAP) {
      this.persistSamples.splice(0, this.persistSamples.length - PERSIST_SAMPLE_CAP);
    }
    if (ms >= BLOCK_WARN_MS) {
      console.warn(
        `[notees-worker] ${kind} blocked the worker for ${Math.round(ms)} ms (${byteLength} bytes)`,
      );
    }
  }

  /**
   * The engine's snapshot-seal gate (SyncEngineOptions.waitForIdle): resolve
   * once no read RPC has been served for the quiet window, bounded so a
   * continuous read stream delays the seal by at most IDLE_MAX_WAIT_MS.
   */
  async waitForReadIdle(): Promise<void> {
    const deadline = Date.now() + IDLE_MAX_WAIT_MS;
    while (Date.now() - this.lastReadServedAt < PERSIST_READ_QUIET_MS && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_MS));
    }
  }

  /** The starvation instrumentation surface: engine stretches + host persist exports. */
  blockStats(): { engine: BlockSample[]; persist: BlockSample[] } {
    return { engine: this.client.blockStats(), persist: [...this.persistSamples] };
  }

  /** Force the pending save now and wait until it (and all prior saves) land. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.persistNow(true);
    await this.saveChain;
    if (this.dirty) {
      // The save above failed and re-marked dirty; retry once so flush() is
      // deterministic for "save & close".
      this.persistNow(true);
      await this.saveChain;
    }
    if (this.dirty) {
      throw this.lastPersistError ?? new Error("workspace persistence failed after retry");
    }
    await this.outboxSidecar?.flush();
    this.flushPendingNotify();
  }

  // --- notification coalescing ---------------------------------------------------

  /**
   * Trailing-edge coalescer over the client's notifications. The first
   * notification in a quiet period arms one window; every notification
   * inside the window merges into `notifyPending`; a single emission at
   * window end carries the merged payload, so a burst of N notifies costs
   * exactly one message and the merged payload never loses a structural
   * flag or an affected id. Sound by construction: the worker thread
   * serializes messages, so the main-thread refresh this emission kicks
   * happens-after every op in the burst — the old leading+trailing pair's
   * second cycle (a second full multiRead of the same dirty keys) was pure
   * redundancy. The one-window delay per gesture is the accepted price; the
   * refresh cycle it triggers dwarfs it.
   */
  private scheduleNotify(change: ChangeNotification): void {
    if (this.closed) return;
    const channelSeq = this.replicationChannelSeq();
    const tagged = channelSeq > 0
      ? { ...change, channelSeq: Math.max(change.channelSeq ?? 0, channelSeq) }
      : change;
    this.notifyPending = WorkerCore.mergeChangeNotifications(this.notifyPending, tagged);
    if (this.notifyTimer !== null) return;
    this.notifyTimer = this.setTimer(() => {
      this.notifyTimer = null;
      const pending = this.notifyPending;
      this.notifyPending = null;
      if (pending !== null) this.emitNotify(pending);
    }, this.notifyDebounceMs);
  }

  /** Emit a notification still sitting in its coalescing window (flush/close). */
  private flushPendingNotify(): void {
    const pending = this.takePendingNotify();
    if (pending !== null) this.emitNotify(pending);
  }

  /** Extract the pending coalesced notification, cancelling its window timer. */
  private takePendingNotify(): ChangeNotification | null {
    if (this.notifyTimer !== null) {
      this.clearTimer(this.notifyTimer);
      this.notifyTimer = null;
    }
    const pending = this.notifyPending;
    this.notifyPending = null;
    return pending;
  }

  // --- write-through ack (read-your-writes) ---------------------------------------

  /**
   * The last notify revision the client's synchronous subscribe callback
   * delivered. handleMessage captures it before a write invoke; a change
   * means the call applied envelopes.
   */
  private seenRevision = 0;

  get notifyRevision(): number {
    return this.seenRevision;
  }

  /** Current writer replication channel position (0 when no replica feed is attached). */
  currentChannelSeq(): number {
    return this.replicationChannelSeq();
  }

  /**
   * Build the write-through ack for a just-finished RPC, or null when the
   * method doesn't qualify. Qualifies when the revision advanced during the
   * call AND a coalesced notification is still pending — a null pending
   * means an interleaved call already folded this window's changes into its
   * own ack (the proxy applies acks generically, so attribution between
   * interleaved calls is irrelevant; every change reaches the main thread
   * exactly once). The ack folds the pending notification out of the
   * coalescing window (no double emission) and refreshes every served cache
   * key whose stamp moved — the stamp walk is the multiRead delta protocol
   * run proactively, and the worker thread's serialized messages guarantee
   * no apply interleaves between the write and the walk.
   */
  async takeWriteAck(method: string, baseline: number): Promise<WorkerWriteAck | null> {
    if (ACK_EXCLUDED_METHODS.has(method)) return null;
    if (this.seenRevision === baseline) return null;
    const change = this.takePendingNotify();
    if (change === null) return null;
    const channelSeq = this.replicationChannelSeq();
    const taggedChange = channelSeq > 0
      ? { ...change, channelSeq: Math.max(change.channelSeq ?? 0, channelSeq) }
      : change;
    const refreshed = await this.readServer.refreshMovedKeys();
    return {
      change: taggedChange,
      refreshed,
      ...(channelSeq > 0 ? { channelSeq } : {}),
    };
  }

  private emitNotify(change: ChangeNotification): void {
    if (this.closed) return;
    this.onNotify?.(change);
  }

  /**
   * Union of coalesced payloads: unknown scope (neither field) dominates
   * (a subscriber cannot scope what it cannot see); structural ORs; the
   * affected sets union; revision takes the max (revisions are monotonic).
   * When neither side carried an affected set, the merged structural payload
   * OMITS the key — an empty array would read as "known scope, nothing
   * affected" and rows would skip their conservative force-render. Scope
   * completeness ANDs: one remote/unknown structural input makes the whole
   * merged payload fully invalidating.
   */
  private static mergeChangeNotifications(
    pending: ChangeNotification | null,
    next: ChangeNotification,
  ): ChangeNotification {
    if (pending === null) return next;
    const channelSeq = Math.max(pending.channelSeq ?? 0, next.channelSeq ?? 0);
    const seqField = channelSeq > 0 ? { channelSeq } : {};
    const pendingUnknown = pending.affectedNodeIds === undefined && pending.structural !== true;
    const nextUnknown = next.affectedNodeIds === undefined && next.structural !== true;
    if (pendingUnknown || nextUnknown) {
      return { revision: Math.max(pending.revision, next.revision), ...seqField };
    }
    const structural = pending.structural === true || next.structural === true;
    if (pending.affectedNodeIds === undefined && next.affectedNodeIds === undefined) {
      return { revision: Math.max(pending.revision, next.revision), structural, ...seqField };
    }
    const affected = new Set(pending.affectedNodeIds ?? []);
    for (const id of next.affectedNodeIds ?? []) affected.add(id);
    return {
      revision: Math.max(pending.revision, next.revision),
      affectedNodeIds: [...affected],
      structural,
      scopeComplete: pending.scopeComplete === true && next.scopeComplete === true,
      ...seqField,
    };
  }

  // --- remote apply ----------------------------------------------------------------

  /** Apply a batch of sealed v4 wire envelopes (realtime frames / external injection). */
  applyBatch(envelopes: unknown[]): void {
    const validated = envelopes.map((input) => wireEnvelopeSchema.parse(input));
    this.client.applyRemoteBatch(validated);
    this.schedulePersist();
  }

  /** Await quiescence of buffered realtime frames (decryption + apply). */
  whenRealtimeIdle(): Promise<void> {
    return this.client.whenRealtimeIdle();
  }

  // --- reads (local store only) -------------------------------------------------------
  // Thin public delegations — the test surface (worker-core.test.ts et al.
  // drive reads directly on the core). The RPC dispatch itself lives in
  // read-dispatch.ts, shared with the read-replica worker.

  getNode(id: string): ClientNode | undefined {
    return this.client.getNode(id);
  }

  getNodeRaw(id: string): ClientNode | undefined {
    return this.client.getNodeRaw(id);
  }

  getDisplayName(id: string): string | null {
    return this.client.getDisplayName(id);
  }

  getPage(id: string): ClientNode | undefined {
    return this.client.getPage(id);
  }

  listPages(): ClientNode[] {
    return this.client.listPages();
  }

  listPageSummaries(): PageSummary[] {
    return this.client.listPageSummaries();
  }

  roots(): ClientNode[] {
    return this.client.roots();
  }

  listTrashed(): TrashedEntry[] {
    return this.client.listTrashed();
  }

  listArchived(): ArchivedEntry[] {
    return this.client.listArchived();
  }

  listArchivedClasses(): ClientNode[] {
    return this.client.listArchivedClasses();
  }

  listClasses(): ClientNode[] {
    return this.client.listClasses();
  }

  classIcons(): ReadonlyMap<string, string | null> {
    return this.client.classIcons();
  }

  effectiveClassIcons(): ReadonlyMap<string, string | null> {
    return this.client.effectiveClassIcons();
  }

  getBlockTree(pageId: string, depth?: number): BlockTreeNode[] {
    return this.client.getBlockTree(pageId, depth);
  }

  search(query: string, limit?: number | null): ClientNode[] {
    return this.client.search(query, limit ?? undefined);
  }

  getBacklinks(id: string): ClientEdge[] {
    return this.client.getBacklinks(id);
  }

  getLinkedReferences(id: string): ReferenceEntry[] {
    return this.client.getLinkedReferences(id);
  }

  getReferences(id: string): ClientNode[] {
    return this.client.getReferences(id);
  }

  getReferenceCount(id: string): number {
    return this.client.getReferenceCount(id);
  }

  getUnlinkedReferences(id: string): ReferenceEntry[] {
    return this.client.getUnlinkedReferences(id);
  }

  getUnlinkedReferenceCount(id: string): number {
    return this.client.getUnlinkedReferenceCount(id);
  }

  getChildPages(id: string): ClientNode[] {
    return this.client.getChildPages(id);
  }

  getChildren(id: string): ClientNode[] {
    return this.client.getChildren(id);
  }

  getBacklinkCount(id: string): number {
    return this.client.getBacklinkCount(id);
  }

  getChildPageCount(id: string): number {
    return this.client.getChildPageCount(id);
  }

  getEffectiveProperties(id: string): EffectiveProperty[] {
    return this.client.getEffectiveProperties(id);
  }

  getPropertyRowShells(id: string): PropertyRowShell[] {
    return this.client.getPropertyRowShells(id);
  }

  getAssetInfo(id: string): AssetInfo | undefined {
    return this.client.getAssetInfo(id);
  }

  /** Highlight-classed annotations whose highlight_asset links this asset node. */
  getAnnotationsForAsset(assetId: string): ClientNode[] {
    return this.client.getAnnotationsForAsset(assetId);
  }

  listPropertySchemas(): ClientPropertySchema[] {
    return this.client.listPropertySchemas();
  }

  /** External-id mapping read (importer/sync plugins): ref -> node id, null when unmapped. */
  resolveExternalRef(ref: string): string | null {
    return this.client.resolveExternalRef(ref);
  }

  /** Every live external ref mapped to the node, sorted. */
  externalRefsOf(nodeId: string): string[] {
    return this.client.externalRefsOf(nodeId);
  }

  /** Every live external ref under a namespace prefix, sorted (the importer's ledger scan). */
  externalRefsByPrefix(prefix: string): Array<{ ref: string; nodeId: string }> {
    return this.client.externalRefsByPrefix(prefix);
  }

  // --- writes (optimistic local apply + outbox push) -------------------------------------

  createObject(partial: CreateObjectInput): Promise<string> {
    return this.client.createObject(partial);
  }

  updateObject(id: string, fields: UpdateObjectInput): Promise<void> {
    return this.client.updateObject(id, fields);
  }

  deleteObject(id: string, opts?: DeleteObjectOptions): Promise<void> {
    return this.client.deleteObject(id, opts);
  }

  emptyTrash(): Promise<void> {
    return this.client.emptyTrash();
  }

  moveObject(id: string, parentId: string | null, afterId?: string, beforeId?: string): Promise<void> {
    return this.client.moveObject(id, parentId, afterId, beforeId);
  }

  /** Record an uploaded asset on a node (asset.attach op; optimistic local apply). */
  attachAsset(objectId: string, asset: AssetUploadResult): Promise<void> {
    return this.client.attachAsset(objectId, asset);
  }

  // --- sync & lifecycle ---------------------------------------------------------------------

  /** One push+pull cycle against the relay. */
  syncOnce(): Promise<void> {
    return this.client.sync();
  }

  /** Full local rebuild from the relay (park → wipe → from-0 replay → requeue). */
  rebuildFromServer(): Promise<void> {
    return this.client.rebuildFromServer();
  }

  requeueQuarantined(): Promise<void> {
    return this.client.requeueQuarantined();
  }

  async push(): Promise<void> {
    await this.client.push();
  }

  async pull(): Promise<void> {
    await this.client.pull();
  }

  /** Wire the WS acceleration path (no-op when the transport has no subscribe). */
  startRealtime(): void {
    this.client.startRealtime();
  }

  stopRealtime(): void {
    this.client.stopRealtime();
  }

  /** Engine + outbox + realtime state for the footer status indicator. */
  status(): SyncStatusSnapshot {
    return this.client.status();
  }

  /** Current db.export() bytes (OPFS image / backup). */
  exportBytes(): Uint8Array {
    return this.client.store.snapshot();
  }

  stats(): WorkerCoreStats {
    const db = this.client.store.database;
    const count = (sql: string): number =>
      (db.prepare(sql).get() as { n: number } | undefined)?.n ?? 0;
    return {
      nodes: count("SELECT COUNT(*) AS n FROM node"),
      activeNodes: count("SELECT COUNT(*) AS n FROM node WHERE is_active = 1"),
      edges: count("SELECT COUNT(*) AS n FROM edge"),
      appliedEnvelopes: count("SELECT COUNT(*) AS n FROM applied_envelope"),
      cursorSeq:
        (
          db
            .prepare("SELECT cursor_seq AS n FROM sync_state WHERE workspace_id = ?")
            .get(this.client.getWorkspaceId()) as { n: number } | undefined
        )?.n ?? 0,
      dirty: this.dirty,
      lastPersistError: this.lastPersistError?.message ?? null,
    };
  }

  /** Dispatch one protocol method; used by handleMessage (entry + tests). */
  async invoke(method: string, args: unknown[]): Promise<unknown> {
    // The read-idle probe (persist deferral + the engine's snapshot-seal
    // gate): stamp every served read so a whole-DB export never jumps ahead
    // of an active read stream.
    if (isReadMethod(method) || method === "multiRead") this.lastReadServedAt = Date.now();
    // Reads delegate to the shared dispatch (read-dispatch.ts) — the same
    // code the read-replica worker serves, so the two stores can never
    // drift on read semantics.
    if (method === "multiRead") return this.readServer.multiRead(args[0] as string[]);
    if (isReadMethod(method)) return dispatchRead(this.client, method, args);
    const result = await this.dispatchWrite(method, args);
    // A local write must stay durable even while a long replay defers exports.
    if (this.replayActive && !REPLAY_PERSIST_SKIP_METHODS.has(method)) this.persistNow(true);
    return result;
  }

  private async dispatchWrite(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "applyBatch":
        return this.applyBatch(args[0] as unknown[]);
      case "exportForReader":
        return this.exportForReader();
      case "setExternalRef":
        return this.client.setExternalRef(args[0] as string, args[1] as string);
      case "removeExternalRef":
        return this.client.removeExternalRef(args[0] as string);
      case "setClassProperty":
        return this.client.setClassProperty(
          args[0] as string,
          args[1] as string,
          args[2] as SetClassPropertyInput,
        );
      case "unsetClassProperty":
        return this.client.unsetClassProperty(args[0] as string, args[1] as string);
      case "createPropertySchema":
        return this.client.createPropertySchema(args[0] as CreatePropertySchemaInput);
      case "updatePropertySchema":
        return this.client.updatePropertySchema(
          args[0] as string,
          args[1] as UpdatePropertySchemaInput,
        );
      case "deletePropertySchema":
        return this.client.deletePropertySchema(args[0] as string);
      case "setProperty":
        return this.client.setProperty(
          args[0] as string,
          args[1] as string,
          args[2] as unknown,
          args[3] as number | undefined,
          args[4] as Record<string, unknown> | undefined,
          args[5] as string | undefined,
        );
      case "unsetProperty":
        return this.client.unsetProperty(
          args[0] as string,
          args[1] as string,
          args[2] as number | undefined,
        );
      case "assignProperty":
        return this.client.assignProperty(args[0] as string, args[1] as string);
      case "unassignProperty":
        return this.client.unassignProperty(args[0] as string, args[1] as string);
      case "emptyProperty":
        return this.client.emptyProperty(args[0] as string, args[1] as string);
      case "recordCardReview":
        return this.client.recordCardReview(args[0] as OpPayload<"card.review">);
      case "reviewCard":
        return this.client.reviewCard(
          args[0] as { cardId: string; stateAfter: CardSrsState; algorithm: SrsAlgorithm },
        );
      case "applyWorkflowSteps":
        return this.client.applyWorkflowSteps(args[0] as WorkflowOpStep[]);
      case "ensureDateChain":
        return this.client.ensureDateChain(args[0] as string);
      case "rebuildFromServer":
        return this.rebuildFromServer();
      case "requeueQuarantined":
        return this.requeueQuarantined();
      case "setDatetimeProperty":
        return this.client.setDatetimeProperty(
          args[0] as string,
          args[1] as string,
          args[2] as DatetimeValueInput,
          args[3] as number | undefined,
          args[4] as Record<string, unknown> | undefined,
        );
      case "createObject":
        return this.createObject(args[0] as CreateObjectInput);
      case "applyOps":
        return this.client.applyOps(
          args[0] as ClientWriteOp[],
          (args[1] as { verb?: string } | undefined) ?? {},
        );
      case "moveBoardCard":
        return this.client.moveBoardCard(args[0] as MoveBoardCardInput);
      case "updateObject":
        return this.updateObject(args[0] as string, args[1] as UpdateObjectInput);
      case "mergeObjectText":
        await this.client.mergeObjectText(args[0] as string, args[1] as ContentAst);
        this.schedulePersist();
        return null;
      case "sendPresence":
        return this.client.sendPresence(args[0] as Omit<import("@notees/protocol").PresenceClientFrame, "type">);
      case "subscribePresence":
        this.client.subscribePresence((presence) => this.onPresence?.(presence));
        return null;
      case "setArchived":
        return this.client.setArchived(args[0] as string, args[1] as boolean);
      case "beginClassedCreate":
        return this.client.beginClassedCreate(
          args[0] as {
            classId: string;
            title: string;
            unarchive: boolean;
            properties?: Array<{ propertySchemaId: string; value: unknown; idx?: number }>;
          },
        );
      case "deleteObject":
        return this.deleteObject(args[0] as string, args[1] as DeleteObjectOptions | undefined);
      case "emptyTrash":
        return this.emptyTrash();
      case "restoreObject":
        return this.client.restoreObject(args[0] as string);
      case "moveObject":
        return this.moveObject(
          args[0] as string,
          args[1] as string | null,
          args[2] as string | undefined,
          args[3] as string | undefined,
        );
      case "attachAsset":
        return this.attachAsset(args[0] as string, args[1] as AssetUploadResult);
      case "assignClass":
        return this.client.assignClass(args[0] as string, args[1] as string);
      case "assignTag":
        return this.client.assignTag(args[0] as string, args[1] as string);
      case "unassignTag":
        return this.client.unassignTag(args[0] as string, args[1] as string);
      case "unassignClass":
        return this.client.unassignClass(args[0] as string, args[1] as string);
      case "reorderClasses":
        return this.client.reorderClasses(args[0] as string, args[1] as string[]);
      case "createClass":
        return this.client.createClass(
          args[0] as string,
          args[1] as
            | {
                icon?: string;
                color?: string;
                id?: string;
                parentlessRole?: "page" | "block";
                displayTemplate?: string;
              }
            | undefined,
        );
      case "setClassExtends":
        return this.client.setClassExtends(args[0] as string, args[1] as string[]);
      case "updateClassParentlessRole":
        return this.client.updateClassParentlessRole(
          args[0] as string,
          args[1] as "page" | "block" | null,
        );
      case "updateClassDisplayTemplate":
        return this.client.updateClassDisplayTemplate(
          args[0] as string,
          args[1] as string | null,
        );
      case "setFeatureEnabled":
        return this.client.setFeatureEnabled(
          args[0] as Parameters<WorkspaceClient["setFeatureEnabled"]>[0],
          args[1] as boolean,
        );
      case "addCollectionMember":
        return this.client.addCollectionMember(
          args[0] as string,
          args[1] as string,
        );
      case "setFeatureSettings":
        return this.client.setFeatureSettings(
          args[0] as Parameters<WorkspaceClient["setFeatureSettings"]>[0],
          args[1] as Record<string, unknown>,
        );
      case "bootstrapWorkspace":
        return this.client.bootstrapWorkspace(args[0] as string);
      case "updateWorkspaceKeyring":
        return this.client.updateWorkspaceKeyring(
          args[0] as Parameters<WorkspaceClient["updateWorkspaceKeyring"]>[0],
        );
      case "markWorkspaceKeyRotated":
        return this.client.markWorkspaceKeyRotated(
          args[0] as number,
          args[1] as Parameters<WorkspaceClient["markWorkspaceKeyRotated"]>[1],
        );
      case "setWorkspaceCapability":
        return this.client.setWorkspaceCapability(
          args[0] as string,
          args[1] as string,
          args[2] as Parameters<WorkspaceClient["setWorkspaceCapability"]>[2],
        );
      case "planMergeSummary":
        return this.client.planMergeSummary(args[0] as string, args[1] as string);
      case "planMergePreview":
        return this.client.planMergePreview(args[0] as string, args[1] as string);
      case "mergeNodes":
        return this.client.mergeNodes(
          args[0] as string,
          args[1] as string,
          args[2] as { expectFingerprint?: string } | undefined,
        );
      case "isKeyedWorkspace":
        return this.client.isKeyedWorkspace();
      case "listPendingMigrations":
        return this.client.listPendingMigrations();
      case "planMigration":
        return this.client.planMigration(args[0] as string);
      case "runMigration":
        return this.client.runMigration(args[0] as string);
      case "sharedSpaceLatestSeq":
        return this.client.sharedSpaceLatestSeq();
      case "sharedSpaceCatchUp":
        return this.client.sharedSpaceCatchUp(args[0] as Parameters<WorkspaceClient["sharedSpaceCatchUp"]>[0]);
      case "submitSharedSpaceEnvelope":
        try {
          return await this.client.submitSharedSpaceEnvelope(args[0] as Envelope);
        } catch (error) {
          this.schedulePersist();
          await this.flush();
          throw error;
        }
      case "setSharedSpaceEnvelopeListener":
        this.client.setSharedSpaceEnvelopeListener(
          args[0] === true && this.onSharedSpaceEnvelope !== undefined
            ? (envelope) => this.onSharedSpaceEnvelope!(envelope)
            : null,
        );
        return null;
      case "listNodeIdsFresh":
        return this.client.listNodeIdsFresh();
      case "loadSharedSpaceMirrorState":
        return this.client.loadSharedSpaceMirrorState(args[0] as string);
      case "saveSharedSpaceMirrorState":
        await this.client.saveSharedSpaceMirrorState(
          args[0] as string,
          args[1] as Parameters<WorkspaceClient["saveSharedSpaceMirrorState"]>[1],
        );
        this.schedulePersist();
        await this.flush();
        return null;
      case "loadSharedSpaceCreation":
        return this.client.loadSharedSpaceCreation(args[0] as string);
      case "saveSharedSpaceCreation":
        await this.client.saveSharedSpaceCreation(
          args[0] as string,
          args[1] as Parameters<WorkspaceClient["saveSharedSpaceCreation"]>[1],
        );
        this.schedulePersist();
        await this.flush();
        return null;
      case "deleteSharedSpaceCreation":
        await this.client.deleteSharedSpaceCreation(args[0] as string);
        this.schedulePersist();
        await this.flush();
        return null;
      case "sharedSpaceAuthoredProjection":
        return this.client.sharedSpaceAuthoredProjection(args[0] as string);
      case "syncOnce":
        return this.syncOnce();
      case "push":
        return this.push();
      case "pull":
        return this.pull();
      case "startRealtime":
        return this.startRealtime();
      case "stopRealtime":
        return this.stopRealtime();
      case "status":
        return this.status();
      case "conflictHistory":
        return this.client.conflictHistory();
      case "syncQueue":
        return this.client.syncQueue();
      case "clearCompletedSyncQueue":
        return this.client.clearCompletedSyncQueue();
      case "syncActivity":
        return this.client.syncActivity();
      case "clearSyncActivity":
        return this.client.clearSyncActivity();
      case "blockStats":
        return this.blockStats();
      case "getPrefs":
        return this.client.getPrefs();
      case "patchPrefs":
        return this.client.patchPrefs(args[0] as PrefsPatch);
      case "listSectionViews":
        return this.client.listSectionViews(args[0] as string, args[1] as string);
      case "createSectionView":
        return this.client.createSectionView(
          args[0] as Parameters<WorkspaceClient["createSectionView"]>[0],
        );
      case "renameSectionView":
        return this.client.renameSectionView(
          args[0] as string,
          args[1] as string,
          args[2] as string,
          args[3] as string,
        );
      case "updateSectionViewAst":
        return this.client.updateSectionViewAst(
          args[0] as string,
          args[1] as string,
          args[2] as string,
          args[3] as unknown,
        );
      case "reorderSectionViews":
        return this.client.reorderSectionViews(
          args[0] as string,
          args[1] as string,
          args[2] as string[],
        );
      case "deleteSectionView":
        return this.client.deleteSectionView(
          args[0] as string,
          args[1] as string,
          args[2] as string,
        );
      case "exportBytes":
        return this.exportBytes();
      case "stats":
        return this.stats();
      case "graphTopology":
        return this.client.graphTopology(
          (args[0] as import("@notees/store").GraphOptions | null | undefined) ?? undefined,
        );
      case "undoState":
        return this.client.undoState();
      case "undoHistory":
        return this.client.undoHistory();
      case "undo":
        return this.client.undo();
      case "redo":
        return this.client.redo();
      case "flush":
        return this.flush();
      case "detachReader":
        this.stopReplication?.();
        this.stopReplication = undefined;
        return null;
      case "close":
        return this.close();
      default:
        throw new Error(`worker-core: unknown method "${method}"`);
    }
  }

  /** Flush pending bytes and close the store. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopReplication?.();
    this.stopReplication = undefined;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    await this.flush();
    this.client.close();
    if (this.outboxSidecar !== undefined) {
      await this.outboxSidecar.close();
    } else {
      this.outboxPersistence.close?.();
    }
  }
}
