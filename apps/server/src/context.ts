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

import { isEncryptedPayload, type WireEnvelope } from "@notees/protocol";

import type { ServerConfig } from "./config.js";
import { actorIdForKey, defaultWorkspaceId, type Principal } from "./identity.js";
import { AuthStorage, AccountLockout, hashPassword } from "./auth.js";
import { AppError } from "./errors.js";
import { IdempotencyStore } from "./idempotency.js";
import { FixedWindowLimiter } from "./rate-limit.js";
import { RelayStorage } from "./relay-storage.js";
import { PluginRegistry } from "./routes-plugins.js";
import { ResolveCache } from "./resolve-source.js";

import { ShareEnvelopeStorage } from "./share-envelope.js";
import { SharedSpaceStorage } from "./shared-spaces.js";
import { WorkspaceWriteCoordinator } from "./workspace-writes.js";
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
  readonly sharedSpaces: SharedSpaceStorage;
  readonly workspaceWrites: WorkspaceWriteCoordinator;
  /**
   * The unified share envelope + audit: one table for all three share kinds
   * (digest-only tokens, CHECK-constrained shapes) plus the
   * privacy-contracted audit trail.
   */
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
      undefined,
      { autoMigrate: config.relayAutoMigrate ?? true },
    );
    this.shareEnvelope = new ShareEnvelopeStorage(`${config.dataDir}/relay.db`);
    this.auth = new AuthStorage(`${config.dataDir}/relay.db`, this.shareEnvelope);
    this.plugins = new PluginRegistry(`${config.dataDir}/relay.db`);
    this.sharedSpaces = new SharedSpaceStorage(`${config.dataDir}/relay.db`);
    this.workspaceWrites = new WorkspaceWriteCoordinator();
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
    void hashPassword(randomBytesForDummy()).then((hash) => {
      this.dummyPasswordHash = hash;
    });
  }

  assertEncryptedEnvelopesRequired(workspaceId: string, envelopes: WireEnvelope[]): void {
    if (this.auth.workspaceKeyStatus(workspaceId) === "missing" && !this.relay.isSealedWorkspace(workspaceId)) return;
    if (envelopes.some((envelope) => !isEncryptedPayload(envelope.payload))) {
      throw new AppError(
        409,
        "e2ee_required",
        "workspace is end-to-end encrypted — plaintext envelope ingest is refused; write through a keyed client",
      );
    }
  }

  private assertCurrentEnvelopeEpochs(workspaceId: string, envelopes: WireEnvelope[]): void {
    const currentEpoch = this.auth.getActiveKeyEpoch(workspaceId);
    for (const envelope of envelopes) {
      if (!isEncryptedPayload(envelope.payload)) continue;
      if (envelope.keyEpoch > currentEpoch) {
        throw new AppError(
          409,
          "conflict",
          `sealed envelope keyEpoch ${envelope.keyEpoch} is ahead of current workspace epoch ${currentEpoch}`,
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

  /** Persist and fan out sealed envelopes under per-workspace write serialization. */
  async ingestBatch(envelopes: WireEnvelope[], principal?: Principal, expectedEpoch?: number): Promise<IngestOutcome> {
    const groups = new Map<string, WireEnvelope[]>();
    for (const env of envelopes) {
      const group = groups.get(env.workspaceId);
      if (group !== undefined) group.push(env);
      else groups.set(env.workspaceId, [env]);
    }
    const savedIds: string[] = [];
    const seqs: Record<string, number> = {};
    for (const [workspaceId, group] of groups) {
      const limiterKey = `relay:batch:${workspaceId}`;
      if (
        !this.limiters.relayBatch.tryAcquire(
          limiterKey,
          group.length,
          this.config.relayBatchPerMinute,
        )
      ) {
        throw new AppError(
          429,
          "rate_limited",
          `relay batch rate limit exceeded (${this.config.relayBatchPerMinute} envelopes/min/workspace)`,
          this.limiters.relayBatch.retryAfterMs(limiterKey),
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
        if (stillFresh.length === 0) return { savedIds: [], seqs: {} };
        return this.relay.ingest(stillFresh);
      });
      if (outcome.savedIds.length > 0) {
        const committedById = new Set(outcome.savedIds);
        const committed = fresh.filter((env) => committedById.has(env.id));
        // Envelope v4 seals opType + affectedNodeIds inside $e: the blind relay
        // cannot inspect delete ops to auto-revoke shares — keyed clients
        // revoke affected shares through the management API on delete.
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
    this.sharedSpaces.close();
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
