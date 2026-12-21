/**
 * ClientContext — the shared infrastructure every workspace-client domain
 * delegates to: the store handle + options (transport, actor/device, REST
 * config), the envelope build + local-enqueue write seam, the SyncEngine
 * lifecycle state, the subscribe/notify funnel every read cache invalidates
 * against, the render-path caches, and the session undo journal.
 *
 * Constructed first; passed to every domain. The operation domains live in
 * the client-*.ts files (standalone classes, no inheritance); the concrete
 * WorkspaceClient (client.ts) owns the domains and delegates its public
 * surface to them. Nothing here is domain logic — this is exactly the
 * infrastructure the former WorkspaceClientBase owned.
 */

import { Clock, importWorkspaceKey, newEnvelope, type ContentAst, type Envelope } from "@notees/protocol";
import {
  deserializeWorkspaceKeyring,
  hasCompleteStructuralScope,
  isListingAffectingEnvelope,
  keyringCryptoProvider,
  OfflineTransport,
  SyncEngine,
  type BatchChangeInfo,
  type EnvelopeCrypto,
  type SerializedWorkspaceKeyring,
  type SyncConflict,
  type Transport,
} from "@notees/sync";
import {
  Store,
  graphTopology as computeGraphTopology,
  resolveSubtreeKeyId,
  type GraphOptions,
  type GraphTopology,
  type NodeRow,
} from "@notees/store";

import {
  UndoJournal,
  type UndoCaptureSource,
  type UndoPropertyValueSnapshot,
  type UndoRecordMode,
} from "../undo-journal.js";
import type { QueueValueChange } from "../queue-detail.js";
import { mapNode, nodeRowStamp } from "./mappers.js";
import { ReadRevisions } from "./read-revisions.js";
import type { WorkflowEvaluator } from "../workflow-evaluator.js";
import {
  CHANGE_AFFECT_CAP,
  CONFLICT_LOG_CAP,
  DEFAULT_ACTOR_ID,
  DEFAULT_WORKSPACE_ID,
  type ChangeNotification,
  type ClientNode,
  type ConflictHistoryEntry,
  type RecentChangeEntry,
  type SyncStatusSnapshot,
  type WorkspaceClientOptions,
} from "./types.js";
import type { SnapshotUploadProgress } from "@notees/sync";

/**
 * Builds the journal's pre-apply read seam over a context — implemented by
 * the undo domain (client-undo.ts, `buildUndoCaptureSource`). Taken as a
 * factory so the journal can be constructed inside this context while the
 * capture closures resolve store/workspace reads lazily at capture time
 * (the undo domain must not exist yet at context-construction time).
 */
export type UndoCaptureSourceFactory = (ctx: ClientContext) => UndoCaptureSource;

export class ClientContext {
  readonly store: Store;

  readonly transport: Transport;
  readonly actorId: string;
  readonly deviceId: string;
  readonly clientClaim: string | undefined;
  /**
   * Raw 32-byte workspace key for the E2EE boundary (required — E2EE is the
   * only mode). Imported to a CryptoKey at bootstrap (the only SyncEngine
   * construction site); never persisted.
   */
  readonly workspaceKey: Uint8Array;
  /** Held epoch keys + active epoch; swapped in place on rotation. */
  keyring: SerializedWorkspaceKeyring;
  private cryptoProvider: Promise<EnvelopeCrypto> | null = null;

  /** The memoized E2EE provider for the main-thread boundaries (CAS asset sealing). */
  envelopeCrypto(): Promise<EnvelopeCrypto> {
    this.cryptoProvider ??= deserializeWorkspaceKeyring(this.keyring).then(keyringCryptoProvider);
    return this.cryptoProvider;
  }

  /** Swap the keyring (after an epoch rotation) and re-point the live SyncEngine at it. */
  setKeyring(keyring: SerializedWorkspaceKeyring): void {
    this.keyring = keyring;
    this.cryptoProvider = deserializeWorkspaceKeyring(keyring).then(keyringCryptoProvider);
    if (this.engine !== null) {
      const engine = this.engine;
      void this.cryptoProvider.then((crypto) => {
        if (this.engine === engine) engine.setCrypto(crypto);
      });
    }
  }

