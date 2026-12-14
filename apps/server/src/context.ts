/**
 * Server context: the single object every route/plugin shares — config,
 * relay log, auth/coordination stores, the WS bus, and the rate limiters.
 *
 * The server is a ZERO-KNOWLEDGE relay: it holds NO derived workspace
 * projection (E2EE is the only mode; plaintext projections live exclusively
 * on keyed clients). Every accepted envelope is already sealed (`$e`); the
 * one write path validates + authorizes, persists to the relay log, and
 * broadcasts the `ops` frame.
 */

import { randomBytes } from "node:crypto";

import type { Envelope } from "@notees/protocol";

import type { ServerConfig } from "./config.js";
import { actorIdForKey, defaultWorkspaceId } from "./identity.js";
import { AuthStorage, AccountLockout, hashPassword } from "./auth.js";
import { AppError } from "./errors.js";
import { IdempotencyStore } from "./idempotency.js";
import { FixedWindowLimiter } from "./rate-limit.js";
import { RelayStorage } from "./relay-storage.js";
import { PluginRegistry } from "./routes-plugins.js";
import { ResolveCache } from "./resolve-source.js";

import { ShareEnvelopeStorage } from "./share-envelope.js";
<<<<<<< HEAD
import { ShareStorage } from "./shares.js";
=======
import { CalendarSubscriptionStorage } from "./calendar-subscriptions.js";
import { CalendarFeedStorage } from "./calendar-feeds.js";
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
import { EditLeaseStorage } from "./edit-leases.js";
import { ExternalRefStorage } from "./external-refs.js";
import { SubscriptionBus } from "./bus.js";
import { TicketStore } from "./tickets.js";
import { WorkflowStorage } from "./workflows.js";

export interface IngestOutcome {
  savedIds: string[];
  seqs: Record<string, number>;
}

export class ServerContext {
  readonly actorId: string;
  readonly relay: RelayStorage;
  readonly auth: AuthStorage;
  /** The inert plugin-manifest registry (runtime parked). */
  readonly plugins: PluginRegistry;
<<<<<<< HEAD
  /** Read-only public share tokens (server coordination). */
  readonly shares: ShareStorage;
  /**
   * The unified share envelope + audit: one table for all three share kinds
   * (digest-only tokens, CHECK-constrained shapes) plus the
   * privacy-contracted audit trail.
   */
=======
  /** KOReader progress-sync (kosync) credentials + progress rows. */
  readonly kosync: KosyncStorage;
  /** Digest-only share envelopes, transactional artifact claims, and audit. */
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
  readonly shareEnvelope: ShareEnvelopeStorage;
  /** The shared external-identifier ↔ node mapping every connection-style
   *  integration consumes (calendar subscriptions first; the designed
   *  plugin-runtime service — external-refs.ts). */
  readonly externalRefs: ExternalRefStorage;
  /**
   * Advisory same-block edit leases: ephemeral per-device "editing now" hints
   * that only drive the web client's peer-editing notice — writes are never
   * refused over them (edit-leases.ts).
   */
  readonly editLeases: EditLeaseStorage;
  /** The metadata-resolver cache (GET /api/resolve egress): normalized
   *  identifier → unified record, 24 h TTL (coordination state, never log state). */
  readonly resolverCache: ResolveCache;
  /** Workflow rules + run audit (coordination state on relay.db). */
  readonly workflows: WorkflowStorage;
  readonly lockout: AccountLockout;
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
    this.auth = new AuthStorage(`${config.dataDir}/relay.db`, this.shareEnvelope);
    this.plugins = new PluginRegistry(`${config.dataDir}/relay.db`);
<<<<<<< HEAD
    this.shares = new ShareStorage(`${config.dataDir}/relay.db`, this.shareEnvelope);
=======
    this.kosync = new KosyncStorage(`${config.dataDir}/relay.db`);
    this.calendars = new CalendarSubscriptionStorage(`${config.dataDir}/relay.db`);
    this.calendarFeeds = new CalendarFeedStorage(`${config.dataDir}/relay.db`);
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
    this.externalRefs = new ExternalRefStorage(`${config.dataDir}/relay.db`);
    this.editLeases = new EditLeaseStorage(`${config.dataDir}/relay.db`);
    this.resolverCache = new ResolveCache(`${config.dataDir}/relay.db`);
    this.lockout = new AccountLockout();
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
<<<<<<< HEAD
=======
    // Member grants still have a retained authorization table; its envelope
    // backfill is idempotent and carries no capability tokens or artifacts.
    this.shareEnvelope.backfillGrants(this.auth.listAllGrants());
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
    void hashPassword(randomBytesForDummy()).then((hash) => {
      this.dummyPasswordHash = hash;
    });
  }

  /**
   * The one write path: persist sealed envelopes to the relay log
   * (idempotent on envelope id) and broadcast the committed batch to WS
   * subscribers. No derived apply happens on the server — keyed clients
   * decrypt and project the log locally.
   */
  async ingestBatch(envelopes: Envelope[]): Promise<IngestOutcome> {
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
      const outcome = this.relay.ingest(group);
      if (outcome.savedIds.length > 0) {
        const committedById = new Set(outcome.savedIds);
        const committed = group.filter((env) => committedById.has(env.id));
        const deletedNodeIds = committed
          .filter((env) => env.opType === "object.delete")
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

  async close(): Promise<void> {
    this.plugins.close();
    this.shareEnvelope.close();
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
