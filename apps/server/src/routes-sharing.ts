/**
 * The unified sharing API — the consolidation's single management + inbox
 * surface over the share envelope (routes-sharing.ts):
 *
 *  - GET    /api/sharing/shares?kind=&nodeId= → {shares}  (owner/admin only)
 *           — every share of the default workspace across all three kinds,
 *           newest first, revoked included (history). Rows carry the internal
 *           id, NEVER the token or the artifact: tokens are digest-only at
 *           rest, so a listing cannot leak a live capability and the raw
 *           token exists only in the mint response.
 *  - DELETE /api/sharing/shares/:id → {ok}  (owner/admin only) — immediate
 *           revocation by internal id; mirrored into the retained legacy
 *           table so a rollback to legacy reads cannot resurrect the share.
 *  - GET    /api/sharing/inbox → {grants, confidential}  (any authenticated
 *           USER) — the aggregated Shares Inbox: the caller's live member
 *           grants (pending email grants included) AND her confidential
 *           shares in one round-trip, item shapes identical to the legacy
 *           inbox routes (which stay as thin aliases during the transition).
 *
 * Read source: the consolidated digest-only envelope (dual-write into the
 * retained legacy tables stays active for coordination-DB rollback safety).
 *
 * The threat model (digest-only tokens, the honest write-guard boundary,
 * audit privacy) is docs/developers/sharing-threat-model.md.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal } from "./routes-auth.js";
import { requireShareAdmin } from "./routes-shares.js";
import type { ShareEnvelopeRow } from "./share-envelope.js";

const listQuerySchema = z
  .object({
    kind: z.enum(["link", "grant", "sealed"]).optional(),
    nodeId: z.string().uuid().optional(),
  })
  .strict();

const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

const resealBodySchema = z
  .object({
    artifact: z
      .string()
      .min(1)
      .max(MAX_ARTIFACT_BYTES, `share artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte cap`),
    /** Epoch millis; omit to inherit the predecessor's expiry. */
    expiresAt: z.number().int().positive().optional(),
  })
  .strict()
  .refine((body) => body.expiresAt === undefined || body.expiresAt > Date.now(), {
    message: "expiresAt must be in the future",
  });

const auditQuerySchema = z
  .object({
    shareId: z.string().min(1).optional(),
    kind: z.enum(["link", "grant", "sealed"]).optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .strict();

/**
 * The management view of one envelope row: identity, lifecycle, and shape —
 * NEVER the token (digest-only at rest) and NEVER artifact bytes.
 */
function unifiedShareView(row: ShareEnvelopeRow): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    nodeId: row.nodeId,
    workspaceId: row.workspaceId,
    capability: row.capability,
    subjectUserId: row.subjectUserId,
    subjectEmail: row.subjectEmail,
    /** The sealed kind's owner-written label; null for links and grants. */
    displayName: row.displayName,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    hasArtifact: row.artifact !== null,
    /** Snapshot export time — when the client sealed the attached artifact. */
    sealedAt: row.sealedAt,
    /** Refresh chain: the row this one replaced (a reseal's predecessor). */
    replacesId: row.replacesId,
    /** 'snapshot' (static sealed HTML) or 'live' (subtree-key live bundle + SSE). */
    mode: row.mode,
    keyId: row.keyId,
  };
}

/** Revoke by internal id, mirroring into the retained legacy table (rollback safety). */
function revokeUnified(ctx: ServerContext, id: string, actorId: string | null): boolean {
  const row = ctx.shareEnvelope.get(id);
  if (row === null) return false;
  const revoked = ctx.shareEnvelope.revoke(id, actorId);
  if (!revoked) return false;
  // Mirror into the retained legacy table so coordination state stays consistent.
  if (row.kind === "link" && row.tokenDigest !== null) {
    ctx.shares.revokeByDigest(row.tokenDigest);
  } else if (row.kind === "grant") {
    ctx.auth.revokeGrant(id);
  } else if (row.kind === "sealed") {
    ctx.auth.revokeConfidentialShare(id);
  }
  return true;
}

export function registerSharingRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/sharing/shares", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid shares query");
    }
    const rows = ctx.shareEnvelope.list(ctx.defaultWorkspace, parsed.data);
    return { shares: rows.map(unifiedShareView) };
  });

  app.delete("/sharing/shares/:id", async (request) => {
    const resolved = requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    const actorId = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    if (!revokeUnified(ctx, id, actorId)) {
      throw new AppError(404, "not_found", "no such live share");
    }
    return { ok: true };
  });

  // The aggregated Shares Inbox — any authenticated USER (the operator key is
  // not a grantee/addressee: empty lists). Pending email grants and
  // confidential shares ride the SAME response, item shapes byte-identical
  // to the legacy inbox routes.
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
    return { grants, confidential: ctx.auth.confidentialShareInbox(userId) };
  });

  /**
   * The audit read surface (owner/admin — the same gate as share
   * management). Rows carry share id, kind, workspace, event, actor (where
   * known), timestamp, outcome — and NOTHING else: the audit table has no
   * column that could hold a token, a digest, a fragment key, a password,
   * an IP, a user agent, a title, or content (the privacy contract).
   */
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

  // --- client-side reseal -----------------------------------------------------

  /**
   * Reseal a link: the authorized owner CLIENT rendered the live subtree and
   * sealed the replacement artifact (the server never reseals content
   * itself — for keyed workspaces it cannot). Mints the replacement link
   * (a fresh token, returned ONCE here), revokes the predecessor, and chains
   * them via replaces_id — the snapshot's export time is the new row's
   * sealed_at. Both sides mirror into the retained legacy table (rollback).
   */
  app.post("/sharing/shares/:id/reseal", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    const parsed = resealBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid reseal request");
    }
    const old = ctx.shareEnvelope.get(id);
    if (old === null || old.kind !== "link" || old.revokedAt !== null) {
      throw new AppError(404, "not_found", "no such live link share");
    }
    const actorId = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    const { row, token } = ctx.shareEnvelope.mintLink({
      workspaceId: old.workspaceId,
      nodeId: old.nodeId,
      createdBy: actorId,
      expiresAt: parsed.data.expiresAt ?? old.expiresAt,
      artifact: parsed.data.artifact,
      replacesId: old.id,
      actorId,
    });
    ctx.shareEnvelope.revoke(old.id, actorId);
    if (old.tokenDigest !== null) ctx.shares.revokeByDigest(old.tokenDigest);
    ctx.shares.mirror({
      token,
      workspaceId: row.workspaceId,
      nodeId: row.nodeId,
      createdBy: actorId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      artifact: parsed.data.artifact,
    });
    reply.code(201);
    return {
      share: {
        id: row.id,
        token,
        urlPath: `/s/${token}`,
        nodeId: row.nodeId,
        workspaceId: row.workspaceId,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        sealedAt: row.sealedAt,
        replacesId: old.id,
      },
    };
  });
}
