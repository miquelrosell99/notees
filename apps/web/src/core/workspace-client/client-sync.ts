/**
 * The sync-facing domain: the SyncEngine bootstrap/lifecycle, the manual
 * push/pull cycle, the realtime (WS) acceleration channel, the engine status
 * snapshot + semantic conflict history for the sync UI, and
 * applyRemoteBatch (realtime frames / external injection through the
 * engine). Standalone domain — takes the shared ClientContext, no
 * inheritance.
 */

import { importWorkspaceKey, newEnvelope, type Envelope } from "@notees/protocol";
import { keyringCryptoProvider } from "@notees/sync";
import { SyncEngine, summarizeEnvelopes, type BlockSample } from "@notees/sync";
import { buildSystemSeedEnvelopes } from "@notees/domain";

import {
  RULES_ENGINE_CLIENT,
  WorkflowEvaluator,
  type WorkflowRuleView,
  type WorkflowRunRecord,
} from "../workflow-evaluator.js";
import {
  CONFLICT_LOG_CAP,
  IDLE_SNAPSHOT,
  RECENT_CHANGES_CAP,
  type ConflictHistoryEntry,
  type RecentChangeEntry,
  type SyncQueueItem,
  type SyncStatusSnapshot,
  type WorkspaceEpochKeyList,
} from "./types.js";
import {
  undoVerbFor,
  type UndoCaptureSource,
  type UndoPropertyValueSnapshot,
} from "../undo-journal.js";
import {
  queueDetailFor,
  queuePropertyChangeFor,
  type QueueValueChange,
} from "../queue-detail.js";
import { buildUndoCaptureSource } from "./client-undo.js";
import { mapNode } from "./mappers.js";
import type { ClientContext } from "./client-context.js";
import { deriveDisplayName } from "@notees/domain";

/** How long the workflow-rule listing is cached between applied batches. */
const RULES_CACHE_TTL_MS = 30_000;

export class WorkspaceClientSync {
  constructor(private readonly ctx: ClientContext) {}

