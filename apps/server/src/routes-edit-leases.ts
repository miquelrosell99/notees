/**
 * Advisory same-block edit-lease routes, prefix /api — the HTTP face of
 * edit-leases.ts (server coordination state, never op-log state).
 *
 * Endpoints (all authenticated, workspace-membership scoped):
 *
 *  - PUT    /workspaces/:id/edit-leases/:nodeId   acquire/renew this device's lease (upsert; TTL-extending)
 *  - DELETE /workspaces/:id/edit-leases/:nodeId   release this device's lease (idempotent — a lease not held is still 204)
 *  - GET    /workspaces/:id/edit-leases           batch read: fresh leases on ?nodes=a,b,c, EXCLUDING ?deviceId=<caller>
 *
 * AuthZ is the workspace-rename shape: a USER principal (session or per-user
 * API key — the operator key has no editing devices and gets 401 via
 * requireUser) with a membership row on the workspace; a non-member gets 404
 * (the workspace's existence is not revealed). Payloads carry node ids and
 * device ids ONLY — no content — so the routes are safe for keyed (E2EE)
 * workspaces behind the same auth as every other workspace route.
 *
 * Advisory by contract: no route here ever refuses a content write — leases
 * only feed the web client's "also being edited on another device" notice;
 * the op log stays the only authority and LWW stays the merge semantic.
 *
 * Rate limit: a dedicated fixed-window limiter per (workspace, device),
 * generous enough for renew-every-15s across many blocks plus batch probes,
 * tight enough to cut a runaway loop (EDIT_LEASE_RATE_PER_MINUTE).
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { EDIT_LEASE_MAX_BATCH, type EditLease } from "./edit-leases.js";
import { AppError } from "./errors.js";
import { requireUser } from "./routes-auth.js";

/** Per-(workspace, device) acquire/renew/release/read budget per minute. */
export const EDIT_LEASE_RATE_PER_MINUTE = 240;

const MAX_DEVICE_ID = 128;

const leaseParamsSchema = z
  .object({
    id: z.string().uuid(),
    nodeId: z.string().uuid(),
  })
  .strict();

const workspaceParamsSchema = z.object({ id: z.string().uuid() }).strict();

const deviceBodySchema = z
  .object({ deviceId: z.string().min(1).max(MAX_DEVICE_ID) })
  .strict();

const batchQuerySchema = z
  .object({
    nodes: z
      .string()
      .min(1)
      .transform((raw) => raw.split(","))
      .pipe(z.array(z.string().uuid()).min(1).max(EDIT_LEASE_MAX_BATCH)),
    deviceId: z.string().min(1).max(MAX_DEVICE_ID),
  })
  .strict();

function leaseView(lease: EditLease): Record<string, unknown> {
  return {
    nodeId: lease.nodeId,
    deviceId: lease.deviceId,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
  };
}

/**
 * The shared gate: a user principal with a membership row on the workspace.
 * Non-members get 404 (existence is not revealed — the rename idiom).
 */
function requireLeaseMember(
  ctx: ServerContext,
  request: FastifyRequest,
  workspaceId: string,
): void {
  const principal = requireUser(ctx, request);
  if (ctx.auth.membership(workspaceId, principal.userId) === null) {
    throw new AppError(404, "not_found", "no such workspace");
  }
}

function chargeRateLimit(ctx: ServerContext, workspaceId: string, deviceId: string): void {
  if (
    !ctx.limiters.editLease.tryAcquire(
      `edit-lease:${workspaceId}:${deviceId}`,
      1,
      EDIT_LEASE_RATE_PER_MINUTE,
    )
  ) {
    throw new AppError(
      429,
      "rate_limited",
      `edit-lease rate limit exceeded (${EDIT_LEASE_RATE_PER_MINUTE} req/min/workspace/device)`,
    );
  }
}

export function registerEditLeaseRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.put("/workspaces/:id/edit-leases/:nodeId", async (request) => {
    const params = leaseParamsSchema.safeParse(request.params);
    if (!params.success) {
      throw new AppError(422, "validation_failed", params.error.issues[0]?.message ?? "invalid edit-lease path");
    }
    requireLeaseMember(ctx, request, params.data.id);
    const body = deviceBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      throw new AppError(422, "validation_failed", body.error.issues[0]?.message ?? "invalid edit-lease body");
    }
    chargeRateLimit(ctx, params.data.id, body.data.deviceId);
    const lease = ctx.editLeases.acquire(params.data.id, params.data.nodeId, body.data.deviceId);
    return { lease: leaseView(lease) };
  });

  app.delete("/workspaces/:id/edit-leases/:nodeId", async (request, reply) => {
    const params = leaseParamsSchema.safeParse(request.params);
    if (!params.success) {
      throw new AppError(422, "validation_failed", params.error.issues[0]?.message ?? "invalid edit-lease path");
    }
    requireLeaseMember(ctx, request, params.data.id);
    const body = deviceBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      throw new AppError(422, "validation_failed", body.error.issues[0]?.message ?? "invalid edit-lease body");
    }
    chargeRateLimit(ctx, params.data.id, body.data.deviceId);
    ctx.editLeases.release(params.data.id, params.data.nodeId, body.data.deviceId);
    reply.code(204);
    return reply.send();
  });

  app.get("/workspaces/:id/edit-leases", async (request) => {
    const params = workspaceParamsSchema.safeParse(request.params);
    if (!params.success) {
      throw new AppError(422, "validation_failed", params.error.issues[0]?.message ?? "invalid edit-lease path");
    }
    requireLeaseMember(ctx, request, params.data.id);
    const query = batchQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      throw new AppError(422, "validation_failed", query.error.issues[0]?.message ?? "invalid edit-lease query");
    }
    chargeRateLimit(ctx, params.data.id, query.data.deviceId);
    const leases = ctx.editLeases.freshFor(params.data.id, query.data.nodes, query.data.deviceId);
    return { leases: leases.map(leaseView) };
  });
}
