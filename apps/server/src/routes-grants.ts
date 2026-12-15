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
import { resolvePrincipal } from "./routes-auth.js";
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
 * (role "member") and any envelope lacks a subtree capability `keyId`.
 * Owners/admins/operator pass untouched. Wired into both relay ingest paths
 * (HTTP batch + WS batch frame).
 */
export async function guardRestrictedWrite(
  ctx: ServerContext,
  principal: Principal,
  workspaceId: string,
  envelopes: readonly { keyId?: string | undefined }[],
): Promise<void> {
  if (principal.kind !== "user") return;
  if (!ctx.auth.isRestrictedMember(workspaceId, principal.userId)) return;
  if (envelopes.some((env) => env.keyId === undefined)) {
    throw new AppError(
      403,
      "forbidden",
      "restricted members must write with a subtree capability key (keyId) — plaintext affectedNodeIds routing is retired in protocol v4",
    );
  }
  throw new AppError(
    403,
    "forbidden",
    "no active write capability for this subtree key — ask the workspace owner for access",
  );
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
