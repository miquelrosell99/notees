/**
 * Server context: the single object every route/plugin shares — config,
 * relay log, workspace stores, the envelope factory, the WS bus, and the
 * rate limiters. All writes flow through `ingestBatch` (relay /batch, WS
 * batch frames, and the object/assets API share this one path).
 */

import { randomBytes } from "node:crypto";

import { Clock } from "@notees/protocol";
import type { Envelope } from "@notees/protocol";

import type { ServerConfig } from "./config.js";
import { actorIdForKey, defaultWorkspaceId, type Principal } from "./identity.js";
import { AuthStorage, AccountLockout, hashPassword } from "./auth.js";
import { EnvelopeFactory } from "./envelope-factory.js";
import { AppError } from "./errors.js";
import { IdempotencyStore } from "./idempotency.js";
import { FixedWindowLimiter } from "./rate-limit.js";
import { RelayStorage } from "./relay-storage.js";
import { KosyncStorage } from "./routes-kosync.js";
import { PluginRegistry } from "./routes-plugins.js";
import { ResolveCache } from "./resolve-source.js";

import { ShareEnvelopeStorage } from "./share-envelope.js";
import { SharedSpaceStorage } from "./shared-spaces.js";
import { CalendarSubscriptionStorage } from "./calendar-subscriptions.js";
import { CalendarFeedStorage } from "./calendar-feeds.js";
import { EditLeaseStorage } from "./edit-leases.js";
import { ExternalRefStorage } from "./external-refs.js";
import { SubscriptionBus } from "./bus.js";
import { TicketStore } from "./tickets.js";
import { WorkflowStorage } from "./workflows.js";
import { WorkspaceManager } from "./workspace-store.js";
import { WorkspaceWriteCoordinator } from "./workspace-writes.js";
import { isEncryptedPayload } from "@notees/protocol";

export interface IngestOutcome {
  savedIds: string[];
  seqs: Record<string, number>;
}

export class ServerContext {
  readonly actorId: string;
  readonly clock: Clock;
  readonly relay: RelayStorage;
  readonly auth: AuthStorage;
  /** The inert plugin-manifest registry (runtime parked). */
  readonly plugins: PluginRegistry;
  /** KOReader progress-sync (kosync) credentials + progress rows. */
  readonly kosync: KosyncStorage;
  /** Digest-only share envelopes, transactional artifact claims, and audit. */
  readonly shareEnvelope: ShareEnvelopeStorage;
  readonly sharedSpaces: SharedSpaceStorage;
  /** One-way iCal calendar subscriptions (server coordination — the shares ruling). */
  readonly calendars: CalendarSubscriptionStorage;
  /** Read-only public ICS calendar feeds (server coordination — digest-only
   *  tokens; calendar-feeds.ts owns the capability contract). */
  readonly calendarFeeds: CalendarFeedStorage;
  /** The shared external-identifier ↔ node mapping every connection-style
   *  integration consumes (calendar subscriptions first; the designed
   *  plugin-runtime service — external-refs.ts). */
  readonly externalRefs: ExternalRefStorage;
  /**
   * Advisory same-block edit leases (server coordination, never op-log
   * state): ephemeral per-device "editing now" hints that only drive the
   * web client's peer-editing notice — writes are never refused over them
   * (edit-leases.ts).
   */
  readonly editLeases: EditLeaseStorage;
  /**
   * The metadata-resolver cache (GET /api/resolve egress): normalized
   * identifier → unified record, 24 h TTL. Server state, not log state
   * (the prefs/shares/plugins ruling) — the cache never changes the answer
   * a fresh fetch would give, it only avoids repeating the egress.
   */
  readonly resolverCache: ResolveCache;
  /**
   * Workflow rules + run audit (issue #13, server coordination state like
   * prefs/shares/plugins). The engine evaluates every ingest; its action
   * envelopes are ordinary ops by a server actor (client "rules-engine").
   */
  readonly workflows: WorkflowStorage;
  readonly lockout: AccountLockout;
  readonly workspaces: WorkspaceManager;
  readonly workspaceWrites: WorkspaceWriteCoordinator;
  readonly factory: EnvelopeFactory;
  readonly bus: SubscriptionBus;
  readonly limiters: {
    relayBatch: FixedWindowLimiter;
    global: FixedWindowLimiter;
    login: FixedWindowLimiter;
    /** Advisory edit-lease routes, keyed per (workspace, device). */
    editLease: FixedWindowLimiter;
  };
  /** Idempotency-Key → first-successful-response replay store. */
  readonly idempotency: IdempotencyStore;
  /** Short-lived single-use WS admission tickets (WIRE.md §2). */
  readonly tickets: TicketStore;
  readonly defaultWorkspace: string;
  readonly serverVersion: string;
  /**
   * Hash of a random unreachable password: the login endpoint verifies
   * against it when the email is unknown so response time reveals nothing.
   */
  dummyPasswordHash = "";

