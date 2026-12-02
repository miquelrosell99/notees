/**
 * Calendar feed routes — READ-ONLY public ICS capabilities over a
 * workspace's event collection (the module doc in calendar-feeds.ts owns
 * the capability + serialization contract).
 *
 * Management surface (registered under /api, per-route auth — the shares
 * gate: operator key, admin users, owner-role members):
 *
 *  - POST /api/calendar-feeds          {workspaceId, name?, timezone?, fromDate?, toDate?, expiresAt?}
 *                                      → 201 {feed, token, urlPath} — the raw token appears
 *                                      ONLY here (and at rotate); the table stores its digest;
 *  - GET  /api/calendar-feeds?workspaceId= → {feeds} — the lifecycle audit trail
 *                                      (created/rotated/revoked/expiry stamps, never tokens);
 *  - POST /api/calendar-feeds/:id/rotate → {feed, token, urlPath} — the old token dies NOW;
 *  - DELETE /api/calendar-feeds/:id    → {ok} — immediate revocation; the row stays
 *                                      as the audit record.
 *
 * Public surface (registered at the app root, UNAUTHENTICATED BY DESIGN —
 * possession of the URL is the capability, exactly the shares posture):
 *
 *  - GET /cal/:file (`<token>.ics`) — the live ICS render. GET-only; unknown,
 *    revoked, expired tokens, and workspaces keyed SINCE the mint all answer
 *    the same 404 (no enumeration oracle, no plaintext endpoint for an E2EE
 *    workspace). Rate-limited per presented token; privacy-sane headers
 *    (no-store, nosniff, no-referrer).
 *
 * Minting and rotating refuse E2EE workspaces (409 e2ee_required — the
 * server holds no plaintext channel into a keyed store; an authenticated
 * client-side .ics download is the designed E2EE path, a separate slice).
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import {
  feedIsLive,
  renderCalendarFeed,
  type CalendarFeedRow,
} from "./calendar-feeds.js";
import { isValidTimeZone } from "./calendar-subscriptions.js";
import { requireShareAdmin } from "./routes-shares.js";
import { FixedWindowLimiter } from "./rate-limit.js";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const createBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    name: z.string().trim().min(1).max(200).optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    fromDate: z.string().regex(ISO_DAY, "fromDate must be an ISO day (YYYY-MM-DD)").optional(),
    toDate: z.string().regex(ISO_DAY, "toDate must be an ISO day (YYYY-MM-DD)").optional(),
    /** Epoch millis after which the feed URL stops resolving; omit = no expiry. */
    expiresAt: z.number().int().positive().optional(),
  })
  .strict()
  .refine((body) => body.expiresAt === undefined || body.expiresAt > Date.now(), {
    message: "expiresAt must be in the future",
  })
  .refine(
    (body) =>
      body.fromDate === undefined || body.toDate === undefined || body.fromDate <= body.toDate,
    { message: "fromDate must not be after toDate" },
  );

/** The public route's fixed window: 60 requests per minute per presented
 *  token (unknown tokens charge the same window — the limiter is no
 *  oracle). Module-level so every registration shares one counter. */
const feedLimiter = new FixedWindowLimiter(60_000);
const FEED_RATE_LIMIT = 60;

function refuseKeyed(ctx: ServerContext, workspaceId: string): void {
  if (ctx.auth.getWorkspaceKey(workspaceId) !== undefined) {
    throw new AppError(
      409,
      "e2ee_required",
      "calendar feeds need a plaintext workspace — the server cannot render an encrypted store",
    );
  }
}

function feedFor(ctx: ServerContext, id: string): CalendarFeedRow {
  const row = ctx.calendarFeeds.get(id);
  if (row === undefined) throw new AppError(404, "not_found", "calendar feed not found");
  return row;
}

/** The wire shape — the lifecycle audit trail. NEVER the token or digest. */
function present(row: CalendarFeedRow) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    timezone: row.timezone,
    fromDate: row.fromDate,
    toDate: row.toDate,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    rotatedAt: row.rotatedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

function feedUrlPath(token: string): string {
  return `/cal/${token}.ics`;
}

export function registerCalendarFeedRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/calendar-feeds", async (request, reply) => {
    const resolved = requireShareAdmin(ctx, request as FastifyRequest);
    const body = createBodySchema.parse(request.body);
    refuseKeyed(ctx, body.workspaceId);
    const timezone = body.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!isValidTimeZone(timezone)) {
      throw new AppError(422, "invalid_timezone", `"${timezone}" is not an IANA timezone`);
    }
    const { row, token } = ctx.calendarFeeds.create({
      id: uuidv7(),
      workspaceId: body.workspaceId,
      name: body.name ?? "Notees calendar",
      timezone,
      fromDate: body.fromDate ?? null,
      toDate: body.toDate ?? null,
      createdBy: resolved.principal.kind === "user" ? resolved.principal.userId : ctx.actorId,
      expiresAt: body.expiresAt ?? null,
    });
    reply.code(201);
    return { feed: present(row), token, urlPath: feedUrlPath(token) };
  });

  app.get("/calendar-feeds", async (request) => {
    requireShareAdmin(ctx, request as FastifyRequest);
    const query = z.object({ workspaceId: z.string().uuid() }).parse(request.query);
    return { feeds: ctx.calendarFeeds.list(query.workspaceId).map(present) };
  });

  app.post("/calendar-feeds/:id/rotate", async (request) => {
    requireShareAdmin(ctx, request as FastifyRequest);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const row = feedFor(ctx, id);
    refuseKeyed(ctx, row.workspaceId);
    const rotated = ctx.calendarFeeds.rotate(id);
    if (rotated === undefined) {
      throw new AppError(404, "not_found", "no such live calendar feed");
    }
    return { feed: present(rotated.row), token: rotated.token, urlPath: feedUrlPath(rotated.token) };
  });

  app.delete("/calendar-feeds/:id", async (request) => {
    requireShareAdmin(ctx, request as FastifyRequest);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    feedFor(ctx, id);
    if (!ctx.calendarFeeds.revoke(id)) {
      throw new AppError(404, "not_found", "no such live calendar feed");
    }
    return { ok: true };
  });
}

/**
 * The public feed view. Unauthenticated GET-only by design (see the module
 * header); every failure mode answers the same 404 so the route is no
 * oracle, and the answer carries privacy-sane cache + content headers.
 */
export function registerPublicCalendarFeedRoute(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/cal/:file", async (request, reply) => {
    const { file } = z.object({ file: z.string().max(300) }).parse(request.params);
    const token = file.endsWith(".ics") ? file.slice(0, -4) : file;
    if (!feedLimiter.tryAcquire(`feed:${token}`, 1, FEED_RATE_LIMIT)) {
      throw new AppError(429, "rate_limited", "calendar feed rate limit exceeded");
    }
    const feed = ctx.calendarFeeds.getByToken(token);
    if (feed === undefined || !feedIsLive(feed)) {
      throw new AppError(404, "not_found", "calendar feed not found");
    }
    // A workspace keyed SINCE the mint has no plaintext channel — the feed
    // dies with the same 404 (no plaintext endpoint exists for E2EE).
    if (ctx.auth.getWorkspaceKey(feed.workspaceId) !== undefined) {
      throw new AppError(404, "not_found", "calendar feed not found");
    }
    await ctx.ensureSeeded(feed.workspaceId);
    const { ics } = renderCalendarFeed(ctx, feed);
    return reply
      .header("content-type", "text/calendar; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer")
      .send(ics);
  });
}
