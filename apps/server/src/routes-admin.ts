/**
 * ADMIN ROUTES — the operator-key maintenance surface: applying pre-built
 * migration envelopes through the server (the apply-through-server path)
 * and reading per-workspace convergence state.
 *
 *  - POST /api/admin/append   the MIGRATION path: body {workspaceId,
 *                             envelopes[]} — envelopes built and validated
 *                             by a scripts/migrate-*.mts planner (Path A,
 *                             additive, idempotent). Runs through the ONE
 *                             write path (WorkspaceManager.apply: relay
 *                             ingest, then derived apply), so the server's
 *                             own stores converge INSTANTLY — no restart,
 *                             no derived-cache wipe, no side-channel
 *                             relay.db writes while the server runs
 *                             (the 2026-11-02 lesson: an external script
 *                             appending to relay.db bypassed the live
 *                             process, and only a restart — or now the
 *                             self-heal sweep — let the server see the
 *                             tail). The whole batch is protocol-validated
 *                             before anything is ingested; an invalid
 *                             envelope fails the request with nothing
 *                             written. Duplicate ids are ignored by the
 *                             relay (idempotent re-runs answer savedIds
 *                             empty).
 *  - GET  /api/admin/convergence?workspaceId=&envelopeIds=a,b
 *                             how far the open derived handle has applied
 *                             the log ({hydrated, lastSeq, latestSeq,
 *                             pending, appliedCount}) and whether specific
 *                             envelope ids (a migration's batch) are
 *                             applied — the honest post-migration check
 *                             THROUGH THE SERVER's own read path (the
 *                             2026-11-02 lesson the other way: raw sqlite
 *                             probes of derived/*.db lie — snapshot-restore
 *                             temp files, WAL raciness, and fat-fingered
 *                             UUIDs all masquerade as "not converged").
 *
 * Auth: OPERATOR KEY ONLY (principal.kind === "apikey") — the machine
 * owner path. User sessions and per-user API keys get 403 even when
 * admin: appending arbitrary envelopes is a log-write capability beyond
 * account administration (requireAdmin's looser gate does NOT apply).
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";
import { envelopeSchema, payloadSchemaFor, type Envelope } from "@notees/protocol";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal } from "./routes-auth.js";

/** The operator-key gate: the deployment owner's machine credential only. */
function requireOperator(ctx: ServerContext, request: FastifyRequest): void {
  const resolved = resolvePrincipal(ctx, request);
  if (resolved === null) {
    throw new AppError(401, "unauthenticated", "invalid or missing credentials");
  }
  if (resolved.principal.kind !== "apikey") {
    throw new AppError(403, "forbidden", "admin routes require the operator API key");
  }
}

const appendBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    envelopes: z.array(z.unknown()).min(1).max(10_000),
  })
  .strict();

const convergenceQuerySchema = z
  .object({
    workspaceId: z.string().uuid(),
    envelopeIds: z.string().optional(),
  })
  .strict();

const pruneBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    /** Days of post-watermark history to keep readable (default 30). */
    retentionDays: z.number().int().min(0).max(3650).optional(),
    /** Reclaim free pages after the delete (default true). */
    vacuum: z.boolean().optional(),
  })
  .strict();

/**
 * The protocol gate, identical to the migration scripts': every envelope
 * must satisfy the envelope schema AND its per-op payload schema. Anything
 * invalid aborts the request BEFORE anything is ingested.
 */
function validateBatch(envelopes: unknown[]): void {
  const failures: string[] = [];
  envelopes.forEach((raw, index) => {
    const envResult = envelopeSchema.safeParse(raw);
    if (!envResult.success) {
      failures.push(`#${index}: envelope invalid — ${envResult.error.message}`);
      return;
    }
    const schema = payloadSchemaFor(envResult.data.opType);
    if (schema === undefined) {
      failures.push(`#${index}: no payload schema registered for ${envResult.data.opType}`);
      return;
    }
    if (!schema.safeParse(envResult.data.payload).success) {
      failures.push(`#${index}: payload invalid for ${envResult.data.opType}`);
    }
  });
  if (failures.length > 0) {
    throw new AppError(
      422,
      "validation_failed",
      `refusing to append: ${failures.length} invalid envelope(s): ${failures.join("; ")}`,
    );
  }
}

export function registerAdminRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/admin/append", async (request) => {
    requireOperator(ctx, request);
    const parsed = appendBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid append request");
    }
    const { workspaceId, envelopes } = parsed.data;
    validateBatch(envelopes);
    // The one write path: relay ingest (idempotent on envelope id), then
    // the derived apply — the server's stores converge before the response.
    const outcome = await ctx.workspaces.apply(workspaceId, envelopes as Envelope[]);
    const convergence = ctx.workspaces.convergence(workspaceId);
    return { ...outcome, pending: convergence.pending };
  });

  app.get("/admin/convergence", async (request) => {
    requireOperator(ctx, request);
    const parsed = convergenceQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid convergence query");
    }
    const { workspaceId, envelopeIds } = parsed.data;
    const convergence = ctx.workspaces.convergence(workspaceId);
    const ids = (envelopeIds ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== "");
    const store = ctx.workspaces.storeFor(workspaceId);
    const envelopes: Record<string, boolean> = {};
    for (const id of ids.slice(0, 100)) {
      envelopes[id] = store.hasApplied(id);
    }
    return { workspaceId, ...convergence, envelopes };
  });

  /**
   * Log prune — the trigger the WIRE.md compaction design never had.
   * Deletes envelopes a stored snapshot already covers (the snapshot's
   * sealed bytes rebuild everything pruned), keeping a retention tail so
   * recent value history stays readable. Authorized for the operator key OR
   * the workspace's owner (the web client's auto-prune rides the owner
   * path). Refuses when no snapshot exists: the snapshot row is the safety
   * proof, resolved server-side from latestSnapshot — never from client
   * input.
   */
  app.post("/admin/prune", async (request) => {
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) {
      throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    }
    if (resolved.scopes !== null) {
      throw new AppError(403, "scope_denied", "scoped API keys are object-API credentials");
    }
    const parsed = pruneBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid prune request");
    }
    const { workspaceId } = parsed.data;
    if (resolved.principal.kind !== "apikey") {
      const role = ctx.auth.membership(workspaceId, resolved.principal.userId);
      if (role !== "owner") {
        throw new AppError(
          403,
          "forbidden",
          "log prune requires the workspace owner or the operator key",
        );
      }
    }
    const retentionDays = parsed.data.retentionDays ?? 30;
    const vacuum = parsed.data.vacuum ?? true;
    const snapshot = ctx.relay.latestSnapshot(workspaceId);
    if (snapshot === null || snapshot.up_to_seq === 0) {
      throw new AppError(
        409,
        "no_snapshot",
        "refusing to prune: no stored snapshot covers this workspace — upload a restore point first",
      );
    }
    const cutoffPhysical = Date.now() - retentionDays * 86_400_000;
    const result = ctx.relay.pruneEnvelopes(workspaceId, uuidv7(), snapshot.up_to_seq, cutoffPhysical);
    const vacuumed = vacuum && result.prunedCount > 0;
    if (vacuumed) {
      ctx.relay.vacuum();
    }
    return {
      workspaceId,
      watermarkSeq: snapshot.up_to_seq,
      snapshotId: snapshot.id,
      retentionDays,
      prunedCount: result.prunedCount,
      keptCount: result.keptCount,
      vacuumed,
    };
  });
}