  readonly userOnKeyEpochRotate: ((newEpoch: number, reason: string) => void) | undefined;
  readonly userOnConflict: ((conflicts: SyncConflict[]) => void) | undefined;
  readonly userOnSyncError: ((error: Error) => void) | undefined;
  readonly userOnSyncPhase: ((phase: string, message: string) => void) | undefined;
  readonly userOnSyncProgress: ((applied: number, total: number) => void) | undefined;
  /** Sync-engine tuning overrides (WorkspaceClientOptions.sync); forwarded at bootstrap. */
  readonly syncOptions:
    | {
        snapshotUploadMinIntervalMs?: number;
        snapshotUploadBehindOps?: number;
        retryDelaysMs?: readonly number[];
        waitForIdle?: () => Promise<void>;
      }
    | undefined;
  readonly clock: Clock;
  readonly listeners = new Set<(change: ChangeNotification) => void>();
  /** Server REST access (asset upload/download); null without serverUrl/apiKey. */
  readonly restServerUrl: string | null;
  readonly restApiKey: string | null;

  workspaceId: string = DEFAULT_WORKSPACE_ID;
  engine: SyncEngine | null = null;
  /**
   * S5 single-writer ownership: the exclusive Web Lock (`notees:writer:<ws>`)
   * held for this worker's writer lifetime. A second tab's writer waits on
   * the same lock before preparing its engine; readers take no lock. Null in
   * test environments without `navigator.locks`.
   */
  writerLockRelease: (() => void) | null = null;
  /** The workspace whose writer lock this worker currently holds (re-entrancy guard). */
  writerLockName: string | null = null;
  /** The workflow-rules evaluator (issue #13); null until bootstrap wires it. */
  workflowEvaluator: WorkflowEvaluator | null = null;
  /** Combined teardown for the wired realtime channel + status subscription. */
  realtimeStop: (() => void) | null = null;
  sharedSpaceEnvelopeListener: ((envelope: Envelope) => void) | null = null;
  readonly sharedSpaceAcknowledgementListeners = new Set<(ids: string[]) => void>();
  readonly presenceListeners = new Set<(presence: import("@notees/protocol").RemotePresence) => void>();
  closed = false;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private pushInFlight = false;
  private pushQueued = false;
  private pushFlight: Promise<void> | null = null;
  /** Per-session monotonic counter; see ChangeNotification. */
  revision = 0;
  /**
   * Revision-keyed memo for the render-path list reads
   * (listClasses/listPages/roots). Dozens of components call these per
   * render; uncached, each call re-ran the full-table query + row mapping on
   * the main thread (the profiled 75%-of-capture jank). `notify()` is the
   * single funnel for every store mutation and refresh, so it clears this
   * map: one query per change burst, and no re-query at all for renders that
   * race no change (e.g. the 2s status poll). Returned arrays are SHARED
   * across callers until the next notify — callers must treat them as
   * read-only.
   */
  readonly listReadCache = new Map<string, unknown>();
  /**
   * Per-row `mapNode` identity cache: unchanged rows reuse their
   * `ClientNode` across store revisions, so a version bump (one keystroke's
   * op) doesn't re-parse/re-allocate every node in the workspace (the
   * profiled allocation churn — 254 minor GCs in a 35s capture). Keyed by
   * row id, self-invalidating via the column-value stamp (no notify
   * coupling); membership recomputes that skip hlc/updated_at are still
   * caught through the class_ids/tag_ids columns in the stamp.
   */
  readonly nodeMapCache = new Map<string, { h1: number; h2: number; node: ClientNode }>();
  /**
   * The session-local op-inverse undo journal (in-memory, per
   * client = per tab; never cross-tab, never durable). Records every write
   * this client applies through its outbox path, with the pre-op snapshot
   * captured at apply time; undo/redo compose existing ops through the same
   * write path (see undo-journal.ts for the inversion matrix).
   */
  readonly undoJournal: UndoJournal;
  /**
   * Read-validity stamps behind the worker's multiRead delta protocol: a
   * bump per applied envelope (local precise, remote coarse), a stamp per
   * cached-read key, so a refresh re-serves only what actually changed
   * (see read-revisions.ts).
   */
  readonly revisions: ReadRevisions;
  /** Semantic conflict history for the sync details modal. */
  readonly conflictLog: ConflictHistoryEntry[] = [];
  /** Latest-changes feed for the sync details modal (transient, bounded). */
  readonly recentChangesLog: RecentChangeEntry[] = [];
  /**
   * The durable per-workspace activity journal (Settings → Sync → Activity
   * log) — terminal outcomes only, survives reloads; null when the
   * embedding passes none (side sessions, tests).
   */
  readonly activityLog: import("./types.js").SyncActivityLog | null;
  /** Durable outbox store outside the projection lifecycle (passed to SyncEngine when present). */
  readonly outboxPersistence: import("@notees/sync").OutboxPersistence | undefined;
  /**
   * Enqueue-time summaries of outgoing envelopes, keyed by envelope id —
   * the ack handler turns them into done-feed rows (the outbox deletes
   * acknowledged entries, so the summary is what survives to name them).
   * Bounded by the outbox itself: entries leave on ack.
   */
  readonly pendingPushSummaries = new Map<
    string,
    {
      opType: string;
      verb: string;
      detail: string | null;
      nodeId: string | null;
      change?: QueueValueChange | null;
    }
  >();
  /** The pre-apply read seam (shared with the undo journal). */
  readonly captureSource: UndoCaptureSource;
  /** Pre-apply property snapshots of outgoing single-slot edits, keyed by envelope id. */
  readonly pendingPriorValues = new Map<string, UndoPropertyValueSnapshot | null>();
  /**
   * In-flight client snapshot-upload progress (engine onSnapshotUpload);
   * mirrored here so status() reads it between callback firings. Drives the
   * footer progress bar + the sync-details row.
   */
  snapshotUploadProgress: SnapshotUploadProgress | null = null;