  /**
   * Pull via the SyncEngine (snapshot shortcut when newer, then seq catch-up)
   * so local state converges with the relay. Any locally pending outbox ops
   * are pushed first (local-first, never lost).
   */
  async bootstrapWorkspace(workspaceId: string): Promise<void> {
    this.ctx.workspaceId = workspaceId;
    // A (re)bootstrap starts a fresh session journal: the durable unpushed
    // backlog replays below through the raw engine path on purpose (those
    // envelopes already had their session — re-journaling replays would mint
    // phantom undo entries).
    this.ctx.undoJournal.clear();
    // E2EE-only: the engine requires the workspace key — it seals the wire
    // (encrypt at push, decrypt before apply) and seals/opens snapshots.
    // There is no keyless engine (the keyless workspace flow is retired);
    // reaching this without a key is a bug, not a mode.
    if (this.ctx.workspaceKey === null && this.ctx.workspaceKeys === null) {
      throw new Error("SyncEngine requires the workspace key — E2EE is the only mode");
    }
    const initialKeys: WorkspaceEpochKeyList = this.ctx.workspaceKeys ?? {
      currentEpoch: 0,
      keys: [{ keyEpoch: 0, key: this.ctx.workspaceKey! }],
    };
    await this.updateWorkspaceKeys(initialKeys);
    const crypto = keyringCryptoProvider(this.ctx.keyring!);
    this.ctx.engine = new SyncEngine(this.ctx.store, this.ctx.transport, this.ctx.clock, {
      workspaceId,
      // The web client auto-prunes the server log after each successful
      // restore-point upload (30-day retention tail) — the operator prune's
      // client-driven twin; syncOptions may override.
      autoPrune: true,
      ...(this.ctx.syncOptions ?? {}),
      crypto,
      callbacks: {
        onConflict: (conflicts) => {
          // Record before forwarding: the modal reads the log over RPC, and
          // conflicts are otherwise transient (emitted once, never stored).
          for (const conflict of conflicts) {
            this.ctx.conflictLog.push({ ...conflict, at: Date.now() });
          }
          if (this.ctx.conflictLog.length > CONFLICT_LOG_CAP) {
            this.ctx.conflictLog.splice(0, this.ctx.conflictLog.length - CONFLICT_LOG_CAP);
          }
          this.ctx.userOnConflict?.(conflicts);
        },
        onError: (error) => this.ctx.userOnSyncError?.(error),
        onSyncPhase: (phase, message) => this.ctx.userOnSyncPhase?.(phase, message),
        onPullProgress: (progress) => {
          if (progress === null) {
            // The engine's clearing signal — a zero total clears the bar upstream.
            this.ctx.userOnSyncProgress?.(0, 0);
            return;
          }
          this.ctx.userOnSyncProgress?.(progress.applied, progress.total);
        },
        // The workflow evaluator's hook (issue #13): evaluate every freshly
        // applied remote batch against the local store. Never blocks sync.
        onBeforeRemoteApply: (envelopes) => {
          for (const envelope of envelopes) this.capturePriorProperty(envelope, this.priorValues);
        },
        onBatchApplied: (envelopes, meta) => {
          // Latest-changes feed: a catch-up page can carry thousands of
          // envelopes — only the newest CAP can survive the ring anyway.
          // A wipe-rebuild (resync / verified heal) replays historical log
          // pages into an empty store; those are not new remote edits.
          if (meta?.replay !== true) {
            const fresh =
              envelopes.length > RECENT_CHANGES_CAP ? envelopes.slice(-RECENT_CHANGES_CAP) : envelopes;
            for (const envelope of fresh) this.recordChange(envelope, "remote");
          }
          const evaluator = this.ctx.workflowEvaluator;
          if (evaluator !== null) void evaluator.evaluate(envelopes).catch(() => {});
        },
        // Pushing does NOT change local state — the pushed envelopes applied
        // locally before they entered the outbox. Notifying here was pure
        // redundancy: it dirtied the whole read cache after every push
        // (and, with the read-delta stamps, would have re-served the class/
        // edge families on every push completion). Pulls and realtime frames
        // DO apply remote envelopes — those notify.
        onPull: (_total, info) => this.ctx.notifyFromInfo(info),
        // Realtime (WS) frames applied to the store refresh the UI exactly
        // like a pull does.
        onRemoteBatch: (_applied, info) => this.ctx.notifyFromInfo(info),
        // Durable local op log: locally-authored envelopes survive reloads
        // (the outbox is memory-only), and acknowledged envelopes are
        // cleared so the log holds only the unpushed backlog.
        onEnqueued: (envelope) => {
          this.ctx.store.recordLocalEnvelope(envelope);
          this.ctx.sharedSpaceEnvelopeListener?.(envelope);
          // Stash the display summary for the ack handler — the outbox
          // deletes acknowledged entries, so this map is what names the
          // done-feed row. Backlog replays record too (they ack this
          // session); seeds stay off (recordChange's filter, applied here
          // via the same client check).
          if (envelope.client !== "seed") {
            this.changeCaptureSource ??= buildUndoCaptureSource(this.ctx);
            const prior = this.ctx.pendingPriorValues.get(envelope.id) ?? null;
            this.ctx.pendingPriorValues.delete(envelope.id);
            const change = this.propertyChangeOf(envelope, prior);
            if (change !== null) this.activeChanges.set(envelope.id, change);
            this.ctx.pendingPushSummaries.set(envelope.id, {
              opType: envelope.opType,
              verb: undoVerbFor(envelope, this.changeCaptureSource),
              detail: this.queueDetailOf(envelope),
              nodeId: envelope.affectedNodeIds[0] ?? null,
              ...(change !== null ? { change } : {}),
            });
          }
        },
        onAcknowledged: (ids) => {
          for (const listener of this.ctx.sharedSpaceAcknowledgementListeners) listener(ids);
          this.ctx.store.markLocalEnvelopesPushed(ids);
          this.ctx.store.prunePushedLocalEnvelopes();
          // Done-feed (OUT): the push landed. Summaries not in the map
          // (seeds, cross-session replays whose enqueue predates the map)
          // simply produce no row.
          for (const id of ids) {
            this.activeChanges.delete(id);
            const summary = this.ctx.pendingPushSummaries.get(id);
            if (summary === undefined) continue;
            this.ctx.pendingPushSummaries.delete(id);
            this.pushDoneEntry({
              id,
              at: Date.now(),
              direction: "local",
              opType: summary.opType,
              verb: summary.verb,
              detail: summary.detail,
              ...(summary.change !== undefined ? { change: summary.change } : {}),
              nodeId: summary.nodeId,
            });
          }
        },
        // Snapshot-upload progress: the footer bar + sync-details row read it
        // from status() between these firings.
        onSnapshotUpload: (progress) => {
          this.ctx.snapshotUploadProgress = progress;
        },
      },
    });
    // The workflow-rules evaluator (issue #13): the client-side port of the
    // retired server probe — rules are coordination data (GET /api/workflows),
    // actions ride the client's own write path with the rules-engine claim,
    // and the run audit syncs to the server's coordination table.
    this.ctx.workflowEvaluator = new WorkflowEvaluator({
      workspaceId,
      database: this.ctx.store.database,
      rules: () => this.fetchWorkflowRules(),
      writeActions: async (envelopes) => {
        for (const envelope of envelopes) this.ctx.engine!.enqueue(envelope);
        await this.ctx.engine!.push();
        // Fresh action-envelope ids — the relay saves them (duplicates are
        // the client's own echoes, which the evaluator never re-fires on).
        return { savedIds: envelopes.map((envelope) => envelope.id) };
      },
      makeEnvelope: (input) =>
        newEnvelope({
          workspaceId,
          actorId: this.ctx.actorId,
          deviceId: this.ctx.deviceId,
          hlc: this.ctx.clock.now(),
          opType: input.opType,
          payload: input.payload,
          affectedNodeIds: input.affectedNodeIds,
          client: RULES_ENGINE_CLIENT,
          timestamp: new Date().toISOString(),
        }),
      recordRun: (run) => {
        this.postWorkflowRun(run);
      },
    });
    // Re-envelope the durable unpushed backlog (offline work from a previous
    // session): apply is idempotent by envelope id, so already-applied ops
    // are no-ops and the rest re-enter the outbox for the next push. Only
    // envelopes of THIS workspace re-enter — a backlog from another local
    // workspace never leaks across a workspace switch.
    for (const env of this.ctx.store.unpushedEnvelopes()) {
      if ((env as Envelope).workspaceId === workspaceId) {
        this.ctx.engine.enqueue(env as Envelope);
      }
    }
    // The sync cycle may reject (offline transport, unreachable relay). The
    // client-seed gate below must still run: a keyed OFFLINE workspace (Task
    // 9 — keyed at creation, device-local custody) has no server shim to
    // seed it, and its empty store would stay seedless forever. The gate is
    // empty-store-only, so a mid-sync snapshot restore still suppresses
    // reseeding; the error re-throws below exactly as before.
    let syncError: unknown = null;
    try {
      await this.ctx.engine.sync();
    } catch (error) {
      syncError = error;
    }
    // Client-side seeding of an EMPTY KEYED workspace: the server shim
    // deliberately skips keyed workspaces (they are client-seeded), so the
    // first keyed device stamps the system seeds itself — local-first via
    // enqueue, pushed sealed on the next cycle. Seed node ids are fixed
    // UUIDs: two devices seeding concurrently converge (create-on-existing
    // is a no-op; applied_envelope dedupes by envelope id). A keyless store
    // is the server shim's job; a non-empty store is never reseeded.
    if (crypto !== undefined && this.storeIsEmpty()) {
      const stamp = (opType: string, payload: Record<string, unknown>, affected?: string[]): Envelope =>
        newEnvelope({
          workspaceId,
          actorId: this.ctx.actorId,
          deviceId: this.ctx.deviceId,
          client: "seed",
          hlc: this.ctx.clock.now(),
          affectedNodeIds: affected ?? [],
          opType,
          payload,
          timestamp: new Date().toISOString(),
        });
      for (const envelope of buildSystemSeedEnvelopes(stamp)) {
        this.ctx.engine.enqueue(envelope);
      }
    }
    if (syncError !== null) throw syncError;
    // Bootstrap notifies unconditionally (the engine callbacks above also
    // fired): sync failures reject before the onPull callback runs, and the
    // initial UI seed must refresh either way.
    this.ctx.notify();
  }

