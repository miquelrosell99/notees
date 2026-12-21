/**
 * Outbox: the local write-ahead queue the sync engine pushes from.
 * State machine: pending → in_flight → acknowledged (row deleted in the ack
 * commit) / failed (retry scheduled) / quarantined (ONLY deterministic 4xx
 * isolated by bisection — never transient/auth/429 failures).
 *
 * `in_flight` is a lease, never a resting state: constructing an `Outbox` over
 * a durable `OutboxPersistence` resets every persisted `in_flight` row back
 * to `pending` immediately. Every mutation writes through to
 * `OutboxPersistence` BEFORE mutating the in-memory index, so a storage throw
 * never leaves memory claiming state that was not committed to disk.
 */

import type { Envelope } from "@notees/protocol";

import type { OutboxStatusCounts } from "./types.js";
import type {
  OutboxErrorClass,
  OutboxPersistence,
  OutboxState,
  PersistedOutboxRow,
} from "./outbox-persistence.js";

export type { OutboxState } from "./outbox-persistence.js";

export interface OutboxEntry {
  envelope: Envelope;
  state: OutboxState;
  /** Incremented when the entry is marked in_flight. */
  attemptCount: number;
  /** ms epoch; null = due now (pending) or unscheduled (quarantined). */
  nextRetryAt: number | null;
  lastError: string | null;
  errorClass?: OutboxErrorClass | null;
  createdAt?: number;
}

interface InternalEntry {
  envelope: Envelope;
  state: OutboxState;
  attemptCount: number;
  nextRetryAt: number | null;
  lastError: string | null;
  errorClass: OutboxErrorClass | null;
  createdAt: number;
}

export interface OutboxOptions {
  persistence?: OutboxPersistence;
  now?: () => number;
  /** Random source in [0, 1) for backoff jitter (0.5 = exact ladder rung). */
  random?: () => number;
}

export class Outbox {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly parked = new Map<string, InternalEntry>();
  private readonly persistence: OutboxPersistence | undefined;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(options: OutboxOptions = {}) {
    this.persistence = options.persistence;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    if (this.persistence !== undefined) this.loadFromPersistence();
  }

  private static fromPersisted(row: PersistedOutboxRow): InternalEntry {
    return {
      envelope: row.envelope,
      state: row.state,
      attemptCount: row.attemptCount,
      nextRetryAt: row.nextRetryAt,
      lastError: row.lastError,
      errorClass: row.errorClass,
      createdAt: row.createdAt,
    };
  }

  private static toPersisted(entry: InternalEntry, parked: boolean): PersistedOutboxRow {
    return {
      envelope: entry.envelope,
      state: entry.state,
      attemptCount: entry.attemptCount,
      nextRetryAt: entry.nextRetryAt,
      lastError: entry.lastError,
      errorClass: entry.errorClass,
      createdAt: entry.createdAt,
      parked,
    };
  }

  private loadFromPersistence(): void {
    if (this.persistence === undefined) return;
    this.entries.clear();
    this.parked.clear();
    const rows = this.persistence.loadAll();
    const leaseReset: PersistedOutboxRow[] = [];
    for (const row of rows) {
      if (row.state === "acknowledged") continue;
      const entry = Outbox.fromPersisted(row);
      if (entry.state === "in_flight") {
        // Crash/close left a lease open: return it to pending immediately.
        entry.state = "pending";
        entry.nextRetryAt = null;
        leaseReset.push(Outbox.toPersisted(entry, row.parked));
      }
      if (row.parked) this.parked.set(entry.envelope.id, entry);
      else this.entries.set(entry.envelope.id, entry);
    }
    if (leaseReset.length > 0) this.persistence.save(leaseReset);
  }

  /** Re-read durable rows from persistence (after out-of-band migration inserts). */
  reloadFromPersistence(): void {
    if (this.persistence === undefined) return;
    this.loadFromPersistence();
  }

  private persistSave(entries: readonly InternalEntry[], parked: boolean): void {
    if (this.persistence === undefined || entries.length === 0) return;
    this.persistence.save(entries.map((entry) => Outbox.toPersisted(entry, parked)));
  }

  private persistDelete(ids: readonly string[]): void {
    if (this.persistence === undefined || ids.length === 0) return;
    this.persistence.delete(ids);
  }

  /** Track an envelope; false when the id is already tracked (idempotent enqueue). Persists before returning. */
  add(envelope: Envelope): boolean {
    return this.addMany([envelope]).length > 0;
  }

  /** Add many new envelopes in ONE durable transaction; returns the ids that were newly added. */
  addMany(envelopes: readonly Envelope[]): string[] {
    const added: InternalEntry[] = [];
    const seen = new Set<string>();
    for (const envelope of envelopes) {
      if (seen.has(envelope.id) || this.entries.has(envelope.id) || this.parked.has(envelope.id)) continue;
      seen.add(envelope.id);
      added.push({
        envelope,
        state: "pending",
        attemptCount: 0,
        nextRetryAt: null,
        lastError: null,
        errorClass: null,
        createdAt: this.now(),
      });
    }
    this.persistSave(added, false);
    for (const entry of added) this.entries.set(entry.envelope.id, entry);
    return added.map((entry) => entry.envelope.id);
  }