  constructor(store: Store, options: WorkspaceClientOptions, createCaptureSource: UndoCaptureSourceFactory) {
    this.store = store;
    this.workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;
    this.transport = options.transport;
    this.actorId = options.actorId ?? DEFAULT_ACTOR_ID;
    this.deviceId = options.deviceId ?? "web";
    this.clientClaim = options.client;
      if (options.workspaceKey === undefined) {
      throw new Error("WorkspaceClient requires workspaceKey — E2EE is the only mode");
    }
    this.workspaceKey = options.workspaceKey;
    this.keyring = options.workspaceKeyring ?? {
      activeEpoch: 0,
      epochs: [{ epoch: 0, key: options.workspaceKey }],
    };
    this.userOnKeyEpochRotate = options.onKeyEpochRotate;
    this.userOnConflict = options.onConflict;
    this.userOnSyncError = options.onSyncError;
    this.userOnSyncPhase = options.onSyncPhase;
    this.userOnSyncProgress = options.onSyncProgress;
    this.syncOptions = options.sync;
    this.activityLog = options.activityLog ?? null;
    this.outboxPersistence = options.outboxPersistence;
    this.clock = new Clock(this.deviceId);
    this.restServerUrl =
      options.serverUrl !== undefined && options.serverUrl !== "" ? options.serverUrl : null;
    this.restApiKey = options.apiKey !== undefined && options.apiKey !== "" ? options.apiKey : null;
    this.captureSource = createCaptureSource(this);
    this.undoJournal = new UndoJournal({ capture: this.captureSource });
    // The walk closures MUST NOT cache prepared statements across calls: a
    // snapshot restore (pull path) swaps the store's underlying database,
    // and a statement bound to the discarded image throws "Database closed".
    // sql.js "prepare" is a plain object (no parsing), so per-call is cheap.
    this.revisions = new ReadRevisions({
      ancestorsOf: (id) => {
        const chain: string[] = [];
        let cur = id;
        for (let depth = 0; depth < 64; depth += 1) {
          const row = (
            this.store.database.prepare("SELECT parent_id FROM node WHERE id = ?") as unknown as {
              get(id: string): { parent_id: string | null } | undefined;
            }
          ).get(cur);
          if (row === undefined || row.parent_id === null) break;
          chain.push(row.parent_id);
          cur = row.parent_id;
        }
        return chain;
      },
      descendantsOf: (ids) => {
        if (ids.length === 0) return [];
        return (
          this.store.database.prepare(
            `WITH RECURSIVE sub(id) AS (
               SELECT value AS id FROM json_each(?)
               UNION
               SELECT n.id FROM node n JOIN sub s ON n.parent_id = s.id
             ) SELECT id FROM sub`,
          ) as unknown as { all(json: string): Array<{ id: string }> }
        )
          .all(JSON.stringify(ids))
          .map((r) => r.id);
      },
    });
  }

