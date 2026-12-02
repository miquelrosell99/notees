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
    const link = ctx.shares.listAll().find((row) => digestShareToken(row.token) === digest);
    if (link === undefined) return false;
    return ctx.shares.revoke(link.token);
  }
  const row = ctx.shareEnvelope.get(id);
  if (row === null) return false;
  const revoked = ctx.shareEnvelope.revoke(id, actorId);
  if (!revoked) return false;
  // Mirror into the retained legacy table so legacy reads agree (rollback).
  if (row.kind === "link" && row.tokenDigest !== null) {
    const link = ctx.shares.listAll().find((candidate) => digestShareToken(candidate.token) === row.tokenDigest);
    if (link !== undefined) ctx.shares.revoke(link.token);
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
}
