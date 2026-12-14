/**
 * Fastify assembly: plugins, the WIRE error envelope, request logging (pino
 * via fastify), the global 10k req/min per-IP fallback limiter, and the
 * public health/version probes. Every failure answer is the WIRE error
 * envelope.
 *
 * Developer-API additions: the meta plugin (GET /api/meta,
 * /api/openapi.json, /api/operations), scoped-key enforcement on the
 * object/assets group (route scopes from the OpenAPI table), and the
 * Idempotency-Key hooks on the same group. The registered-route inventory
 * (`BuiltServer.registeredRoutes`, collected via onRoute) feeds the
 * route-coverage test that keeps the OpenAPI document honest.
 */

import { mkdirSync } from "node:fs";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyCors from "@fastify/cors";
import fastifyMultipart from "@fastify/multipart";
import fastifyWebsocket from "@fastify/websocket";

import { StoreError, NotFoundError } from "@notees/store";

import type { ServerConfig } from "./config.js";
import { ServerContext } from "./context.js";
import { AppError, errorBody, type ErrorCode } from "./errors.js";
import { registerAssetRoutes } from "./assets.js";
import { registerAdminRoutes } from "./routes-admin.js";
import { registerIdempotencyHooks } from "./idempotency.js";
import { registerAuthRoutes, resolvePrincipal } from "./routes-auth.js";
import { registerCaptureRoutes } from "./routes-capture.js";
import { registerEditLeaseRoutes } from "./routes-edit-leases.js";
import { registerKosyncRoutes } from "./routes-kosync.js";
import { registerCalendarRoutes } from "./routes-calendars.js";
import {
  registerCalendarFeedRoutes,
  registerPublicCalendarFeedRoute,
} from "./routes-calendar-feeds.js";
import { CalendarPoller } from "./calendar-subscriptions.js";
import { registerFeatureRoutes } from "./routes-features.js";
import { registerMetaRoutes } from "./routes-meta.js";
import { registerObjectRoutes } from "./routes-objects.js";
import { registerPluginRoutes, requireAdmin } from "./routes-plugins.js";
import { registerPrefsRoutes } from "./routes-prefs.js";
import { registerRelayRoutes, authorizeWorkspace } from "./routes-relay.js";
import { registerSectionViewRoutes } from "./routes-section-views.js";
import { registerPublicShareRoute, registerShareRoutes } from "./routes-shares.js";
import { registerGrantRoutes } from "./routes-grants.js";
import { registerConfidentialShareRoutes } from "./routes-confidential.js";
import { registerSharingRoutes } from "./routes-sharing.js";
import { registerSharedSpaceRoutes } from "./routes-shared-spaces.js";
import { registerCustodyRoutes } from "./routes-custody.js";
import { registerWorkflowRoutes } from "./routes-workflows.js";
import { registerWordAddinRoutes } from "./word-addin.js";
import { buildOpenApiDocument, documentedRoutes } from "./openapi.js";
import { buildRouteScopeMap, enforceRouteScope } from "./scopes.js";

export const SERVER_VERSION = "4.5.0";

export interface BuiltServer {
  app: FastifyInstance;
  ctx: ServerContext;
  /** Every route registered on the app (method + full url), via onRoute. */
  registeredRoutes: Array<{ method: string; url: string }>;
}

