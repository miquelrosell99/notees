/**
 * Password-sealed confidential artifacts. The server stores ciphertext, KDF
 * parameters, recipient addressing, and lifecycle state; plaintext and the
 * passphrase never reach these routes. Minting needs no derived node store.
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
  shareExpirySchema,
  shareMaxAccessesSchema,
  shareSealedAtSchema,
  shareSourceRevisionSchema,
} from "./routes-shares.js";

const kdfSchema = z
  .object({
    algorithm: z.literal("scrypt"),
    N: z.number().int().min(2 ** 14).max(2 ** 18),
    r: z.number().int().min(1).max(8),
    p: z.number().int().min(1).max(4),
  })
  .strict();

const createBodySchema = z
  .object({
    nodeId: z.string().uuid(),
    recipientEmail: z.string().email(),
    displayName: z.string().trim().min(1).max(200),
    artifact: sealedArtifactSchema,
    salt: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "salt must be base64url"),
    kdf: kdfSchema,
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

export function registerConfidentialShareRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/confidential-shares", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid confidential share request");
    }
<<<<<<< HEAD
    const workspaceId = ctx.defaultWorkspace;
    // Node existence / class checks are client-side (the server holds no
    // derived store); the sealed artifact + client-declared nodeId are trusted.
    const createdBy = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    const share = ctx.auth.createConfidentialShare({
      workspaceId,
=======
    const actorId = actorForShare(ctx, resolved);
    const share = ctx.shareEnvelope.mintSealed({
      workspaceId: ctx.defaultWorkspace,
>>>>>>> c56db6448 (feat(sharing): enforce sealed-only publication and lifecycle)
      nodeId: parsed.data.nodeId,
      subjectEmail: parsed.data.recipientEmail,
      displayName: parsed.data.displayName,
      artifact: parsed.data.artifact,
      salt: parsed.data.salt,
      kdf: JSON.stringify(parsed.data.kdf),
      createdBy: actorId,
      sealedAt: parsed.data.sealedAt,
      expiresAt: parsed.data.expiresAt ?? null,
      maxAccesses: parsed.data.maxAccesses ?? null,
      actorId,
    });
    reply.code(201);
    return {
      share: {
        id: share.id,
        nodeId: share.nodeId,
        createdAt: share.createdAt,
        expiresAt: share.expiresAt,
        accessCount: share.accessCount,
        maxAccesses: share.maxAccesses,
      },
    };
  });

  app.get("/confidential-shares/inbox", async (request) => {
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) {
      throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    }
    if (resolved.principal.kind !== "user") return { shares: [] };
    return { shares: ctx.shareEnvelope.confidentialShareInbox(resolved.principal.userId) };
  });

  app.get("/confidential-shares/:id/artifact", async (request) => {
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) {
      throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    }
    if (resolved.principal.kind !== "user") {
      throw new AppError(403, "forbidden", "confidential shares are addressed to account sessions");
    }
    const { id } = request.params as { id: string };
    const row = ctx.shareEnvelope.claimConfidentialArtifact(id, resolved.principal.userId);
    if (row === null) {
      throw new AppError(404, "not_found", "no such live confidential share for this account");
    }
    return { artifact: row.artifact, salt: row.salt, kdf: JSON.parse(row.kdf) as unknown };
  });

  app.delete("/confidential-shares/:id", async (request) => {
    const resolved = requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    const row = ctx.shareEnvelope.get(id);
    if (row === null || row.kind !== "sealed" || !ctx.shareEnvelope.revoke(id, actorForShare(ctx, resolved))) {
      throw new AppError(404, "not_found", "no such live confidential share");
    }
    return { ok: true };
  });
}
