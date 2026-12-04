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

import type { ContentAst, OpPayload, WorkspaceFeature } from "@notees/protocol";
import type { CardSrsState, SrsAlgorithm, WorkflowOpStep } from "@notees/domain";
import type { CompileOptions } from "@notees/query";

import { Store, validateEnvelope, type StoreBackend } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";
import type { CatchUpResponse, SendBatchResult, SnapshotMeta, SyncConflict, Transport } from "@notees/sync";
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
import { READ_UNCHANGED } from "../core/workspace-client/read-revisions.js";

import type { OpfsStore } from "./opfs.js";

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
  /** Raw 32-byte workspace key (E2EE); absent → plaintext passthrough. */
  workspaceKey?: Uint8Array;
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
}

export interface WorkerResponseMessage {
  id: number;
  result?: unknown;
  error?: string;
  ack?: WorkerWriteAck;
}

/** Everything handleMessage needs beyond the core; init wiring (sql.js init, OPFS, transport) lives in the caller. */
export interface WorkerContext {
  core: WorkerCore | null;
  init: (init: WorkerInitMessage) => Promise<void>;
}

/**
 * Dispatch one `{id, method, args}` message to `{id, result}` / `{id, error}`.
 * Shared verbatim by the worker entry and the protocol tests so both exercise
 * the same shapes; "init" is special — it builds the core via ctx.init.
 */
export async function handleMessage(
  ctx: WorkerContext,
  message: WorkerRequestMessage,
): Promise<WorkerResponseMessage> {
  try {
    if (message.method === "init") {
      await ctx.init(message.args[0] as WorkerInitMessage);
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
    return { id: message.id, error: error instanceof Error ? error.message : String(error) };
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
  "bootstrapWorkspace",
  "applyBatch",
]);

/**
 * Read-only methods served through the main thread's read cache (the exact
 * `cachedRead` surface of WorkerClient). `multiRead` refuses anything else —
 * a batch refresh must never become a write path. Exported for the
 * read-delta coverage test: every entry must map to an explicit stamp
 * family in ReadRevisions.stampFor (not the global catch-all).
 */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "getNode",
  "getNodeRaw",
  "getDisplayName",
  "effectiveClassColor",
  "effectiveClassIcon",
  "effectiveClassParentlessBlock",
  "getClassDisplayTemplate",
  "resolveEffectiveDisplayTemplate",
  "effectiveNodeIcon",
  "effectiveNodeColor",
  "getPage",
  "listPages",
  "listPageSummaries",
  "roots",
  "listTrashed",
  "listArchived",
  "listArchivedClasses",
  "listClasses",
  "classIcons",
  "effectiveClassIcons",
  "getClassParents",
  "getClassChildren",
  "getDirectClassChildren",
  "getClassMembers",
  "getClassMemberCount",
  "getClassBindings",
  "getRegistryBindings",
  "getEffectiveProperties",
  "getPropertyRowShells",
  "getPropertyReferences",
  "getCoverReferences",
  "getAssetInfo",
  "getAnnotationsForAsset",
  "listPropertySchemas",
  "getBlockTree",
  "search",
  "getSearchSnippet",
  "resolveNodeByName",
  "getChildren",
  "getBacklinks",
  "recentLinkTargets",
  "resolveAlias",
  "aliasNodesOf",
  "getLinkedReferences",
  "getReferences",
  "getReferenceCount",
  "getUnlinkedReferences",
  "getUnlinkedReferenceCount",
  "getForwardPaths",
  "getChildPages",
  "getBacklinkCount",
  "getChildPageCount",
  "isFeatureEnabled",
  "listFeatureRows",
  "getFeatureInstanceCount",
  "resolveExternalRef",
  "externalRefsOf",
  "externalRefsByPrefix",
]);