export async function buildServer(
  config: ServerConfig,
  options: { logger?: boolean } = {},
): Promise<BuiltServer> {
  mkdirSync(config.dataDir, { recursive: true });
  const ctx = new ServerContext(config, SERVER_VERSION);
  const app = Fastify({
    logger: options.logger ?? config.logger,
    // Global request-body cap; the one legitimate oversized body — the
    // client-produced snapshot PUT — raises its own route-local limit
    // (routes-relay.ts SNAPSHOT_PUT_BODY_LIMIT).
    bodyLimit: 128 * 1024 * 1024,
  });

  // Route inventory for the OpenAPI coverage test (test/openapi-coverage
  // .test.ts): every registered route must appear in the document.
  const registeredRoutes: Array<{ method: string; url: string }> = [];
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      registeredRoutes.push({ method: String(method).toUpperCase(), url: route.url });
    }
  });

  // Cross-origin browser access: the desktop shell's webview origins are
  // always allowed (config.ts DESKTOP_CORS_ORIGINS); NOTEES_CORS_ORIGIN adds
  // web-client origins on top. Non-browser clients (CLI) are unaffected, and
  // origins outside the list get no allow-origin header — browsers deny.
  // Preflight (OPTIONS) is answered by the plugin before auth hooks.
  if (config.corsOrigins.length > 0) {
    await app.register(fastifyCors, {
      origin: config.corsOrigins.includes("*") ? "*" : config.corsOrigins,
      // The client may upload snapshots (PUT) and run other non-simple
      // methods cross-origin; fastify-cors defaults to GET/HEAD/POST only.
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      // The sealed-asset IV rides asset downloads; browsers refuse to hand a
      // cross-origin client a non-exposed header (the web client reads it to
      // decrypt).
      exposedHeaders: ["x-notees-asset-iv", "x-notees-asset-key-epoch"],
    });
  }

  await app.register(fastifyWebsocket);
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: Math.max(config.maxMediaBytes, config.maxDocumentBytes) + 1024,
      files: 1,
      fields: 10,
    },
  });

  // Raw bodies (PUT /snapshot/data, octet-stream).
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  // Global fallback limiter: 10k requests/min per IP (WIRE.md).
  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/healthz") return;
    const ip = request.ip;
    if (
      !ctx.limiters.global.tryAcquire(`global:${ip}`, 1, config.globalRequestsPerMinute)
    ) {
      const body = errorBody(
        429,
        "rate_limited",
        `global rate limit exceeded (${config.globalRequestsPerMinute} req/min/IP)`,
      );
      reply.code(429).send(body);
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.status).send(errorBody(error.status, error.code, error.message));
      return;
    }
    if (error instanceof NotFoundError) {
      reply.code(404).send(errorBody(404, "not_found", error.message));
      return;
    }
    if (error instanceof StoreError) {
      reply.code(422).send(errorBody(422, "validation_failed", error.message));
      return;
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      const code: ErrorCode = statusCode === 429 ? "rate_limited" : "validation_failed";
      reply.code(statusCode).send(errorBody(statusCode, code, (error as Error).message));
      return;
    }
    request.log.error(error);
    reply.code(500).send(errorBody(500, "internal", "internal server error"));
  });

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send(errorBody(404, "not_found", "route not found"));
  });

  // Public probes (auth-free, for doctor and load balancers).
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/api/version", async () => ({
    name: "notees-server",
    version: SERVER_VERSION,
    protocolVersion: 3,
    wsProtocolVersion: 2,
  }));

  // Developer self-description: meta, the OpenAPI contract,
  // and the paginated operation feed. Each route enforces its own auth, so
  // this plugin has no group preHandler.
  const openApiDocument = buildOpenApiDocument(SERVER_VERSION);
  await app.register(
    async (api) => {
      registerMetaRoutes(api, ctx, openApiDocument);
    },
    { prefix: "/api" },
  );

  await app.register(
    async (relay) => {
      registerRelayRoutes(relay, ctx);
    },
    { prefix: "/api/relay/v2" },
  );

  // Account surface: server-info/setup/login are UNAUTHENTICATED (the client
  // needs them to decide which first-run screen to show); auth/me, logout,
  // and the workspace list live here too, gated per-route by requireAccount.
  await app.register(
    async (api) => {
      registerAuthRoutes(api, ctx);
      registerCustodyRoutes(api, ctx);
      registerPrefsRoutes(api, ctx);
      registerSectionViewRoutes(api, ctx);
      registerEditLeaseRoutes(api, ctx);
      registerKosyncRoutes(api, ctx);
    },
    { prefix: "/api" },
  );

  // The object/assets machine API: any authenticated principal (operator API
  // key, account session, or per-user API key) — object/asset authorization
  // uses X-Workspace-Id when present and otherwise the default workspace.
  // Scoped API keys pass auth here
  // and are then checked against the route's scope from the OpenAPI table;
  // the relay surface rejects them outright.
  const routeScopes = buildRouteScopeMap(documentedRoutes());
  const apiAuth = async (request: import("fastify").FastifyRequest) => {
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) {
      throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    }
    const requestedWorkspace = request.headers["x-workspace-id"];
    if (requestedWorkspace !== undefined && (typeof requestedWorkspace !== "string" || !/^[0-9a-f-]{36}$/i.test(requestedWorkspace))) {
      throw new AppError(422, "validation_failed", "X-Workspace-Id must be a workspace uuid");
    }
    const workspaceId = typeof requestedWorkspace === "string" ? requestedWorkspace : ctx.defaultWorkspace;
    const assetRead = (request.method === "GET" || request.method === "HEAD") && request.url.startsWith("/api/assets");
    const access = assetRead ? "read" : "write";
    authorizeWorkspace(ctx, resolved.principal, workspaceId, access);
    enforceRouteScope(request, resolved.scopes, routeScopes);
  };

  await app.register(
    async (api) => {
      api.addHook("preHandler", apiAuth);
      // Idempotency-Key replay after auth+scope, so a replayed
      // mutation still requires the caller's credentials and scope.
      registerIdempotencyHooks(api, ctx);
      registerObjectRoutes(api, ctx);
      registerCaptureRoutes(api, ctx);
      registerFeatureRoutes(api, ctx);
      registerAssetRoutes(api, ctx);
    },
    { prefix: "/api" },
  );

  // Plugin registry: inert manifest storage (validated JSON + an
  // enable bit — the runtime is parked). Owner/admin-scoped:
  // the operator key or an administrator account; a scoped API key needs the
  // "admin" scope. Rows are server state, not log state (prefs/shares ruling).
  await app.register(
    async (api) => {
      api.addHook("preHandler", async (request) => {
        requireAdmin(ctx, request);
      });
      registerPluginRoutes(api, ctx);
    },
    { prefix: "/api" },
  );

  // READ-ONLY public page shares: the management
  // routes live under /api with per-route owner/admin auth (like the account
  // surface); the public view is a root-level GET, unauthenticated BY DESIGN
  // (unguessable tokens — see routes-shares.ts for the threat note).
  await app.register(
    async (api) => {
      registerShareRoutes(api, ctx);
      registerGrantRoutes(api, ctx);
      registerConfidentialShareRoutes(api, ctx);
      registerSharingRoutes(api, ctx);
      registerSharedSpaceRoutes(api, ctx, ctx.sharedSpaces);
      registerCalendarRoutes(api, ctx);
      registerCalendarFeedRoutes(api, ctx);
    },
    { prefix: "/api" },
  );

  // The one-way iCal subscription poller: a per-minute sweep refreshing the
  // subscriptions whose interval elapsed. Stopped with the app.
  const calendarPoller = new CalendarPoller(ctx);
  calendarPoller.start();
  app.addHook("onClose", async () => {
    calendarPoller.stop();
  });
  // Word add-in statics (NOTEES_WORD_ADDIN_DIR): root-level GET /word/*,
  // unauthenticated BY DESIGN (the manifest must be fetchable by Word's
  // sideloading flows; see word-addin.ts). Registered unconditionally so the
  // OpenAPI coverage stays stable — an unset directory answers 404.
  registerWordAddinRoutes(app, config);
  registerPublicShareRoute(app, ctx);
  // READ-ONLY public ICS calendar feeds: a root-level GET, unauthenticated
  // BY DESIGN (unguessable digest-stored tokens — routes-calendar-feeds.ts).
  registerPublicCalendarFeedRoute(app, ctx);

  // Operator-key maintenance surface: migration appends through the one
  // write path (instant derived convergence) and per-workspace convergence
  // reads. Operator ONLY — the routes enforce the principal kind themselves
  // (requireOperator inside routes-admin), stricter than requireAdmin.
  await app.register(
    async (api) => {
      registerAdminRoutes(api, ctx);
    },
    { prefix: "/api" },
  );

  // Workflow rules (issue #13): server-side "when X on nodes matching Y, do Z"
  // — coordination state on relay.db (the prefs/shares/plugins ruling); the
  // engine writes ordinary ops as a server actor through the one write path.
  // Read: any authenticated principal; write: owner/admin (the shares idiom).
  await app.register(
    async (api) => {
      registerWorkflowRoutes(api, ctx);
    },
    { prefix: "/api" },
  );

  app.addHook("onClose", async () => {
    await ctx.close();
  });

  return { app, ctx, registeredRoutes };
}