  /**
   * The validity stamp for one cached-read key (worker-side multiRead
   * delta protocol — see read-revisions.ts).
   */
  readStamp(method: string, args: unknown[]): string {
    return this.revisions.stampFor(method, args);
  }

  getWorkspaceId(): string {
    return this.workspaceId;
  }

  /**
   * The graph-view topology projection: one derived read over the
   * local store — classes + present-as-main nodes only, every edge rolled up
   * to that node set, plus the semantic co-occurrence family. Pure read, no
   * caching here: the graph view debounces its own reloads on subscribe.
   */
  graphTopology(options?: GraphOptions): GraphTopology {
    return computeGraphTopology(this.store, this.workspaceId, options);
  }

  requireEngine(): SyncEngine {
    if (this.engine === null) {
      throw new Error("WorkspaceClient: call bootstrapWorkspace(workspaceId) first");
    }
    return this.engine;
  }

  buildEnvelope(opType: string, payload: Record<string, unknown>, affected: string[]): Envelope {
    let effectivePayload = payload;
    if (
      opType === "object.update" &&
      Array.isArray(payload.contentAst) &&
      payload.textSplice === undefined &&
      typeof payload.objectId === "string"
    ) {
      const textSplice = this.store.getTextSplice(payload.objectId, payload.contentAst as ContentAst);
      if (textSplice !== null) effectivePayload = { ...payload, textSplice };
    }
    // Scoped writes: when this device holds a subtree capability key covering
    // every touched node (plus a create/move destination parent), stamp its
    // keyId so the engine seals under the subtree key (envelope v4).
    let keyId: string | undefined;
    if (this.keyring.subtreeKeys !== undefined && this.keyring.subtreeKeys.length > 0) {
      const candidates = [...affected];
      if (
        (opType === "object.create" || opType === "object.move") &&
        typeof payload.parentId === "string"
      ) {
        candidates.push(payload.parentId);
      }
      const resolved = resolveSubtreeKeyId(this.store.database, this.workspaceId, candidates);
      if (
        resolved !== undefined &&
        this.keyring.subtreeKeys.some((entry) => entry.keyId === resolved)
      ) {
        keyId = resolved;
      }
    }
    return newEnvelope({
      workspaceId: this.workspaceId,
      actorId: this.actorId,
      deviceId: this.deviceId,
      ...(this.clientClaim !== undefined ? { client: this.clientClaim } : {}),
      hlc: this.clock.now(),
      affectedNodeIds: affected,
      ...(keyId !== undefined ? { keyId } : {}),
      opType,
      payload: effectivePayload,
    });
  }

