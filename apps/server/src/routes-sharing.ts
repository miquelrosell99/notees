/**
 * Unified share management and inbox. Rows expose lifecycle and counters,
 * never capability tokens or artifact bytes. Reseal rotates a public capability
 * and revokes its predecessor atomically; purge deletes the envelope while
 * retaining its privacy-minimal audit events.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal } from "./routes-auth.js";
import {
  actorForShare,
  artifactRevisionMatches,
  requireShareAdmin,
  sealedArtifactSchema,
  shareEnvelopeView,
  shareExpirySchema,
  shareMaxAccessesSchema,
  shareSealedAtSchema,
  shareSourceRevisionSchema,
} from "./routes-shares.js";
import type { ShareEnvelopeRow } from "./share-envelope.js";

const listQuerySchema = z
  .object({
    kind: z.enum(["link", "grant", "sealed"]).optional(),
    nodeId: z.string().uuid().optional(),
  })
  .strict();

const resealBodySchema = z
  .object({
    artifact: sealedArtifactSchema,
    sourceRevision: shareSourceRevisionSchema.optional(),
    sealedAt: shareSealedAtSchema.optional(),
    expiresAt: shareExpirySchema.optional(),
    maxAccesses: shareMaxAccessesSchema.optional(),
  })
  .strict()
  .refine((body) => body.expiresAt === undefined || body.expiresAt > Date.now(), {
    message: "expiresAt must be in the future",
  })
  .refine((body) => artifactRevisionMatches(body, body.artifact), {
    message: "sourceRevision and sealedAt must match the sealed artifact envelope",
  });

const auditQuerySchema = z
  .object({
    shareId: z.string().min(1).optional(),
    kind: z.enum(["link", "grant", "sealed"]).optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .strict();

function unifiedShareView(row: ShareEnvelopeRow): Record<string, unknown> {
  return {
    ...shareEnvelopeView(row),
    kind: row.kind,
    capability: row.capability,
    subjectUserId: row.subjectUserId,
    subjectEmail: row.subjectEmail,
    displayName: row.displayName,
  };
}

export function registerSharingRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/sharing/shares", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid shares query");
    }
    const rows = ctx.shareEnvelope.list(ctx.defaultWorkspace, {
      ...(parsed.data.kind === undefined ? {} : { kind: parsed.data.kind }),
      ...(parsed.data.nodeId === undefined ? {} : { nodeId: parsed.data.nodeId }),
    });
    return { shares: rows.map(unifiedShareView) };
  });

  // Keyed clients call this right after authoring `object.delete` / `trash.empty`:
  // under envelope v4 the relay cannot read sealed opType/affectedNodeIds itself.
  app.post("/sharing/revoke-deleted", async (request) => {
    const resolved = requireShareAdmin(ctx, request);
    const parsed = z
      .object({ nodeIds: z.array(z.string().uuid()).min(1).max(10_000) })
      .strict()
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "nodeIds (1..10000 uuids) required");
    }
    const actorId = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    const revoked = ctx.shareEnvelope.revokeDeletedNodes(ctx.defaultWorkspace, parsed.data.nodeIds, actorId);
    return { revoked };
  });

  app.delete("/sharing/shares/:id", async (request) => {
    const resolved = requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    const row = ctx.shareEnvelope.get(id);
    if (row === null || !ctx.shareEnvelope.revoke(id, actorForShare(ctx, resolved))) {
      throw new AppError(404, "not_found", "no such live share");
    }
    if (row.kind === "grant") ctx.auth.revokeGrant(id);
    return { ok: true };
  });

  app.delete("/sharing/shares/:id/artifact", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    if (!ctx.shareEnvelope.purgeArtifact(id, actorForShare(ctx, resolved))) {
      throw new AppError(404, "not_found", "no such share artifact");
    }
    reply.code(204);
    return reply.send();
  });

  app.get("/sharing/inbox", async (request) => {
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) {
      throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    }
    if (resolved.principal.kind !== "user") return { grants: [], confidential: [] };
    const userId = resolved.principal.userId;
    const grants = ctx.auth
      .grantInbox(userId)
      .filter((grant) => ctx.auth.membership(grant.workspaceId, userId) !== null)
      .map((grant) => ({
        id: grant.id,
        workspaceId: grant.workspaceId,
        nodeId: grant.nodeId,
        role: grant.role,
        granteeUserId: grant.granteeUserId,
        granteeEmail: grant.granteeEmail,
        grantedByEmail: grant.grantedByEmail,
        grantedByDisplayName: grant.grantedByDisplayName,
        createdAt: grant.createdAt,
        workspaceRole: ctx.auth.membership(grant.workspaceId, userId),
      }));
    return { grants, confidential: ctx.shareEnvelope.confidentialShareInbox(userId) };
  });

  app.get("/sharing/audit", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = auditQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid audit query");
    }
    const events = ctx.shareEnvelope.listAudit(ctx.defaultWorkspace, {
      ...(parsed.data.shareId !== undefined ? { shareId: parsed.data.shareId } : {}),
      ...(parsed.data.kind !== undefined ? { kind: parsed.data.kind } : {}),
      ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
    });
    return {
      events: events.map((event) => ({
        id: event.id,
        shareId: event.shareId,
        kind: event.kind,
        event: event.event,
        actorId: event.actorId,
        at: event.at,
        outcome: event.outcome,
      })),
    };
  });

  app.post("/sharing/shares/:id/reseal", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    const parsed = resealBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid reseal request");
    }
    const actorId = actorForShare(ctx, resolved);
    const replacement = ctx.shareEnvelope.resealLink({
      id,
      artifact: parsed.data.artifact,
      sealedAt: parsed.data.sealedAt,
      actorId,
      ...(parsed.data.expiresAt === undefined ? {} : { expiresAt: parsed.data.expiresAt }),
      ...(parsed.data.maxAccesses === undefined ? {} : { maxAccesses: parsed.data.maxAccesses }),
    });
    if (replacement === null) {
      throw new AppError(404, "not_found", "no such live link share");
    }
    reply.code(201);
    return { share: shareEnvelopeView(replacement.row, replacement.token) };
  });
}
