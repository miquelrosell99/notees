/**
 * WorkerClient — main-thread proxy for the store Web Worker with the same
 * public surface as WorkspaceClient, so App can swap the in-process client
 * for the worker-backed one without UI changes.
 *
 * The worker owns the only store. Reads are synchronous here, so they are
 * served from a small local cache keyed by method+args; the worker posts a
 * {type: "changed"} notification after every local apply and sync completion
 * (coalesced worker-side), and the proxy then re-fetches the
 * impacted cache keys — in ONE multiRead round-trip per drain, and only the
 * keys the change payload actually invalidates — and notifies its own
 * subscribers. A first read of an unseen key returns the empty default and
 * kicks a refresh, so the UI converges on the next notification.
 *
 * Local writes staple a write-through ack (WorkerWriteAck — the change
 * payload folded out of the coalescing window plus writer-refreshed values
 * and the replication channelSeq barrier) onto the write RPC response. The
 * proxy folds those values into the cache and drains every remaining dirtied
 * key (replica-served keys via minChannelSeq so the replica has applied the
 * feed first, falling back to the writer on replica error) BEFORE resolving
 * the write's promise and notifying subscribers. A per-key generation guard
 * discards any older in-flight multiRead result whose keys were re-dirtied or
 * ack-refreshed meanwhile; failed refreshes re-dirty and retry with backoff.
 */

import { importWorkspaceKey, type ContentAst, type Envelope, type OpPayload, type WorkspaceFeature } from "@notees/protocol";
import { deserializeWorkspaceKeyring, keyringCryptoProvider } from "@notees/sync";
import type { CardSrsState, SrsAlgorithm, WorkflowOpStep } from "@notees/domain";
import type { GraphOptions, GraphTopology, MergePlanSummary, PathRow } from "@notees/store";
import type { CompileOptions } from "@notees/query";
import { keyCryptoProvider, type BlockSample, type EnvelopeCrypto } from "@notees/sync";
import type {
  ArchivedEntry,
  AssetInfo,
  AssetUploadResult,
  BlockTreeNode,
  ClassBinding,
  ClientEdge,
  ClientNode,
  ClientPropertySchema,
  ChangeNotification,
  ClientWriteOp,
  ConflictHistoryEntry,
  SyncActivityEntry,
  SyncQueueItem,
  CreateAnnotationInput,
  CreateObjectInput,
  CreatePropertySchemaInput,
  DeleteObjectOptions,
  MoveBoardCardInput,
  MoveBoardCardResult,
  DatetimeValueInput,
  EffectiveProperty,
  OperationFeedEntry,
  PageSummary,
  PropertyRowShell,
  QueryAggregateResult,
  QueryRunResult,
  ReferenceEntry,
  SearchPageResult,
  SearchSnippetData,
  SetClassPropertyInput,
  SyncStatusSnapshot,
  TrashedEntry,
  UpdateObjectInput,
  UpdatePropertySchemaInput,
} from "./workspace-client/index.js";
import {
  createAnnotation,
  type PrefsPatch,
  type SectionView,
  type UserPrefs,
  type UserPrefsSource,
} from "./workspace-client/index.js";
import { fetchAndOpenAsset, fetchAssetDataUrl, sealAndUploadAsset } from "./workspace-client/asset-transport.js";
import { pullServerPrefs, pushServerPrefs } from "./workspace-client/prefs-rest.js";
import { primeGrantAccess } from "./grant-access.js";
import type { StorageHealth } from "../worker/storage-probe.js";
import {
  readDevicePrefList,
  readDevicePrefScalar,
  writeDevicePrefList,
  writeDevicePrefScalar,
} from "./workspace-client/prefs.js";
import type { UndoHistoryEntry, UndoUiState } from "./undo-journal.js";
import type { MigrationPlanReport } from "./migrations/registry.js";
import { isReadUnchanged } from "./workspace-client/read-revisions.js";
import type {
  WorkerInitMessage,
  WorkerRequestMessage,
  WorkerResponseMessage,
  WorkerWriteAck,
} from "../worker/worker-core.js";

/**
 * Invalidation class for a cached read key, consulted whenever the change
 * carries a known non-empty affected set AND (`structural !== true` OR
 * `scopeComplete === true`). Scope-unknown and incomplete structural
 * changes dirty every key without reaching this table:
 *
 *
 *  - "change": read embeds titles/link marks from anywhere with no
 *    scope parameter (search) — any content edit may alter it.
 *  - "structure": read resolves definitions/membership (class chains, pure
 *    node-snapshot functions like effectiveNodeIcon) — only
 *    listing-affecting ops invalidate it. Title-bearing page listings use
 *    "change" instead: title-is-content makes any content edit a potential
 *    visible rename even though membership and order stay put.
 *  - "scope": read is parameterized by a node/class id — invalidated when
 *    the id is in the (ancestor-expanded) affected set. args[0] is the id.
 *    The reference family qualifies: a content op's ChangeSummary carries
 *    every mention/link edge target (the store unions previous + desired
 *    targets into affectedNodeIds), so an edge touching P lands P in the
 *    set, and an edit inside P's subtree lands P via ancestor expansion.
 *    Accepted staleness: a freshly TYPED mention-shaped literal of P's name
 *    elsewhere (no edge yet) appears in P's unlinked list only on the next
 *    change touching P or a listing-affecting op.
 *  - absent (default): invalidate on any change — the conservative fallback.
 */
/**
 * Refresh-drain backpressure: when a fetch's await re-dirtied keys (a sync
 * burst re-dirtying the read cache as fast as it lands), the next drain
 * iteration waits until this much time has passed since the previous fetch
 * started — the refresh stream paces itself instead of competing with the
 * applies for the worker. Drains that don't refill never wait.
 */
const REFRESH_REFILL_MIN_INTERVAL_MS = 100;

/** Backoff before re-fetching a batch whose read failed (re-dirtied keys never spin hot). */
const REFRESH_RETRY_DELAY_MS = 300;

/**
 * The methods routed to the read-replica worker once it reports ready: the
 * interactive, stale-tolerant read surface (the read cache's refresh batch
 * and the full-page search's raw reads). Everything else — writes, sync,
 * status, and the UNCACHED fresh reads the write-time guards rely on —
 * stays on the writer, whose store is the authority.
 */
const READER_ROUTED_METHODS: ReadonlySet<string> = new Set([
  "multiRead",
  "searchPage",
  "getSearchSnippet",
]);

const READ_INVALIDATION: Record<string, "change" | "structure" | "scope"> = {
  // Node-scoped reads (args[0] = the node/class id).
  getNode: "scope",
  getNodeRaw: "scope",
  // NOT scope: the derivation resolves MENTION TARGETS' names, and
  // a rename of T touches only T's scope — every node whose title mentions T
  // would keep the stale name. Content-global invalidation, like search.
  getDisplayName: "change",
  getPage: "scope",
  getChildren: "scope",
  getChildPages: "scope",
  getBacklinkCount: "scope",
  getChildPageCount: "scope",
  getEffectiveProperties: "scope",
  getPropertyRowShells: "scope",
  getAssetInfo: "scope",
  getAnnotationsForAsset: "scope",
  getClassParents: "scope",
  getClassChildren: "scope",
  getDirectClassChildren: "scope",
  getClassMembers: "scope",
  getClassMemberCount: "scope",
  getClassBindings: "scope",
  getBlockTree: "scope",
  // Node-scoped reference reads: the edge-target inclusion invariant (above)
  // covers both directions — an edge landing on P, or an edit inside P's
  // subtree. Row freshness rides the scope-classed getNode per-row re-read
  // (ReferenceList).
  getBacklinks: "scope",
  // The recency ranking can reorder on ANY edge write (a new link anywhere
  // may displace row N) — content-global, like search.
  recentLinkTargets: "change",
  getLinkedReferences: "scope",
  getReferences: "scope",
  getReferenceCount: "scope",
  getUnlinkedReferences: "scope",
  getUnlinkedReferenceCount: "scope",
  // The forward-path walk: a hop can be authored ANYWHERE (a typed link
  // whose candidateSpans newly include the node, an embed_ref on a far-away
  // page) and neither produces an edge row targeting the node, so the
  // edge-target inclusion invariant does not cover the discovery side —
  // the conservative content-global class (the resolveAlias precedent).
  getForwardPaths: "change",
  // Node-alias reads: a chain link ANYWHERE (args[0]'s chain is not an
  // ancestor relation of the affected set) may change the answer — the
  // conservative content-global class is the honest one.
  resolveAlias: "change",
  aliasNodesOf: "change",
  // Content-global reads: titles and typed link marks flow in from anywhere.
  search: "change",
  getSearchSnippet: "change",
  resolveNodeByName: "change",
  getPropertyReferences: "change",
  getCoverReferences: "change",
  // Page listings carry titles (full nodes or pre-flattened summaries), so
  // title-is-content puts them in the content family even when membership and
  // order are unchanged.
  listPages: "change",
  listPageSummaries: "change",
  roots: "change",
  // External-id mappings (importer/sync plugins): externalRefsOf is keyed
  // by the node id — the applier's ChangeSummary carries the mapped node
  // ids on set (previous + new carrier on a move) and delete, so the
  // scope class covers both directions. resolveExternalRef is keyed by an
  // opaque ref string that never appears in an affected set: any change
  // may alter what the ref resolves to, so the honest class is the
  // content-global one (the resolveAlias precedent).
  externalRefsOf: "scope",
  resolveExternalRef: "change",
  // The prefix scan keys on an opaque namespace string that never appears in
  // an affected set either — the same content-global class.
  externalRefsByPrefix: "change",
  // Structural-global reads: definitions/membership/pure-of-args functions.
  listClasses: "structure",
  classIcons: "structure",
  effectiveClassIcons: "structure",
  listPropertySchemas: "structure",
  listFeatureRows: "structure",
  getFeatureInstanceCount: "structure",
  isFeatureEnabled: "structure",
  effectiveNodeIcon: "structure",
  effectiveNodeColor: "structure",
  effectiveClassColor: "structure",
  effectiveClassIcon: "structure",
  effectiveClassParentlessBlock: "structure",
  // The class registry column: class.update is listing-affecting (structural),
  // so the structure class converges it — same trust as the parentlessBlock
  // resolver it mirrors.
  getClassDisplayTemplate: "structure",
  // The extends-aware projection of the same column (the title seam's
  // template axis): same structural trust as the own-column read.
  resolveEffectiveDisplayTemplate: "structure",
};

