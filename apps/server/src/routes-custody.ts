import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { RecipientWorkspaceKeyWrap } from "@notees/protocol";

import type { StoredWorkspaceInvitation, WorkspaceMemberRole } from "./auth.js";
import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import type { Principal } from "./identity.js";
import { validateAccountKeys, validateRecipientWrap } from "./recipient-custody.js";
import { requireUser } from "./routes-auth.js";

const createInvitationSchema = z
  .object({
    email: z.string().trim().email(),
    role: z.enum(["reader", "editor", "member"]),
    wraps: z.array(z.unknown()).min(1).max(1000).optional(),
  })
  .strict();

const handoffSchema = z.object({ wraps: z.array(z.unknown()).min(1).max(1000) }).strict();

const rotationSchema = z
  .object({
    expectedEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    newEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    wraps: z.array(z.unknown()).max(1000),
    removeUserIds: z.array(z.string().uuid()).max(1000).default([]),
  })
  .strict();

function invitationView(invitation: StoredWorkspaceInvitation) {
  return {
    id: invitation.id,
    workspaceId: invitation.workspaceId,
    email: invitation.email,
    recipientUserId: invitation.recipientUserId,
    role: invitation.role,
    status: invitation.status,
    createdBy: invitation.createdBy,
    createdAt: invitation.createdAt,
    updatedAt: invitation.updatedAt,
    recipientPublicJwk: invitation.recipientPublicJwk,
    recipientFingerprint: invitation.recipientFingerprint,
    wraps: invitation.wraps,
  };
}

function userPrincipal(request: FastifyRequest, ctx: ServerContext): Extract<Principal, { kind: "user" }> {
  return requireUser(ctx, request);
}

function requireOwner(ctx: ServerContext, workspaceId: string, principal: Extract<Principal, { kind: "user" }>): void {
  const role = ctx.auth.membership(workspaceId, principal.userId);
  if (role === null) throw new AppError(404, "not_found", "no such workspace");
  if (role !== "owner") throw new AppError(403, "forbidden", "only the workspace owner can manage sharing");
}

function requireMember(ctx: ServerContext, workspaceId: string, principal: Extract<Principal, { kind: "user" }>): void {
  if (ctx.auth.membership(workspaceId, principal.userId) === null) {
    throw new AppError(404, "not_found", "no such workspace");
  }
}

function recipientMatches(invitation: StoredWorkspaceInvitation, principal: Extract<Principal, { kind: "user" }>, ctx: ServerContext): boolean {
  if (invitation.recipientUserId !== null) return invitation.recipientUserId === principal.userId;
  return ctx.auth.findUserById(principal.userId)?.email.toLowerCase() === invitation.email.toLowerCase();
}

function validateInvitationWrapSet(
  input: unknown[],
  ctx: ServerContext,
  workspaceId: string,
  inviterUserId: string,
  recipientId: string,
): RecipientWorkspaceKeyWrap[] {
  const currentEpoch = ctx.auth.currentKeyEpoch(workspaceId);
  const expectedEpochs = new Set(
    ctx.auth.recipientWraps(workspaceId, inviterUserId).map((wrap) => wrap.keyEpoch),
  );
  expectedEpochs.add(currentEpoch);
  const seenEpochs = new Set<number>();
  const wraps = input.map((candidate) => {
    const raw = candidate as { keyEpoch?: unknown } | null;
    const keyEpoch = typeof raw?.keyEpoch === "number" ? raw.keyEpoch : -1;
    const wrap = validateRecipientWrap(candidate, { workspaceId, recipientId, keyEpoch });
    if (seenEpochs.has(wrap.keyEpoch)) {
      throw new AppError(422, "validation_failed", "invitation wraps must not repeat a key epoch");
    }
    seenEpochs.add(wrap.keyEpoch);
    return wrap;
  });
  if (seenEpochs.size !== expectedEpochs.size || [...expectedEpochs].some((epoch) => !seenEpochs.has(epoch))) {
    throw new AppError(422, "validation_failed", "invitation wraps must cover every retained key epoch exactly once");
  }
  return wraps.sort((a, b) => a.keyEpoch - b.keyEpoch);
}

