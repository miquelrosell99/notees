/**
 * Atomic sealed public shares. Minting stores a client-sealed artifact and its
 * lifecycle policy in one request; the raw capability is returned only in that
 * response. Public reads claim the artifact transactionally by token digest.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal, type ResolvedRequest } from "./routes-auth.js";
<<<<<<< HEAD
=======
import type { ShareEnvelopeRow } from "./share-envelope.js";
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
import { renderShareViewer } from "./share-viewer.js";

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

interface ArtifactRevision {
  sourceRevision: number;
  sealedAt: number;
}

export function artifactRevision(artifact: string): ArtifactRevision | null {
  if (!artifact.trimStart().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(artifact) as Record<string, unknown>;
    if (
      parsed.version !== 2 ||
      typeof parsed.workspaceId !== "string" ||
      typeof parsed.nodeId !== "string" ||
      !Number.isSafeInteger(parsed.sourceRevision) ||
      !Number.isSafeInteger(parsed.sealedAt) ||
      typeof parsed.data !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(parsed.data) ||
      parsed.data.length % 4 === 1
    ) return null;
    return { sourceRevision: parsed.sourceRevision as number, sealedAt: parsed.sealedAt as number };
  } catch {
    return null;
  }
}

export const sealedArtifactSchema = z
  .string()
  .min(1)
  .max(MAX_ARTIFACT_BYTES, `share artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte cap`)
  .refine(
    (artifact) => artifactRevision(artifact) !== null || (/^[A-Za-z0-9_-]+$/.test(artifact) && artifact.length % 4 !== 1),
    "share artifact must be legacy base64url or a versioned sealed envelope",
  );

export const shareExpirySchema = z.number().int().positive();
export const shareMaxAccessesSchema = z.number().int().positive().max(2_147_483_647);
export const shareSourceRevisionSchema = z.number().int().nonnegative().safe();
export const shareSealedAtSchema = z.number().int().nonnegative().safe();

export function artifactRevisionMatches(body: { sourceRevision?: number | undefined; sealedAt?: number | undefined }, artifact: string): boolean {
  const revision = artifactRevision(artifact);
  if (revision === null) return body.sourceRevision === undefined && body.sealedAt === undefined;
  return body.sourceRevision === revision.sourceRevision && body.sealedAt === revision.sealedAt;
}

const createBodySchema = z
  .object({
    nodeId: z.string().uuid(),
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

const listQuerySchema = z.object({ nodeId: z.string().uuid().optional() }).strict();

export function requireShareAdmin(ctx: ServerContext, request: FastifyRequest): ResolvedRequest {
  const resolved = resolvePrincipal(ctx, request);
  if (resolved === null) {
    throw new AppError(401, "unauthenticated", "invalid or missing credentials");
  }
  if (resolved.principal.kind === "apikey") return resolved;
  if (resolved.principal.isAdmin) return resolved;
  if (ctx.auth.membership(ctx.defaultWorkspace, resolved.principal.userId) === "owner") return resolved;
  throw new AppError(403, "forbidden", "managing shares is owner/admin only");
}

export function actorForShare(ctx: ServerContext, resolved: ResolvedRequest): string {
  return resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
}

export function shareEnvelopeView(row: ShareEnvelopeRow, token?: string): Record<string, unknown> {
  return {
    id: row.id,
    ...(token === undefined ? {} : { token, urlPath: `/s/${token}` }),
    nodeId: row.nodeId,
    workspaceId: row.workspaceId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    hasArtifact: row.artifact !== null,
    sealedAt: row.sealedAt,
    sourceRevision: row.artifact === null ? null : artifactRevision(row.artifact)?.sourceRevision ?? null,
    replacesId: row.replacesId,
    accessCount: row.accessCount,
    maxAccesses: row.maxAccesses,
  };
}

export function registerShareRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/shares", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid share request");
    }
<<<<<<< HEAD
    const workspaceId = ctx.defaultWorkspace;
    // Node existence / class checks are client-side (the server holds no
    // derived store); the client-declared nodeId is trusted routing metadata.
    const createdBy = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    const share = ctx.shares.create({
      workspaceId,
=======
    const actorId = actorForShare(ctx, resolved);
    const { row, token } = ctx.shareEnvelope.mintLink({
      workspaceId: ctx.defaultWorkspace,
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
      nodeId: parsed.data.nodeId,
      createdBy: actorId,
      expiresAt: parsed.data.expiresAt ?? null,
      maxAccesses: parsed.data.maxAccesses ?? null,
      artifact: parsed.data.artifact,
      sealedAt: parsed.data.sealedAt,
      actorId,
    });
    reply.code(201);
    return { share: shareEnvelopeView(row, token) };
  });

  app.get("/shares", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid shares query");
    }
    const shares = ctx.shareEnvelope.list(ctx.defaultWorkspace, { kind: "link", ...(parsed.data.nodeId === undefined ? {} : { nodeId: parsed.data.nodeId }) });
    return { shares: shares.map((row) => shareEnvelopeView(row)) };
  });
}

<<<<<<< HEAD
/**
 * The public share view. Unauthenticated GET-only by design (see module
 * header); the answer carries privacy-sane cache + content headers.
 *
 * Token lookup is BY DIGEST against the consolidated envelope. Only
 * client-sealed artifacts resolve — plaintext server-rendered shares are
 * retired (E2EE is the only mode). Liveness is re-evaluated per request —
 * revocation is immediate. Artifact serves record access audit (the owner's
 * only window into capability use); revoked/expired hits record
 * access_denied, and the first observed expiry records `expire` once.
 */
export function registerPublicShareRoute(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/s/:token", async (request, reply) => {
    const { token } = request.params as { token: string };
    const row = ctx.shareEnvelope.findByToken(token);
    if (row === null) {
      throw new AppError(404, "not_found", "share link not found");
    }
    return serveEnvelopeShare(ctx, row, reply);
  });
}

/** The sealed-artifact public view. */
async function serveEnvelopeShare(
  ctx: ServerContext,
  row: ShareEnvelopeRow,
  reply: import("fastify").FastifyReply,
): Promise<unknown> {
  const now = Date.now();
  if (!envelopeIsLive(row, now)) {
    if (row.revokedAt === null && !ctx.shareEnvelope.hasEvent(row.id, "expire")) {
      ctx.shareEnvelope.recordAudit({
        shareId: row.id,
        kind: "link",
        workspaceId: row.workspaceId,
        event: "expire",
        outcome: "ok",
        at: now,
      });
    }
    ctx.shareEnvelope.recordAudit({
      shareId: row.id,
      kind: "link",
      workspaceId: row.workspaceId,
      event: "access_denied",
      outcome: "denied",
      at: now,
    });
    throw new AppError(404, "not_found", "share link not found");
  }
  if (row.artifact !== null) {
    ctx.shareEnvelope.recordAudit({
      shareId: row.id,
      kind: "link",
      workspaceId: row.workspaceId,
      event: "access_ok",
      outcome: "ok",
      at: now,
    });
=======
export function registerPublicShareRoute(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/s/:token", async (request, reply) => {
    const { token } = request.params as { token: string };
    const artifact = ctx.shareEnvelope.claimPublicArtifact(token);
    if (artifact === null) {
      throw new AppError(404, "not_found", "share link not found");
    }
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .header(
        "content-security-policy",
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      )
<<<<<<< HEAD
      .send(renderShareViewer(row.artifact));
  }
  // Artifact-less legacy plaintext links are RETIRED (E2EE is the only mode).
  throw new AppError(404, "not_found", "share link not found");
=======
      .send(renderShareViewer(artifact));
  });
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
}
