import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal, type ResolvedRequest } from "./routes-auth.js";
import {
  SHARED_SPACE_HISTORY_LIMIT,
  SharedSpaceStorageError,
  type SharedSpaceHistoryEntry,
  type SharedSpaceLeaderLease,
  type SharedSpaceRecord,
  type SharedSpaceStorage,
} from "./shared-spaces.js";

const createBodySchema = z
  .object({
    sourceWorkspaceId: z.string().uuid(),
    rootNodeId: z.string().uuid(),
    sharedWorkspaceId: z.string().uuid(),
  })
  .strict()
  .refine((body) => body.sourceWorkspaceId !== body.sharedWorkspaceId, {
    message: "a shared space requires an independent target workspace",
  });

const listQuerySchema = z
  .object({
    sourceWorkspaceId: z.string().uuid().optional(),
    sharedWorkspaceId: z.string().uuid().optional(),
  })
  .strict()
  .refine((query) => (query.sourceWorkspaceId === undefined) !== (query.sharedWorkspaceId === undefined), {
    message: "exactly one of sourceWorkspaceId or sharedWorkspaceId is required",
  });
const spaceParamsSchema = z.object({ id: z.string().uuid() }).strict();
const leaderBodySchema = z.object({ leaderId: z.string().min(1).max(128) }).strict();
const historyQuerySchema = z
  .object({
    limit: z.coerce.number().int().positive().max(SHARED_SPACE_HISTORY_LIMIT).default(SHARED_SPACE_HISTORY_LIMIT),
  })
  .strict();

export interface SharedSpaceRouteOptions {
  now?: () => number;
}

function validationError(message: string): AppError {
  return new AppError(422, "validation_failed", message);
}

function parse<T>(schema: z.ZodType<T>, value: unknown, fallback: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw validationError(parsed.error.issues[0]?.message ?? fallback);
  return parsed.data;
}

function sharedSpaceView(row: SharedSpaceRecord): SharedSpaceRecord {
  return {
    id: row.id,
    sourceWorkspaceId: row.sourceWorkspaceId,
    rootNodeId: row.rootNodeId,
    sharedWorkspaceId: row.sharedWorkspaceId,
    ownerUserId: row.ownerUserId,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
  };
}

function leaderView(lease: SharedSpaceLeaderLease): SharedSpaceLeaderLease {
  return {
    leaderId: lease.leaderId,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
  };
}

function historyView(entry: SharedSpaceHistoryEntry): SharedSpaceHistoryEntry {
  return {
    sequence: entry.sequence,
    sharedSpaceId: entry.sharedSpaceId,
    event: entry.event,
    actorUserId: entry.actorUserId,
    leaderId: entry.leaderId,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
  };
}

function requireWorkspaceManager(
  ctx: ServerContext,
  request: FastifyRequest,
  workspaceId: string,
  side: "source" | "target",
): ResolvedRequest {
  const resolved = resolvePrincipal(ctx, request);
  if (resolved === null) {
    throw new AppError(401, "unauthenticated", "invalid or missing credentials");
  }
  if (resolved.principal.kind === "apikey" || resolved.principal.isAdmin) return resolved;
  const role = ctx.auth.membership(workspaceId, resolved.principal.userId);
  if (role === null) throw new AppError(404, "not_found", `no such ${side} workspace`);
  if (role !== "owner") {
    throw new AppError(403, "forbidden", `managing shared spaces requires the ${side} workspace owner role`);
  }
  return resolved;
}

function requireSourceManager(ctx: ServerContext, request: FastifyRequest, sourceWorkspaceId: string): ResolvedRequest {
  return requireWorkspaceManager(ctx, request, sourceWorkspaceId, "source");
}

function requireTargetManager(ctx: ServerContext, request: FastifyRequest, sharedWorkspaceId: string): ResolvedRequest {
  return requireWorkspaceManager(ctx, request, sharedWorkspaceId, "target");
}

function actorUserId(resolved: ResolvedRequest): string | null {
  return resolved.principal.kind === "user" ? resolved.principal.userId : null;
}

function storageCall<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof SharedSpaceStorageError) {
      if (error.code === "not_found") throw new AppError(404, "not_found", error.message);
      throw new AppError(409, "conflict", error.message);
    }
    throw error;
  }
}

function requireSpaceManager(
  ctx: ServerContext,
  request: FastifyRequest,
  storage: SharedSpaceStorage,
  id: string,
): { resolved: ResolvedRequest; sharedSpace: SharedSpaceRecord } {
  const sharedSpace = storageCall(() => {
    const row = storage.get(id);
    if (row === null) throw new SharedSpaceStorageError("not_found", "no such shared space");
    return row;
  });
  const resolved = resolvePrincipal(ctx, request);
  if (resolved === null) {
    throw new AppError(401, "unauthenticated", "invalid or missing credentials");
  }
  if (resolved.principal.kind === "user" && !resolved.principal.isAdmin) {
    const sourceRole = ctx.auth.membership(sharedSpace.sourceWorkspaceId, resolved.principal.userId);
    const targetRole = ctx.auth.membership(sharedSpace.sharedWorkspaceId, resolved.principal.userId);
    if (sourceRole === null && targetRole === null) throw new AppError(404, "not_found", "no such shared space");
    if (sourceRole !== "owner" && targetRole !== "owner") {
      throw new AppError(403, "forbidden", "managing shared spaces requires a source or target workspace owner role");
    }
  }
  return { resolved, sharedSpace };
}