  constructor(readonly config: ServerConfig, serverVersion = "dev") {
    this.actorId = actorIdForKey(config.apiKey);
    this.serverVersion = serverVersion;
    this.relay = new RelayStorage(
      `${config.dataDir}/relay.db`,
      `${config.dataDir}/snapshots`,
    );
    this.shareEnvelope = new ShareEnvelopeStorage(`${config.dataDir}/relay.db`);
    this.sharedSpaces = new SharedSpaceStorage(`${config.dataDir}/relay.db`);
    this.auth = new AuthStorage(`${config.dataDir}/relay.db`, this.shareEnvelope);
    this.plugins = new PluginRegistry(`${config.dataDir}/relay.db`);
    this.kosync = new KosyncStorage(`${config.dataDir}/relay.db`);
    this.calendars = new CalendarSubscriptionStorage(`${config.dataDir}/relay.db`);
    this.calendarFeeds = new CalendarFeedStorage(`${config.dataDir}/relay.db`);
    this.externalRefs = new ExternalRefStorage(`${config.dataDir}/relay.db`);
    this.editLeases = new EditLeaseStorage(`${config.dataDir}/relay.db`);
    this.resolverCache = new ResolveCache(`${config.dataDir}/relay.db`);
    this.lockout = new AccountLockout();
    // Seed the device clock from the log so server-stamped HLCs never regress
    // across restarts.
    this.clock = new Clock("notees-server", this.relay.globalMaxHlc());
    this.workspaces = new WorkspaceManager(this.relay, `${config.dataDir}/derived`);
    this.workspaceWrites = new WorkspaceWriteCoordinator();
    this.factory = new EnvelopeFactory(this.clock, this.actorId);
    // rule STORAGE stays (coordination data — CRUD + run audit),
    // but post-ingest probe evaluation retires: the server serves no content
    // reads, and criteria probes were derived-store reads. Client-side
    // evaluation is recorded debt (no web rule shapes exist to port — the
    // fallback ruling).
    this.workflows = new WorkflowStorage(`${config.dataDir}/relay.db`);
    this.bus = new SubscriptionBus();
    this.limiters = {
      relayBatch: new FixedWindowLimiter(),
      global: new FixedWindowLimiter(),
      login: new FixedWindowLimiter(),
      editLease: new FixedWindowLimiter(),
    };
    this.idempotency = new IdempotencyStore();
    this.tickets = new TicketStore(config.wsTicketTtlMs);
    this.defaultWorkspace = defaultWorkspaceId();
    // Member grants still have a retained authorization table; its envelope
    // backfill is idempotent and carries no capability tokens or artifacts.
    this.shareEnvelope.backfillGrants(this.auth.listAllGrants());
    void hashPassword(randomBytesForDummy()).then((hash) => {
      this.dummyPasswordHash = hash;
    });
  }

  /**
   * The one write path: apply to the derived store FIRST (a payload-semantic
   * rejection throws before anything persists — a poison envelope never
   * enters the stored log), then persist to the relay log, then broadcast to
   * WS subscribers. (workflow probes retired — rules
   * are storage-only until the client-side evaluator lands.)
   * `envelopes` may span workspaces (grouped here); per-workspace rate
   * accounting is charged per envelope on client-authorized ingests only.
   */
  async ingestBatch(envelopes: Envelope[], principal?: Principal, expectedEpoch?: number): Promise<IngestOutcome> {
    return this.ingestInternal(envelopes, principal, expectedEpoch);
  }

  private assertEncryptedEnvelopesRequired(workspaceId: string, envelopes: Envelope[]): void {
    if (this.auth.workspaceKeyStatus(workspaceId) === "missing" && !this.relay.isSealedWorkspace(workspaceId)) return;
    if (envelopes.some((envelope) => !isEncryptedPayload(envelope.payload))) {
      throw new AppError(
        409,
        "e2ee_required",
        "workspace is end-to-end encrypted — plaintext envelope ingest is refused; write through a keyed client",
      );
    }
  }