  /** True when the derived store holds no node rows (the client-seed gate). */
  private storeIsEmpty(): boolean {
    const row = this.ctx.store.database.prepare("SELECT COUNT(*) AS n FROM node").get() as {
      n: number;
    };
    return row.n === 0;
  }

  private rulesCache: { at: number; rules: WorkflowRuleView[] } | null = null;

  /** The workspace's workflow rules (30 s cache — evaluation rides every applied batch). */
  private async fetchWorkflowRules(): Promise<WorkflowRuleView[]> {
    if (this.ctx.restServerUrl === null || this.ctx.restApiKey === null) return [];
    if (this.rulesCache !== null && Date.now() - this.rulesCache.at < RULES_CACHE_TTL_MS) {
      return this.rulesCache.rules;
    }
    const response = await fetch(`${this.ctx.restServerUrl}/api/workflows`, {
      headers: { "X-API-Key": this.ctx.restApiKey },
    });
    if (!response.ok) throw new Error(`workflow rules fetch failed: ${response.status}`);
    const body = (await response.json()) as {
      rules?: Array<{
        id: string;
        name: string;
        enabled: boolean;
        trigger: { opType: WorkflowRuleView["triggerOpType"] };
        criteria: unknown;
        actions: WorkflowRuleView["actions"];
      }>;
    };
    const rules = (body.rules ?? []).map((rule) => ({
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      triggerOpType: rule.trigger.opType,
      criteria: rule.criteria,
      actions: rule.actions,
    }));
    this.rulesCache = { at: Date.now(), rules };
    return rules;
  }

