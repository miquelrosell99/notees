/**
 * Per-workspace @notees/store instances (derived state at
 * <dataDir>/derived/<workspaceId>.db), hydrated by replaying the relay log.
 *
 * One write path for everything: `apply` persists the envelopes to the relay
 * log FIRST and only then applies the newly-saved ones to the derived store
 * (the original order; the log is the durability boundary). A simple in-process promise
 * queue per workspace serializes writers (better-sqlite3 is synchronous, but
 * the ingest+apply pair must not interleave across concurrent requests).
 *
 * Hydration converges after crashes at any point: envelopes already in the
 * log but not in applied_envelope are simply applied on first touch, in seq
 * order, one at a time (a schema-valid but not-yet-applicable envelope — e.g.
 * a create whose parent has not arrived — is skipped and retried on the next
 * boot, instead of poisoning the whole replay). The log is the only rebuild
 * source; hydration replays it in pages and yields the event loop between
 * them so /stats reports live phase/seq progress on multi-minute rebuilds.
 *
 * Workspace images (clone/import): snapshotImage takes a consistent online
 * backup of a live store; installImage rewrites a cloned image's
 * workspace_id rows into an ENVELOPE-EMPTY workspace's derived file (the
 * next storeFor hydrates from it — the snapshot fast path only fires while
 * the log is empty, so installing into a workspace with seed envelopes would
 * silently never apply).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import { isEncryptedPayload, type Envelope } from "@notees/protocol";
import { Store, StoreError } from "@notees/store";
import type { ChangeSummary } from "@notees/store";
import { uuidv7 } from "uuidv7";

import type { RelayStorage } from "./relay-storage.js";
import { seedParityMissing, seedParityOk, seedParitySummary } from "./relay-storage.js";

/**
 * Post-replay snapshot self-heal threshold. Below one catch-up
 * page a fresh client converges from seq 0 about as fast as a snapshot
 * restore, so the server-side snapshot write would buy nothing; the client
 * upload path covers those smaller logs in steady state.
 */
export const SNAPSHOT_REBUILD_MIN_ENVELOPES = 1_000;

export type HydrationPhase = "replaying" | "indexing" | "verifying";

export interface HydrationProgress {
  phase: HydrationPhase;
  /** Log seq reached in the current phase. */
  seq: number;
  /** Log watermark captured when this hydration pass began. */
  targetSeq: number;
  /** Epoch ms when this hydration pass began. */
  startedAt: number;
}

interface WorkspaceHandle {
  store: Store;
  queue: Promise<unknown>;
  hydrated: boolean;
  /** Live hydration/rebuild progress; null once the projection is ready. */
  hydration: HydrationProgress | null;
  /** Envelopes skipped during replay (not yet applicable). */
  pending: number;
  /**
   * The highest relay seq this handle has applied (or confirmed present).
   * The self-heal sweep pages the log from here — an external Path A
   * migration append (a script writing relay.db directly, the documented
   * migrate-*.mts shape) never touches the running process, so an
   * already-open handle would otherwise never learn about the tail until
   * the next boot. The sweep reconciles open handles between boots.
   */
  lastSeq: number;
  /**
   * Drift-audit watermark: the highest seq covered by a CLEAN create-entity
   * audit (see auditCreates). The sweep audits only the delta above this.
   */
  auditedSeq: number;
  /**
   * Sticky divergence flag: set when a post-heal audit STILL finds
   * created-entities missing from the derived store — the projection is
   * lying (the known vector: a poisoned snapshot whose applied_envelope
   * claims coverage its content does not have). Surfaced via convergence()
   * and loud logs; never silently trusted.
   */
  diverged: boolean;
  /** The self-heal sweep timer (cleared on close/drop). */
  sweepTimer?: NodeJS.Timeout;
}

export interface ApplyOutcome {
  savedIds: string[];
  seqs: Record<string, number>;
  summaries: ChangeSummary[];
}

