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
import { envelopeIsLive, type ShareEnvelopeRow } from "./share-envelope.js";
import { renderShareViewer } from "./share-viewer.js";
import { renderLiveShareViewer } from "./live-share-viewer.js";

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const LIVE_HEARTBEAT_MS = 15_000;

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
    mode: z.enum(["snapshot", "live"]).default("snapshot"),
    keyId: z.string().regex(/^[A-Za-z0-9_-]{32}$/).optional(),
  })
  .strict()
  .refine((body) => body.expiresAt === undefined || body.expiresAt > Date.now(), {
    message: "expiresAt must be in the future",
  })
  .refine((body) => body.mode !== "live" || body.keyId !== undefined, {
    message: "mode 'live' requires the subtree keyId",
  })
  .refine((body) => artifactRevisionMatches(body, body.artifact), {
    message: "sourceRevision and sealedAt must match the sealed artifact envelope",
  });

const listQuerySchema = z.object({ nodeId: z.string().uuid().optional() }).strict();

const liveCatchUpSchema = z
  .object({
    afterSeq: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(1000).default(1000),
  })
  .strict();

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
    mode: row.mode,
    keyId: row.keyId,
  };
}

export function registerShareRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/shares", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid share request");
    }
    if (parsed.data.mode === "live") {
      const grant = ctx.auth.getSubtreeKeyGrant(ctx.defaultWorkspace, parsed.data.keyId!);
      if (grant === null || grant.revokedAt !== null || grant.rootNodeId !== parsed.data.nodeId) {
        throw new AppError(
          422,
          "validation_failed",
          "a live share requires an active subtree key grant bound to this nodeId — register the subtree key first",
        );
      }
    }
    const actorId = actorForShare(ctx, resolved);
    const { row, token } = ctx.shareEnvelope.mintLink({
      workspaceId: ctx.defaultWorkspace,
      nodeId: parsed.data.nodeId,
      createdBy: actorId,
      expiresAt: parsed.data.expiresAt ?? null,
      maxAccesses: parsed.data.maxAccesses ?? null,
      artifact: parsed.data.artifact,
      sealedAt: parsed.data.sealedAt,
      actorId,
      mode: parsed.data.mode,
      ...(parsed.data.keyId !== undefined ? { keyId: parsed.data.keyId } : {}),
      ...(parsed.data.mode === "live" ? { artifactSeq: ctx.relay.latestSeq(ctx.defaultWorkspace) } : {}),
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

function requireLiveShare(ctx: ServerContext, token: string): ShareEnvelopeRow {
  const row = ctx.shareEnvelope.findByToken(token);
  if (
    row === null ||
    row.kind !== "link" ||
    row.mode !== "live" ||
    row.keyId === null ||
    !envelopeIsLive(row)
  ) {
    throw new AppError(404, "not_found", "share link not found");
  }
  return row;
}

export function registerPublicShareRoute(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/s/:token", async (request, reply) => {
    const { token } = request.params as { token: string };
    const claimed = ctx.shareEnvelope.claimPublicLink(token);
    if (claimed === null) {
      throw new AppError(404, "not_found", "share link not found");
    }
    const { row, artifact } = claimed;
    if (row.mode === "live" && row.keyId === null) {
      throw new AppError(404, "not_found", "share link not found");
    }
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .header(
        "content-security-policy",
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(
        row.mode === "live"
          ? renderLiveShareViewer({
              token,
              workspaceId: row.workspaceId,
              keyId: row.keyId!,
              artifact,
              artifactSeq: row.artifactSeq ?? 0,
            })
          : renderShareViewer(artifact),
      );
  });

  // Public live-link catch-up: serves ONLY envelopes stamped with the share's
  // subtree keyId — workspace-epoch envelopes never leave the relay here.
  app.post("/api/shares/:token/catch-up", async (request) => {
    const { token } = request.params as { token: string };
    const row = requireLiveShare(ctx, token);
    const parsed = liveCatchUpSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "invalid live catch-up request");
    }
    const page = ctx.relay.catchUpByKeyId(row.workspaceId, row.keyId!, parsed.data.afterSeq, parsed.data.limit);
    return {
      envelopes: page.envelopes,
      nextAfterSeq: page.nextAfterSeq,
      hasMore: page.hasMore,
      totalRemaining: page.totalRemaining,
      latestSeq: ctx.relay.latestSeq(row.workspaceId),
    };
  });

  // Read-only Server-Sent Events stream of this subtree key's live envelopes.
  // Revocation/expiry is re-checked on every frame and every heartbeat.
  app.get("/api/shares/:token/events", async (request, reply) => {
    const { token } = request.params as { token: string };
    const row = requireLiveShare(ctx, token);
    const keyId = row.keyId!;
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    reply.raw.write(": connected\n\n");

    const isOpen = (): boolean => reply.raw.writable && !reply.raw.destroyed;
    const close = (): void => {
      unsubscribe();
      clearInterval(heartbeat);
      if (!reply.raw.destroyed) reply.raw.end();
    };
    const unsubscribe = ctx.bus.onBroadcast(row.workspaceId, (message) => {
      if (!envelopeIsLive(ctx.shareEnvelope.get(row.id) ?? row)) {
        close();
        return;
      }
      try {
        const frame = JSON.parse(message) as {
          type?: string;
          envelopes?: Array<{ id: string; keyId?: string }>;
          seqs?: Record<string, number>;
        };
        if (frame.type !== "ops" || !Array.isArray(frame.envelopes)) return;
        const scoped = frame.envelopes.filter((env) => env.keyId === keyId);
        if (scoped.length === 0) return;
        const seqs: Record<string, number> = {};
        for (const env of scoped) {
          const seq = frame.seqs?.[env.id];
          if (typeof seq === "number") seqs[env.id] = seq;
        }
        if (isOpen()) {
          reply.raw.write(`event: ops\ndata: ${JSON.stringify({ envelopes: scoped, seqs })}\n\n`);
        }
      } catch {
        // A malformed bus frame never tears down the stream.
      }
    });
    const heartbeat = setInterval(() => {
      const current = ctx.shareEnvelope.get(row.id);
      if (current === null || !envelopeIsLive(current)) {
        if (isOpen()) reply.raw.write("event: revoked\ndata: {}\n\n");
        close();
        return;
      }
      if (isOpen()) reply.raw.write(": ping\n\n");
    }, LIVE_HEARTBEAT_MS);
    heartbeat.unref?.();
    request.raw.on("close", close);
  });
}
