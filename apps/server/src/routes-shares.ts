/**
 * Share routes — READ-ONLY public page shares.
 *
 * Management surface (registered under /api, per-route auth):
 *
 *  - POST   /api/shares {nodeId, expiresAt?} → {share} (owner/admin only);
 *  - GET    /api/shares?nodeId=              → {shares} (owner/admin only);
 *  - DELETE /api/shares/:token               → {ok}     (owner/admin only).
 *
 * Public surface (registered at the app root, UNAUTHENTICATED BY DESIGN):
 *
 *  - GET /s/:token — the share view: one static, read-only HTML document
 *    (the export package's projection of the page + its block tree). GET-only;
 *    missing / revoked / expired tokens and trashed pages all answer the same
 *    404 so the route never distinguishes them.
 *
 * Threat note (documented in the OpenAPI entries and
 * docs/features/sharing.md): possession of the URL is the capability — the token is 24
 * random bytes (base64url), there is NO directory listing (unguessable
 * tokens; every failure is the same 404), revocation takes effect on the next
 * request, and minting accepts an optional expiresAt after which the link
 * dies on its own. The view is read-only by construction: the route only
 * ever renders derived content, there is no write path and no app script.
 *
 * AuthZ: the operator API key (the machine/owner path) plus admin users and
 * owner-role members of the default workspace — the object API is
 * default-workspace scoped, so shares are too.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal, type ResolvedRequest } from "./routes-auth.js";
import { renderSharedNode } from "./share-render.js";
import { renderShareViewer } from "./share-viewer.js";
import { envelopeIsLive, type ShareEnvelopeRow } from "./share-envelope.js";
import type { ShareRow } from "./shares.js";
import { shareIsLive } from "./shares.js";

const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

const artifactBodySchema = z
  .object({
    ciphertext: z
      .string()
      .min(1)
      .max(MAX_ARTIFACT_BYTES, `share artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte cap`),
  })
  .strict();

const createBodySchema = z
  .object({
    nodeId: z.string().uuid(),
    /** Epoch millis after which the link stops resolving; omit = no expiry. */
    expiresAt: z.number().int().positive().optional(),
  })
  .strict()
  .refine((body) => body.expiresAt === undefined || body.expiresAt > Date.now(), {
    message: "expiresAt must be in the future",
  });

const listQuerySchema = z
  .object({
    nodeId: z.string().uuid().optional(),
  })
  .strict();

/**
 * Owner/admin gate. The operator key passes (it is the machine owner path);
 * user principals need the admin flag or the owner membership role on the
 * default workspace (the same role gate as workspace rename/delete).
 * Exported for the grants surface (same gate, same ruling).
 */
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

function shareView(ctx: ServerContext, row: ShareRow): Record<string, unknown> {
  return {
    token: row.token,
    /** The unified envelope id (additive — the digest-only management surface
     *  addresses rows by this id; the token rides the mint/list responses
     *  only during the transition). */
    id: ctx.shareEnvelope.findByToken(row.token)?.id ?? null,
    /** The public route's path — clients prefix their own server origin. */
    urlPath: `/s/${row.token}`,
    nodeId: row.nodeId,
    workspaceId: row.workspaceId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

export function registerShareRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/shares", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid share request");
    }
    const workspaceId = ctx.defaultWorkspace;
    await ctx.ensureSeeded(workspaceId);
    const store = ctx.workspaces.storeFor(workspaceId);
    const row = store.getNode(parsed.data.nodeId);
    if (row === undefined || row.is_active !== 1) {
      throw new AppError(404, "not_found", `object ${parsed.data.nodeId} does not exist`);
    }
    if (row.is_class === 1) {
      throw new AppError(422, "validation_failed", "classes are not shareable — share a page or a block");
    }
    const createdBy = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    const share = ctx.shares.create({
      workspaceId,
      nodeId: parsed.data.nodeId,
      createdBy,
      expiresAt: parsed.data.expiresAt ?? null,
    });
    reply.code(201);
    return { share: shareView(ctx, share) };
  });

  app.get("/shares", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid shares query");
    }
    const shares = ctx.shares.list(ctx.defaultWorkspace, parsed.data.nodeId);
    return { shares: shares.map((row) => shareView(ctx, row)) };
  });

  app.delete("/shares/:token", async (request) => {
    requireShareAdmin(ctx, request);
    const { token } = request.params as { token: string };
    if (!ctx.shares.revoke(token)) {
      throw new AppError(404, "not_found", "no such live share token");
    }
    return { ok: true };
  });

  // Plan 08: attach (or replace) the SEALED ARTIFACT for a share — the
  // ciphertext of the self-contained HTML render, sealed key-in-fragment
  // (b64u iv ‖ tag ‖ ct). The decryption key never reaches this route (or
  // any route): it lives only in the published link's #fragment.
  app.put("/shares/:token/artifact", async (request, reply) => {
    requireShareAdmin(ctx, request);
    const { token } = request.params as { token: string };
    const parsed = artifactBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid share artifact request");
    }
    if (!ctx.shares.putArtifact(token, parsed.data.ciphertext)) {
      throw new AppError(404, "not_found", "no such share token");
    }
    reply.code(204);
    return reply.send();
  });
}