  /** The run audit rides to the server's coordination table (best-effort). */
  private postWorkflowRun(run: WorkflowRunRecord): void {
    if (this.ctx.restServerUrl === null || this.ctx.restApiKey === null) return;
    void fetch(`${this.ctx.restServerUrl}/api/workflows/${run.ruleId}/runs`, {
      method: "POST",
      headers: { "X-API-Key": this.ctx.restApiKey, "content-type": "application/json" },
      body: JSON.stringify({ runs: [run] }),
    }).catch(() => {
      // The local session buffer already holds the row.
    });
  }

  /** Replace custody atomically; existing providers observe the same mutable keyring. */
  async updateWorkspaceKeys(list: WorkspaceEpochKeyList): Promise<void> {
    if (!Number.isSafeInteger(list.currentEpoch) || list.currentEpoch < 0 || list.keys.length === 0) {
      throw new Error("Workspace key update has no usable current epoch");
    }
    const keys = new Map<number, CryptoKey>();
    for (const entry of list.keys) {
      if (!Number.isSafeInteger(entry.keyEpoch) || entry.keyEpoch < 0 || keys.has(entry.keyEpoch)) {
        throw new Error(`Invalid or duplicate workspace key epoch ${entry.keyEpoch}`);
      }
      keys.set(entry.keyEpoch, await importWorkspaceKey(entry.key));
    }
    if (!keys.has(list.currentEpoch)) throw new Error(`Missing current workspace key epoch ${list.currentEpoch}`);
    if (this.ctx.keyring === null) {
      this.ctx.keyring = { currentEpoch: list.currentEpoch, keys };
      return;
    }
    this.ctx.keyring.currentEpoch = list.currentEpoch;
    this.ctx.keyring.keys.clear();
    for (const [epoch, key] of keys) this.ctx.keyring.keys.set(epoch, key);
  }

  private staleRefresh: Promise<void> | null = null;

