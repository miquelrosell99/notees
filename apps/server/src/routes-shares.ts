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
import { renderShareViewer } from "./share-viewer.js";
import { renderLiveShareViewer } from "./live-share-viewer.js";
import { envelopeIsLive, type ShareEnvelopeRow } from "./share-envelope.js";
import type { ShareRow } from "./shares.js";
import { shareIsLive } from "./shares.js";

const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const LIVE_HEARTBEAT_MS = 15_000;

const artifactBodySchema = z
  .object({
    ciphertext: z
      .string()
      .min(1)
      .max(MAX_ARTIFACT_BYTES, `share artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte cap`),
    /** Live bundles: the relay seq watermark the sealed initial render covers. */
    upToSeq: z.number().int().nonnegative().optional(),
  })
  .strict();

const createBodySchema = z
  .object({
    nodeId: z.string().uuid(),
    /** Epoch millis after which the link stops resolving; omit = no expiry. */
    expiresAt: z.number().int().positive().optional(),
    /** 'snapshot' = sealed static HTML; 'live' = sealed bundle + keyId catch-up + SSE. */
    mode: z.enum(["snapshot", "live"]).default("snapshot"),
    keyId: z.string().regex(/^[A-Za-z0-9_-]{32}$/).optional(),
  })
  .strict()
  .refine((body) => body.expiresAt === undefined || body.expiresAt > Date.now(), {
    message: "expiresAt must be in the future",
  })
  .refine((body) => body.mode !== "live" || body.keyId !== undefined, {
    message: "mode 'live' requires the subtree keyId",
  });

const liveCatchUpSchema = z
  .object({
    afterSeq: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(1000).default(1000),
  })
  .strict();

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
  const envelope = ctx.shareEnvelope.findByToken(row.token);
  return {
    token: row.token,
    /** The unified envelope id (additive — the digest-only management surface
     *  addresses rows by this id; the token rides the mint/list responses
     *  only during the transition). */
    id: envelope?.id ?? null,
    /** The public route's path — clients prefix their own server origin. */
    urlPath: `/s/${row.token}`,
    nodeId: row.nodeId,
    workspaceId: row.workspaceId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    mode: envelope?.mode ?? "snapshot",
    keyId: envelope?.keyId ?? null,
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
    // Node existence / class checks are client-side (the server holds no
    // derived store); the client-declared nodeId is trusted routing metadata.
    const createdBy = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    if (parsed.data.mode === "live") {
      const grant = ctx.auth.getSubtreeKeyGrant(workspaceId, parsed.data.keyId!);
      if (grant === null || grant.revokedAt !== null || grant.rootNodeId !== parsed.data.nodeId) {
        throw new AppError(
          422,
          "validation_failed",
          "a live share requires an active subtree key grant bound to this nodeId — register the subtree key first",
        );
      }
    }
    const share = ctx.shares.create({
      workspaceId,
      nodeId: parsed.data.nodeId,
      createdBy,
      expiresAt: parsed.data.expiresAt ?? null,
      mode: parsed.data.mode,
      ...(parsed.data.keyId !== undefined ? { keyId: parsed.data.keyId } : {}),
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

  // attach (or replace) the SEALED ARTIFACT for a share — the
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
    const envelope = ctx.shareEnvelope.findByToken(token);
    const upToSeq =
      parsed.data.upToSeq ??
      (envelope?.mode === "live" ? ctx.relay.latestSeq(envelope.workspaceId) : undefined);
    if (!ctx.shares.putArtifact(token, parsed.data.ciphertext, upToSeq)) {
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
 * Token lookup is BY DIGEST against the consolidated envelope. Only
 * client-sealed artifacts resolve — plaintext server-rendered shares are
 * retired (E2EE is the only mode). Liveness is re-evaluated per request —
 * revocation is immediate. Artifact serves record access audit (the owner's
 * only window into capability use); revoked/expired hits record
 * access_denied, and the first observed expiry records `expire` once.
 */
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
    const row = ctx.shareEnvelope.findByToken(token);
    if (row === null) {
      throw new AppError(404, "not_found", "share link not found");
    }
    return serveEnvelopeShare(ctx, row, reply, token);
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
    return { ...page, latestSeq: ctx.relay.latestSeq(row.workspaceId) };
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

/** The sealed-artifact public view. */
async function serveEnvelopeShare(
  ctx: ServerContext,
  row: ShareEnvelopeRow,
  reply: import("fastify").FastifyReply,
  token: string,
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
    const isLive = row.mode === "live" && row.keyId !== null;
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
        isLive
          ? renderLiveShareViewer({
              token,
              workspaceId: row.workspaceId,
              keyId: row.keyId!,
              artifact: row.artifact,
              artifactSeq: row.artifactSeq ?? 0,
            })
          : renderShareViewer(row.artifact),
      );
  }
  // Artifact-less legacy plaintext links are RETIRED (E2EE is the only mode).
  throw new AppError(404, "not_found", "share link not found");
}