export interface WorkerClientOptions {
  /** Credential: operator API key or account session token (server accepts both). */
  serverUrl: string;
  apiKey: string;
  workspaceId: string;
  sqlWasmUrl: string;
  /**
   * The sqlite-wasm asset URL — when set (and the OPFS VFS initializes) the
   * worker persists through the VFS instead of whole-file sql.js exports.
   */
  sqliteWasmUrl?: string;
  /** Offline-first mode: no server, edits stay on the device. */
  offline?: boolean;
  /** Raw 32-byte workspace key (required — E2EE is the only mode). */
  workspaceKey: Uint8Array;
  /** Multi-epoch keyring (defaults to epoch 0 over `workspaceKey`). */
  workspaceKeyring?: import("@notees/sync").SerializedWorkspaceKeyring;
  /** Fired worker-side when an applied `workspace.key.rotate` advances the active epoch. */
  onKeyEpochRotate?: (newEpoch: number, reason: string) => void;
  /** This device's persistent identity (the envelope deviceId stamp); defaults to "web". */
  deviceId?: string;
  /**
   * Spawn the read-replica worker (reader-worker.ts): the interactive read
   * surface (multiRead / searchPage / getSearchSnippet) routes to a second
   * worker running its own in-memory replica of the store, so reads never
   * queue behind the writer's sync applies, persist exports, or snapshot
   * seals. An oversized cold tail defers to the writer and detaches its feed.
   * Absent → single-worker mode (reads stay on the writer — the pre-replica
   * behavior, and every test that injects only `spawn`).
   */
  spawnReader?: () => Worker;
  /**
   * Engine sync-phase messages from the worker ("Fetching latest
   * snapshot…", "Catching up… N operations", "Synced") — the connecting
   * screen renders them as progress. Not an RPC response.
   */
  onSyncPhase?: (phase: string, message: string) => void;
  /**
   * Engine catch-up progress from the worker ({applied, total} per page) —
   * the connecting screen renders it as a progress bar + percentage. Not an
   * RPC response.
   */
  onSyncProgress?: (applied: number, total: number) => void;
  /** Test seam: supply a fake worker instead of spawning the real one. */
  spawn?: () => Worker;
}

function restoreWorkerError(response: WorkerResponseMessage): Error {
  const error = new Error(response.error);
  if (response.errorCode !== undefined) {
    (error as Error & { code?: string }).code = response.errorCode;
  }
  if (response.errorBenign !== undefined) {
    (error as Error & { benign?: boolean }).benign = response.errorBenign;
  }
  return error;
}

export class WorkerClient {
  private readonly worker: Worker;
  private readonly workspaceId: string;
  /** Server REST access for the main-thread asset upload/download calls. */
  private readonly serverUrl: string;
  private readonly apiKey: string;
  private readonly offline: boolean;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Set<(change: ChangeNotification) => void>();
  private readonly cache = new Map<string, unknown>();
  /**
   * Read-cache convergence, dirty-set style: every seeded key (and every
   * cached key on a worker "changed") lands here and a batched macrotask
   * drain fetches them all. The previous in-flight/queue design could strand
   * a key seeded while a refresh was finishing (in-flight but queue already
   * drained) — every boot-time seed landed exactly there and the synced
   * workspace rendered as an empty sidebar with zero errors.
   */
  private readonly refreshDirty = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimerDelayMs = 0;
  private refreshPromise: Promise<void> | null = null;
  /** Per-key generation: a fetch only writes back into keys dirtied at the same generation it read. */
  private readonly keyGeneration = new Map<string, number>();
  private generationCounter = 0;
  /** Latest writer replication channelSeq reported by a write ack or changed push. */
  private requiredChannelSeq = 0;
  private closed = false;