function requireSourceSpaceManager(
  ctx: ServerContext,
  request: FastifyRequest,
  storage: SharedSpaceStorage,
  id: string,
): { resolved: ResolvedRequest; sharedSpace: SharedSpaceRecord } {
  const sharedSpace = storageCall(() => {
    const row = storage.get(id);
    if (row === null) throw new SharedSpaceStorageError("not_found", "no such shared space");
    return row;
  });
  const resolved = requireSourceManager(ctx, request, sharedSpace.sourceWorkspaceId);
  return { resolved, sharedSpace };
}

function sourceOwnerUserId(ctx: ServerContext, sourceWorkspaceId: string): string {
  const owner = ctx.auth.listMembers(sourceWorkspaceId).find((member) => member.role === "owner");
  if (owner === undefined) {
    throw validationError("the source workspace must have an owner before creating a shared space");
  }
  return owner.userId;
}

export function registerSharedSpaceRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  storage: SharedSpaceStorage,
  options: SharedSpaceRouteOptions = {},
): void {
  const now = () => options.now?.() ?? Date.now();

  app.post("/shared-spaces", async (request, reply) => {
    const body = parse(createBodySchema, request.body ?? {}, "invalid shared-space request");
    const resolved = requireSourceManager(ctx, request, body.sourceWorkspaceId);
    requireTargetManager(ctx, request, body.sharedWorkspaceId);
    const sharedSpace = storageCall(() =>
      storage.create({
        sourceWorkspaceId: body.sourceWorkspaceId,
        rootNodeId: body.rootNodeId,
        sharedWorkspaceId: body.sharedWorkspaceId,
        ownerUserId: sourceOwnerUserId(ctx, body.sourceWorkspaceId),
        actorUserId: actorUserId(resolved),
      }, now()),
    );
    reply.code(201);
    return { sharedSpace: sharedSpaceView(sharedSpace) };
  });

  app.get("/shared-spaces", async (request) => {
    const query = parse(listQuerySchema, request.query ?? {}, "invalid shared-space list query");
    if (query.sourceWorkspaceId !== undefined) {
      requireSourceManager(ctx, request, query.sourceWorkspaceId);
      return { sharedSpaces: storage.list(query.sourceWorkspaceId).map(sharedSpaceView) };
    }
    requireTargetManager(ctx, request, query.sharedWorkspaceId!);
    return { sharedSpaces: storage.listTarget(query.sharedWorkspaceId!).map(sharedSpaceView) };
  });

  app.delete("/shared-spaces/:id", async (request) => {
    const params = parse(spaceParamsSchema, request.params, "invalid shared-space id");
    const { resolved } = requireSpaceManager(ctx, request, storage, params.id);
    const sharedSpace = storageCall(() => storage.revoke(params.id, actorUserId(resolved), now()));
    return { sharedSpace: sharedSpaceView(sharedSpace) };
  });

  app.get("/shared-spaces/:id/state", async (request) => {
    const params = parse(spaceParamsSchema, request.params, "invalid shared-space id");
    requireSpaceManager(ctx, request, storage, params.id);
    const state = storageCall(() => storage.state(params.id, now()));
    return {
      sharedSpace: sharedSpaceView(state.sharedSpace),
      leader: state.leader === null ? null : leaderView(state.leader),
    };
  });

  app.get("/shared-spaces/:id/history", async (request) => {
    const params = parse(spaceParamsSchema, request.params, "invalid shared-space id");
    const query = parse(historyQuerySchema, request.query ?? {}, "invalid shared-space history query");
    requireSpaceManager(ctx, request, storage, params.id);
    return {
      history: storageCall(() => storage.history(params.id, query.limit)).map(historyView),
    };
  });

  app.post("/shared-spaces/:id/leader/acquire", async (request) => {
    const params = parse(spaceParamsSchema, request.params, "invalid shared-space id");
    const body = parse(leaderBodySchema, request.body ?? {}, "invalid leader acquire request");
    const { resolved } = requireSourceSpaceManager(ctx, request, storage, params.id);
    const lease = storageCall(() =>
      storage.acquireLeader(params.id, body.leaderId, actorUserId(resolved), now()),
    );
    return { lease: leaderView(lease) };
  });

  app.post("/shared-spaces/:id/leader/renew", async (request) => {
    const params = parse(spaceParamsSchema, request.params, "invalid shared-space id");
    const body = parse(leaderBodySchema, request.body ?? {}, "invalid leader renew request");
    const { resolved } = requireSourceSpaceManager(ctx, request, storage, params.id);
    const lease = storageCall(() =>
      storage.renewLeader(params.id, body.leaderId, actorUserId(resolved), now()),
    );
    return { lease: leaderView(lease) };
  });

  app.delete("/shared-spaces/:id/leader", async (request) => {
    const params = parse(spaceParamsSchema, request.params, "invalid shared-space id");
    const body = parse(leaderBodySchema, request.body ?? {}, "invalid leader release request");
    const { resolved } = requireSourceSpaceManager(ctx, request, storage, params.id);
    const released = storageCall(() =>
      storage.releaseLeader(params.id, body.leaderId, actorUserId(resolved), now()),
    );
    return { released };
  });
}