  /**
   * The single local-write seam: every envelope this client authors
   * funnels through here. The inverse intent is captured BEFORE the apply
   * (the pre-op snapshot), the envelope then applies + enters the outbox
   * exactly like any write, and only a successful apply is journaled — a
   * throwing apply never reaches the outbox, so it never reaches the journal.
   * `mode` journals the application to the opposite stack while undo/redo
   * runs (the standard model: undoing is itself journaled, on the redo side);
   * `verbOverride` relabels those entries with the original gesture's verb
   * ("Redo delete", not "Redo restore").
   */
  enqueueLocal(
    envelope: Envelope,
    mode: UndoRecordMode = "normal",
    verbOverride?: string,
  ): void {
    const engineForHealth = this.requireEngine();
    const remoteHealth = engineForHealth.getProjectionHealth();
    if (remoteHealth === "restoring" || remoteHealth === "unavailable") {
      throw new Error(`cannot write: local projection is ${remoteHealth} — retry once synchronization is readable`);
    }
    const overlapIds = this.store.findQuarantinedAffectedOverlap(envelope.affectedNodeIds ?? []);
    if (overlapIds.length > 0) {
      throw new Error(
        `cannot write: target(s) ${overlapIds.join(", ")} have unresolved remote dispositions — inspect sync health before editing`,
      );
    }
    // Pre-apply ancestor chains for placement ops: a move's vacated side is
    // invisible to post-apply walks, and the read-revision stamps must see
    // it (getChildren(oldParent) re-serves after a child leaves).
    const oldAncestors = this.collectOldAncestors(envelope);
    if (envelope.opType === "property.set" || envelope.opType === "property.unset") {
      const p = envelope.payload as Record<string, unknown>;
      if (
        typeof p.objectId === "string" &&
        typeof p.propertySchemaId === "string" &&
        p.elementId === undefined
      ) {
        this.pendingPriorValues.set(
          envelope.id,
          this.captureSource.propertyValue(
            p.objectId,
            p.propertySchemaId,
            undefined,
            typeof p.idx === "number" ? p.idx : 0,
          ),
        );
      }
    }
    const prepared = this.undoJournal.prepare(envelope);
    const summary = this.requireEngine().enqueue(envelope);
    this.undoJournal.commit(prepared, mode, verbOverride);
    this.revisions.bumpLocal(envelope, summary, oldAncestors);
    const structural = isListingAffectingEnvelope(envelope);
    this.notify({
      affectedNodeIds: [...summary.affectedNodeIds, ...oldAncestors],
      structural,
      scopeComplete: structural && hasCompleteStructuralScope(envelope),
    });
    this.kickPush();
  }

  /**
   * The pre-apply ancestor chain of a placement op's affected ids — the
   * side of a move/delete/restore the post-apply walk cannot see. Cheap:
   * one parent-pointer walk per affected id, placement ops only.
   */
  private collectOldAncestors(envelope: Envelope): string[] {
    const op = envelope.opType;
    if (op !== "object.move" && op !== "object.delete" && op !== "object.restore") return [];
    const out: string[] = [];
    for (const id of envelope.affectedNodeIds) out.push(...this.revisions.ancestorsOf(id));
    return out;
  }