  private assertCurrentEnvelopeEpochs(workspaceId: string, envelopes: Envelope[]): void {
    const currentEpoch = this.auth.currentKeyEpoch(workspaceId);
    for (const envelope of envelopes) {
      if (!isEncryptedPayload(envelope.payload)) continue;
      const keyEpoch = envelope.keyEpoch ?? 0;
      if (keyEpoch !== currentEpoch || (currentEpoch > 0 && envelope.keyEpoch === undefined)) {
        throw new AppError(
          409,
          "conflict",
          `sealed envelope keyEpoch ${envelope.keyEpoch ?? "absent"} does not match current workspace epoch ${currentEpoch}`,
        );
      }
    }
  }

  private assertWriter(workspaceId: string, principal?: Principal): void {
    if (principal === undefined || principal.kind !== "user") return;
    const role = this.auth.membership(workspaceId, principal.userId);
    if (role === null) throw new AppError(403, "forbidden", "you are not a member of this workspace");
    if (role === "reader") throw new AppError(403, "forbidden", "readers cannot write workspace content");
  }

  private async ingestInternal(envelopes: Envelope[], principal?: Principal, expectedEpoch?: number): Promise<IngestOutcome> {
    const groups = new Map<string, Envelope[]>();
    for (const env of envelopes) {
      const group = groups.get(env.workspaceId);
      if (group !== undefined) group.push(env);
      else groups.set(env.workspaceId, [env]);
    }
    const savedIds: string[] = [];
    const seqs: Record<string, number> = {};
    for (const [workspaceId, group] of groups) {
      if (
        !this.limiters.relayBatch.tryAcquire(
          `relay:batch:${workspaceId}`,
          group.length,
          this.config.relayBatchPerMinute,
        )
      ) {
        throw new AppError(
          429,
          "rate_limited",
          `relay batch rate limit exceeded (${this.config.relayBatchPerMinute} envelopes/min/workspace)`,
        );
      }
      const fresh = group.filter((envelope) => !this.relay.hasEnvelope(envelope.id));
      if (fresh.length === 0) continue;
      const outcome = await this.workspaceWrites.runExclusive(workspaceId, async () => {
        this.assertWriter(workspaceId, principal);
        if (expectedEpoch !== undefined && this.auth.currentKeyEpoch(workspaceId) !== expectedEpoch) {
          throw new AppError(409, "conflict", `write keyEpoch ${expectedEpoch} no longer matches the current workspace epoch`);
        }
        const stillFresh = fresh.filter((envelope) => !this.relay.hasEnvelope(envelope.id));
        this.assertEncryptedEnvelopesRequired(workspaceId, stillFresh);
        this.assertCurrentEnvelopeEpochs(workspaceId, stillFresh);
        if (stillFresh.length === 0) return { savedIds: [], seqs: {}, summaries: [] };
        return this.workspaces.apply(workspaceId, stillFresh);
      });
      if (outcome.savedIds.length > 0) {
        const committedById = new Set(outcome.savedIds);
        const committed = fresh.filter((env) => committedById.has(env.id));
        const deletedNodeIds = committed
          .filter((env) => env.opType === "object.delete" || env.opType === "trash.empty")
          .flatMap((env) => env.affectedNodeIds);
        if (deletedNodeIds.length > 0) {
          this.shareEnvelope.revokeDeletedNodes(workspaceId, deletedNodeIds);
        }
        this.bus.broadcast(
          workspaceId,
          JSON.stringify({
            type: "ops",
            wsProtocolVersion: 2,
            envelopes: committed,
            seqs: outcome.seqs,
          }),
        );
        savedIds.push(...outcome.savedIds);
        Object.assign(seqs, outcome.seqs);
      }
    }
    return { savedIds, seqs };
  }

  /** Stamp a server-side envelope and push it through the one write path. */
  async submit(input: {
    workspaceId: string;
    opType: string;
    payload: Record<string, unknown>;
    affectedNodeIds?: string[];
    client?: string;
    principal?: Principal;
    keyEpoch?: number;
  }): Promise<{ envelope: Envelope; outcome: IngestOutcome }> {
    const envelope = this.factory.make(input);
    const outcome = await this.ingestBatch([envelope], input.principal, input.keyEpoch);
    return { envelope, outcome };
  }

  async close(): Promise<void> {
    await this.workspaces.close();
    this.plugins.close();
    this.shareEnvelope.close();
    this.sharedSpaces.close();
    this.calendars.close();
    this.calendarFeeds.close();
    this.externalRefs.close();
    this.editLeases.close();
    this.resolverCache.close();
    this.workflows.close();
    this.auth.close();
    this.relay.close();
  }
}

function randomBytesForDummy(): string {
  return randomBytes(24).toString("base64url");
}