  private isStaleEpochError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const candidate = error as { code?: unknown; message?: unknown };
    const code = typeof candidate.code === "string" ? candidate.code : "";
    const message = typeof candidate.message === "string" ? candidate.message : "";
    return /stale[_ -]?epoch|epoch[_ -]?stale/i.test(code) ||
      /stale.{0,24}epoch|epoch.{0,24}stale|keyEpoch.*does not match current workspace epoch/i.test(message);
  }

  private async withStaleEpochRefresh<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!this.isStaleEpochError(error) || this.ctx.refreshWorkspaceKeys === undefined) throw error;
      this.staleRefresh ??= (async () => {
        const refreshed = await this.ctx.refreshWorkspaceKeys!();
        await this.updateWorkspaceKeys(refreshed);
      })().finally(() => {
        this.staleRefresh = null;
      });
      await this.staleRefresh;
      return operation();
    }
  }

  /**
   * One push+pull sync cycle against the relay. The engine's onPush/onPull/
   * status callbacks notify with change-info; no wrapper notify here (a
   * no-op cycle must not invalidate the read cache).
   */
  async sync(): Promise<void> {
    await this.withStaleEpochRefresh(() => this.ctx.requireEngine().sync());
  }

  /**
   * Push pending outbox ops now. Writes only kick a best-effort push; await
   * this when delivery must be deterministic (tests, "save & close"). The
   * engine's onPush/onPull callbacks notify with change-info — no wrapper
   * notify (an empty outbox changes nothing).
   */
  async push(): Promise<void> {
    await this.withStaleEpochRefresh(() => this.ctx.requireEngine().push());
  }

  /** Pull now: snapshot shortcut when newer, then seq catch-up. */
  async pull(): Promise<void> {
    await this.withStaleEpochRefresh(() => this.ctx.requireEngine().pull());
  }

  /**
   * Full local rebuild from the relay (the sync modal's Resync): park unsent
   * ops, wipe the derived store, replay the log from seq 0, requeue + push.
   * Cures a wedged pull cursor that a plain sync() retries forever.
   */
  async rebuildFromServer(): Promise<void> {
    await this.withStaleEpochRefresh(() => this.ctx.requireEngine().rebuildFromServer());
  }

  /** Requeue the outbox's quarantined ops and push (the Quarantine tab's Retry all). */
  async requeueQuarantined(): Promise<void> {
    await this.ctx.requireEngine().requeueQuarantined();
  }

  // --- realtime (WS acceleration path) ------------------------------------------------

  /**
   * Wire the transport's realtime channel: remote ops frames apply straight
   * to the store (buffered around pulls; the seq cursor remains
   * authoritative) and connection state changes notify subscribers so the UI
   * can refresh its status. Idempotent — restarts the channel when already
   * running.
   */
  startRealtime(): void {
    const engine = this.ctx.requireEngine();
    this.stopRealtime();
    const stopChannel = engine.startRealtime();
    // Engine status transitions reach subscribers, but a status flip is not
    // data churn: notify with an explicitly empty change set so the read
    // cache invalidates nothing (the footer re-reads status on the same
    // notification).
    const stopStatus = engine.subscribeStatus(() =>
      this.ctx.notify({ affectedNodeIds: [], structural: false }),
    );
    this.ctx.realtimeStop = () => {
      stopStatus();
      stopChannel();
    };
    this.ctx.notify();
  }

  stopRealtime(): void {
    if (this.ctx.realtimeStop === null) return;
    this.ctx.realtimeStop();
    this.ctx.realtimeStop = null;
    this.ctx.notify();
  }

  isRealtimeActive(): boolean {
    return this.ctx.realtimeStop !== null;
  }

  // --- status snapshot (sync UI) ---------------------------------------------------------

  /** Recent semantic conflicts (newest last, bounded at CONFLICT_LOG_CAP). */
  conflictHistory(): ConflictHistoryEntry[] {
    return [...this.ctx.conflictLog];
  }

  /**
   * The engine's measured synchronous stretches (apply transactions,
   * snapshot seals — newest last, capped): the starvation instrumentation
   * surface. Empty before bootstrap.
   */
  blockStats(): BlockSample[] {
    return this.ctx.engine?.blockStats() ?? [];
  }

  /**
   * The sync queue for the details modal's Queue tab: one continuous feed of
   * live outbox rows (pending / in_flight / failed / quarantined) and the
   * session done-feed (outgoing acks + incoming applies), ordered by `at`
   * from most recent to least.
   */
  syncQueue(): SyncQueueItem[] {
    this.changeCaptureSource ??= buildUndoCaptureSource(this.ctx);
    const outboxIds = new Set(
      (this.ctx.engine?.getOutboxEntries() ?? []).map((entry) => entry.envelope.id),
    );
    for (const id of this.activeChanges.keys()) {
      if (!outboxIds.has(id)) this.activeChanges.delete(id);
    }
    for (const id of this.ctx.pendingPriorValues.keys()) {
      if (!outboxIds.has(id)) this.ctx.pendingPriorValues.delete(id);
    }
    const active: SyncQueueItem[] = (this.ctx.engine?.getOutboxEntries() ?? [])
      .filter((entry) => entry.state !== "acknowledged")
      .map((entry) => ({
        id: entry.envelope.id,
        direction: "out" as const,
        state: entry.state as SyncQueueItem["state"],
        opType: entry.envelope.opType,
        verb: undoVerbFor(entry.envelope, this.changeCaptureSource!),
        detail: this.queueDetailOf(entry.envelope),
        change: this.activeChanges.get(entry.envelope.id) ?? null,
        nodeId: entry.envelope.affectedNodeIds[0] ?? null,
        at: entry.envelope.hlc.physical,
        attempts: entry.attemptCount,
        lastError: entry.lastError,
        nextRetryAt: entry.nextRetryAt,
        result: null,
      }));
    // Reversed before the merge sort so same-millisecond appends keep their
    // newest-first insertion order under the stable comparator.
    const done: SyncQueueItem[] = this.ctx.recentChangesLog
      .slice()
      .reverse()
      .map((entry) => ({
        id: entry.id,
        direction: entry.direction === "local" ? ("out" as const) : ("in" as const),
        state: "done" as const,
        opType: entry.opType,
        verb: entry.verb,
        detail: entry.detail,
        change: entry.change ?? null,
        nodeId: entry.nodeId,
        at: entry.at,
        attempts: 0,
        lastError: null,
        nextRetryAt: null,
        result: entry.direction === "local" ? "pushed" : "applied",
      }));
    return [...active, ...done].sort((a, b) => b.at - a.at);
  }

  /** Drop the session's completed-transfer feed; live outbox rows stay untouched. */
  clearCompletedSyncQueue(): void {
    this.ctx.recentChangesLog.length = 0;
  }

  private changeCaptureSource: UndoCaptureSource | null = null;
  /** Pre-apply property snapshots of incoming live remote envelopes, keyed by id. */
  private readonly priorValues = new Map<string, UndoPropertyValueSnapshot | null>();
  /** Captured before/after reads of live outgoing envelopes, keyed by id. */
  private readonly activeChanges = new Map<string, QueueValueChange>();

  private capturePriorProperty(
    envelope: Envelope,
    into: Map<string, UndoPropertyValueSnapshot | null>,
  ): void {
    if (envelope.opType !== "property.set" && envelope.opType !== "property.unset") return;
    const p = envelope.payload as Record<string, unknown>;
    if (
      typeof p.objectId !== "string" ||
      typeof p.propertySchemaId !== "string" ||
      p.elementId !== undefined
    ) {
      return;
    }
    this.changeCaptureSource ??= buildUndoCaptureSource(this.ctx);
    into.set(
      envelope.id,
      this.changeCaptureSource.propertyValue(
        p.objectId,
        p.propertySchemaId,
        undefined,
        typeof p.idx === "number" ? p.idx : 0,
      ),
    );
  }

  private propertyChangeOf(
    envelope: Envelope,
    prior: UndoPropertyValueSnapshot | null,
  ): QueueValueChange | null {
    this.changeCaptureSource ??= buildUndoCaptureSource(this.ctx);
    return queuePropertyChangeFor(envelope, prior, this.changeCaptureSource, (id) =>
      this.nodeTitleOf(id),
    );
  }

  /**
   * The queue row's per-op detail line (queue-detail's read over the journal's
   * capture source + a display-name flatten for node references). Derived at
   * call time like the verb; a resolver miss degrades to null.
   */
  private queueDetailOf(envelope: Envelope): string | null {
    this.changeCaptureSource ??= buildUndoCaptureSource(this.ctx);
    return queueDetailFor(envelope, this.changeCaptureSource, (id) => this.nodeTitleOf(id));
  }

  /**
   * A node's display title for the detail line — the same content-title
   * derivation as the read layer (client-reads' displayNameOf), over the
   * context's store. Mention resolution carries a path guard so a true
   * mention cycle folds instead of recursing.
   */
  private nodeTitleOf(id: string, path: ReadonlySet<string> = new Set()): string | null {
    if (path.has(id)) return null;
    const row = this.ctx.store.getNode(id);
    if (row === undefined) return null;
    const next = new Set(path).add(id);
    return deriveDisplayName(mapNode(row), undefined, (targetId) => this.nodeTitleOf(targetId, next));
  }

  /** Append one completed-transfer row to the done feed (bounded). */
  private pushDoneEntry(entry: RecentChangeEntry): void {
    const log = this.ctx.recentChangesLog;
    log.push(entry);
    if (log.length > RECENT_CHANGES_CAP) {
      log.splice(0, log.length - RECENT_CHANGES_CAP);
    }
  }

  /**
   * Record one applied remote envelope on the done feed. System seeds are
   * platform structure, not user-visible changes, and stay off the feed.
   * The verb reuses the undo journal's label mapping ("edit text", "move"),
   * so the feed and the undo chrome name a gesture identically.
   */
  private recordChange(envelope: Envelope, direction: RecentChangeEntry["direction"]): void {
    if (envelope.client === "seed") return;
    this.changeCaptureSource ??= buildUndoCaptureSource(this.ctx);
    const prior = this.priorValues.get(envelope.id) ?? null;
    this.priorValues.delete(envelope.id);
    const change = this.propertyChangeOf(envelope, prior);
    this.pushDoneEntry({
      id: envelope.id,
      at: Date.now(),
      direction,
      opType: envelope.opType,
      verb: undoVerbFor(envelope, this.changeCaptureSource),
      detail: this.queueDetailOf(envelope),
      ...(change !== null ? { change } : {}),
      nodeId: envelope.affectedNodeIds[0] ?? null,
    });
  }

  /** Engine + outbox + realtime state for the footer status indicator. */
  status(): SyncStatusSnapshot {
    if (this.ctx.engine === null) return { ...IDLE_SNAPSHOT };
    const counts = this.ctx.engine.getOutboxCounts();
    return {
      status: this.ctx.engine.getStatus(),
      error: this.ctx.engine.getLastError()?.message ?? null,
      pending: counts.pending,
      failed: counts.failed,
      quarantined: counts.quarantined,
      parked: this.ctx.engine.getParkedCount(),
      realtime: this.isRealtimeActive(),
      cursorSeq: this.ctx.engine.getCursorSeq(),
      snapshotUpload: this.ctx.snapshotUploadProgress,
      lastSnapshotUploadAt: this.ctx.engine.getLastSnapshotUploadAt(),
      serverSnapshot: this.ctx.engine.getServerSnapshot(),
    };
  }

  /**
   * Apply a batch of remote envelopes (realtime frames / external injection)
   * through the engine: one store transaction, conflict detection against
   * local pending ops, HLC merge. Unknown seqs (null) keep the cursor; the
   * next pull re-fetches anything the batch covered. The notification carries
   * the batch's own change-info (the engine's onRemoteBatch callback fires
   * from inside onRemoteBatch only when no pull defers it — this wrapper
   * notify also covers the deferred and zero-applied paths).
   */
  applyRemoteBatch(envelopes: Envelope[], seqs?: Record<string, number> | null): void {
    this.ctx.requireEngine().onRemoteBatch(envelopes, seqs ?? {});
    const info = summarizeEnvelopes(envelopes);
    // Remote envelopes may carry incomplete affected metadata; when we can
    // infer nothing, fall back to the scope-unknown notification (full
    // invalidation) rather than silently refreshing nothing.
    if (info.affectedNodeIds.length === 0 && !info.structural) this.ctx.notify();
    else this.ctx.notifyFromInfo(info);
  }
}