export function registerCustodyRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/auth/keys", async (request, reply) => {
    const principal = userPrincipal(request, ctx);
    const keys = await validateAccountKeys(request.body);
    const result = ctx.auth.putAccountKeys(principal.userId, keys);
    reply.code(result === "created" ? 201 : 200);
    return keys;
  });

  app.get("/auth/keys", async (request) => {
    const principal = userPrincipal(request, ctx);
    const keys = ctx.auth.getAccountKeys(principal.userId);
    if (keys === null) throw new AppError(404, "not_found", "account agreement keys have not been installed");
    return keys;
  });

  app.get("/users/:userId/key", async (request) => {
    userPrincipal(request, ctx);
    const { userId } = request.params as { userId: string };
    if (!z.string().uuid().safeParse(userId).success || ctx.auth.findUserById(userId) === null) {
      throw new AppError(404, "not_found", "no such account");
    }
    const keys = ctx.auth.getAccountKeys(userId);
    if (keys === null) throw new AppError(404, "not_found", "account agreement public key is not available");
    return { userId, publicJwk: keys.publicJwk, fingerprint: keys.fingerprint };
  });

  app.get("/workspaces/:id/keys", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id } = request.params as { id: string };
    requireMember(ctx, id, principal);
    const wraps = ctx.auth.recipientWraps(id, principal.userId);
    const legacyWrappedKey = ctx.auth.legacyWrapForCreator(id, principal.userId);
    return {
      workspaceId: id,
      currentEpoch: ctx.auth.currentKeyEpoch(id),
      wraps,
      ...(legacyWrappedKey !== undefined ? { legacyWrappedKey: { keyEpoch: 0, wrappedKey: legacyWrappedKey } } : {}),
    };
  });

  app.get("/workspaces/:id/members", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id } = request.params as { id: string };
    requireMember(ctx, id, principal);
    return { workspaceId: id, currentEpoch: ctx.auth.currentKeyEpoch(id), members: ctx.auth.listMembers(id) };
  });

  app.delete("/workspaces/:id/members/:userId", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id, userId } = request.params as { id: string; userId: string };
    requireOwner(ctx, id, principal);
    await ctx.workspaceWrites.runExclusive(id, () => {
      requireOwner(ctx, id, principal);
      ctx.auth.removeMember(id, userId);
    });
    ctx.bus.closeUsers(id, [userId]);
    return { ok: true, removedUserId: userId };
  });

  app.post("/workspaces/:id/invitations", async (request, reply) => {
    const principal = userPrincipal(request, ctx);
    const { id } = request.params as { id: string };
    requireOwner(ctx, id, principal);
    const parsed = createInvitationSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid invitation");
    }
    const email = parsed.data.email.toLowerCase();
    const recipient = ctx.auth.findUserByEmail(email);
    if (recipient !== null && ctx.auth.membership(id, recipient.id) !== null) {
      throw new AppError(409, "conflict", "account is already a workspace member");
    }
    if (ctx.auth.listOutgoingInvitations(id).some((invitation) =>
      invitation.email.toLowerCase() === email && ["awaiting-key", "pending"].includes(invitation.status))) {
      throw new AppError(409, "conflict", "an active invitation already exists for this email");
    }
    const keys = recipient === null ? null : ctx.auth.getAccountKeys(recipient.id);
    let wraps: RecipientWorkspaceKeyWrap[] = [];
    if (parsed.data.wraps !== undefined) {
      if (recipient === null || keys === null) {
        throw new AppError(422, "validation_failed", "recipient wraps require an existing recipient account public key");
      }
      wraps = validateInvitationWrapSet(parsed.data.wraps, ctx, id, principal.userId, recipient.id);
    }
    const invitation = ctx.auth.createInvitation({
      workspaceId: id,
      email,
      recipientUserId: recipient?.id ?? null,
      recipientPublicJwk: keys?.publicJwk ?? null,
      recipientFingerprint: keys?.fingerprint ?? null,
      role: parsed.data.role as WorkspaceMemberRole,
      wraps,
      createdBy: principal.userId,
    });
    reply.code(201);
    return { invitation: invitationView(invitation) };
  });

  app.get("/workspaces/:id/invitations", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id } = request.params as { id: string };
    requireOwner(ctx, id, principal);
    return { invitations: ctx.auth.listOutgoingInvitations(id).map(invitationView) };
  });

  app.get("/invitations/incoming", async (request) => {
    const principal = userPrincipal(request, ctx);
    return { invitations: ctx.auth.listIncomingInvitations(principal.userId).map(invitationView) };
  });

  app.patch("/workspaces/:id/invitations/:invitationId", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id, invitationId } = request.params as { id: string; invitationId: string };
    requireOwner(ctx, id, principal);
    const parsed = handoffSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid invitation handoff");
    }
    return ctx.workspaceWrites.runExclusive(id, () => {
      requireOwner(ctx, id, principal);
      const invitation = ctx.auth.invitation(invitationId);
      if (invitation === null || invitation.workspaceId !== id) {
        throw new AppError(404, "not_found", "no such invitation");
      }
      if (!["awaiting-key", "pending"].includes(invitation.status)) {
        throw new AppError(409, "conflict", "invitation is no longer active");
      }
      const recipient = ctx.auth.findUserByEmail(invitation.email);
      if (recipient === null) throw new AppError(409, "conflict", "recipient account does not exist yet");
      const keys = ctx.auth.getAccountKeys(recipient.id);
      if (keys === null) throw new AppError(409, "conflict", "recipient account public key is not available yet");
      const wraps = validateInvitationWrapSet(parsed.data.wraps, ctx, id, principal.userId, recipient.id);
      const updated = ctx.auth.updateInvitationWraps(invitationId, {
        recipientUserId: recipient.id,
        recipientPublicJwk: keys.publicJwk,
        recipientFingerprint: keys.fingerprint,
        wraps,
      });
      return { invitation: invitationView(updated) };
    });
  });

  app.post("/invitations/:invitationId/accept", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { invitationId } = request.params as { invitationId: string };
    const initial = ctx.auth.invitation(invitationId);
    if (initial === null) throw new AppError(404, "not_found", "no such invitation");
    if (!recipientMatches(initial, principal, ctx)) throw new AppError(403, "forbidden", "invitation belongs to another recipient");
    return ctx.workspaceWrites.runExclusive(initial.workspaceId, () => {
      const invitation = ctx.auth.invitation(invitationId)!;
      if (!recipientMatches(invitation, principal, ctx)) throw new AppError(403, "forbidden", "invitation belongs to another recipient");
      if (invitation.status === "awaiting-key") {
        throw new AppError(409, "conflict", "invitation is awaiting a recipient key handoff");
      }
      const accepted = ctx.auth.acceptInvitation(invitationId, principal.userId);
      return { invitation: invitationView(accepted), membership: { workspaceId: invitation.workspaceId, userId: principal.userId, role: invitation.role } };
    });
  });

  app.post("/invitations/:invitationId/decline", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { invitationId } = request.params as { invitationId: string };
    const invitation = ctx.auth.invitation(invitationId);
    if (invitation === null) throw new AppError(404, "not_found", "no such invitation");
    if (!recipientMatches(invitation, principal, ctx)) throw new AppError(403, "forbidden", "invitation belongs to another recipient");
    return { invitation: invitationView(ctx.auth.setInvitationStatus(invitationId, "declined")) };
  });

  app.delete("/workspaces/:id/invitations/:invitationId", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id, invitationId } = request.params as { id: string; invitationId: string };
    requireOwner(ctx, id, principal);
    const invitation = ctx.auth.invitation(invitationId);
    if (invitation === null || invitation.workspaceId !== id) throw new AppError(404, "not_found", "no such invitation");
    return { invitation: invitationView(ctx.auth.setInvitationStatus(invitationId, "revoked")) };
  });

  app.post("/workspaces/:id/key-epochs", async (request) => {
    const principal = userPrincipal(request, ctx);
    const { id } = request.params as { id: string };
    requireOwner(ctx, id, principal);
    const parsed = rotationSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid key epoch rotation");
    }
    await ctx.workspaceWrites.runExclusive(id, () => {
      requireOwner(ctx, id, principal);
      const members = ctx.auth.listMembers(id);
      const retained = new Set(members.filter((member) => !parsed.data.removeUserIds.includes(member.userId)).map((member) => member.userId));
      const wraps = parsed.data.wraps.map((candidate) => {
        const raw = candidate as { recipientId?: unknown };
        if (typeof raw.recipientId !== "string" || !retained.has(raw.recipientId)) {
          throw new AppError(422, "validation_failed", "every wrap must name a retained workspace member");
        }
        return validateRecipientWrap(candidate, {
          workspaceId: id,
          recipientId: raw.recipientId,
          keyEpoch: parsed.data.newEpoch,
        });
      });
      ctx.auth.rotateKeyEpoch({
        workspaceId: id,
        expectedEpoch: parsed.data.expectedEpoch,
        newEpoch: parsed.data.newEpoch,
        wraps,
        removeUserIds: parsed.data.removeUserIds,
      });
    });
    ctx.bus.closeUsers(id, parsed.data.removeUserIds);
    ctx.bus.broadcast(id, JSON.stringify({
      type: "keyEpoch",
      wsProtocolVersion: 2,
      workspaceId: id,
      keyEpoch: parsed.data.newEpoch,
    }));
    return { workspaceId: id, currentEpoch: parsed.data.newEpoch, removedUserIds: parsed.data.removeUserIds };
  });
}