  /** Best-effort background push: one short coalescing window, one flight, one queued drain. */
  kickPush(): void {
    if (this.closed || this.transport instanceof OfflineTransport) return;
    if (this.pushInFlight) {
      this.pushQueued = true;
      return;
    }
    if (this.pushTimer !== null) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.drainPush().catch(() => {});
    }, 25);
  }

  /** Deterministic push/sync barrier: include the scheduled window and any active flight. */
  async flushPush(): Promise<void> {
    if (this.closed || this.transport instanceof OfflineTransport) return;
    if (this.pushTimer !== null) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.pushQueued = true;
    await this.drainPush();
  }

  private async drainPush(): Promise<void> {
    if (this.closed) return;
    if (this.pushFlight !== null) {
      this.pushQueued = true;
      return this.pushFlight;
    }
    this.pushInFlight = true;
    const flight = (async () => {
      do {
        this.pushQueued = false;
        await this.requireEngine().push();
      } while (this.pushQueued && !this.closed);
    })();
    this.pushFlight = flight;
    try {
      await flight;
    } catch (error: unknown) {
      this.userOnSyncError?.(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      this.pushFlight = null;
      this.pushInFlight = false;
      if (this.pushQueued && !this.closed) this.kickPush();
    }
  }

  subscribe(listener: (change: ChangeNotification) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * The single notify funnel. Callers pass what they know:
   *
   *  - no argument — the change set is unknown (bootstrap, status/realtime
   *    wiring, manual sync wrappers): subscribers must treat everything as
   *    stale.
   *  - `{ affectedNodeIds, structural }` — one applied batch (local write,
   *    push/pull/remote summary). Content-only edits stay scoped; a
   *    listing-affecting batch collapses to `structural: true`.
   *
   * Scopes are ancestor-expanded here (a page-tree read of P contains node X
   * iff P is an ancestor of X), bounded by CHANGE_AFFECT_CAP. A structural
   * batch KEEPS its expanded affected set when it fits the cap. Envelopes
   * classified scope-complete by `hasCompleteStructuralScope` carry
   * `scopeComplete: true` (local writes already union pre-apply oldAncestors;
   * store ChangeSummaries carry oldAncestors for moves and class/tag ids for
   * creates/updates); deletes, restores, alias retargets, and class/schema ops
   * stay fully invalidating for cache keys. An empty expanded set (an
   * evaluate-at-apply op such as trash.empty touching an unknowable set, or
   * a caller that knows nothing) keeps the scope-less `structural: true`
   * shape: no ids to scope by.
   */
  notify(change?: { affectedNodeIds?: string[]; structural?: boolean; scopeComplete?: boolean }): void {
    if (this.closed) return;
    if (change === undefined) {
      this.revisions.bumpAll();
    }
    this.listReadCache.clear();
    this.revision += 1;
    let payload: ChangeNotification = { revision: this.revision };
    if (change !== undefined) {
      const structural = change.structural === true;
      const known = change.affectedNodeIds !== undefined;
      const affected = this.expandAffectedAncestors(change.affectedNodeIds ?? []);
      if (!known || affected.length === 0 || affected.length > CHANGE_AFFECT_CAP) {
        // Scope unknown, empty, or oversized: the scope-less shape. Cache
        // invalidation and row-level renders stay conservative.
        if (structural || !known) payload = { revision: this.revision, structural: true };
        else payload = { revision: this.revision, affectedNodeIds: [], structural: false };
      } else {
        payload = {
          revision: this.revision,
          affectedNodeIds: affected,
          structural,
          ...(change.scopeComplete === true ? { scopeComplete: true } : {}),
        };
      }
    }
    for (const listener of this.listeners) listener(payload);
  }

  /**
   * Union of the given ids with their ancestor chains (parent pointers up to
   * the workspace root). Content edits invalidate a node and its ancestors;
   * descendants of the edited node are untouched by definition.
   */
  expandAffectedAncestors(ids: string[]): string[] {
    const out = new Set<string>();
    for (const id of ids) {
      if (out.has(id)) continue;
      out.add(id);
      let current = this.store.getNode(id)?.parent_id ?? null;
      let hops = 0;
      while (current !== null && !out.has(current) && hops < 64) {
        out.add(current);
        hops += 1;
        current = this.store.getNode(current)?.parent_id ?? null;
      }
    }
    return [...out];
  }

  notifyFromInfo(info: BatchChangeInfo | undefined): void {
    // A pull can resolve after close() tore the store down — the notify
    // below no-ops on `closed`, and the revision bumps must too (their
    // ancestor walks read the store).
    if (!this.closed) this.revisions.bumpRemote(info);
    this.notify(
      info === undefined
        ? undefined
        : {
            affectedNodeIds: info.affectedNodeIds,
            structural: info.structural,
            scopeComplete: info.scopeComplete === true,
          },
    );
  }

  mapNodeCached(row: NodeRow): ClientNode {
    const { h1, h2 } = nodeRowStamp(row);
    const hit = this.nodeMapCache.get(row.id);
    if (hit !== undefined && hit.h1 === h1 && hit.h2 === h2) return hit.node;
    const node = mapNode(row);
    this.nodeMapCache.set(row.id, { h1, h2, node });
    return node;
  }

  /**
   * Client teardown: guard before tearing down (stopRealtime notifies, and a
   * subscriber — e.g. the worker persist scheduler — must not re-arm after
   * close), then stop the realtime channel and close the store. The sync
   * domain's stopRealtime is passed in so the notify it emits no-ops on the
   * already-set `closed` flag.
   */
  close(stopRealtime: () => void): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pushTimer !== null) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    stopRealtime();
    this.store.close();
  }
}