/**
 * The public share view. Unauthenticated GET-only by design (see module
 * header); the answer carries privacy-sane cache + content headers.
 *
 * Token lookup is BY DIGEST against the consolidated envelope
 * (NOTEES_SHARE_READS=legacy is the rollback switch back to the retained
 * table); a token the envelope does not know falls through to the legacy
 * table (the pre-backfill race). Liveness is re-evaluated per request —
 * revocation is immediate. Artifact serves record access audit (the owner's
 * only window into capability use); revoked/expired hits record
 * access_denied, and the first observed expiry records `expire` once.
 */
export function registerPublicShareRoute(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/s/:token", async (request, reply) => {
    const { token } = request.params as { token: string };
    if (ctx.config.shareReads !== "legacy") {
      const row = ctx.shareEnvelope.findByToken(token);
      if (row !== null) {
        return serveEnvelopeShare(ctx, row, reply);
      }
      // Fall through: the legacy table still answers for anything the
      // envelope lacks (a mint that predates the boot backfill).
    }
    const share = ctx.shares.get(token);
    if (share === null || !shareIsLive(share)) {
      throw new AppError(404, "not_found", "share link not found");
    }
    if (share.artifact !== null) {
      // Plan 08: the sealed artifact is self-contained — serve the viewer
      // (it decrypts locally with the link's #fragment key). No store touch:
      // the artifact outlives the source node's liveness.
      return reply
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header(
          "content-security-policy",
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        )
        .send(renderShareViewer(share.artifact));
    }
    await ctx.ensureSeeded(share.workspaceId);
    const store = ctx.workspaces.storeFor(share.workspaceId);
    const row = store.getNode(share.nodeId);
    if (row === undefined || row.is_active !== 1) {
      // The page was trashed/permanently deleted — the share dies with it.
      throw new AppError(404, "not_found", "share link not found");
    }
    // The announced legacy-plaintext cutoff: past it, a plaintext link is
    // revoked (never deleted) on its next hit — the sealed-only migration.
    const cutoff = ctx.config.legacyShareCutoff;
    if (cutoff !== null && Date.now() >= cutoff) {
      const envelopeRow = ctx.shareEnvelope.findByToken(token);
      if (envelopeRow !== null) {
        ctx.shareEnvelope.revoke(envelopeRow.id, null, "cutoff_revoke");
      }
      ctx.shares.revoke(token);
      throw new AppError(404, "not_found", "share link not found");
    }
    const html = renderSharedNode(store, row);
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .header(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(html);
  });
}

/** The envelope arm of the public view — byte-identical responses to the legacy arm. */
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
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .header(
        "content-security-policy",
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(renderShareViewer(row.artifact));
  }
  // The legacy plaintext arm (retiring — the sealed-only migration reseals
  // or cutoff-revokes these rows): the server renders the live subtree.
  // Past the announced cutoff the row is REVOKED (never deleted) on this hit.
  const cutoff = ctx.config.legacyShareCutoff;
  if (cutoff !== null && now >= cutoff) {
    ctx.shareEnvelope.revoke(row.id, null, "cutoff_revoke");
    if (row.tokenDigest !== null) ctx.shares.revokeByDigest(row.tokenDigest);
    throw new AppError(404, "not_found", "share link not found");
  }
  await ctx.ensureSeeded(row.workspaceId);
  const store = ctx.workspaces.storeFor(row.workspaceId);
  const node = store.getNode(row.nodeId);
  if (node === undefined || node.is_active !== 1) {
    throw new AppError(404, "not_found", "share link not found");
  }
  const html = renderSharedNode(store, node);
  return reply
    .header("content-type", "text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .header("x-content-type-options", "nosniff")
    .header("referrer-policy", "no-referrer")
    .header(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    )
    .send(html);
}
