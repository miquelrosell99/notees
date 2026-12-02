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
 * Read source: the envelope by default; NOTEES_SHARE_READS=legacy flips the
 * management list to the retained legacy tables (the rollback switch — dual
 * write stays active either way, so flipping back is zero-data-movement).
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
import { digestShareToken, type ShareEnvelopeRow, type ShareKind } from "./share-envelope.js";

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
  };
}

/** The legacy-read rollback mapping: same view, values from the retained tables. */
function legacyShareViews(
  ctx: ServerContext,
  filter: { kind?: ShareKind | undefined; nodeId?: string | undefined },
): Array<Record<string, unknown>> {
  const workspaceId = ctx.defaultWorkspace;
  const views: Array<Record<string, unknown>> = [];
  if (filter.kind === undefined || filter.kind === "link") {
    for (const link of ctx.shares.list(workspaceId, filter.nodeId)) {
      const envelope = ctx.shareEnvelope.findByToken(link.token);
      views.push({
        id: envelope?.id ?? `legacy:${digestShareToken(link.token)}`,
        kind: "link",
        nodeId: link.nodeId,
        workspaceId: link.workspaceId,
        capability: "read",
        subjectUserId: null,
        subjectEmail: null,
        displayName: null,
        createdBy: link.createdBy,
        createdAt: link.createdAt,
        expiresAt: link.expiresAt,
        revokedAt: link.revokedAt,
        hasArtifact: link.artifact !== null,
        sealedAt: envelope?.sealedAt ?? null,
        replacesId: null,
      });
    }
  }
  if (filter.kind === undefined || filter.kind === "grant") {
    // The legacy management surface lists per node; the unified one lists the
    // whole workspace — the legacy read walks the workspace's grant rows.
    for (const grant of ctx.auth.listAllGrants()) {
      if (grant.workspaceId !== workspaceId) continue;
      if (filter.nodeId !== undefined && grant.nodeId !== filter.nodeId) continue;
      views.push({
        id: grant.id,
        kind: "grant",
        nodeId: grant.nodeId,
        workspaceId: grant.workspaceId,
        capability: grant.role,
        subjectUserId: grant.granteeUserId,
        subjectEmail: grant.granteeEmail,
        displayName: null,
        createdBy: grant.createdBy,
        createdAt: grant.createdAt,
        expiresAt: null,
        revokedAt: grant.revokedAt,
        hasArtifact: false,
        sealedAt: null,
        replacesId: null,
      });
    }
  }
  if (filter.kind === undefined || filter.kind === "sealed") {
    for (const sealed of ctx.auth.listAllConfidentialShares()) {
      if (sealed.workspaceId !== workspaceId) continue;
      if (filter.nodeId !== undefined && sealed.nodeId !== filter.nodeId) continue;
      views.push({
        id: sealed.id,
        kind: "sealed",
        nodeId: sealed.nodeId,
        workspaceId: sealed.workspaceId,
        capability: "read",
        subjectUserId: null,
        subjectEmail: sealed.recipientEmail,
        displayName: sealed.displayName,
        createdBy: sealed.createdBy,
        createdAt: sealed.createdAt,
        expiresAt: null,
        revokedAt: sealed.revokedAt,
        hasArtifact: true,
        sealedAt: sealed.createdAt,
        replacesId: null,
      });
    }
  }
  views.sort((a, b) => (b.createdAt as number) - (a.createdAt as number));
  return views;
}

/** Revoke by internal id, mirroring into the retained legacy table (rollback safety). */
function revokeUnified(ctx: ServerContext, id: string, actorId: string | null): boolean {
  if (id.startsWith("legacy:")) {
    // A legacy-mode row whose envelope counterpart was missing: revoke the
    // retained row directly (the sink carries it into the envelope).
    const digest = id.slice("legacy:".length);
    return ctx.shares.revokeByDigest(digest);
  }
  const row = ctx.shareEnvelope.get(id);
  if (row === null) return false;
  const revoked = ctx.shareEnvelope.revoke(id, actorId);
  if (!revoked) return false;
  // Mirror into the retained legacy table so legacy reads agree (rollback).
  if (row.kind === "link" && row.tokenDigest !== null) {
    ctx.shares.revokeByDigest(row.tokenDigest);
  } else if (row.kind === "grant") {
    ctx.auth.revokeGrant(id);
  } else if (row.kind === "sealed") {
    ctx.auth.revokeConfidentialShare(id);
  }
  return true;
}

/**
 * The sealed-only migration's enforcement arm: past the announced cutoff,
 * every live link still serving server-rendered PLAINTEXT is REVOKED (never
 * deleted) — in the envelope AND the retained legacy table — with a
 * `cutoff_revoke` audit event. Lazy (runs on the owner listing and on each
 * public plaintext hit) so no background sweeper decides content access.
 * Returns the number revoked.
 */
export function sweepLegacyPlaintextCutoff(ctx: ServerContext): number {
  const cutoff = ctx.config.legacyShareCutoff;
  if (cutoff === null || Date.now() < cutoff) return 0;
  let revoked = 0;
  for (const row of ctx.shareEnvelope.legacyPlaintextLinks(ctx.defaultWorkspace)) {
    if (row.revokedAt !== null) continue;
    if (ctx.shareEnvelope.revoke(row.id, null, "cutoff_revoke")) {
      revoked += 1;
      if (row.tokenDigest !== null) ctx.shares.revokeByDigest(row.tokenDigest);
    }
  }
  return revoked;
}

export function registerSharingRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/sharing/shares", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid shares query");
    }
    if (ctx.config.shareReads === "legacy") {
      return { shares: legacyShareViews(ctx, parsed.data) };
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

  // --- the sealed-only migration (slice 3) ------------------------------------

  /**
   * The legacy-plaintext register (owner/admin): every link share still
   * carrying NO artifact — the reseal candidates — plus the rows the
   * announced cutoff already revoked, reported (never silently deleted).
   * The sweep runs here so the owner's listing itself enforces the cutoff.
   */
  app.get("/sharing/legacy-plaintext", async (request) => {
    requireShareAdmin(ctx, request);
    sweepLegacyPlaintextCutoff(ctx);
    const rows = ctx.shareEnvelope.legacyPlaintextLinks(ctx.defaultWorkspace);
    return {
      /** The announced cutoff (epoch millis), or null when none is set. */
      cutoffAt: ctx.config.legacyShareCutoff,
      shares: rows.map((row) => ({
        id: row.id,
        nodeId: row.nodeId,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        revokedAt: row.revokedAt,
        status:
          row.revokedAt === null
            ? "pending-reseal"
            : ctx.shareEnvelope.hasEvent(row.id, "cutoff_revoke")
              ? "revoked-by-cutoff"
              : "revoked",
      })),
    };
  });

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