/**
 * Default self-heal sweep cadence per open workspace handle. Deliberately
 * slow: the sweep exists to converge external appends (Path A migration
 * scripts, a hand-applied fix), which are rare — seconds of lag behind the
 * log is irrelevant next to restart-free convergence.
 */
export const SWEEP_INTERVAL_MS = 20_000;

/** Yield between replay/audit pages so /stats and live reads stay responsive mid-rebuild. */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Snapshot-image refusal (clone/import). `status` is the HTTP status the
 * route surfaces: 409 `conflict` for a workspace-state clash (open handle,
 * non-empty log), 422 `validation_failed` for an unusable image or source.
 */
export type WorkspaceImageErrorCode =
  | "no_store_file"
  | "empty_workspace"
  | "workspace_open"
  | "workspace_not_empty"
  | "invalid_image";

export class WorkspaceImageError extends Error {
  constructor(
    readonly code: WorkspaceImageErrorCode,
    message: string,
    readonly status: 409 | 422,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

type Db = InstanceType<typeof Database>;

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0");

/**
 * The drift audit's canary set: creation-typed ops. Every applicable create
 * MUST have its created entity present in the derived store — no exceptions,
 * because the cursor checks (hasApplied / lastSeq vs latestSeq) can all lie
 * in the same way at once: a poisoned snapshot restores applied_envelope
 * rows claiming coverage the content tables do not have, and every
 * convergence signal reads clean while reads through the projection miss
 * rows. Entity-present is an independent, content-level invariant.
 *
 * propertySchema.create is safe to audit by presence alone (propertySchema
 * rows are soft-deleted). Node creates need purge awareness: permanent
 * deletes (object.delete {permanent: true}, trash.empty) HARD-purge node
 * rows, so a missing node is only a violation when no delete op in the
 * window legitimizes its absence.
 */
const AUDITED_CREATE_OPS: Record<string, { idField: string; table: "node" | "property_schema" }> = {
  "object.create": { idField: "objectId", table: "node" },
  "class.create": { idField: "classId", table: "node" },
  "propertySchema.create": { idField: "propertySchemaId", table: "property_schema" },
};

interface AuditOutcome {
  /** Create envelopes whose entity is missing with no legitimizing delete. */
  violations: Envelope[];
  /** Highest seq the audit paged through. */
  throughSeq: number;
}

/**
 * Re-point every workspace-scoped row of a store image at `workspaceId`.
 * An image cloned from another workspace still carries the source's
 * workspace_id everywhere; every table with such a column is rewritten in
 * place (measured ~0.1 s for 54k rows on a 125 MB image).
 */
function rewriteImageWorkspaceId(db: Db, workspaceId: string): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const columns = db.prepare(`PRAGMA table_info(${quoted})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "workspace_id")) continue;
    db.prepare(`UPDATE ${quoted} SET workspace_id = ?`).run(workspaceId);
  }
}

export class WorkspaceManager {
  private readonly handles = new Map<string, WorkspaceHandle>();

  constructor(
    private readonly relay: RelayStorage,
    private readonly derivedDir: string,
    private readonly sweepIntervalMs: number = SWEEP_INTERVAL_MS,
  ) {}

  private handle(workspaceId: string): WorkspaceHandle {
    let handle = this.handles.get(workspaceId);
    if (handle !== undefined) return handle;
    mkdirSync(dirname(this.pathFor(workspaceId)), { recursive: true });
    handle = {
      store: Store.openFile(this.pathFor(workspaceId)),
      queue: Promise.resolve(),
      hydrated: false,
      hydration: {
        phase: "replaying",
        seq: 0,
        targetSeq: this.relay.latestSeq(workspaceId),
        startedAt: Date.now(),
      },
      pending: 0,
      lastSeq: 0,
      auditedSeq: 0,
      diverged: false,
    };
    this.handles.set(workspaceId, handle);
    const hydrationTask = handle.queue.then(() => this.hydrate(handle, workspaceId));
    handle.queue = hydrationTask.catch((error: unknown) => {
      handle.hydration = null;
      this.log(
        "error",
        `workspace ${workspaceId}: projection hydration failed — ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    void hydrationTask.catch(() => undefined);
    this.startSweep(workspaceId, handle);
    return handle;
  }

  private pathFor(workspaceId: string): string {
    return join(this.derivedDir, `${workspaceId}.db`);
  }

  /** Loud-by-default drift reporting (docker captures stdout). */
  private log(level: "info" | "warn" | "error", message: string): void {
    const line = `[derived-audit] ${message}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  /** Progress reporting (rebuild/hydration lifecycle) — info level, not an audit. */
  private note(message: string): void {
    console.log(`[notees-sync] ${message}`);
  }

  /**
   * The drift audit: walk the log window (fromSeq, latestSeq] and check
   * every creation-typed applicable envelope's entity for presence in the
   * derived store. `skipped` (not-yet-applicable replay skips) and
   * encrypted payloads are excluded — never applicable, never violations.
   * Delete ops in the window legitimize missing nodes (permanent purge, or
   * trash followed by a trash.empty).
   */
  private async auditCreates(
    handle: WorkspaceHandle,
    workspaceId: string,
    fromSeq: number,
    skipped: ReadonlySet<string>,
  ): Promise<AuditOutcome> {
    const permanentDeletes = new Set<string>();
    const trashed = new Map<string, number>(); // nodeId → seq
    const trashEmptySeqs: number[] = [];
    const candidates: Array<{ envelope: Envelope; id: string; table: "node" | "property_schema" }> = [];
    let cursor = fromSeq;
    let ordinal = 0;
    for (;;) {
      const page = this.relay.catchUp(workspaceId, cursor, 10_000);
      for (const envelope of page.envelopes) {
        if (skipped.has(envelope.id) || isEncryptedPayload(envelope.payload)) continue;
        // catchUp pages in seq order; the ordinal stands in for the
        // envelope's seq (storedToEnvelope drops it) — order within the
        // window is all the purge-legitimacy pairing needs.
        ordinal += 1;
        const seq = ordinal;
        const payload = envelope.payload as Record<string, unknown>;
        if (envelope.opType === "object.delete") {
          if (payload.permanent === true) permanentDeletes.add(String(payload.objectId));
          else trashed.set(String(payload.objectId), seq);
          continue;
        }
        if (envelope.opType === "trash.empty") {
          trashEmptySeqs.push(seq);
          continue;
        }
        const spec = AUDITED_CREATE_OPS[envelope.opType];
        if (spec === undefined) continue;
        const id = payload[spec.idField];
        if (typeof id === "string") candidates.push({ envelope, id, table: spec.table });
      }
      if (handle.hydration?.phase === "verifying") {
        handle.hydration = { ...handle.hydration, seq: cursor };
      }
      if (!page.hasMore || page.nextAfterSeq === null) break;
      cursor = page.nextAfterSeq;
      await yieldToEventLoop();
    }

    const throughSeq = this.relay.latestSeq(workspaceId);
    const violations: Envelope[] = [];
    for (const candidate of candidates) {
      const found = handle.store.database
        .prepare(`SELECT 1 AS ok FROM ${candidate.table} WHERE id = ?`)
        .get(candidate.id);
      if (found !== undefined) continue;
      if (candidate.table === "property_schema") {
        violations.push(candidate.envelope);
        continue;
      }
      const legit =
        permanentDeletes.has(candidate.id) ||
        (() => {
          const trashSeq = trashed.get(candidate.id);
          return trashSeq !== undefined && trashEmptySeqs.some((emptySeq) => emptySeq > trashSeq);
        })();
      if (!legit) violations.push(candidate.envelope);
    }
    return { violations, throughSeq };
  }

  /**
   * Full rebuild from the log (the poisoned-snapshot response): close and
   * delete the derived file, reopen empty, replay everything. Expensive at
   * live scale — called only when the audit PROVED the current projection
   * untrustworthy.
   */
  private async rebuildFromLog(handle: WorkspaceHandle, workspaceId: string): Promise<{ skipped: Set<string> }> {
    try {
      handle.store.close();
    } catch {
      // Already closed — nothing to close.
    }
    try {
      unlinkSync(this.pathFor(workspaceId));
    } catch {
      // File already gone — nothing to unlink.
    }
    handle.store = Store.openFile(this.pathFor(workspaceId));
    handle.hydration = {
      phase: "replaying",
      seq: 0,
      targetSeq: this.relay.latestSeq(workspaceId),
      startedAt: handle.hydration?.startedAt ?? Date.now(),
    };
    handle.store.beginBulk();
    try {
      return await this.replaySince(handle, workspaceId, 0);
    } finally {
      if (handle.hydration !== null) {
        handle.hydration = { ...handle.hydration, phase: "indexing" };
      }
      if (handle.hydration !== null && handle.hydration.targetSeq > 0) await yieldToEventLoop();
      handle.store.endBulk();
    }
  }

  /**
   * The self-heal sweep: page the relay log from the handle's lastSeq and
   * apply every envelope the derived store has not seen — the exact replay
   * semantics hydration uses (StoreError skips count as pending and are
   * retried on the next pass), so an external append (a Path A migration
   * script writing relay.db while the server runs, the migrate-*.mts idiom)
   * converges the open handle within one interval, no restart needed.
   * Serialized on the workspace queue against writers.
   */
  private startSweep(workspaceId: string, handle: WorkspaceHandle): void {
    if (this.sweepIntervalMs <= 0) return;
    const timer = setInterval(() => {
      const task = handle.queue.then(async () => {
        if (!handle.hydrated) return;
        const { skipped } = await this.replaySince(handle, workspaceId, handle.lastSeq);
        // Incremental drift audit over the delta since the last clean
        // audit (O(delta) per sweep — the boot audit covered the full log
        // window). Runtime violations latch `diverged` loud: mid-session
        // rebuilds are the boot audit's job (a wipe+full replay under
        // live reads), the sweep only promises to never stay silent.
        const latest = this.relay.latestSeq(workspaceId);
        if (latest > handle.auditedSeq) {
          // A latched-diverged handle re-audits the FULL window once the log
          // grows past the audited watermark — the repair-landed case (a
          // seed sweep or migration re-authored the missing envelopes): the
          // new envelopes replay through replaySince above, and a clean full
          // re-audit clears the latch. Still-violating → stays latched loud.
          const outcome = await this.auditCreates(
            handle,
            workspaceId,
            handle.diverged ? 0 : handle.auditedSeq,
            skipped,
          );
          if (outcome.violations.length > 0) {
            handle.diverged = true;
            this.log(
              "error",
              `workspace ${workspaceId}: derived store DIVERGED from the log — ${outcome.violations.length} created entities missing; reads are stale until the derived store rebuilds (restart converges it)`,
            );
          } else {
            handle.auditedSeq = outcome.throughSeq;
            if (handle.diverged) {
              handle.diverged = false;
              this.log(
                "warn",
                `workspace ${workspaceId}: derived store re-audited clean after the log grew — the divergence latch clears`,
              );
            }
          }
        }
      });
      handle.queue = task.catch(() => undefined);
      void task.catch(() => undefined);
    }, this.sweepIntervalMs);
    timer.unref();
    handle.sweepTimer = timer;
  }

  /**
   * Apply every log envelope after `afterSeq` the store has not applied,
   * updating lastSeq/pending. Pages through catchUp (O(delta) per sweep —
   * an allEnvelopes scan per tick would reread a million-row log every
   * interval). StoreError skips count as pending, never poison the pass.
   * Returns the skipped envelope ids (not-yet-applicable) so the drift
   * audit never mistakes a pending skip for divergence.
   */
  private async replaySince(
    handle: WorkspaceHandle,
    workspaceId: string,
    afterSeq: number,
  ): Promise<{ skipped: Set<string> }> {
    let cursor = afterSeq;
    let pending = 0;
    const skipped = new Set<string>();
    for (;;) {
      const page = this.relay.catchUp(workspaceId, cursor, 10_000);
      for (const envelope of page.envelopes) {
        if (handle.store.hasApplied(envelope.id)) continue;
        if (isEncryptedPayload(envelope.payload)) continue;
        try {
          handle.store.apply(envelope);
        } catch (error) {
          if (error instanceof StoreError) {
            pending += 1;
            skipped.add(envelope.id);
            continue;
          }
          throw error;
        }
      }
      if (page.nextAfterSeq !== null) {
        cursor = page.nextAfterSeq;
        handle.lastSeq = Math.max(handle.lastSeq, cursor);
        if (handle.hydration?.phase === "replaying") {
          handle.hydration = { ...handle.hydration, seq: cursor };
        }
      }
      if (!page.hasMore || page.nextAfterSeq === null) break;
      await yieldToEventLoop();
    }
    handle.lastSeq = Math.max(handle.lastSeq, this.relay.latestSeq(workspaceId));
    handle.pending = pending;
    return { skipped };
  }

  private async hydrate(handle: WorkspaceHandle, workspaceId: string): Promise<void> {
    // No snapshot restore: hydration always replays the log from seq 0.
    // A sealed snapshot cannot open into the server's plaintext projection
    // (restoring it threw SQLITE_NOTADB and poisoned every ingest for the
    // workspace with a 500), and a plaintext snapshot is client-destined
    // state the server never installs (mode=import refuses; the self-heal
    // snapshot mint is deleted) — the log is the only rebuild source here.
    //
    // The E2EE slot ({"$e": …}) rides the log but is not applicable to
    // derived state. StoreError skips count as pending and retry on the
    // next pass (an envelope whose parent has not arrived yet).
    //
    // The full replay runs inside the store's bulk window: per-op
    // node_stats/search maintenance defers to one end-of-rebuild pass —
    // the difference between minutes and seconds at log scale. Pages yield
    // the event loop so /stats can report live progress mid-rebuild. The
    // sweep's incremental replaySince stays online (never wraps a window).
    try {
      handle.store.beginBulk();
      let replaySkipped: Set<string>;
      try {
        replaySkipped = (await this.replaySince(handle, workspaceId, 0)).skipped;
      } finally {
        if (handle.hydration !== null) {
          handle.hydration = { ...handle.hydration, phase: "indexing" };
        }
        if (handle.hydration !== null && handle.hydration.targetSeq > 0) await yieldToEventLoop();
        handle.store.endBulk();
      }
      handle.hydrated = true;

      // Post-hydration drift audit: every creation-typed envelope in the log
      // must have its entity present (replay skips and encrypted payloads
      // excluded — never applicable). Any violation means this projection
      // cannot be trusted — an earlier process's miss, an external append the
      // replay could not apply — so the honest response is always the same:
      // rebuild once from the log (the authority) and re-audit everything.
      // A residual failure latches `diverged` — loud in the logs and in
      // /api/admin/convergence — because reads through a diverged projection
      // are stale reads. (fromSeq is always 0: the full replay above is the
      // only rebuild source — every byte of the store is replay output and
      // the audit judges all of it.)
      handle.hydration = {
        phase: "verifying",
        seq: 0,
        targetSeq: this.relay.latestSeq(workspaceId),
        startedAt: handle.hydration?.startedAt ?? Date.now(),
      };
      if (handle.hydration.targetSeq > 0) await yieldToEventLoop();
      let outcome = await this.auditCreates(handle, workspaceId, 0, replaySkipped);
      if (outcome.violations.length > 0) {
        this.log(
          "error",
          `workspace ${workspaceId}: derived store failed the post-hydration drift audit ` +
            `(${outcome.violations.length} created entities missing) — rebuilding from the log`,
        );
        const rebuilt = await this.rebuildFromLog(handle, workspaceId);
        if (handle.hydration !== null) {
          handle.hydration = { ...handle.hydration, phase: "verifying", seq: 0 };
        }
        outcome = await this.auditCreates(handle, workspaceId, 0, rebuilt.skipped);
      }
      if (outcome.violations.length > 0) {
        handle.diverged = true;
        const first = outcome.violations[0]!;
        this.log(
          "error",
          `workspace ${workspaceId}: derived store DIVERGED from the log — ` +
            `${outcome.violations.length} created entities missing ` +
            `(e.g. ${first.opType} ${(first.payload as Record<string, unknown>).objectId ?? (first.payload as Record<string, unknown>).propertySchemaId ?? "?"}). ` +
            "Reads through this projection are stale; rebuild the derived store " +
            "(stop notees-sync, move derived/<workspaceId>.db aside, start — it rehydrates from the log).",
        );
      } else {
        handle.diverged = false;
        handle.auditedSeq = outcome.throughSeq;
        this.note(
          `workspace ${workspaceId}: derived store hydrated and drift-audited clean ` +
            `(${this.relay.envelopeCount(workspaceId)} envelope(s) in the log, ${replaySkipped.size} pending)`,
        );
      }
    } finally {
      handle.hydration = null;
    }
  }

  /**
   * Enqueue an ingest+apply for the workspace. Resolves with the envelopes
   * actually saved (duplicates ignored) and their summaries.
   */
  apply(workspaceId: string, envelopes: Envelope[]): Promise<ApplyOutcome> {
    const handle = this.handle(workspaceId);
    const task = handle.queue.then(() => this.applyNow(handle, workspaceId, envelopes));
    handle.queue = task.catch(() => undefined);
    return task;
  }

  private applyNow(handle: WorkspaceHandle, workspaceId: string, envelopes: Envelope[]): ApplyOutcome {
    // The poison decision lands BEFORE persistence: an envelope the derived
    // store rejects (a payload-semantic StoreError — e.g. a wrong-typed
    // propertySchema defaultValue) must never sit in the stored log. The
    // persists-then-applies order re-quarantined every such envelope on
    // every future replay (hydration, sweep, fresh-client catch-up).
    // applyMany is one transaction: a mid-batch throw rolls the store back
    // untouched, so a rejected batch leaves no derived state behind either —
    // only the 422 to the writer, whose client-side quarantine owns the op.
    const fresh = envelopes.filter(
      (env) => !this.relay.hasEnvelope(env.id) && !isEncryptedPayload(env.payload),
    );
    let summaries: ChangeSummary[] = [];
    if (fresh.length > 0) {
      summaries = handle.store.applyMany(fresh);
    }
    const { savedIds, seqs } = this.relay.ingest(envelopes);
    if (savedIds.length === 0) {
      return { savedIds, seqs, summaries: [] };
    }
    handle.lastSeq = Math.max(handle.lastSeq, this.relay.latestSeq(workspaceId));
    return { savedIds, seqs, summaries };
  }

  /**
   * Run the self-heal sweep for one workspace NOW (the interval's manual
   * counterpart — admin tooling and tests call this rather than waiting).
   * Serialized on the workspace queue. Returns the post-sweep watermark.
   */
  sweepNow(workspaceId: string): Promise<{ lastSeq: number; pending: number }> {
    const handle = this.handle(workspaceId);
    const task = handle.queue.then(async () => {
      await this.replaySince(handle, workspaceId, handle.lastSeq);
      return { lastSeq: handle.lastSeq, pending: handle.pending };
    });
    handle.queue = task.catch(() => ({ lastSeq: 0, pending: 0 }));
    return task;
  }

  /**
   * The convergence snapshot the admin surface reports: how far the open
   * handle has applied the log, how many envelopes are pending skips, and
   * the drift-audit state (`diverged` latches when created entities the
   * log guarantees are missing from the projection even after a heal —
   * reads through this server are stale until the derived store rebuilds).
   * Read-only (no sweep trigger — sweepNow is the explicit nudge).
   */
  convergence(workspaceId: string): {
    hydrated: boolean;
    hydration: HydrationProgress | null;
    lastSeq: number;
    latestSeq: number;
    pending: number;
    appliedCount: number;
    auditedSeq: number;
    diverged: boolean;
  } {
    const handle = this.handle(workspaceId);
    return {
      hydrated: handle.hydrated,
      hydration: handle.hydration,
      lastSeq: handle.lastSeq,
      latestSeq: this.relay.latestSeq(workspaceId),
      pending: handle.pending,
      appliedCount: (
        handle.store.database.prepare("SELECT COUNT(*) AS n FROM applied_envelope").get() as {
          n: number;
        }
      ).n,
      auditedSeq: handle.auditedSeq,
      diverged: handle.diverged,
    };
  }

  /**
   * Read access: awaits the workspace's hydration before handing out the
   * store, so a cold boot or a rebuild never serves a half-replayed graph.
   * Readiness polling uses `convergence()` instead (never awaits).
   */
  async storeFor(workspaceId: string): Promise<Store> {
    const handle = this.handle(workspaceId);
    await handle.queue;
    return handle.store;
  }

  isHydrated(workspaceId: string): boolean {
    return this.handle(workspaceId).hydrated;
  }

  /**
   * Drop a workspace's derived projection so the next touch rehydrates it
   * from the log (snapshot restore + replay + audits) — the operator/owner
   * remedy for a wedged or poisoned projection. Closes and forgets the open
   * handle, deletes the derived file, and bumps nothing else: the log is the
   * authority, the projection is disposable by construction.
   */
  async rebuildProjection(workspaceId: string): Promise<void> {
    this.note(
      `workspace ${workspaceId}: projection rebuild requested — derived store drops; the next touch rehydrates from the log`,
    );
    const handle = this.handles.get(workspaceId);
    if (handle !== undefined) {
      if (handle.sweepTimer !== undefined) clearInterval(handle.sweepTimer);
      await handle.queue.catch(() => undefined);
      handle.store.close();
      this.handles.delete(workspaceId);
    }
    try {
      unlinkSync(this.pathFor(workspaceId));
    } catch {
      // No derived file — the next touch hydrates from scratch either way.
    }
  }

  /** Drop a workspace's derived handle and database file (workspace deletion). */
  async drop(workspaceId: string): Promise<void> {
    const handle = this.handles.get(workspaceId);
    if (handle !== undefined) {
      if (handle.sweepTimer !== undefined) clearInterval(handle.sweepTimer);
      await handle.queue.catch(() => undefined);
      handle.store.close();
      this.handles.delete(workspaceId);
    }
    try {
      unlinkSync(this.pathFor(workspaceId));
    } catch {
      // File already gone — nothing to unlink.
    }
  }

  /**
   * A consistent byte image of a workspace's derived store: drain the
   * workspace's write queue, then an online backup of the LIVE database to a
   * temp file under the derived dir (better-sqlite3's backup API — a plain
   * file copy could tear mid-write). Throws when the workspace has no
   * derived store file or carries no node rows (nothing to clone).
   */
  async snapshotImage(workspaceId: string): Promise<Buffer> {
    let handle = this.handles.get(workspaceId);
    if (handle === undefined) {
      if (!existsSync(this.pathFor(workspaceId))) {
        throw new WorkspaceImageError(
          "no_store_file",
          `workspace ${workspaceId} has no derived store — nothing to snapshot`,
          422,
        );
      }
      handle = this.handle(workspaceId);
    }
    await handle.queue.catch(() => undefined);
    const nodeCount = (
      handle.store.database.prepare("SELECT COUNT(*) AS n FROM node").get() as { n: number }
    ).n;
    if (nodeCount === 0) {
      throw new WorkspaceImageError(
        "empty_workspace",
        `workspace ${workspaceId} has no nodes — nothing to snapshot`,
        422,
      );
    }
    mkdirSync(this.derivedDir, { recursive: true });
    const tempPath = join(this.derivedDir, `.image-${workspaceId}-${uuidv7()}.tmp.db`);
    try {
      try {
        unlinkSync(tempPath);
      } catch {
        // Fresh temp name — nothing to unlink.
      }
      // `database` is the store package's backend-neutral wrapper; the
      // server always runs the better-sqlite3 file backend, whose raw
      // connection's backup API takes the consistent online snapshot.
      const wrapped = handle.store.database as unknown as { raw?: Db };
      if (wrapped.raw === undefined || typeof wrapped.raw.backup !== "function") {
        throw new Error("workspace store is not backed by better-sqlite3 — cannot snapshot");
      }
      await wrapped.raw.backup(tempPath);
      return readFileSync(tempPath);
    } finally {
      try {
        unlinkSync(tempPath);
      } catch {
        // Temp already gone — nothing to unlink.
      }
    }
  }

  /**
   * Install a snapshot image (serialized @notees/store bytes, usually cloned
   * from another workspace) as this workspace's derived store file, rewriting
   * every workspace_id row to `workspaceId`. The workspace must be
   * ENVELOPE-EMPTY: the next storeFor hydrates by restoring the snapshot, and
   * that fast path only fires while the log is empty (up_to_seq >= maxSeq).
   * Refuses when a handle is open here (the live store would shadow the file)
   * or the relay log already carries envelopes. Opens nothing — the next
   * storeFor hydrates from the file. A stale derived file from a previous
   * process is overwritten.
   */
  installImage(workspaceId: string, bytes: Buffer): { nodeCount: number } {
    if (this.handles.has(workspaceId)) {
      throw new WorkspaceImageError(
        "workspace_open",
        `workspace ${workspaceId} has an open derived store in this process — drop it before installing an image`,
        409,
      );
    }
    if (this.relay.envelopeCount(workspaceId) > 0) {
      throw new WorkspaceImageError(
        "workspace_not_empty",
        `workspace ${workspaceId} already has a relay log — images only install into envelope-empty workspaces`,
        409,
      );
    }
    if (bytes.length < SQLITE_MAGIC.length || !bytes.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
      throw new WorkspaceImageError(
        "invalid_image",
        "image is not a serialized @notees/store database (bad SQLite magic)",
        422,
      );
    }
    mkdirSync(this.derivedDir, { recursive: true });
    const tempPath = join(this.derivedDir, `.install-${workspaceId}-${uuidv7()}.tmp.db`);
    let nodeCount = 0;
    try {
      writeFileSync(tempPath, bytes);
      const db = new Database(tempPath);
      try {
        rewriteImageWorkspaceId(db, workspaceId);
        nodeCount = (db.prepare("SELECT COUNT(*) AS n FROM node").get() as { n: number }).n;
        // Seed-parity gate (INSIDE the open connection): the image becomes the
        // workspace's derived baseline — a clone/import must not propagate a
        // seed-incomplete lineage into a fresh workspace (the 
        // seed-loss incident).
        const parity = seedParityMissing(db);
        if (!seedParityOk(parity)) {
          throw new WorkspaceImageError(
            "invalid_image",
            `image failed the seed-parity gate: ${seedParitySummary(parity)} — refusing to install a seed-incomplete workspace image`,
            422,
          );
        }
      } catch (error) {
        if (error instanceof WorkspaceImageError) throw error;
        throw new WorkspaceImageError(
          "invalid_image",
          `image is not a @notees/store database with a node table: ${
            error instanceof Error ? error.message : String(error)
          }`,
          422,
        );
      } finally {
        db.close();
      }
      if (nodeCount === 0) {
        throw new WorkspaceImageError(
          "invalid_image",
          "image carries no node rows — refusing to install an empty workspace image",
          422,
        );
      }
      try {
        unlinkSync(this.pathFor(workspaceId));
      } catch {
        // No stale file — nothing to unlink.
      }
      renameSync(tempPath, this.pathFor(workspaceId));
    } finally {
      try {
        unlinkSync(tempPath);
      } catch {
        // Installed (renamed) or already removed — nothing to clean.
      }
    }
    return { nodeCount };
  }

  async close(): Promise<void> {
    for (const handle of this.handles.values()) {
      if (handle.sweepTimer !== undefined) clearInterval(handle.sweepTimer);
      await handle.queue.catch(() => undefined);
      handle.store.close();
    }
    this.handles.clear();
  }
}
