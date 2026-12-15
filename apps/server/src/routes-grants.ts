/**
 * Grant routes — per-node sharing between users:
 *
 *  - POST   /api/grants {nodeId, granteeUserId? | granteeEmail?, role?}
 *           → {grant}        (owner/admin only; role read|edit, default read);
 *  - GET    /api/grants?nodeId= → {grants}  (owner/admin only);
 *  - DELETE /api/grants/:id     → {ok}      (owner/admin only; immediate);
 *  - GET    /api/grants/inbox   → {grants}  (any authenticated USER — the
 *           live grants matching the caller, with the granter's identity).
 *
 * Threat & trust model (documented in docs/features/sharing.md): a grant
 * covers its root's descendant closure — the keyed client derives that
 * closure over its local store's parentage, so children created later are
 * covered automatically. Grants target workspace MEMBERS (role "member" =
 * restricted, "owner" = full peer). Under protocol v4, `affectedNodeIds`
 * seals inside `$e`: restricted members write only with a subtree capability
 * key (`keyId`) backed by an unexpired, unrevoked write capability.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import type { Principal } from "./identity.js";
import { requireUserMember, requireWorkspaceOwner, resolvePrincipal } from "./routes-auth.js";
import { requireShareAdmin } from "./routes-shares.js";

const createBodySchema = z
  .object({
    nodeId: z.string().uuid(),
    granteeUserId: z.string().uuid().optional(),
    granteeEmail: z.string().email().optional(),
    role: z.enum(["read", "edit"]).default("read"),
  })
  .strict()
  .refine((body) => (body.granteeUserId !== undefined) !== (body.granteeEmail !== undefined), {
    message: "pass exactly one of granteeUserId or granteeEmail",
  });

const listQuerySchema = z.object({ nodeId: z.string().uuid() }).strict();

function grantView(row: {
  id: string;
  nodeId: string;
  granteeUserId: string | null;
  granteeEmail: string | null;
  role: string;
  createdBy: string;
  createdAt: number;
}) {
  return {
    id: row.id,
    nodeId: row.nodeId,
    granteeUserId: row.granteeUserId,
    granteeEmail: row.granteeEmail,
    role: row.role,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

/**
 * Throws 403 when a USER principal is a RESTRICTED member of the workspace
 * (role "member") unless every envelope in the batch carries the SAME subtree
 * capability `keyId` AND the caller presents a live bearer write-capability
 * token (`X-Write-Capability` / WS `writeCapability`) matching an unrevoked
 * `edit` grant for that `(workspaceId, userId, keyId)`. Owners/admins/operator
 * pass untouched. Wired into both relay ingest paths (HTTP batch + WS batch).
 */
export async function guardRestrictedWrite(
  ctx: ServerContext,
  principal: Principal,
  workspaceId: string,
  envelopes: readonly { keyId?: string | undefined }[],
  writeCapabilityToken?: string | null,
): Promise<void> {
  if (principal.kind !== "user") return;
  if (!ctx.auth.isRestrictedMember(workspaceId, principal.userId)) return;
  if (envelopes.length === 0) return;
  const keyIds = new Set(envelopes.map((env) => env.keyId));
  if (keyIds.size !== 1 || keyIds.has(undefined)) {
    throw new AppError(
      403,
      "forbidden",
      "restricted members must write with a single subtree capability keyId per batch — plaintext affectedNodeIds routing is retired in protocol v4",
    );
  }
  const keyId = envelopes[0]!.keyId!;
  if (
    writeCapabilityToken == null ||
    !ctx.auth.verifyWriteCapability(workspaceId, principal.userId, keyId, writeCapabilityToken)
  ) {
    throw new AppError(
      403,
      "forbidden",
      "no active write capability for this subtree key — ask the workspace owner for edit access",
    );
  }
}

const subtreeWrapSchema = z
  .object({
    userId: z.string().uuid(),
    wrappedKey: z.string().min(1).max(4096),
    role: z.enum(["read", "edit"]),
    writeTokenHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  })
  .strict();

const putSubtreeKeySchema = z
  .object({
    rootNodeId: z.string().uuid(),
    wraps: z.array(subtreeWrapSchema).min(1).max(1024),
  })
  .strict();