  /** Remove tracked rows unconditionally (used to roll back local authoring guard failures). */
  remove(ids: readonly string[]): void {
    this.persistDelete(ids);
    for (const id of ids) {
      this.entries.delete(id);
      this.parked.delete(id);
    }
  }

  has(id: string): boolean {
    return this.entries.has(id) || this.parked.has(id);
  }

  get(id: string): OutboxEntry | undefined {
    const entry = this.entries.get(id) ?? this.parked.get(id);
    return entry === undefined ? undefined : { ...entry };
  }

  /** Authoritative tracked state for an id, distinguishing parked rows; null = not tracked (acked or never enqueued). */
  stateOf(id: string): { state: OutboxState; parked: boolean } | null {
    const active = this.entries.get(id);
    if (active !== undefined) return { state: active.state, parked: false };
    const parked = this.parked.get(id);
    if (parked !== undefined) return { state: parked.state, parked: true };
    return null;
  }

  /**
   * Pushable entries: pending, or failed whose backoff has elapsed, ordered by
   * (hlc physical, logical, createdAt, id). `in_flight` rows hold an active
   * lease in this process and are excluded unless `includeInFlight` is passed.
   * `ignoreRetryBackoff` treats every failed row as due (the ack barrier's
   * force-drain — a fresh failure's backoff must not mask the write).
   */
  due(now: number, options: { includeInFlight?: boolean; ignoreRetryBackoff?: boolean } = {}): OutboxEntry[] {
    const due: InternalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state === "pending") due.push(entry);
      else if (entry.state === "in_flight" && options.includeInFlight === true) due.push(entry);
      else if (entry.state === "failed" && (options.ignoreRetryBackoff === true || (entry.nextRetryAt !== null && entry.nextRetryAt <= now))) {
        due.push(entry);
      }
    }
    due.sort(
      (a, b) =>
        a.envelope.hlc.physical - b.envelope.hlc.physical ||
        a.envelope.hlc.logical - b.envelope.hlc.logical ||
        a.createdAt - b.createdAt ||
        (a.envelope.id < b.envelope.id ? -1 : a.envelope.id > b.envelope.id ? 1 : 0),
    );
    return due.map((entry) => ({ ...entry }));
  }

  markInFlight(ids: string[]): void {
    const updated: InternalEntry[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry || entry.state === "quarantined" || entry.state === "acknowledged") continue;
      updated.push({
        ...entry,
        state: "in_flight",
        attemptCount: entry.attemptCount + 1,
        nextRetryAt: null,
      });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
  }

  /**
   * Release every open `in_flight` lease back to `pending` (due immediately).
   * Called when a push round aborts on a transient failure so unsent sibling
   * chunks that were leased ahead of bisection never strand as `in_flight`.
   */
  releaseInFlight(): number {
    const updated: InternalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state !== "in_flight") continue;
      updated.push({ ...entry, state: "pending", nextRetryAt: null });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
    return updated.length;
  }

  /** Acknowledged envelopes leave the outbox in one local bookkeeping commit. */
  markAcknowledged(ids: string[]): void {
    this.persistDelete(ids);
    for (const id of ids) {
      this.entries.delete(id);
      this.parked.delete(id);
    }
  }

  /**
   * Schedule a transient/auth/429 retry — NEVER quarantines. Rate limits honor
   * Retry-After (60s fallback, min 1s) with zero jitter. Other transient
   * classes use the retryDelaysMs ladder with the last rung as the cap and
   * `[0.8, 1.2)` jitter (`random = 0.5` yields the exact rung). Returns an
   * empty quarantine list for interface compatibility.
   */
  markFailed(
    ids: string[],
    message: string,
    now: number,
    retryDelaysMs: readonly number[],
    options: {
      errorClass?: OutboxErrorClass;
      rateLimited?: boolean;
      retryAfterMs?: number | undefined;
    } = {},
  ): string[] {
    const ladder = retryDelaysMs.length > 0 ? retryDelaysMs : [5_000];
    const cap = ladder[ladder.length - 1]!;
    const rateLimited = options.rateLimited === true || options.errorClass === "rate_limited";
    const updated: InternalEntry[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry || entry.state === "quarantined" || entry.state === "acknowledged") continue;
      let nextRetryAt: number;
      if (rateLimited) {
        nextRetryAt = now + Math.max(1_000, options.retryAfterMs ?? 60_000);
      } else {
        const idx = Math.min(Math.max(0, entry.attemptCount - 1), ladder.length - 1);
        const base = ladder[idx]!;
        const jitter = 0.8 + 0.4 * this.random();
        nextRetryAt = now + Math.min(cap, Math.max(0, Math.round(base * jitter)));
      }
      updated.push({
        ...entry,
        state: "failed",
        nextRetryAt,
        lastError: message,
        errorClass: options.errorClass ?? entry.errorClass ?? "network",
      });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
    return [];
  }

  /** Defer retry to a fixed time without exhausting a retry budget. */
  scheduleRetry(ids: string[], message: string, nextRetryAt: number, errorClass?: OutboxErrorClass): void {
    const updated: InternalEntry[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry || entry.state === "acknowledged") continue;
      updated.push({
        ...entry,
        state: "failed",
        lastError: message,
        nextRetryAt,
        errorClass: errorClass ?? entry.errorClass ?? "local_guard",
      });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
  }

  /**
   * Quarantine ONLY envelopes that were individually rejected with a
   * deterministic 4xx after bisection (or explicit caller quarantine).
   */
  markQuarantined(ids: string[], message: string, errorClass: OutboxErrorClass = "validation"): string[] {
    const quarantinedIds: string[] = [];
    const updated: InternalEntry[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry || entry.state === "quarantined" || entry.state === "acknowledged") continue;
      quarantinedIds.push(id);
      updated.push({
        ...entry,
        state: "quarantined",
        nextRetryAt: null,
        lastError: message,
        errorClass,
      });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
    return quarantinedIds;
  }

  /** Clear backoff on all `failed` rows so an explicit sync-now retries them immediately (never touches quarantined rows). */
  retryFailedNow(): number {
    const updated: InternalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state !== "failed") continue;
      updated.push({ ...entry, state: "pending", nextRetryAt: null });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
    return updated.length;
  }

  /** Move quarantined entries back to pending (explicit user action only). */
  requeueQuarantined(ids?: readonly string[]): number {
    const filter = ids === undefined ? null : new Set(ids);
    const updated: InternalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state !== "quarantined") continue;
      if (filter !== null && !filter.has(entry.envelope.id)) continue;
      updated.push({
        ...entry,
        state: "pending",
        attemptCount: 0,
        nextRetryAt: null,
        lastError: null,
        errorClass: null,
      });
    }
    this.persistSave(updated, false);
    for (const entry of updated) this.entries.set(entry.envelope.id, entry);
    return updated.length;
  }

  /** Discard quarantined entries explicitly by id (or all quarantined rows when omitted). */
  discardQuarantined(ids?: readonly string[]): number {
    const toDelete: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state !== "quarantined") continue;
      if (ids !== undefined && !ids.includes(entry.envelope.id)) continue;
      toDelete.push(entry.envelope.id);
    }
    this.remove(toDelete);
    return toDelete.length;
  }

  /** Park every un-acknowledged active envelope before a server-restore wipe (durable flag). */
  parkUnsent(): number {
    const moved: InternalEntry[] = [];
    for (const entry of this.entries.values()) {
      moved.push({ ...entry, state: "pending", nextRetryAt: null });
    }
    this.persistSave(moved, true);
    for (const entry of moved) {
      this.entries.delete(entry.envelope.id);
      this.parked.set(entry.envelope.id, entry);
    }
    return moved.length;
  }

  /** Re-push support: parked envelopes return to the outbox as pending. */
  requeueParked(): number {
    const moved: InternalEntry[] = [];
    for (const entry of this.parked.values()) {
      moved.push({ ...entry, state: "pending", nextRetryAt: null });
    }
    this.persistSave(moved, false);
    for (const entry of moved) {
      this.parked.delete(entry.envelope.id);
      this.entries.set(entry.envelope.id, entry);
    }
    return moved.length;
  }

  /** Everything not yet server-acknowledged (outbox + parked), including quarantined rows. */
  unacknowledgedEnvelopes(): Envelope[] {
    const envelopes = [...this.entries.values()].map((entry) => entry.envelope);
    for (const entry of this.parked.values()) envelopes.push(entry.envelope);
    return envelopes;
  }

  /** Unacknowledged, non-quarantined envelope ids (pending/failed/in-flight/parked). */
  pendingIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state !== "quarantined") ids.push(entry.envelope.id);
    }
    for (const entry of this.parked.values()) {
      if (entry.state !== "quarantined") ids.push(entry.envelope.id);
    }
    return ids;
  }

  /** Quarantined local outbox envelope ids. */
  quarantinedIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state === "quarantined") ids.push(entry.envelope.id);
    }
    for (const entry of this.parked.values()) {
      if (entry.state === "quarantined") ids.push(entry.envelope.id);
    }
    return ids;
  }

  /** Live active outbox entry snapshots (copies; excludes parked rows). */
  list(): OutboxEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  counts(): OutboxStatusCounts {
    const counts: OutboxStatusCounts = { pending: 0, failed: 0, quarantined: 0 };
    for (const entry of this.entries.values()) {
      if (entry.state === "pending" || entry.state === "in_flight") counts.pending += 1;
      else if (entry.state === "failed") counts.failed += 1;
      else if (entry.state === "quarantined") counts.quarantined += 1;
    }
    return counts;
  }

  parkedCount(): number {
    return this.parked.size;
  }
}