/** Default when no transport is configured: sync attempts fail without blocking local boot. */
class NullTransport implements Transport {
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
  /** Raw 32-byte workspace key (E2EE); absent → plaintext passthrough. */
  workspaceKey?: Uint8Array;
  /** Persist debounce after mutations; defaults to 500 ms. */
  debounceMs?: number;
  /** Notification coalescing window; defaults to 50 ms. */
  notifyDebounceMs?: number;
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
   * Engine catch-up progress ({applied, total} per page) — NOT consumed by
   * the core; forwarded to the wrapped WorkspaceClient (the store-worker
   * entry postMessages it to the main thread as {type:"syncProgress"}).
   */
  onSyncProgress?: (applied: number, total: number) => void;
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
  private readonly notifyDebounceMs: number;

  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Coalescing window timer; non-null from the first notify of a burst until the single trailing emit. */
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Payload merged from notifications that arrived inside the current window. */
  private notifyPending: ChangeNotification | null = null;
  private dirty = false;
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
  ) {
    this.client = client;
    this.opfs = options.opfs;
    this.fileName = options.fileName;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.notifyDebounceMs = options.notifyDebounceMs ?? DEFAULT_NOTIFY_DEBOUNCE_MS;
    this.onNotify = options.onNotify;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
  }

  /** Open (restoring saved bytes when present) and bootstrap the workspace. */
  static async create(options: WorkerCoreOptions): Promise<WorkerCore> {
    const persistent = options.persistent === true;
    const store = Store.open(
      options.backend ??
        (options.SQL !== undefined
          ? sqljsBackend(options.SQL)
          : (() => {
              throw new Error("worker-core: either SQL (sql.js) or a StoreBackend is required");
            })()),
    );
    if (!persistent) {
      // Whole-file persistence (sql.js): restore the saved OPFS bytes. A
      // self-persisting backend (OPFS VFS) opens its file directly — no
      // byte-level restore at boot.
      const saved = await options.opfs.loadFile(options.fileName);
      if (saved !== null && saved.byteLength > 0) {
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
      ...(options.workspaceKey !== undefined ? { workspaceKey: options.workspaceKey } : {}),
      ...(options.onConflict !== undefined ? { onConflict: options.onConflict } : {}),
      ...(options.onSyncError !== undefined ? { onSyncError: options.onSyncError } : {}),
      ...(options.onSyncPhase !== undefined ? { onSyncPhase: options.onSyncPhase } : {}),
      ...(options.onSyncProgress !== undefined ? { onSyncProgress: options.onSyncProgress } : {}),
      sync: { waitForIdle: () => coreRef?.waitForReadIdle() ?? Promise.resolve() },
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
    );
    coreRef = core;
    client.subscribe((change) => {
      core.seenRevision = change.revision;
      // A self-persisting backend (OPFS VFS) needs no whole-file export save.
      if (!persistent) core.schedulePersist();
      core.scheduleNotify(change);
    });
    try {
      await client.bootstrapWorkspace(options.workspaceId);
    } catch {
      // Local-first: an unreachable relay must not block boot from local
      // bytes; the failure surfaces via onSyncError / engine status and the
      // next syncOnce() retries.
    }
    return core;
  }

  // --- persistence ---------------------------------------------------------------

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
   * jumping the queue. Deferral is bounded — the local op log rides the same
   * DB, so the durability window stays small. `force` (flush) never defers.
   */
  private persistNow(force = false): void {
    if (!this.dirty) return;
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
      this.notePersistBlock(Date.now() - exportStart, bytes.byteLength);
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
  private notePersistBlock(ms: number, byteLength: number): void {
    const sample: BlockSample = { kind: "persist-export", ms, at: Date.now(), detail: `${byteLength} bytes` };
    this.persistSamples.push(sample);
    if (this.persistSamples.length > PERSIST_SAMPLE_CAP) {
      this.persistSamples.splice(0, this.persistSamples.length - PERSIST_SAMPLE_CAP);
    }
    if (ms >= BLOCK_WARN_MS) {
      console.warn(
        `[notees-worker] persist export blocked the worker for ${Math.round(ms)} ms (${byteLength} bytes)`,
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
    this.notifyPending = WorkerCore.mergeChangeNotifications(this.notifyPending, change);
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
    const refreshed: Array<[string, unknown]> = [];
    for (const [key, served] of this.servedStamps) {
      const [readMethod, args] = JSON.parse(key) as [string, unknown[]];
      const stamp = this.client.readStamp(readMethod, args);
      if (stamp === served) continue;
      const value = await this.invoke(readMethod, args);
      this.noteServed(key, stamp);
      refreshed.push([key, value]);
    }
    return { change, refreshed };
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
   * affected" and rows would skip their conservative force-render.
   */
  private static mergeChangeNotifications(
    pending: ChangeNotification | null,
    next: ChangeNotification,
  ): ChangeNotification {
    if (pending === null) return next;
    const pendingUnknown = pending.affectedNodeIds === undefined && pending.structural !== true;
    const nextUnknown = next.affectedNodeIds === undefined && next.structural !== true;
    if (pendingUnknown || nextUnknown) return { revision: Math.max(pending.revision, next.revision) };
    const structural = pending.structural === true || next.structural === true;
    if (pending.affectedNodeIds === undefined && next.affectedNodeIds === undefined) {
      return { revision: Math.max(pending.revision, next.revision), structural };
    }
    const affected = new Set(pending.affectedNodeIds ?? []);
    for (const id of next.affectedNodeIds ?? []) affected.add(id);
    return {
      revision: Math.max(pending.revision, next.revision),
      affectedNodeIds: [...affected],
      structural,
    };
  }

  // --- remote apply ----------------------------------------------------------------

  /** Apply a batch of remote envelopes (realtime frames / external injection). */
  applyBatch(envelopes: unknown[]): void {
    const validated = envelopes.map((input) => validateEnvelope(input));
    this.client.applyRemoteBatch(validated);
    this.schedulePersist();
  }

  // --- reads (local store only) -------------------------------------------------------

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

  /**
   * Batched read for the main thread's cache refresh: N cache keys
   * (`JSON.stringify([method, args])`) resolved in ONE round-trip instead of
   * N awaited RPCs. Only READ_METHODS are accepted — a refresh batch must
   * never become a write path.
   *
   * Delta protocol (read-revisions.ts): each key carries a validity stamp
   * from the store's revision counters; a key whose stamp is unchanged since
   * the worker last served it gets the READ_UNCHANGED sentinel instead of
   * the value — at fleet scale the untouched bulk (11k property-row reads
   * and friends) dwarfs the changed few, and skipping their re-serialize +
   * structured clone is what makes a structural refresh milliseconds
   * instead of seconds. Stamps are conservative by construction: an
   * over-broad stamp re-serves, an under-broad one is a stale-data bug the
   * coverage test guards.
   */
  private async multiRead(keys: string[]): Promise<unknown[]> {
    return Promise.all(
      keys.map(async (key) => {
        const [method, args] = JSON.parse(key) as [string, unknown[]];
        if (!READ_METHODS.has(method)) {
          throw new Error(`multiRead: "${method}" is not a read method`);
        }
        const stamp = this.client.readStamp(method, args);
        if (this.servedStamps.get(key) === stamp) return READ_UNCHANGED;
        const value = await this.invoke(method, args);
        // The worker thread runs one multiRead to completion without
        // interleaving applies (message handlers are macrotasks), so the
        // stamp captured before the read still describes the value.
        this.noteServed(key, stamp);
        return value;
      }),
    );
  }

  /** Last-served stamp per cache key; bounded — over the cap everything re-serves once. */
  private servedStamps = new Map<string, string>();

  private noteServed(key: string, stamp: string): void {
    if (this.servedStamps.size >= 100_000) this.servedStamps.clear();
    this.servedStamps.set(key, stamp);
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
    if (READ_METHODS.has(method) || method === "multiRead") this.lastReadServedAt = Date.now();
    switch (method) {
      case "multiRead":
        return this.multiRead(args[0] as string[]);
      case "applyBatch":
        return this.applyBatch(args[0] as unknown[]);
      case "getNode":
        return this.getNode(args[0] as string);
      case "getNodeRaw":
        return this.getNodeRaw(args[0] as string);
      case "getDisplayName":
        return this.getDisplayName(args[0] as string);
      case "effectiveClassColor":
        return this.client.effectiveClassColor(args[0] as string);
      case "effectiveClassIcon":
        return this.client.effectiveClassIcon(args[0] as string);
      case "effectiveClassParentlessBlock":
        return this.client.effectiveClassParentlessBlock(args[0] as string);
      case "getClassDisplayTemplate":
        return this.client.getClassDisplayTemplate(args[0] as string);
      case "resolveEffectiveDisplayTemplate":
        return this.client.resolveEffectiveDisplayTemplate(args[0] as string);
      case "effectiveNodeIcon":
        return this.client.effectiveNodeIcon(
          args[0] as {
            icon: string | null;
            classIds: string[];
            isClass: boolean;
            isEmbedded: boolean;
            parentId: string | null;
          },
        );
      case "effectiveNodeColor":
        return this.client.effectiveNodeColor(args[0] as { color: string | null; classIds: string[] });
      case "getPage":
        return this.getPage(args[0] as string);
      case "listPages":
        return this.listPages();
      case "listPageSummaries":
        return this.listPageSummaries();
      case "roots":
        return this.roots();
      case "listTrashed":
        return this.listTrashed();
      case "listArchived":
        return this.listArchived();
      case "listArchivedClasses":
        return this.listArchivedClasses();
      case "listClasses":
        return this.listClasses();
      case "classIcons":
        return this.classIcons();
      case "effectiveClassIcons":
        return this.effectiveClassIcons();
      case "getClassParents":
        return this.client.getClassParents(args[0] as string);
      case "getClassChildren":
        return this.client.getClassChildren(args[0] as string);
      case "getDirectClassChildren":
        return this.client.getDirectClassChildren(args[0] as string);
      case "getClassMembers":
        return this.client.getClassMembers(args[0] as string);
      case "getClassMemberCount":
        return this.client.getClassMemberCount(args[0] as string);
      case "getClassBindings":
        return this.client.getClassBindings(args[0] as string);
      case "getRegistryBindings":
        return this.client.getRegistryBindings(args[0] as string);
      case "getBlockTree":
        return this.getBlockTree(args[0] as string, args[1] as number | undefined);
      case "search":
        return this.search(args[0] as string, args[1] as number | null | undefined);
      case "searchPage":
        return this.client.searchPage(
          args[0] as string,
          args[1] as { limit?: number; cursor?: string | null } | null | undefined,
        );
      case "getSearchSnippet":
        return this.client.getSearchSnippet(
          args[0] as string,
          args[1] as string,
          args[2] as { maxTokens?: number; ellipsis?: string } | null | undefined,
        );
      case "resolveNodeByName":
        return this.client.resolveNodeByName(args[0] as string);
      case "fetchOperationsFor":
        return this.client.fetchOperationsFor(
          args[0] as string,
          args[1] as string,
        );
      case "fetchNodeHistory":
        return this.client.fetchNodeHistory(args[0] as string);
      case "getBacklinks":
        return this.getBacklinks(args[0] as string);
      case "recentLinkTargets":
        return this.client.recentLinkTargets(args[0] as number);
      case "resolveAlias":
        return this.client.resolveAlias(args[0] as string);
      case "aliasNodesOf":
        return this.client.aliasNodesOf(args[0] as string);
      case "getLinkedReferences":
        return this.getLinkedReferences(args[0] as string);
      case "getReferences":
        return this.getReferences(args[0] as string);
      case "getReferenceCount":
        return this.getReferenceCount(args[0] as string);
      case "getUnlinkedReferences":
        return this.getUnlinkedReferences(args[0] as string);
      case "getUnlinkedReferenceCount":
        return this.getUnlinkedReferenceCount(args[0] as string);
      case "getForwardPaths":
        return this.client.getForwardPaths(
          args[0] as string,
          args[1] as number | undefined,
        );
      case "getChildPages":
        return this.getChildPages(args[0] as string);
      case "getChildren":
        return this.getChildren(args[0] as string);
      case "runQueryAst":
        return this.client.runQueryAst(args[0], args[1] as CompileOptions | undefined);
      case "runAggregateAst":
        return this.client.runAggregateAst(args[0], args[1] as CompileOptions | undefined);
      case "getBacklinkCount":
        return this.getBacklinkCount(args[0] as string);
      case "getChildPageCount":
        return this.getChildPageCount(args[0] as string);
      case "isFeatureEnabled":
        return this.client.isFeatureEnabled(args[0] as WorkspaceFeature);
      case "listFeatureRows":
        return this.client.listFeatureRows();
      case "getFeatureInstanceCount":
        return this.client.getFeatureInstanceCount(args[0] as WorkspaceFeature);
      case "getEffectiveProperties":
        return this.getEffectiveProperties(args[0] as string);
      case "getPropertyRowShells":
        return this.getPropertyRowShells(args[0] as string);
      case "getPropertyReferences":
        return this.client.getPropertyReferences(args[0] as string);
      case "getCoverReferences":
        return this.client.getCoverReferences(args[0] as string);
      case "getAssetInfo":
        return this.getAssetInfo(args[0] as string);
      case "getAnnotationsForAsset":
        return this.getAnnotationsForAsset(args[0] as string);
      case "listPropertySchemas":
        return this.listPropertySchemas();
      case "resolveExternalRef":
        return this.resolveExternalRef(args[0] as string);
      case "externalRefsOf":
        return this.externalRefsOf(args[0] as string);
      case "externalRefsByPrefix":
        return this.externalRefsByPrefix(args[0] as string);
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
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    await this.flush();
    this.client.close();
  }
}