  // --- the read-replica connection (absent in single-worker mode) ------------
  private reader: Worker | null = null;
  private readerReady = false;
  private readerNextId = 1;
  private readonly readerPending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  private constructor(
    worker: Worker,
    workspaceId: string,
    serverUrl: string,
    apiKey: string,
    offline: boolean,
    onSyncPhase?: (phase: string, message: string) => void,
    onSyncProgress?: (applied: number, total: number) => void,
    workspaceKey?: Uint8Array,
    options?: { workspaceKeyring?: import("@notees/sync").SerializedWorkspaceKeyring },
  ) {
    if (workspaceKey === undefined) {
      throw new Error("WorkerClient requires workspaceKey — E2EE is the only mode");
    }
    this.worker = worker;
    this.workspaceId = workspaceId;
    this.serverUrl = serverUrl;
    this.apiKey = apiKey;
    this.offline = offline;
    this.workspaceKey = workspaceKey;
    this.workspaceKeyring = options?.workspaceKeyring;
    this.onSyncPhase = onSyncPhase;
    this.onSyncProgress = onSyncProgress;
    worker.onmessage = this.handleMessage;
    // Durability on exit: the worker's debounced persist can sit behind the
    // read-idle deferral when the tab closes — flush on hide/pagehide so the
    // deferral never widens the crash window on a clean exit. Fire-and-forget
    // (pagehide cannot await); the worker runs the flush to completion.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.flushOnHidden);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.flushOnPagehide);
    }
  }

  private readonly flushOnHidden = (): void => {
    if (document.visibilityState === "hidden") void this.call("flush", []).catch(() => {});
  };

  private readonly flushOnPagehide = (): void => {
    void this.call("flush", []).catch(() => {});
  };

  private readonly onSyncPhase: ((phase: string, message: string) => void) | undefined;
  private onKeyEpochRotate: ((newEpoch: number, reason: string) => void) | undefined;
  /** Latest boot-time OPFS durability probe (the {type: "storageHealth"} push). */
  private lastStorageHealth: StorageHealth | null = null;
  private readonly onSyncProgress: ((applied: number, total: number) => void) | undefined;
  /** The E2EE workspace key, forwarded to the read replica's init (sealed-snapshot restores). */
  private workspaceKey: Uint8Array;
  private workspaceKeyring: import("@notees/sync").SerializedWorkspaceKeyring | undefined;
  private cryptoProvider: Promise<EnvelopeCrypto> | null = null;

  private envelopeCrypto(): Promise<EnvelopeCrypto> {
    this.cryptoProvider ??=
      this.workspaceKeyring !== undefined
        ? deserializeWorkspaceKeyring(this.workspaceKeyring).then(keyringCryptoProvider)
        : importWorkspaceKey(this.workspaceKey).then(keyCryptoProvider);
    return this.cryptoProvider;
  }

  /** Spawn the worker, post init, and wait until the store is booted. */
  static async create(options: WorkerClientOptions): Promise<WorkerClient> {
    const worker =
      options.spawn?.() ??
      new Worker(new URL("../worker/store-worker.ts", import.meta.url), { type: "module" });
    const client = new WorkerClient(
      worker,
      options.workspaceId,
      options.serverUrl,
      options.apiKey,
      options.offline === true,
      options.onSyncPhase,
      options.onSyncProgress,
      options.workspaceKey,
      options.workspaceKeyring !== undefined ? { workspaceKeyring: options.workspaceKeyring } : undefined,
    );
    // The replication channel exists before the writer's init so its end
    // rides the init message (transferred) — the writer installs the
    // envelope forwarders at store-open time.
    const channel = options.spawnReader !== undefined ? new MessageChannel() : null;
    const init: WorkerInitMessage = {
      sqlWasmUrl: options.sqlWasmUrl,
      ...(options.sqliteWasmUrl !== undefined ? { sqliteWasmUrl: options.sqliteWasmUrl } : {}),
      workspaceId: options.workspaceId,
      serverUrl: options.serverUrl,
      apiKey: options.apiKey,
      offline: options.offline === true,
      workspaceKey: options.workspaceKey,
      ...(options.workspaceKeyring !== undefined ? { workspaceKeyring: options.workspaceKeyring } : {}),
      ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
    };
    client.onKeyEpochRotate = options.onKeyEpochRotate;
    await client.call("init", [init], channel !== null ? [channel.port1] : []);
    if (channel !== null && options.spawnReader !== undefined) {
      client.attachReader(options.spawnReader(), channel.port2, options.sqlWasmUrl);
    }
    return client;
  }

  /**
   * Wire the read-replica worker: init it with its end of the replication
   * channel plus the relay coordinates (the replica bootstraps from the
   * relay's snapshot directly — the writer is never asked to serialize its
   * store; the writer's export is the offline/fallback path, brokered here).
   * The reader flips `readerReady` when its bootstrap lands — until then
   * every read rides the writer, so the replica's boot is seamless.
   */
  private attachReader(reader: Worker, port: MessagePort, sqlWasmUrl: string): void {
    this.reader = reader;
    reader.onmessage = this.handleReaderMessage;
    reader.onerror = () => this.handleReaderFailure("the reader worker errored");
    void this.callReader("init", [
      {
        sqlWasmUrl,
        serverUrl: this.serverUrl,
        apiKey: this.apiKey,
        workspaceId: this.workspaceId,
        offline: this.offline,
        workspaceKey: this.workspaceKey,
        ...(this.workspaceKeyring !== undefined ? { workspaceKeyring: this.workspaceKeyring } : {}),
      },
    ], [port]).catch((error: unknown) => {
      this.handleReaderFailure(
        `reader init failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private handleReaderMessage = (event: MessageEvent): void => {
    const message = event.data as
      | WorkerResponseMessage
      | { type: "readerReady" }
      | { type: "readerNotReady" }
      | { type: "readerFailed"; reason: string }
      | { type: "readerDeferred"; reason: string }
      | { type: "needWriterBootstrap" };
    if ("type" in message && message.type === "readerReady") {
      this.readerReady = true;
      // Re-check every cached key against the converged replica: keys served
      // by the writer while the replica was rebuilding (or still holding a
      // pre-rebuild cached value) converge before we notify subscribers.
      const keys = [...this.cache.keys()];
      this.bumpKeyGenerations(keys);
      for (const key of keys) this.refreshDirty.add(key);
      this.scheduleRefresh();
      return;
    }
    if ("type" in message && message.type === "readerNotReady") {
      // Replica is re-bootstrapping: route reads to the authoritative writer
      // until its next readerReady instead of reading a resetting store.
      this.readerReady = false;
      return;
    }
    if ("type" in message && message.type === "readerFailed") {
      this.handleReaderFailure(message.reason);
      return;
    }
    if ("type" in message && message.type === "readerDeferred") {
      this.handleReaderFailure(message.reason, true);
      return;
    }
    if ("type" in message && message.type === "needWriterBootstrap") {
      // The replica's relay bootstrap fell through (offline, no snapshot,
      // relay failure): broker the writer's export. The bytes ride the
      // replication channel straight to the reader — never this thread. A
      // failed export tells the reader its bootstrap cannot complete.
      void this.call("exportForReader", []).catch((error: unknown) => {
        void this.callReader("writerBootstrapFailed", [
          error instanceof Error ? error.message : String(error),
        ]).catch(() => {});
      });
      return;
    }
    const response = message as WorkerResponseMessage;
    const entry = this.readerPending.get(response.id);
    if (entry === undefined) return;
    this.readerPending.delete(response.id);
    if (response.error !== undefined) entry.reject(restoreWorkerError(response));
    else entry.resolve(response.result);
  };

  /**
   * The replica failed (worker error, bootstrap failure): reads fall back
   * to the writer for the rest of the session — loud, never silent, and
   * never a stale replica left serving.
   */
  private handleReaderFailure(reason: string, expected = false): void {
    const message = `WorkerClient: read replica unavailable (${reason}); reads stay on the writer`;
    if (expected) console.warn(message);
    else console.error(message);
    // The writer must stop forwarding into a channel whose reader is gone.
    void this.call("detachReader", []).catch(() => {});
    this.readerReady = false;
    this.reader?.terminate();
    this.reader = null;
    for (const entry of this.readerPending.values()) {
      entry.reject(new Error("WorkerClient: read replica unavailable"));
    }
    this.readerPending.clear();
    if (!this.closed) {
      const keys = [...this.cache.keys()];
      this.bumpKeyGenerations(keys);
      for (const key of keys) this.refreshDirty.add(key);
      this.scheduleRefresh();
    }
  }

  private callReader(method: string, args: unknown[], transfer: Transferable[] = []): Promise<unknown> {
    const reader = this.reader;
    if (reader === null) return Promise.reject(new Error("WorkerClient: no read replica"));
    const id = this.readerNextId++;
    return new Promise((resolve, reject) => {
      this.readerPending.set(id, { resolve, reject });
      const message: WorkerRequestMessage = { id, method, args };
      reader.postMessage(message, transfer);
    });
  }

  getWorkspaceId(): string {
    return this.workspaceId;
  }

  /**
   * The worker's boot-time OPFS durability probe, or null before it lands
   * (or on a client whose store never probes — the in-process fallback,
   * which has its own banner). Read by the sync details modal.
   */
  storageHealth(): StorageHealth | null {
    return this.lastStorageHealth;
  }

  // --- RPC plumbing ------------------------------------------------------------

  private handleMessage = async (event: MessageEvent): Promise<void> => {
    const message = event.data as
      | WorkerResponseMessage
      | (ChangeNotification & { type: "changed" })
      | { type: "syncPhase"; phase: string; message: string }
      | { type: "syncProgress"; applied: number; total: number }
      | { type: "keyEpochRotate"; newEpoch: number; reason: string }
      | { type: "sharedSpaceEnvelope"; envelope: Envelope }
      | { type: "presence"; presence: import("@notees/protocol").RemotePresence }
      | ({ type: "storageHealth" } & StorageHealth);
    if ("type" in message && message.type === "presence") {
      for (const listener of this.presenceListeners) listener(message.presence);
      return;
    }
    if ("type" in message && message.type === "sharedSpaceEnvelope") {
      this.sharedSpaceEnvelopeListener?.(message.envelope);
      return;
    }
    if ("type" in message && message.type === "keyEpochRotate") {
      this.onKeyEpochRotate?.(message.newEpoch, message.reason);
      return;
    }
    if ("type" in message && message.type === "changed") {
      this.handleChanged(message);
      return;
    }
    if ("type" in message && message.type === "storageHealth") {
      // Boot-time durability probe push — NOT an RPC response either.
      this.lastStorageHealth = {
        backend: message.backend,
        durable: message.durable,
        ...(message.detail !== undefined ? { detail: message.detail } : {}),
      };
      return;
    }
    if ("type" in message && message.type === "syncPhase") {
      // Progress push — NOT an RPC response; never touches the pending map.
      this.onSyncPhase?.(message.phase, message.message);
      return;
    }
    if ("type" in message && message.type === "syncProgress") {
      // Catch-up progress push — NOT an RPC response either.
      this.onSyncProgress?.(message.applied, message.total);
      return;
    }
    const response = message as WorkerResponseMessage;
    const entry = this.pending.get(response.id);
    if (entry === undefined) return;
    this.pending.delete(response.id);
    // Write-through ack: fold the refreshed values + the change into the
    // cache and notify BEFORE the write's promise resolves — an awaited
    // write then reads fresh (read-your-writes), and a fire-and-forget
    // write's echo renders in this same task instead of waiting for the
    // coalesced changed → macrotask → multiRead convoy.
    if (response.ack !== undefined) await this.applyWriteAck(response.ack);
    if (response.error !== undefined) entry.reject(restoreWorkerError(response));
    else entry.resolve(response.result);
  };

  /**
   * Apply a write-through ack (worker-core.ts): fold the change's dirty set,
   * satisfy every writer-refreshed key directly into the cache, and drain
   * any remaining dirtied keys BEFORE the write's RPC resolves. Each cache
   * write bumps its key generation, so an older in-flight multiRead response
   * that resolves afterwards is discarded instead of clobbering the fresh
   * value. Read-your-writes therefore holds for every cached key (writer-
   * and replica-served alike) and subscribers run with cache already fresh.
   */
  private async applyWriteAck(ack: WorkerWriteAck): Promise<void> {
    this.lastChange = ack.change;
    if (typeof ack.channelSeq === "number") {
      this.requiredChannelSeq = Math.max(this.requiredChannelSeq, ack.channelSeq);
    }
    if (typeof ack.change.channelSeq === "number") {
      this.requiredChannelSeq = Math.max(this.requiredChannelSeq, ack.change.channelSeq);
    }
    this.dirtyKeysForChange(ack.change);
    for (const [key, value] of ack.refreshed) {
      if (!this.cache.has(key)) continue;
      this.cache.set(key, value);
      this.keyGeneration.set(key, ++this.generationCounter);
      this.refreshDirty.delete(key);
    }
    let drainedByLoop = false;
    while (!this.closed && this.refreshDirty.size > 0) {
      if (this.refreshTimer !== null) {
        if (this.refreshTimerDelayMs > 0) break; // failed-batch backoff owns the retry
        clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
      }
      drainedByLoop = true;
      await this.startRefresh();
    }
    if (!drainedByLoop && !this.closed) this.notify();
  }

  /**
   * Incremental cache invalidation: a scope-unknown change — or a structural
   * change without a complete old+new ancestor scope — dirties every cached
   * key. Complete structural changes dirty listing/definition globals plus
   * only their affected node scopes; content-only changes use the same node
   * scopes plus content-global reads.
   */
  private handleChanged(change: ChangeNotification & { type: "changed" }): void {
    // The payload rides to subscribers (notify runs after the refresh
    // drain): scoped subscribers (e.g. PageView's page-containment pre-filter)
    // decide per notification whether the change concerns them.
    this.lastChange = change;
    if (typeof change.channelSeq === "number") {
      this.requiredChannelSeq = Math.max(this.requiredChannelSeq, change.channelSeq);
    }
    this.dirtyKeysForChange(change);
    this.scheduleRefresh();
  }

  private dirtyKeysForChange(change: ChangeNotification): void {
    const structural = change.structural === true;
    const affected = change.affectedNodeIds;
    const full = affected === undefined || (structural && change.scopeComplete !== true);
    const affectedSet = full ? null : new Set(affected);
    // A scoped payload with an empty affected set means "nothing is stale"
    // (status flips, no-op sync cycles): subscribers still run, but no cache
    // key dirties.
    if (affectedSet !== null && affectedSet.size === 0) return;
    const dirtied: string[] = [];
    for (const key of this.cache.keys()) {
      if (full || this.isKeyInvalidated(key, affectedSet!, structural)) {
        this.refreshDirty.add(key);
        dirtied.push(key);
      }
    }
    this.bumpKeyGenerations(dirtied);
  }

  private isKeyInvalidated(key: string, affectedSet: Set<string>, structural: boolean): boolean {
    // Fast path: metadata captured at seed time (see keyMeta). The parse
    // fallback only covers keys seeded before this map existed (defensive —
    // every seed goes through cachedRead) and unparseable keys, which stay
    // conservatively invalidated.
    const meta = this.keyMeta.get(key);
    if (meta !== undefined) {
      if (meta.kind === "change") return true;
      if (meta.kind === "structure") return structural;
      return meta.scopeId !== null && affectedSet.has(meta.scopeId);
    }
    let method: string;
    let args: unknown[];
    try {
      [method, args] = JSON.parse(key) as [string, unknown[]];
    } catch {
      return true; // unparseable key: conservatively invalidate
    }
    const kind = READ_INVALIDATION[method] ?? "change";
    if (kind === "change") return true;
    if (kind === "structure") return structural;
    const scopeId = args[0];
    return typeof scopeId === "string" && affectedSet.has(scopeId);
  }

  private call(method: string, args: unknown[], transfer: Transferable[] = []): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("WorkerClient: closed"));
    // The interactive read surface routes to the read replica once it is
    // converged; everything else (and every read before the replica is
    // ready) rides the writer.
    if (this.readerReady && READER_ROUTED_METHODS.has(method)) {
      return this.callReader(method, args).catch((error: unknown) => {
        // multiRead refresh batches handle their own writer fallback with
        // per-key generation bookkeeping; one-shot reads fall back here.
        if (method === "multiRead" || this.closed) throw error;
        return this.callWriter(method, args);
      });
    }
    return this.callWriter(method, args, transfer);
  }

  private callWriter(method: string, args: unknown[], transfer: Transferable[] = []): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("WorkerClient: closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const message: WorkerRequestMessage = { id, method, args };
      this.worker.postMessage(message, transfer);
    });
  }

  // --- read cache -------------------------------------------------------------------

  /**
   * Per-key invalidation metadata, computed ONCE at seed time from the known
   * method + args (instead of re-`JSON.parse`ing every cache key on every
   * change notification): at thousand-row pages the cache holds thousands of
   * keys, and a keystroke's `changed` handler walked and parsed ALL of them
   * to answer an O(1) scope question — a growing main-thread tax per edit.
   */
  private readonly keyMeta = new Map<
    string,
    { kind: "change" | "structure" | "scope"; scopeId: string | null }
  >();

  private noteKeyMeta(key: string, method: string, args: unknown[]): void {
    const kind = READ_INVALIDATION[method] ?? "change";
    const scopeId = kind === "scope" && typeof args[0] === "string" ? args[0] : null;
    this.keyMeta.set(key, { kind, scopeId });
  }

  private bumpKeyGenerations(keys: Iterable<string>): void {
    for (const key of keys) this.keyGeneration.set(key, ++this.generationCounter);
  }

  private cachedRead<T>(method: string, args: unknown[], empty: T): T {
    const key = JSON.stringify([method, args]);
    if (this.cache.has(key)) return this.cache.get(key) as T;
    this.cache.set(key, empty);
    this.noteKeyMeta(key, method, args);
    this.keyGeneration.set(key, ++this.generationCounter);
    this.refreshDirty.add(key);
    this.scheduleRefresh();
    return empty;
  }

  /** Batched on a macrotask so a render burst seeds once and drains once; a faster request upgrades a pending retry. */
  private scheduleRefresh(delayMs = 0): void {
    if (this.closed) return;
    if (this.refreshTimer !== null) {
      if (delayMs >= this.refreshTimerDelayMs) return;
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.refreshTimerDelayMs = delayMs;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.startRefresh();
    }, delayMs);
  }

  private startRefresh(): Promise<void> {
    if (this.refreshPromise !== null) return this.refreshPromise;
    const run = this.runRefreshLoop();
    this.refreshPromise = run;
    return run;
  }

  private async runRefreshLoop(): Promise<void> {
    let lastBatchFailed = false;
    try {
      await this.drainRefreshBody((failed) => {
        lastBatchFailed = failed;
      });
    } finally {
      // Clear refreshPromise BEFORE any awaiting write ack resumes, and
      // re-arm for keys dirtied in the last microtask window.
      this.refreshPromise = null;
      if (!this.closed && this.refreshDirty.size > 0 && this.refreshTimer === null) {
        this.scheduleRefresh(lastBatchFailed ? REFRESH_RETRY_DELAY_MS : 0);
      }
    }
  }

  private async drainRefreshBody(onBatchResult: (failed: boolean) => void): Promise<void> {
    let lastFetchStart = 0;
    while (this.refreshDirty.size > 0) {
      // Backpressure: when the dirty set refilled during the previous
      // fetch (a sync burst re-dirtying keys as fast as they land), pace
      // the iterations so the refresh stream stops competing with the
      // applies for the worker. A drain that does NOT refill never waits.
      if (lastFetchStart !== 0) {
        const elapsed = Date.now() - lastFetchStart;
        if (elapsed < REFRESH_REFILL_MIN_INTERVAL_MS) {
          await new Promise((resolve) => setTimeout(resolve, REFRESH_REFILL_MIN_INTERVAL_MS - elapsed));
        }
      }
      const dirtyKeys = Array.from(this.refreshDirty);
      this.refreshDirty.clear();
      const batch = dirtyKeys.filter((key) => this.cache.has(key));
      if (batch.length === 0) continue;
      const batchGen = new Map(
        batch.map((key) => [key, this.keyGeneration.get(key) ?? 0] as const),
      );
      lastFetchStart = Date.now();
      onBatchResult(false);
      try {
        const routeReplica = this.readerReady && this.reader !== null;
        let results: unknown[] | null = null;
        if (routeReplica) {
          try {
            const candidate = await this.call("multiRead", [batch, this.requiredChannelSeq]);
            if (Array.isArray(candidate) && candidate.length === batch.length) {
              results = candidate;
            }
          } catch {
            // Replica not streaming / rebuilding / lagging past the barrier:
            // fall through to the authoritative writer for THIS refresh.
            results = null;
          }
        }
        if (results === null) {
          results = routeReplica
            ? ((await this.callWriter("multiRead", [batch])) as unknown[])
            : ((await this.call("multiRead", [batch])) as unknown[]);
        }
        if (!Array.isArray(results) || results.length !== batch.length) {
          throw new Error(
            `multiRead returned ${Array.isArray(results) ? results.length : "a non-array"} results for ${batch.length} keys`,
          );
        }
        batch.forEach((key, index) => {
          if (!this.cache.has(key)) return;
          // Re-dirtied or write-ack-refreshed while this fetch was in flight:
          // never write the older snapshot back over the newer state.
          if ((this.keyGeneration.get(key) ?? 0) !== batchGen.get(key)) return;
          // Delta refresh: the worker answers READ_UNCHANGED for keys whose
          // revision stamp is unchanged since its last serve.
          if (!isReadUnchanged(results![index])) {
            this.cache.set(key, results![index]);
          }
        });
      } catch (error) {
        // Re-dirty only keys nobody else refreshed while the read failed so
        // a later retry still lands them; the delayed timer prevents hot spin.
        for (const key of batch) {
          if (
            this.cache.has(key) &&
            (this.keyGeneration.get(key) ?? 0) === batchGen.get(key)
          ) {
            this.refreshDirty.add(key);
          }
        }
        onBatchResult(true);
        const methods = batch.map((key) => {
          try {
            return (JSON.parse(key) as [string])[0];
          } catch {
            return key;
          }
        });
        console.error(
          `WorkerClient: read "${methods.join('", "')}" failed; keeping the cached values and retrying:`,
          error instanceof Error ? error.message : error,
        );
        break;
      }
    }
    this.notify();
  }

  // --- read API (served from the cache; converges via "changed") -------------------------

  getNode(id: string): ClientNode | undefined {
    return this.cachedRead("getNode", [id], undefined);
  }

  getNodeRaw(id: string): ClientNode | undefined {
    return this.cachedRead("getNodeRaw", [id], undefined);
  }

  /**
   * Uncached raw-node read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Write-time existence guards (the seed
   * deploy's no-op checks) ride this: a cold or dirty cache key answers the
   * undefined default synchronously, which would re-stamp rows that exist
   * in the store but not yet in the cache.
   */
  async getNodeRawFresh(id: string): Promise<ClientNode | undefined> {
    return (await this.call("getNodeRaw", [id])) as ClientNode | undefined;
  }

  /**
   * Uncached node read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Full-subtree compositions that must not
   * ride the render cache (the clipboard markdown copy) read THIS: the
   * cached getNode seeds undefined on a cold key, and a folded or
   * off-screen descendant's row may never have seeded it.
   */
  async getNodeFresh(id: string): Promise<ClientNode | undefined> {
    return (await this.call("getNode", [id])) as ClientNode | undefined;
  }

  getDisplayName(id: string): string | null {
    return this.cachedRead("getDisplayName", [id], null);
  }

  /**
   * Uncached display-name read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Write-time find-or-create decisions (the
   * connector capture's read-later lookup) ride this.
   */
  async getDisplayNameFresh(id: string): Promise<string | null> {
    return (await this.call("getDisplayName", [id])) as string | null;
  }

  effectiveClassColor(classId: string): string | null {
    return this.cachedRead("effectiveClassColor", [classId], null);
  }

  effectiveClassIcon(classId: string): string {
    // Never null — the class default is the chain's tail; "" seeds the cache
    // until the worker refresh lands (Icon renders nothing for empty).
    return this.cachedRead<string>("effectiveClassIcon", [classId], "");
  }

  /** Extends-aware parentlessRole "block" demote — the
   * resolver the domain role predicates take for the parentless cascade
   * branch. */
  effectiveClassParentlessBlock(classId: string): boolean {
    return this.cachedRead<boolean>("effectiveClassParentlessBlock", [classId], false);
  }

  /** The class's OWN displayTemplate (the `class` registry column, store
   * schema v36 — the node row is not a carrier): NULL = never set, "" = the
   * explicit opt-out. Deploy-time convergence reads it; display goes through
   * the store's extends-aware resolver. */
  getClassDisplayTemplate(classId: string): string | null {
    return this.cachedRead<string | null>("getClassDisplayTemplate", [classId], null);
  }

  /**
   * Uncached own-column displayTemplate read — one raw RPC straight to the
   * store (the getChildrenFresh precedent). Deploy-time convergence reads
   * THIS, never the render cache: a cold-cache `getClassDisplayTemplate`
   * seeds null, and null is exactly the "never set" sentinel — the cached
   * read would emit a clobbering update on a cold deploy of a class whose
   * template a user set.
   */
  async getClassDisplayTemplateFresh(classId: string): Promise<string | null> {
    return (await this.call("getClassDisplayTemplate", [classId])) as string | null;
  }

  /** The class's EFFECTIVE displayTemplate — the store's extends-aware
   *  resolver (own non-empty wins; own "" opts out and stops; NULL walks the
   *  extends chain nearest-first). The title seam's template axis reads
   *  this. */
  resolveEffectiveDisplayTemplate(classId: string): string | null {
    return this.cachedRead<string | null>("resolveEffectiveDisplayTemplate", [classId], null);
  }

  effectiveNodeIcon(node: {
    icon: string | null;
    classIds: string[];
    isClass: boolean;
    isEmbedded: boolean;
    parentId: string | null;
  }): string | null {
    return this.cachedRead(
      "effectiveNodeIcon",
      [
        {
          icon: node.icon,
          classIds: node.classIds,
          isClass: node.isClass,
          isEmbedded: node.isEmbedded,
          parentId: node.parentId,
        },
      ],
      null,
    );
  }

  effectiveNodeColor(node: { color: string | null; classIds: string[] }): string | null {
    return this.cachedRead(
      "effectiveNodeColor",
      [{ color: node.color, classIds: node.classIds }],
      null,
    );
  }

  getPage(id: string): ClientNode | undefined {
    return this.cachedRead("getPage", [id], undefined);
  }

  listPages(): ClientNode[] {
    return this.cachedRead<ClientNode[]>("listPages", [], []);
  }

  /** The lean page-listing read (PageSummary rows, title pre-flattened). */
  listPageSummaries(): PageSummary[] {
    return this.cachedRead<PageSummary[]>("listPageSummaries", [], []);
  }

  roots(): ClientNode[] {
    return this.cachedRead<ClientNode[]>("roots", [], []);
  }

  /** The Trash hub's read: soft-trashed subtree roots, newest first. */
  listTrashed(): TrashedEntry[] {
    return this.cachedRead<TrashedEntry[]>("listTrashed", [], []);
  }

  /** The Archived surface's read: archived nodes (no trash row), newest first. */
  listArchived(): ArchivedEntry[] {
    return this.cachedRead<ArchivedEntry[]>("listArchived", [], []);
  }

  /** Archived CLASS nodes (the class picker's dimmed enable matches). */
  listArchivedClasses(): ClientNode[] {
    return this.cachedRead<ClientNode[]>("listArchivedClasses", [], []);
  }

  listClasses(): ClientNode[] {
    return this.cachedRead<ClientNode[]>("listClasses", [], []);
  }

  /** The narrow id → icon read behind the UI icon maps. */
  classIcons(): ReadonlyMap<string, string | null> {
    return this.cachedRead<ReadonlyMap<string, string | null>>("classIcons", [], new Map());
  }

  /** The chain-resolved id → effective icon read (#1 follow-up). */
  effectiveClassIcons(): ReadonlyMap<string, string | null> {
    return this.cachedRead<ReadonlyMap<string, string | null>>("effectiveClassIcons", [], new Map());
  }

  getClassParents(classId: string): string[] {
    return this.cachedRead<string[]>("getClassParents", [classId], []);
  }

  /**
   * Uncached extends-parents read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Write-time convergence guards (the seed
   * deploy's extends check) ride this: a cold or dirty cache key answers []
   * synchronously, which would re-stamp an edge that exists in the store.
   */
  async getClassParentsFresh(classId: string): Promise<string[]> {
    return (await this.call("getClassParents", [classId])) as string[];
  }

  getClassChildren(classId: string): import("@/core/workspace-client/index.js").ClientNode[] {
    return this.cachedRead("getClassChildren", [classId], []);
  }

  getDirectClassChildren(classId: string): import("@/core/workspace-client/index.js").ClientNode[] {
    return this.cachedRead("getDirectClassChildren", [classId], []);
  }

  getClassMembers(classId: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getClassMembers", [classId], []);
  }

  /**
   * Uncached class-members read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Write-time find-or-create decisions (the
   * connector capture's URL dedupe / read-later lookup) ride this: a cold or
   * dirty cache key answers [] synchronously, which would duplicate a node
   * that exists in the store but not yet in the cache.
   */
  async getClassMembersFresh(classId: string): Promise<ClientNode[]> {
    return (await this.call("getClassMembers", [classId])) as ClientNode[];
  }

  /** The classed-nodes section badge (same membership projection as a COUNT). */
  getClassMemberCount(classId: string): number {
    return this.cachedRead<number>("getClassMemberCount", [classId], 0);
  }

  getClassBindings(classId: string): ClassBinding[] {
    return this.cachedRead<ClassBinding[]>("getClassBindings", [classId], []);
  }

  /**
   * The class's OWN registry rows — no extends inheritance, no seed-spec
   * fallback (the deploy-path existence read; see WorkspaceClient).
   */
  getRegistryBindings(classId: string): ClassBinding[] {
    return this.cachedRead<ClassBinding[]>("getRegistryBindings", [classId], []);
  }

  /**
   * Uncached registry-bindings read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Write-time existence guards (the seed
   * deploy's binding no-op checks) ride this: a cold or dirty cache key
   * answers [] synchronously, which would re-stamp binding rows that exist
   * in the store.
   */
  async getRegistryBindingsFresh(classId: string): Promise<ClassBinding[]> {
    return (await this.call("getRegistryBindings", [classId])) as ClassBinding[];
  }

  getEffectiveProperties(id: string): EffectiveProperty[] {
    return this.cachedRead<EffectiveProperty[]>("getEffectiveProperties", [id], []);
  }

  /**
   * Uncached effective-properties read — one raw RPC straight to the store
   * (the getChildrenFresh precedent). Write-time decisions (the connector
   * capture's per-member url row in the URL dedupe) ride this.
   */
  async getEffectivePropertiesFresh(id: string): Promise<EffectiveProperty[]> {
    return (await this.call("getEffectiveProperties", [id])) as EffectiveProperty[];
  }

  getPropertyRowShells(id: string): PropertyRowShell[] {
    return this.cachedRead<PropertyRowShell[]>("getPropertyRowShells", [id], []);
  }

  /** Nodes carrying an authored value for the schema (the PropertyView references). */
  getPropertyReferences(schemaId: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getPropertyReferences", [schemaId], []);
  }

  /** Nodes whose coverAssetId wire field points at the asset (the Cover badge). */
  getCoverReferences(assetId: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getCoverReferences", [assetId], []);
  }

  /** Asset metadata for a node reference (derived node_asset rows). */
  getAssetInfo(id: string): AssetInfo | undefined {
    return this.cachedRead<AssetInfo | undefined>("getAssetInfo", [id], undefined);
  }

  /** Highlight-classed annotations whose highlight_asset links this asset node. */
  getAnnotationsForAsset(assetId: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getAnnotationsForAsset", [assetId], []);
  }

  listPropertySchemas(): ClientPropertySchema[] {
    return this.cachedRead<ClientPropertySchema[]>("listPropertySchemas", [], []);
  }

  /**
   * Uncached property-schema registry read — one raw RPC straight to the
   * store (the getChildrenFresh precedent). Write-time decisions (the
   * classed-create flush's staged-kind re-derivation — a datetime row staged
   * from a cold cache as text would be a lawless property write) ride this.
   */
  async listPropertySchemasFresh(): Promise<ClientPropertySchema[]> {
    return (await this.call("listPropertySchemas", [])) as ClientPropertySchema[];
  }

  getBlockTree(pageId: string, depth?: number): BlockTreeNode[] {
    return this.cachedRead<BlockTreeNode[]>("getBlockTree", [pageId, depth], []);
  }

  search(query: string, limit?: number): ClientNode[] {
    return this.cachedRead<ClientNode[]>("search", [query, limit ?? null], []);
  }

  /**
   * True while `query`'s cached search read has been seeded but not yet
   * refreshed from the worker. A cache miss and a real no-match BOTH read
   * `[]` synchronously — the pending state is the only way a caller can
   * tell "results loading" from "no results".
   */
  searchPending(query: string): boolean {
    return this.refreshDirty.has(JSON.stringify(["search", [query, null]]));
  }

  /**
   * Cursor-paginated ranked search: raw RPC (not the read cache —
   * the cache key would include the cursor, so a load-more could never reuse
   * the first page anyway). `cursor` is the previous page's `nextCursor`.
   */
  searchPage(query: string, opts?: { limit?: number; cursor?: string | null }): Promise<SearchPageResult> {
    return this.call("searchPage", [query, opts ?? null]) as Promise<SearchPageResult>;
  }

  /**
   * Match-context snippet for one node + query. Served from the
   * read cache like `search`: the first read seeds null and converges on the
   * worker's "changed" notification.
   */
  getSearchSnippet(
    nodeId: string,
    query: string,
    opts?: { maxTokens?: number; ellipsis?: string },
  ): SearchSnippetData | null {
    return this.cachedRead<SearchSnippetData | null>("getSearchSnippet", [nodeId, query, opts ?? null], null);
  }

  /** Name→id resolution: exact display-name match; null when unknown. */
  resolveNodeByName(name: string): string | null {
    return this.cachedRead<string | null>("resolveNodeByName", [name], null);
  }

  /**
   * Property value history feed — async RPC into the worker's
   * WorkspaceClient (the REST call needs no store; the worker owns the REST
   * config). Rejects with the feed error when the server is unreachable.
   */
  async fetchOperationsFor(objectId: string, propertySchemaId: string): Promise<OperationFeedEntry[]> {
    return (await this.call("fetchOperationsFor", [objectId, propertySchemaId])) as OperationFeedEntry[];
  }

  /**
   * Per-node version history feed — async RPC into the worker's
   * WorkspaceClient (same REST-owned-by-the-worker contract as the property
   * feed). Rejects with the feed error when the server is unreachable.
   */
  async fetchNodeHistory(nodeId: string): Promise<OperationFeedEntry[]> {
    return (await this.call("fetchNodeHistory", [nodeId])) as OperationFeedEntry[];
  }

  getChildren(id: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getChildren", [id], []);
  }

  /**
   * Uncached children read — one raw RPC straight to the store, bypassing
   * the render cache (which can answer a cold key with the empty default
   * before the refresh round-trip). Write-compositions that plan reparents
   * from the child list (extractBlockToPage) ride this: a stale [] would
   * silently drop the child moves.
   */
  async getChildrenFresh(id: string): Promise<ClientNode[]> {
    return (await this.call("getChildren", [id])) as ClientNode[];
  }

  /**
   * Live-query bridge (async RPC; an invalid AST rejects with the worker's
   * Error message — the view renders the "invalid query" placeholder).
   */
  runQueryAst(rawAst: unknown, options?: CompileOptions): Promise<QueryRunResult> {
    return this.call("runQueryAst", [rawAst, options]) as Promise<QueryRunResult>;
  }

  /** Aggregation counterpart of runQueryAst (grouped grid for aggregated ASTs). */
  runAggregateAst(rawAst: unknown, options?: CompileOptions): Promise<QueryAggregateResult> {
    return this.call("runAggregateAst", [rawAst, options]) as Promise<QueryAggregateResult>;
  }

  getBacklinks(id: string): ClientEdge[] {
    return this.cachedRead<ClientEdge[]>("getBacklinks", [id], []);
  }

  /** Recently linked mention targets, newest incoming link first (palette home). */
  recentLinkTargets(limit: number): Array<{ id: string; linkedAt: string | null }> {
    return this.cachedRead<Array<{ id: string; linkedAt: string | null }>>("recentLinkTargets", [limit], []);
  }

  /**
   * The terminal of a node-alias chain (the navigation seam — unresolved
   * seeds as the id itself, converging on the worker's refresh).
   */
  resolveAlias(id: string): string {
    return this.cachedRead<string>("resolveAlias", [id], id);
  }

  /** Every live alias page of the node (the title-row aliases listing). */
  aliasNodesOf(id: string): import("@/core/workspace-client/index.js").ClientNode[] {
    return this.cachedRead("aliasNodesOf", [id], []);
  }

  getLinkedReferences(id: string): ReferenceEntry[] {
    return this.cachedRead<ReferenceEntry[]>("getLinkedReferences", [id], []);
  }

  getReferences(id: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getReferences", [id], []);
  }

  getReferenceCount(id: string): number {
    return this.cachedRead<number>("getReferenceCount", [id], 0);
  }

  getUnlinkedReferences(id: string): ReferenceEntry[] {
    return this.cachedRead<ReferenceEntry[]>("getUnlinkedReferences", [id], []);
  }

  getUnlinkedReferenceCount(id: string): number {
    return this.cachedRead<number>("getUnlinkedReferenceCount", [id], 0);
  }

  /** The Forward path section's read — the directed consumer walk (lazy behind the first expand). */
  getForwardPaths(id: string, depthCap?: number): PathRow[][] {
    return this.cachedRead<PathRow[][]>(
      "getForwardPaths",
      depthCap !== undefined ? [id, depthCap] : [id],
      [],
    );
  }

  getChildPages(id: string): ClientNode[] {
    return this.cachedRead<ClientNode[]>("getChildPages", [id], []);
  }

  getBacklinkCount(id: string): number {
    return this.cachedRead<number>("getBacklinkCount", [id], 0);
  }

  getChildPageCount(id: string): number {
    return this.cachedRead<number>("getChildPageCount", [id], 0);
  }

  /** Feature-toggle read — absent row means enabled (default on). */
  isFeatureEnabled(feature: WorkspaceFeature): boolean {
    return this.cachedRead<boolean>("isFeatureEnabled", [feature], true);
  }

  /**
   * Uncached feature-toggle read — one raw RPC straight to the store (the
   * getChildrenFresh precedent). Write-time guards (the seed deploy's
   * feature-enable check) ride this: a cold or dirty cache key answers the
   * default-on synchronously.
   */
  async isFeatureEnabledFresh(feature: WorkspaceFeature): Promise<boolean> {
    return (await this.call("isFeatureEnabled", [feature])) as boolean;
  }

  /** Toggled feature rows only (untoggled features are absent, not listed). */
  listFeatureRows(): Array<{ feature: string; enabled: boolean; settings?: Record<string, unknown> | undefined }> {
    return this.cachedRead<Array<{ feature: string; enabled: boolean; settings?: Record<string, unknown> | undefined }>>("listFeatureRows", [], []);
  }

  /** Active instance count across the feature's managed classes (the disable confirmation). */
  getFeatureInstanceCount(feature: WorkspaceFeature): number {
    return this.cachedRead<number>("getFeatureInstanceCount", [feature], 0);
  }

  /** External-id mapping read (importer/sync plugins): ref -> node id, null when unmapped. */
  resolveExternalRef(ref: string): string | null {
    return this.cachedRead<string | null>("resolveExternalRef", [ref], null);
  }

  /** Every live external ref mapped to the node, sorted (many refs per node). */
  externalRefsOf(nodeId: string): string[] {
    return this.cachedRead<string[]>("externalRefsOf", [nodeId], []);
  }

  /** Every live external ref under a namespace prefix, sorted (the importer's ledger scan). */
  externalRefsByPrefix(prefix: string): Array<{ ref: string; nodeId: string }> {
    return this.cachedRead<Array<{ ref: string; nodeId: string }>>("externalRefsByPrefix", [prefix], []);
  }

  // --- write API & sync (RPC; the worker's "changed" drives the cache refresh) --------

  async createObject(partial: CreateObjectInput): Promise<string> {
    return (await this.call("createObject", [partial])) as string;
  }

  /**
   * The generic batch-write gesture as ONE RPC: N composed ops apply in one
   * worker pass and journal as ONE undo entry (labeled `opts.verb`) — the
   * per-op awaited chains this replaces cost a round-trip each. Ops apply in
   * order; placement anchors may reference ids created earlier in the batch
   * (caller-assigned ids, parents before children). Returns the created node
   * id per op (`undefined` for non-creates), in op order.
   */
  async applyOps(
    ops: ClientWriteOp[],
    opts: { verb?: string } = {},
  ): Promise<Array<string | undefined>> {
    return (await this.call("applyOps", [ops, opts])) as Array<string | undefined>;
  }

  /**
   * The kanban board's drop gesture as ONE RPC: the column value and the
   * card's rank apply in one worker pass and journal as ONE undo entry
   * ("move card") — the batch lives inside the worker-side client (the
   * applyOps/reviewCard precedent).
   */
  async moveBoardCard(input: MoveBoardCardInput): Promise<MoveBoardCardResult> {
    return (await this.call("moveBoardCard", [input])) as MoveBoardCardResult;
  }

  async updateObject(id: string, fields: UpdateObjectInput): Promise<void> {
    await this.call("updateObject", [id, fields]);
  }

  /** Author a concurrent `object.text.merge` edit inside the worker (RGA diff against node_text_crdt). */
  async mergeObjectText(id: string, nextAst: ContentAst): Promise<void> {
    await this.call("mergeObjectText", [id, nextAst]);
  }

  /** Send an ephemeral caret/selection presence frame over the worker's realtime socket. */
  async sendPresence(update: Omit<import("@notees/protocol").PresenceClientFrame, "type">): Promise<boolean> {
    return (await this.call("sendPresence", [update])) as boolean;
  }

  private readonly presenceListeners = new Set<(presence: import("@notees/protocol").RemotePresence) => void>();
  private presenceSubscribed = false;

  /** Subscribe to ephemeral peer presence frames (lazily arms the worker's forwarder). */
  subscribePresence(listener: (presence: import("@notees/protocol").RemotePresence) => void): () => void {
    this.presenceListeners.add(listener);
    if (!this.presenceSubscribed) {
      this.presenceSubscribed = true;
      void this.call("subscribePresence", []).catch(() => {});
    }
    return () => this.presenceListeners.delete(listener);
  }

  /** Archive / unarchive a node (object.update {active}). */
  async setArchived(id: string, active: boolean): Promise<void> {
    await this.call("setArchived", [id, active]);
  }

  /**
   * The classed-create gesture: an archived class un-archive + the
   * object.create + the staged property writes ride ONE worker-side undo
   * batch (the modal cannot ship a closure across the RPC, so the gesture
   * is a concrete data payload).
   */
  async beginClassedCreate(input: {
    classId: string;
    title: string;
    unarchive: boolean;
    properties?: Array<{ propertySchemaId: string; value: unknown; idx?: number }>;
  }): Promise<string> {
    return (await this.call("beginClassedCreate", [input])) as string;
  }

  async deleteObject(id: string, opts?: DeleteObjectOptions): Promise<void> {
    await this.call("deleteObject", [id, opts]);
  }

  /** Empty the trash (trash.empty — permanently delete every trashed subtree root). */
  async emptyTrash(): Promise<void> {
    await this.call("emptyTrash", []);
  }

  /** Restore a trashed node and its subtree (object.restore). */
  async restoreObject(id: string): Promise<void> {
    await this.call("restoreObject", [id]);
  }

  /** Reparent a node (outliner indent/outdent; `afterId`/`beforeId` = sibling placement). */
  async moveObject(
    id: string,
    parentId: string | null,
    afterId?: string,
    beforeId?: string,
  ): Promise<void> {
    await this.call("moveObject", [id, parentId, afterId, beforeId]);
  }

  /** OR-set class membership add (the `#` / `+` set gesture). */
  async assignClass(id: string, classId: string): Promise<void> {
    await this.call("assignClass", [id, classId]);
  }

  /** OR-set class membership remove (the class chip's × gesture). */
  async unassignClass(id: string, classId: string): Promise<void> {
    await this.call("unassignClass", [id, classId]);
  }

  async reorderClasses(id: string, classIds: string[]): Promise<void> {
    await this.call("reorderClasses", [id, classIds]);
  }

  async assignTag(id: string, tagId: string): Promise<void> {
    await this.call("assignTag", [id, tagId]);
  }

  async unassignTag(id: string, tagId: string): Promise<void> {
    await this.call("unassignTag", [id, tagId]);
  }

  /** Create a class (class.create); returns the new class id. */
  async createClass(
    name: string,
    opts?: {
      icon?: string;
      color?: string;
      id?: string;
      description?: string;
      parentlessRole?: "page" | "block";
      displayTemplate?: string;
    },
  ): Promise<string> {
    return (await this.call("createClass", [name, opts])) as string;
  }

  /** Replace a class's full extends parent set (class.setExtends, m2m). */
  /** Write a feature toggle (workspace.feature.set, LWW by HLC). */
  async setFeatureEnabled(feature: WorkspaceFeature, enabled: boolean): Promise<void> {
    await this.call("setFeatureEnabled", [feature, enabled]);
  }

  /** Add a node to a collection (collection.member.add, OR-Set add-wins). */
  async addCollectionMember(collectionId: string, objectId: string): Promise<void> {
    await this.call("addCollectionMember", [collectionId, objectId]);
  }

  /** The class-level parentlessRole render contract. */
  async updateClassParentlessRole(
    classId: string,
    parentlessRole: "page" | "block" | null,
  ): Promise<void> {
    await this.call("updateClassParentlessRole", [classId, parentlessRole]);
  }

  /** The class-level displayTemplate (registry column, store v36): string
   * presence-writes — "" is the explicit opt-out — null clears. */
  async updateClassDisplayTemplate(classId: string, template: string | null): Promise<void> {
    await this.call("updateClassDisplayTemplate", [classId, template]);
  }

  /** Write a feature's settings record (workspace.feature.set {enabled: true, settings}). */
  async setFeatureSettings(feature: WorkspaceFeature, settings: Record<string, unknown>): Promise<void> {
    await this.call("setFeatureSettings", [feature, settings]);
  }

  /** Write an external-id mapping (external_ref.set, LWW by HLC per ref). */
  async setExternalRef(ref: string, nodeId: string): Promise<void> {
    await this.call("setExternalRef", [ref, nodeId]);
  }

  /** Remove an external-id mapping (external_ref.delete). */
  async removeExternalRef(ref: string): Promise<void> {
    await this.call("removeExternalRef", [ref]);
  }

  async setClassExtends(classId: string, parentClassIds: string[]): Promise<void> {
    await this.call("setClassExtends", [classId, parentClassIds]);
  }

  /** Upsert a class → property-schema binding (class.property.set, patch). */
  async setClassProperty(
    classId: string,
    propertySchemaId: string,
    fields: SetClassPropertyInput,
  ): Promise<void> {
    await this.call("setClassProperty", [classId, propertySchemaId, fields]);
  }

  /** Remove a class → property-schema binding (class.property.unset). */
  async unsetClassProperty(classId: string, propertySchemaId: string): Promise<void> {
    await this.call("unsetClassProperty", [classId, propertySchemaId]);
  }

  /** Create a property schema (propertySchema.create); returns the new id. */
  async createPropertySchema(input: CreatePropertySchemaInput): Promise<string> {
    return (await this.call("createPropertySchema", [input])) as string;
  }

  /** Patch a property schema (propertySchema.update — name/options/dates). */
  async updatePropertySchema(
    propertySchemaId: string,
    fields: UpdatePropertySchemaInput,
  ): Promise<void> {
    await this.call("updatePropertySchema", [propertySchemaId, fields]);
  }

  /** Soft-delete a property schema (propertySchema.delete — the PG3 convert flow). */
  async deletePropertySchema(propertySchemaId: string): Promise<void> {
    await this.call("deletePropertySchema", [propertySchemaId]);
  }

  /** Author a property value (property.set) — shadows any derived default. */
  async setProperty(
    objectId: string,
    propertySchemaId: string,
    value: unknown,
    idx?: number,
    metadata?: Record<string, unknown>,
    elementId?: string,
  ): Promise<void> {
    await this.call("setProperty", [objectId, propertySchemaId, value, idx, metadata, elementId]);
  }

  /** Clear an authored property value (property.unset). */
  async unsetProperty(objectId: string, propertySchemaId: string, idx?: number): Promise<void> {
    await this.call("unsetProperty", [objectId, propertySchemaId, idx]);
  }

  /** Assign a property without a value (property.assign — the row renders empty). */
  async assignProperty(objectId: string, propertySchemaId: string): Promise<void> {
    await this.call("assignProperty", [objectId, propertySchemaId]);
  }

  /** Remove a node→property assignment (property.unassign) — authored values survive. */
  async unassignProperty(objectId: string, propertySchemaId: string): Promise<void> {
    await this.call("unassignProperty", [objectId, propertySchemaId]);
  }

  /** Clear every authored value of one property, keeping the assignment (property.empty). */
  async emptyProperty(objectId: string, propertySchemaId: string): Promise<void> {
    await this.call("emptyProperty", [objectId, propertySchemaId]);
  }

  /**
   * The workflow-toggle gesture: the domain plan's steps applied as ONE
   * undo-journal batch worker-side (worker-safe single RPC — the
   * reviewCard precedent; the closure cannot cross the boundary).
   * Existence-checked per step at apply time; resolves with the
   * applied/skipped counts.
   */
  async applyWorkflowSteps(steps: WorkflowOpStep[]): Promise<{ applied: number; skipped: number }> {
    return (await this.call("applyWorkflowSteps", [steps])) as { applied: number; skipped: number };
  }

  /** Append the card.review audit-history op (never journaled — the writes domain's contract). */
  async recordCardReview(payload: OpPayload<"card.review">): Promise<void> {
    await this.call("recordCardReview", [payload]);
  }

  /** The grade gesture: the next SRS state written as ONE undo-journal batch (worker-safe single RPC). */
  async reviewCard(input: {
    cardId: string;
    stateAfter: CardSrsState;
    algorithm: SrsAlgorithm;
  }): Promise<void> {
    await this.call("reviewCard", [input]);
  }

  /** Ensure the year/month/day chain for a date; returns the three node ids. */
  async ensureDateChain(
    isoDate: string,
  ): Promise<{ year: string; month: string; day: string }> {
    return (await this.call("ensureDateChain", [isoDate])) as {
      year: string;
      month: string;
      day: string;
    };
  }

  /**
   * Set a datetime value (SCHEMA.md "Datetime" — the unified date type):
   * a point `{iso, time?}` or a range `{start, end}` of day inputs, either
   * side open. The chain ensure + precision-cased ref ride the worker.
   */
  async setDatetimeProperty(
    objectId: string,
    propertySchemaId: string,
    value: DatetimeValueInput,
    idx?: number,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.call("setDatetimeProperty", [objectId, propertySchemaId, value, idx, metadata]);
  }

  /** Create an annotation on an asset (composed write over the RPC primitives). */
  createAnnotation(input: CreateAnnotationInput): Promise<string> {
    return createAnnotation(this, input);
  }

  // --- assets (REST upload/download on the main thread; the link op runs in
  // the worker, which owns the store) ----------------------------------------

  /** Upload file bytes to the server's CAS asset store (POST /api/assets). */
  async uploadAsset(file: Blob, filename: string): Promise<AssetUploadResult> {
    // The REST channel never enters the worker — this runs on the main
    // thread, same as the in-process client (seal + POST ride the shared
    // transport recipe).
    return sealAndUploadAsset(this.serverUrl, this.apiKey, this.workspaceId, file, filename, await this.envelopeCrypto());
  }

  /** Record an uploaded asset on a node (asset.attach op, enqueued in the worker). */
  async attachAsset(objectId: string, asset: AssetUploadResult): Promise<void> {
    await this.call("attachAsset", [objectId, asset]);
  }

  /**
   * Merge in worker mode: the server's merge route (the local planner +
   * one-undo-batch application is the in-process client's path — the
   * worker owns the store but the duplicates merge rides the route so the
   * relay sees one total-ordered plan, the MergeNodesModal precedent
   * gating that surface to the in-process client). `dryRun` returns the
   * plan summary without writing — the modal's preview. After the real
   * merge the caller pulls so the local projection catches up.
   */
  /**
   * Merge in worker mode: the worker owns the store, so the planner runs
   * THERE (no server merge route — retired it).
   */
  async planMergeSummary(sourceId: string, targetId: string): Promise<MergePlanSummary> {
    return (await this.call("planMergeSummary", [sourceId, targetId])) as MergePlanSummary;
  }

  async planMergePreview(
    sourceId: string,
    targetId: string,
  ): Promise<{ summary: MergePlanSummary; fingerprint: string }> {
    return (await this.call("planMergePreview", [sourceId, targetId])) as {
      summary: MergePlanSummary;
      fingerprint: string;
    };
  }

  async mergeNodes(
    sourceId: string,
    targetId: string,
    options?: { expectFingerprint?: string },
  ): Promise<MergePlanSummary> {
    return (await this.call("mergeNodes", [sourceId, targetId, options])) as MergePlanSummary;
  }

  // --- content migrations (the keyed-side runner — F3; uncached RPCs) -------------

  /** True when the workspace is keyed — the engine seals every write (the surface's hint copy). */
  async isKeyedWorkspace(): Promise<boolean> {
    return (await this.call("isKeyedWorkspace", [])) as boolean;
  }

  /** The content-class migrations pending on this workspace (each core's `isPending` probe). */
  async listPendingMigrations(): Promise<MigrationPlanReport[]> {
    return (await this.call("listPendingMigrations", [])) as MigrationPlanReport[];
  }

  /** The dry-run report for one migration — counts + conflict rows, zero writes. */
  async planMigration(id: string): Promise<MigrationPlanReport> {
    return (await this.call("planMigration", [id])) as MigrationPlanReport;
  }

  /**
   * Run one migration client-side: plan against the local UNSEALED store,
   * payload-validate, commit as ONE undo batch through the single enqueue
   * seam — the engine seals + pushes the ops on a keyed workspace like any
   * write. Uncached: the pending list is derived state that flips with the
   * run itself.
   */
  async runMigration(id: string): Promise<MigrationPlanReport> {
    return (await this.call("runMigration", [id])) as MigrationPlanReport;
  }

  /** Download an asset's bytes (workspace key); the export engine's include-assets read. */
  async fetchAssetBytes(assetId: string): Promise<Blob> {
    return fetchAndOpenAsset(this.serverUrl, this.apiKey, this.workspaceId, assetId);
  }

  /** Download an asset's bytes (workspace key) and open them in a new tab. */
  async downloadAsset(assetId: string): Promise<void> {
    const blob = await fetchAndOpenAsset(this.serverUrl, this.apiKey, this.workspaceId, assetId);
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
  }

  /** An image asset's bytes as a data URL (card covers / thumbnails). */
  async getAssetDataUrl(assetNodeId: string): Promise<string | null> {
    // Bypass the synchronous read cache: cachedRead seeds the EMPTY value and
    // fills it on a macrotask, so a same-tick consumer (this async path reads
    // getAssetInfo synchronously inside) would always see undefined and the
    // thumbnail cache would pin the null for the session — covers rendered
    //"No image bytes" even with complete data. Await the worker
    // read directly; this path is already async.
    const info = (await this.call("getAssetInfo", [assetNodeId])) as AssetInfo | undefined;
    if (info === undefined || !info.mimeType.startsWith("image/")) return null;
    return fetchAssetDataUrl(this.serverUrl, this.apiKey, this.workspaceId, info.assetId);
  }

  /** No-op when the worker already booted this workspace (init bootstraps it). */
  async bootstrapWorkspace(workspaceId: string): Promise<void> {
    await this.call("bootstrapWorkspace", [workspaceId]);
  }

  async updateWorkspaceKeyring(keyring: import("@notees/sync").SerializedWorkspaceKeyring): Promise<void> {
    await this.call("updateWorkspaceKeyring", [keyring]);
    this.workspaceKeyring = keyring;
    const active = keyring.epochs.find((entry) => entry.epoch === keyring.activeEpoch);
    if (active !== undefined) this.workspaceKey = active.key;
    this.cryptoProvider = null;
  }

  private sharedSpaceEnvelopeListener: ((envelope: Envelope) => void) | null = null;

  sharedSpaceLatestSeq(): Promise<number> {
    return this.call("sharedSpaceLatestSeq", []) as Promise<number>;
  }

  sharedSpaceCatchUp(afterCursor: import("@notees/sync").SharedSpaceMirrorCursor) {
    return this.call("sharedSpaceCatchUp", [afterCursor]) as Promise<{
      envelopes: Envelope[];
      nextCursor: import("@notees/sync").SharedSpaceMirrorCursor;
    }>;
  }

  async submitSharedSpaceEnvelope(envelope: Envelope): Promise<void> {
    await this.call("submitSharedSpaceEnvelope", [envelope]);
  }

  async setSharedSpaceEnvelopeListener(listener: ((envelope: Envelope) => void) | null): Promise<void> {
    this.sharedSpaceEnvelopeListener = listener;
    await this.call("setSharedSpaceEnvelopeListener", [listener !== null]);
  }

  async listNodeIdsFresh(): Promise<string[]> {
    return (await this.call("listNodeIdsFresh", [])) as string[];
  }

  async loadSharedSpaceMirrorState(sharedSpaceId: string): Promise<import("@notees/sync").SharedSpaceMirrorPersistedState | null> {
    return (await this.call("loadSharedSpaceMirrorState", [sharedSpaceId])) as import("@notees/sync").SharedSpaceMirrorPersistedState | null;
  }

  async saveSharedSpaceMirrorState(sharedSpaceId: string, state: import("@notees/sync").SharedSpaceMirrorPersistedState): Promise<void> {
    await this.call("saveSharedSpaceMirrorState", [sharedSpaceId, state]);
  }

  async sharedSpaceAuthoredProjection(rootNodeId: string): Promise<import("./workspace-client/client-shared-space.js").SharedSpaceAuthoredProjection> {
    return (await this.call("sharedSpaceAuthoredProjection", [rootNodeId])) as import("./workspace-client/client-shared-space.js").SharedSpaceAuthoredProjection;
  }

  async loadSharedSpaceCreation(creationId: string): Promise<import("./workspace-client/client-shared-space.js").SharedSpaceCreationRecord | null> {
    return (await this.call("loadSharedSpaceCreation", [creationId])) as import("./workspace-client/client-shared-space.js").SharedSpaceCreationRecord | null;
  }

  async saveSharedSpaceCreation(creationId: string, record: import("./workspace-client/client-shared-space.js").SharedSpaceCreationRecord): Promise<void> {
    await this.call("saveSharedSpaceCreation", [creationId, record]);
  }

  async deleteSharedSpaceCreation(creationId: string): Promise<void> {
    await this.call("deleteSharedSpaceCreation", [creationId]);
  }

  async markWorkspaceKeyRotated(
    newEpoch: number,
    reason: "manual" | "member_removed" | "compromise",
  ): Promise<void> {
    await this.call("markWorkspaceKeyRotated", [newEpoch, reason]);
  }

  async setWorkspaceCapability(
    keyId: string,
    rootNodeId: string,
    role: "read" | "edit" | "revoked",
  ): Promise<void> {
    await this.call("setWorkspaceCapability", [keyId, rootNodeId, role]);
  }

  // --- session undo journal (the journal lives worker-side, per tab) --------------

  /** Availability + the "Undo <verb>"/"Redo <verb>" labels for chrome. */
  undoState(): Promise<UndoUiState> {
    return this.call("undoState", []) as Promise<UndoUiState>;
  }

  /** The browsable history (oldest-first) behind the jump-to menu. */
  undoHistory(): Promise<UndoHistoryEntry[]> {
    return this.call("undoHistory", []) as Promise<UndoHistoryEntry[]>;
  }

  /**
   * The graph-view topology projection. Uncached by design — the
   * graph view debounces its own reloads on `subscribe` notifications, and a
   * workspace-scale projection must never ride the key-value cache.
   */
  graphTopology(options?: GraphOptions): Promise<GraphTopology> {
    return this.call("graphTopology", [options ?? null]) as Promise<GraphTopology>;
  }

  /** Undo the most recent journaled local write; false when the journal is empty. */
  async undo(): Promise<boolean> {
    return (await this.call("undo", [])) as boolean;
  }

  /** Redo the most recently undone entry; false when the redo stack is empty. */
  async redo(): Promise<boolean> {
    return (await this.call("redo", [])) as boolean;
  }

  /** One push+pull cycle against the relay. */
  async sync(): Promise<void> {
    await this.call("syncOnce", []);
  }

  /**
   * Full local rebuild from the relay (the sync modal's Resync): park unsent
   * ops, wipe the derived store, replay the log from seq 0, requeue + push.
   */
  async rebuildFromServer(): Promise<void> {
    await this.call("rebuildFromServer", []);
  }

  async requeueQuarantined(): Promise<void> {
    await this.call("requeueQuarantined", []);
  }

  async push(): Promise<void> {
    await this.call("push", []);
  }

  async pull(): Promise<void> {
    await this.call("pull", []);
  }

  /** Wire the WS acceleration path in the worker. */
  async startRealtime(): Promise<void> {
    if (this.offline) return; // nothing to subscribe to
    await this.call("startRealtime", []);
  }

  async stopRealtime(): Promise<void> {
    await this.call("stopRealtime", []);
  }

  /** Engine + outbox + realtime state for the footer status indicator. */
  async status(): Promise<SyncStatusSnapshot> {
    return (await this.call("status", [])) as SyncStatusSnapshot;
  }

  /**
   * Recent semantic sync conflicts: raw RPC (not cached) — the
   * sync details modal reads it on open and on worker notifications.
   */
  async conflictHistory(): Promise<ConflictHistoryEntry[]> {
    return (await this.call("conflictHistory", [])) as ConflictHistoryEntry[];
  }

  /**
   * The sync queue (live outbox rows + the session done-feed): raw RPC like
   * conflictHistory — the sync details modal's Queue tab reads it on open
   * and on worker notifications.
   */
  async syncQueue(): Promise<SyncQueueItem[]> {
    return (await this.call("syncQueue", [])) as SyncQueueItem[];
  }

  /** Clear the session done-feed (completed transfers) without touching live outbox rows. */
  async clearCompletedSyncQueue(): Promise<void> {
    await this.call("clearCompletedSyncQueue", []);
  }

  /**
   * The durable per-client sync activity history (Settings → Sync → Activity
   * log): terminal outcomes across sessions, newest first. Raw RPC like
   * syncQueue — read on demand, never cached.
   */
  async syncActivity(): Promise<SyncActivityEntry[]> {
    return (await this.call("syncActivity", [])) as SyncActivityEntry[];
  }

  /** Drop the durable activity history (the settings surface's clear control). */
  async clearSyncActivity(): Promise<void> {
    await this.call("clearSyncActivity", []);
  }

  /**
   * The worker's starvation instrumentation: the engine's measured
   * synchronous stretches (apply transactions, snapshot seals) plus the
   * host's persist-export stretches, newest last. Raw RPC like syncQueue —
   * read on demand by diagnostics, never cached.
   */
  async blockStats(): Promise<{ engine: BlockSample[]; persist: BlockSample[] }> {
    return (await this.call("blockStats", [])) as { engine: BlockSample[]; persist: BlockSample[] };
  }

  /**
   * Per-user UI prefs (favorites/recents, server-side).: the REST
   * call is MAIN-THREAD here (not RPC'd into the worker) because the prefs
   * blob wraps/unwraps with the account master key, and custody never
   * enters the worker. Same device-local cache fallback, tagged `source`.
   */
  async getPrefs(): Promise<UserPrefs & { source: UserPrefsSource }> {
    if (!(await this.isOperatorKey())) {
      const prefs = await pullServerPrefs(this.serverUrl, this.apiKey);
      if (prefs !== null) {
        primeGrantAccess(this.serverUrl, this.apiKey, this.workspaceId);
        return { ...prefs, source: "server" };
      }
    }
    return {
      favorites: readDevicePrefList("favorites"),
      recents: readDevicePrefList("recents"),
      cardsAlgorithm: readDevicePrefScalar("cardsAlgorithm"),
      // The worker realm has no device cache; the default-workspace flag is a
      // main-thread (manager) concern — the honest worker fallback is unset.
      defaultWorkspaceId: "",
      adsApiToken: "",
      source: "local",
    };
  }

  /** Merge-patch per-user UI prefs (see WorkspaceClient.patchPrefs). */
  async patchPrefs(patch: PrefsPatch): Promise<UserPrefs & { source: UserPrefsSource }> {
    const merged: UserPrefs = {
      favorites: patch.favorites ?? readDevicePrefList("favorites"),
      recents: patch.recents ?? readDevicePrefList("recents"),
      cardsAlgorithm: patch.cardsAlgorithm ?? readDevicePrefScalar("cardsAlgorithm"),
      defaultWorkspaceId: patch.defaultWorkspaceId ?? "",
      adsApiToken: patch.adsApiToken ?? "",
    };
    if (patch.favorites !== undefined) writeDevicePrefList("favorites", patch.favorites);
    if (patch.recents !== undefined) writeDevicePrefList("recents", patch.recents);
    if (patch.cardsAlgorithm !== undefined) writeDevicePrefScalar("cardsAlgorithm", patch.cardsAlgorithm);
    if (!(await this.isOperatorKey())) {
      const prefs = await pushServerPrefs(this.serverUrl, this.apiKey, merged);
      if (prefs !== null) return { ...prefs, source: "server" };
    }
    return { ...merged, source: "local" };
  }

  /** The operator key owns no user server-side — never PUT prefs with it. */
  private operatorKey: Promise<boolean> | null = null;
  private isOperatorKey(): Promise<boolean> {
    this.operatorKey ??= (async () => {
      try {
        const response = await fetch(`${this.serverUrl.replace(/\/$/, "")}/api/auth/me`, {
          headers: { "X-API-Key": this.apiKey },
        });
        if (!response.ok) return false;
        return ((await response.json()) as { email?: string }).email === "API key";
      } catch {
        return false;
      }
    })();
    return this.operatorKey;
  }

  // --- node-scoped hosted views (custom tabs — the prefs channel) -------------

  /** The surface's custom views in tab order (REST through the worker). */
  async listSectionViews(nodeId: string, sectionKey: string): Promise<SectionView[]> {
    return (await this.call("listSectionViews", [nodeId, sectionKey])) as SectionView[];
  }

  /** POST a new view (appended; 409 = name collision). */
  async createSectionView(input: {
    nodeId: string;
    sectionKey: string;
    name: string;
    queryAst: unknown;
  }): Promise<SectionView> {
    return (await this.call("createSectionView", [input])) as SectionView;
  }

  /** PATCH a view's name (404 = missing/foreign). */
  async renameSectionView(
    nodeId: string,
    sectionKey: string,
    viewId: string,
    name: string,
  ): Promise<SectionView> {
    return (await this.call("renameSectionView", [nodeId, sectionKey, viewId, name])) as SectionView;
  }

  /** PATCH a view's query AST (the per-tab builder commit). */
  async updateSectionViewAst(
    nodeId: string,
    sectionKey: string,
    viewId: string,
    queryAst: unknown,
  ): Promise<SectionView> {
    return (await this.call("updateSectionViewAst", [nodeId, sectionKey, viewId, queryAst])) as SectionView;
  }

  /** PUT the full ordered id list; sequences rewrite 0..n-1. */
  async reorderSectionViews(
    nodeId: string,
    sectionKey: string,
    orderedIds: string[],
  ): Promise<SectionView[]> {
    return (await this.call("reorderSectionViews", [
      nodeId,
      sectionKey,
      orderedIds,
    ])) as SectionView[];
  }

  /** DELETE a view (204; 404 = missing/foreign). */
  async deleteSectionView(nodeId: string, sectionKey: string, viewId: string): Promise<void> {
    await this.call("deleteSectionView", [nodeId, sectionKey, viewId]);
  }

  // --- notifications ----------------------------------------------------------------------

  private lastChange: ChangeNotification = { revision: 0 };

  subscribe(listener: (change: ChangeNotification) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * The session's current store revision (the last ChangeNotification's
   * counter): the render-path memo key for reads that must re-derive per
   * store change but not per unrelated re-render. Mirrors
   * WorkspaceClient.revision.
   */
  get revision(): number {
    return this.lastChange.revision;
  }

  private notify(): void {
    // Cache values are already fresh before listeners run: notify directly
    // (external-store semantics — no transition that a busy editor could
    // starve or render half-fresh cached reads under).
    for (const listener of this.listeners) listener(this.lastChange);
  }

  /** Terminate the worker; pending calls reject. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.flushOnHidden);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.flushOnPagehide);
    }
    this.readerReady = false;
    this.reader?.terminate();
    this.reader = null;
    for (const entry of this.readerPending.values()) {
      entry.reject(new Error("WorkerClient: closed"));
    }
    this.readerPending.clear();
    this.worker.terminate();
    for (const entry of this.pending.values()) {
      entry.reject(new Error("WorkerClient: closed"));
    }
    this.pending.clear();
    this.listeners.clear();
  }
}