export function registerSubtreeKeyRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/workspaces/:id/subtree-keys", async (request) => {
    const { id } = request.params as { id: string };
    const userId = requireUserMember(ctx, request, id);
    return { keys: ctx.auth.listSubtreeKeysForMember(id, userId) };
  });

  app.put("/workspaces/:id/subtree-keys/:keyId", async (request) => {
    const { id, keyId } = request.params as { id: string; keyId: string };
    const ownerId = requireWorkspaceOwner(ctx, request, id);
    if (!/^[A-Za-z0-9_-]{32}$/.test(keyId)) {
      throw new AppError(422, "validation_failed", "keyId must be the 32-char b64u SHA-256 subtree key id");
    }
    const parsed = putSubtreeKeySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid subtree key grant");
    }
    try {
      ctx.auth.putSubtreeKeyGrant(id, keyId, parsed.data.rootNodeId, ownerId, parsed.data.wraps);
    } catch (error) {
      throw new AppError(422, "validation_failed", error instanceof Error ? error.message : String(error));
    }
    return { ok: true, keyId };
  });

  app.delete("/workspaces/:id/subtree-keys/:keyId", async (request) => {
    const { id, keyId } = request.params as { id: string; keyId: string };
    requireWorkspaceOwner(ctx, request, id);
    if (!ctx.auth.revokeSubtreeKey(id, keyId)) {
      throw new AppError(404, "not_found", "no such active subtree key");
    }
    return { ok: true };
  });
}

export function registerGrantRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/grants", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request);
    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid grant request");
    }
    const workspaceId = ctx.defaultWorkspace;
    // Node existence / class checks are client-side (the server holds no
    // derived store); the client-declared nodeId is trusted routing metadata.
    // Resolve the grantee: an explicit user id must name an account; an
    // email may stay pending until someone registers with it.
    let granteeUserId: string | undefined;
    let granteeEmail: string | undefined;
    if (parsed.data.granteeUserId !== undefined) {
      if (ctx.auth.findUserById(parsed.data.granteeUserId) === null) {
        throw new AppError(404, "not_found", `no account ${parsed.data.granteeUserId}`);
      }
      granteeUserId = parsed.data.granteeUserId;
    } else {
      granteeEmail = parsed.data.granteeEmail as string;
      const existing = ctx.auth.findUserByEmail(granteeEmail);
      if (existing !== null) granteeUserId = existing.id;
    }
    const createdBy = resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId;
    const grant = ctx.auth.createGrant({
      workspaceId,
      nodeId: parsed.data.nodeId,
      granteeUserId,
      granteeEmail: granteeUserId !== undefined ? undefined : granteeEmail,
      role: parsed.data.role,
      createdBy,
    });
    reply.code(201);
    return { grant: grantView(grant) };
  });

  app.get("/grants", async (request) => {
    requireShareAdmin(ctx, request);
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid grants query");
    }
    return { grants: ctx.auth.listGrantsForNode(ctx.defaultWorkspace, parsed.data.nodeId).map(grantView) };
  });

  app.delete("/grants/:id", async (request) => {
    requireShareAdmin(ctx, request);
    const { id } = request.params as { id: string };
    if (!ctx.auth.revokeGrant(id)) {
      throw new AppError(404, "not_found", "no such live grant");
    }
    return { ok: true };
  });

  // The Shares Inbox — any authenticated USER (the operator key is not a
  // grantee: it owns everything and answers an empty inbox).
  app.get("/grants/inbox", async (request) => {
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) {
      throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    }
    if (resolved.principal.kind !== "user") return { grants: [] };
    const userId = resolved.principal.userId;
    const grants = ctx.auth
      .grantInbox(userId)
      .filter((grant) => ctx.auth.membership(grant.workspaceId, userId) !== null);
    return {
      grants: grants.map((grant) => ({
        id: grant.id,
        workspaceId: grant.workspaceId,
        nodeId: grant.nodeId,
        role: grant.role,
        granteeUserId: grant.granteeUserId,
        granteeEmail: grant.granteeEmail,
        grantedByEmail: grant.grantedByEmail,
        grantedByDisplayName: grant.grantedByDisplayName,
        createdAt: grant.createdAt,
        /** The caller's membership role on the grant's workspace — "member"
         * marks the caller RESTRICTED there (write-guarded to edit closures);
         * the client gates hover previews on it. */
        workspaceRole: ctx.auth.membership(grant.workspaceId, userId),
      })),
    };
  });
}
