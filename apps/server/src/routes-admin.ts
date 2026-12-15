/**
 * ADMIN ROUTES — the operator/owner log-prune surface.
 *
 *  - POST /api/admin/prune — deletes envelopes a stored SEALED snapshot
 *    already covers (the sealed bytes rebuild everything pruned on a keyed
 *    client), keeping a retention tail so recent history stays readable.
 *    Authorized for the operator key OR the workspace's owner (the web
 *    client's auto-prune after a successful restore-point upload rides the
 *    owner path). Refuses when no snapshot exists: the snapshot row is the
 *    safety proof, resolved server-side from latestSnapshot — never from
 *    client input.
 *
 * Content- and log-authoring migrations run through the keyed CLI client
 * (E2EE is the only mode); the server holds no plaintext projection and
 * exposes no plaintext append/convergence surface.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal } from "./routes-auth.js";

const pruneBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    /** Days of post-watermark history to keep readable (default 30). */
    retentionDays: z.number().int().min(0).max(3650).optional(),
    /** Reclaim free pages after the delete (default true). */
    vacuum: z.boolean().optional(),
  })
  .strict();

export function registerAdminRoutes(app: FastifyInstance, ctx: ServerContext): void {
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
    const cutoffReceivedAt = Date.now() - retentionDays * 86_400_000;
    const result = ctx.relay.pruneEnvelopes(workspaceId, uuidv7(), snapshot.up_to_seq, cutoffReceivedAt);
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
