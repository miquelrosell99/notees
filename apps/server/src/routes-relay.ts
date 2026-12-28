/**
 * Relay routes — WIRE.md implemented exactly: POST /batch, POST
 * /catch-up, GET /snapshot, GET|PUT /snapshot/data, POST /compact, GET /stats,
 * POST /tickets, and the /ws/{workspaceId} socket (hello/ops/ack/error frames,
 * framing version 2). Auth: the credential (operator API key or account
 * session token) travels as X-API-Key / Authorization on HTTP. The socket
 * takes the credential as an Authorization header (native clients) or a
 * short-lived single-use ticket minted here (browsers, which cannot set
 * upgrade headers — WIRE.md §2); the bearer credential never rides a URL.
 * Account principals are authorized per workspace via membership: a workspace
 * with no members is claimed by the first account that writes to it (owner);
 * reads require an existing membership.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { WebSocket } from "ws";

import { presenceClientFrameSchema, type WireEnvelope } from "@notees/protocol";
import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import type { Principal } from "./identity.js";
import { resolvePrincipal } from "./routes-auth.js";
import { guardRestrictedWrite } from "./routes-grants.js";
import { RelayValidationError, validateRelayBatch } from "./validate.js";
import { SnapshotGuardError } from "./relay-storage.js";

const WS_PROTOCOL_VERSION = 2;

const catchUpBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    afterSeq: z.number().int().nonnegative().default(0),
    limit: z.number().int().default(1000),
  })
  .strict();

const workspaceQuerySchema = z.object({ workspaceId: z.string().uuid() });

const snapshotDataQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  /** Optional pin: serve exactly this snapshot or 404 (superseded/unknown). */
  snapshotId: z.string().min(1).optional(),
});

const snapshotPutQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  /** Server seq the sealed checkpoint covers (must not exceed the relay's latestSeq). */
  upToSeq: z.coerce.number().int().nonnegative(),
  /** Keyring epoch the checkpoint was sealed under (default 0). */
  keyEpoch: z.coerce.number().int().nonnegative().default(0),
  /** Canonical checkpoint format version (opaque positive integer; absent = pre-canonical). */
  storeSchemaVersion: z.coerce.number().int().positive().optional(),
});

const snapshotPartPutQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  /** The multipart upload this part belongs to (client-generated uuid). */
  upload: z.string().uuid(),
  /** Zero-based part index; each index stages exactly once (duplicates 422). */
  index: z.coerce.number().int().nonnegative(),
});

const snapshotCommitQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  upload: z.string().uuid(),
  /** The number of parts the client claims; must match the staged indexes exactly. */
  parts: z.coerce.number().int().positive(),
  upToSeq: z.coerce.number().int().nonnegative(),
  keyEpoch: z.coerce.number().int().nonnegative().default(0),
  storeSchemaVersion: z.coerce.number().int().positive().optional(),
});

/** Whether an encoding header (Accept-Encoding / Content-Encoding) carries a gzip token. */
function encodingHeaderHasGzip(header: unknown): boolean {
  return (
    typeof header === "string" &&
    header.split(",").some((token) => token.trim().toLowerCase() === "gzip")
  );
}

/**
 * The client-produced snapshot PUT rides a RAISED, route-local bodyLimit —
 * 512 MiB against the app's global 128 MiB. Snapshot blobs are the largest bodies this API ever carries (a
 * big workspace's full local projection) and they are authenticated,
 * workspace-scoped, and size-bounded by the client's own store — the one
 * route where the headroom is deliberate, not a DoS surface. Every other
 * route keeps the global limit untouched.
 */
const SNAPSHOT_PUT_BODY_LIMIT = 512 * 1024 * 1024;

async function streamBodyToStagingFile(
  request: FastifyRequest,
  stagingPath: string,
  maxBytes: number,
): Promise<number> {
  const rawBody = request.body as Readable | Buffer | null;
  if (rawBody === null || rawBody === undefined) {
    throw new AppError(422, "validation_failed", "snapshot data must be a non-empty binary body");
  }
  const contentLengthHeader = request.headers["content-length"];
  const contentLength = contentLengthHeader !== undefined ? Number(contentLengthHeader) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw Object.assign(new Error("snapshot body exceeds the size limit"), { statusCode: 413 });
  }
  const input: Readable = Buffer.isBuffer(rawBody) ? Readable.from(rawBody) : rawBody;
  let written = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, callback) {
      written += chunk.length;
      if (written > maxBytes) {
        callback(Object.assign(new Error("snapshot body exceeds the size limit"), { statusCode: 413 }));
        return;
      }
      callback(null, chunk);
    },
  });
  const out = createWriteStream(stagingPath);
  try {
    if (encodingHeaderHasGzip(request.headers["content-encoding"])) {
      try {
        await pipeline(input, createGunzip(), counter, out);
      } catch (error) {
        if (error instanceof AppError) throw error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (typeof code === "string" && code.startsWith("Z_")) {
          throw new AppError(
            400,
            "validation_failed",
            "request carries Content-Encoding: gzip but the body is not valid gzip data",
          );
        }
        throw error;
      }
    } else {
      await pipeline(input, counter, out);
    }
  } catch (error) {
    rmSync(stagingPath, { force: true });
    throw error;
  }
  return written;
}


/**
 * Resolves the request credential (throws 401 when absent/invalid) and
 * enforces workspace membership for account principals. The operator API
 * key keeps its historical unrestricted access (CLI, owned devices).
 * `access: "write"` claims unclaimed workspaces for the first account.
 *
 * Scoped API keys are object-API credentials — the whole relay
 * surface (HTTP and the WebSocket) rejects them with 403 `scope_denied`.
 */
export function requireCredential(
  ctx: ServerContext,
  request: FastifyRequest,
  workspaceId?: string,
  access: "read" | "write" = "read",
): Principal {
  const resolved = resolvePrincipal(ctx, request);
  if (resolved === null) {
    throw new AppError(401, "unauthenticated", "invalid or missing credentials");
  }
  if (resolved.scopes !== null) {
    throw new AppError(
      403,
      "scope_denied",
      "scoped API keys are not accepted on the relay surface — they are object-API credentials",
    );
  }
  if (workspaceId !== undefined) {
    authorizeWorkspace(ctx, resolved.principal, workspaceId, access);
  }
  return resolved.principal;
}

export function authorizeWorkspace(
  ctx: ServerContext,
  principal: Principal,
  workspaceId: string,
  access: "read" | "write",
): void {
  if (principal.kind === "apikey") return;
  const role = ctx.auth.membership(workspaceId, principal.userId);
  if (role !== null) {
    if (access === "write" && role === "reader") {
      throw new AppError(403, "forbidden", "readers cannot write workspace content");
    }
    return;
  }
  if (access === "write" && !ctx.auth.hasAnyMembership(workspaceId)) {
    // First account to write to an unclaimed workspace adopts it — this is
    // also how a migrated workspace (data present, no membership rows yet)
    // is claimed by its owner. Migration assigns memberships explicitly.
    try {
      ctx.auth.createWorkspace({ id: workspaceId });
    } catch {
      // UNIQUE conflict: the workspace row already exists.
    }
    ctx.auth.addMember(workspaceId, principal.userId, "owner");
    return;
  }
  throw new AppError(
    403,
    "forbidden",
    access === "write"
      ? "this workspace belongs to another account"
      : "you are not a member of this workspace",
  );
}

/**
 * Refuse writes stamped with an epoch AHEAD of the workspace's active epoch.
 * Historical epochs (`keyEpoch <= activeEpoch`) stay valid: an outbox backlog
 * authored before a rotation legitimately pushes older-epoch envelopes.
 */
export function assertCurrentWriteEpoch(ctx: ServerContext, workspaceId: string, keyEpoch: number): void {
  const active = ctx.auth.getActiveKeyEpoch(workspaceId);
  if (keyEpoch > active) {
    throw new AppError(
      409,
      "conflict",
      `write keyEpoch ${keyEpoch} is ahead of current workspace epoch ${active}`,
    );
  }
}

/**
 * Actor → user attribution: protocol v4 seals per-envelope actorIds inside
 * `$e`, so a USER principal optionally attributes its OWN device actor via
 * the `X-Actor-Id` header at authenticated ingest (first claim wins). The
 * operator key and scoped keys record nothing. Feeds `GET /actors`.
 */
function recordActorClaims(ctx: ServerContext, principal: Principal, request: FastifyRequest): void {
  if (principal.kind !== "user") return;
  const header = request.headers["x-actor-id"];
  const parsed = z.string().uuid().safeParse(Array.isArray(header) ? header[0] : header);
  if (parsed.success) {
    ctx.auth.recordActorClaim(parsed.data, principal.userId);
  }
}

export function registerRelayRoutes(app: FastifyInstance, ctx: ServerContext): void {
  // Snapshot octet-stream bodies stream to staging files on disk instead of
  // buffering whole images into Buffer memory (Fastify only auto-buffers when
  // `parseAs` is set). Scoped to this plugin context only.
  app.addContentTypeParser("application/octet-stream", { bodyLimit: SNAPSHOT_PUT_BODY_LIMIT }, (_request, payload, done) => {
    done(null, payload);
  });

  app.post("/batch", async (request) => {
    const principal = requireCredential(ctx, request);
    let envelopes: WireEnvelope[];
    try {
      envelopes = validateRelayBatch(request.body);
    } catch (error) {
      if (error instanceof RelayValidationError) {
        throw new AppError(422, "validation_failed", error.message);
      }
      throw error;
    }
    const writeCapabilityHeader = request.headers["x-write-capability"];
    const writeCapability = Array.isArray(writeCapabilityHeader) ? writeCapabilityHeader[0] : writeCapabilityHeader;
    for (const workspaceId of new Set(envelopes.map((env) => env.workspaceId))) {
      authorizeWorkspace(ctx, principal, workspaceId, "write");
      const workspaceEnvelopes = envelopes.filter((env) => env.workspaceId === workspaceId);
      await guardRestrictedWrite(ctx, principal, workspaceId, workspaceEnvelopes, writeCapability ?? null);
      for (const env of workspaceEnvelopes) assertCurrentWriteEpoch(ctx, workspaceId, env.keyEpoch);
    }
    recordActorClaims(ctx, principal, request);
    const { savedIds } = await ctx.ingestBatch(envelopes, principal);
    return { savedCount: savedIds.length, savedIds };
  });

  app.post("/catch-up", async (request) => {
    const parsed = catchUpBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid catch-up request");
    }
    const { workspaceId, afterSeq } = parsed.data;
    const limit = Math.min(Math.max(parsed.data.limit, 1), 10_000);
    requireCredential(ctx, request, workspaceId, "read");
    const page = ctx.relay.catchUp(workspaceId, afterSeq, limit);
    return {
      envelopes: page.envelopes,
      seqs: page.seqs,
      nextAfterSeq: page.nextAfterSeq,
      hasMore: page.hasMore,
      restoreEpoch: ctx.relay.restoreEpoch(workspaceId),
      totalRemaining: page.totalRemaining,
    };
  });

  // Member-only archive of pre-v4 envelopes preserved by the v4 relay
  // migration. Any keyed member client decrypts these locally (legacy
  // `${id}.${workspaceId}` AAD) and publishes a v4 sealed checkpoint, which
  // clears the archive for every future device.
  app.post("/legacy-catch-up", async (request) => {
    const parsed = catchUpBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid legacy catch-up request");
    }
    const { workspaceId, afterSeq } = parsed.data;
    const limit = Math.min(Math.max(parsed.data.limit, 1), 10_000);
    requireCredential(ctx, request, workspaceId, "read");
    return ctx.relay.catchUpLegacy(workspaceId, afterSeq, limit);
  });

  app.get("/snapshot", async (request) => {
    const parsed = workspaceQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid) query parameter required");
    }
    const { workspaceId } = parsed.data;
    requireCredential(ctx, request, workspaceId, "read");
    const snapshot = ctx.relay.latestSnapshot(workspaceId);
    const restoreEpoch = ctx.relay.restoreEpoch(workspaceId);
    // Log-completeness metadata (additive, optional on SnapshotMeta): lets a
    // client tell a full from-seq-1 log apart from a pruned one before any
    // destructive ignoreSnapshot rebuild.
    const oldestSeq = ctx.relay.oldestSeq(workspaceId);
    const prunedEnvelopeCount = ctx.relay.prunedEnvelopeCount(workspaceId);
    const legacyEnvelopeCount = ctx.relay.legacyEnvelopeCount(workspaceId);
    const legacyMaxSeq = ctx.relay.legacyMaxSeq(workspaceId);
    const latestSeq = ctx.relay.latestSeq(workspaceId);
    if (snapshot === null) {
      return {
        snapshotId: "",
        hasSnapshot: false,
        restoreEpoch,
        upToSeq: null,
        keyEpoch: 0,
        sealed: false,
        storeSchemaVersion: null,
        oldestSeq,
        prunedEnvelopeCount,
        legacyEnvelopeCount,
        legacyMaxSeq,
        latestSeq,
      };
    }
    return {
      snapshotId: snapshot.id,
      hasSnapshot: true,
      restoreEpoch,
      upToSeq: snapshot.up_to_seq,
      keyEpoch: snapshot.key_epoch,
      sealed: snapshot.sealed === 1,
      storeSchemaVersion: snapshot.store_schema_version ?? null,
      oldestSeq,
      prunedEnvelopeCount,
      legacyEnvelopeCount,
      legacyMaxSeq,
      latestSeq,
    };
  });

  app.get("/snapshot/data", async (request, reply) => {
    const parsed = snapshotDataQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid) query parameter required");
    }
    requireCredential(ctx, request, parsed.data.workspaceId, "read");
    const snapshot =
      parsed.data.snapshotId !== undefined
        ? ctx.relay.snapshotById(parsed.data.snapshotId)
        : ctx.relay.latestSnapshot(parsed.data.workspaceId);
    if (snapshot === null || snapshot.workspace_id !== parsed.data.workspaceId) {
      throw new AppError(404, "not_found", "no snapshot for this workspace");
    }
    const file = ctx.relay.snapshotFileInfo(snapshot.id);
    if (file === null) {
      throw new AppError(404, "not_found", "snapshot blob missing on disk");
    }
    const source = createReadStream(file.path);
    if (encodingHeaderHasGzip(request.headers["accept-encoding"])) {
      reply.header("content-type", "application/octet-stream").header("content-encoding", "gzip");
      return reply.send(source.pipe(createGzip()));
    }
    reply.header("content-type", "application/octet-stream").header("content-length", file.size);
    return reply.send(source);
  });

  app.put("/snapshot/data", { bodyLimit: SNAPSHOT_PUT_BODY_LIMIT }, async (request, reply) => {
    const parsed = snapshotPutQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId and upToSeq query parameters required");
    }
    const { workspaceId, upToSeq, keyEpoch } = parsed.data;
    requireCredential(ctx, request, workspaceId, "write");
    if ("mode" in (request.query as Record<string, unknown>)) {
      throw new AppError(
        404,
        "not_found",
        "snapshot mode=import is retired — the server never installs a plaintext image (E2EE is the only mode). " +
          "Import through a keyed client (the web client's import flows, the CLI's sealed import).",
      );
    }
    const latestSeq = ctx.relay.latestSeq(workspaceId);
    if (upToSeq > latestSeq) {
      throw new AppError(
        422,
        "validation_failed",
        `snapshot upToSeq ${upToSeq} exceeds the relay's latest seq ${latestSeq}`,
      );
    }
    const { storeSchemaVersion } = parsed.data;
    const snapshotId = uuidv7();
    const stagingPath = ctx.relay.stagingSnapshotPath(snapshotId);
    try {
      const size = await streamBodyToStagingFile(request, stagingPath, SNAPSHOT_PUT_BODY_LIMIT);
      if (size === 0) {
        throw new AppError(422, "validation_failed", "snapshot data must be a non-empty image");
      }
      await ctx.relay.saveSnapshotFromFile(workspaceId, snapshotId, keyEpoch, upToSeq, stagingPath, storeSchemaVersion ?? null);
    } catch (error) {
      if (error instanceof SnapshotGuardError) {
        throw new AppError(422, "validation_failed", error.message);
      }
      throw error;
    } finally {
      rmSync(stagingPath, { force: true });
    }
    reply.code(201);
    return { snapshotId, workspaceId, upToSeq, keyEpoch, storeSchemaVersion: storeSchemaVersion ?? null };
  });

  app.put("/snapshot/data/part", { bodyLimit: SNAPSHOT_PUT_BODY_LIMIT }, async (request, reply) => {
    const parsed = snapshotPartPutQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid), upload (uuid) and index (int) query parameters required");
    }
    const { workspaceId, upload, index } = parsed.data;
    requireCredential(ctx, request, workspaceId, "write");
    const stagingPath = ctx.relay.stagingSnapshotPath(uuidv7());
    try {
      const size = await streamBodyToStagingFile(request, stagingPath, SNAPSHOT_PUT_BODY_LIMIT);
      if (size === 0) {
        throw new AppError(422, "validation_failed", "snapshot part must be a non-empty binary body");
      }
      try {
        ctx.relay.publishSnapshotPart(upload, index, stagingPath);
      } catch {
        throw new AppError(422, "validation_failed", `duplicate snapshot part ${index} for upload ${upload}`);
      }
    } finally {
      rmSync(stagingPath, { force: true });
    }
    reply.code(201);
    return { upload, index };
  });

  app.post("/snapshot/data/commit", async (request, reply) => {
    const parsed = snapshotCommitQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId, upload, parts and upToSeq query parameters required");
    }
    const { workspaceId, upload, parts, upToSeq, keyEpoch, storeSchemaVersion } = parsed.data;
    requireCredential(ctx, request, workspaceId, "write");
    const stored = ctx.relay.listSnapshotPartIndexes(upload);
    if (stored.length === 0) {
      throw new AppError(404, "not_found", `no parts staged for upload ${upload}`);
    }
    if (stored.length !== parts || stored[parts - 1] !== parts - 1) {
      throw new AppError(
        422,
        "validation_failed",
        `parts mismatch: commit declares ${parts} part(s) but the upload holds indexes ${stored.join(", ")}`,
      );
    }
    const latestSeq = ctx.relay.latestSeq(workspaceId);
    if (upToSeq > latestSeq) {
      throw new AppError(
        422,
        "validation_failed",
        `snapshot upToSeq ${upToSeq} exceeds the relay's latest seq ${latestSeq}`,
      );
    }
    const snapshotId = uuidv7();
    const stagingPath = ctx.relay.stagingSnapshotPath(snapshotId);
    try {
      const size = await ctx.relay.concatenateSnapshotPartsToFile(upload, parts, stagingPath);
      if (size === 0) {
        throw new AppError(422, "validation_failed", "snapshot data must be a non-empty image");
      }
      try {
        await ctx.relay.saveSnapshotFromFile(workspaceId, snapshotId, keyEpoch, upToSeq, stagingPath, storeSchemaVersion ?? null);
      } catch (error) {
        if (error instanceof SnapshotGuardError) {
          throw new AppError(422, "validation_failed", error.message);
        }
        throw error;
      }
      ctx.relay.deleteSnapshotParts(upload);
    } finally {
      rmSync(stagingPath, { force: true });
    }
    reply.code(201);
    return { snapshotId, workspaceId, upToSeq, keyEpoch, storeSchemaVersion: storeSchemaVersion ?? null };
  });

  app.get("/stats", async (request) => {
    const parsed = workspaceQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid) query parameter required");
    }
    requireCredential(ctx, request, parsed.data.workspaceId, "read");
    // Pure relay metadata (log counts, oldestSeq/latestSeq, prunedEnvelopeCount,
    // restoreEpoch, latestSnapshotSeq/keyEpoch): the server holds NO derived workspace
    // projection, so there is no server-side content-index readiness to report.
    return ctx.relay.stats(parsed.data.workspaceId);
  });

  /**
   * Mint a WebSocket admission ticket (WIRE.md §2). Authenticated with the
   * normal credential headers; the ticket inherits the principal and is
   * bound to this workspace — single-use, 60 s, and worthless in a log.
   */
  app.post("/tickets", async (request) => {
    const parsed = z
      .object({ workspaceId: z.string().uuid() })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid ticket request");
    }
    const { workspaceId } = parsed.data;
    const principal = requireCredential(ctx, request, workspaceId, "read");
    return ctx.tickets.mint(principal, workspaceId);
  });

  // --- WebSocket -------------------------------------------------------------

  // WIRE.md §2: the socket admits an Authorization header (native clients) or
  // ?ticket= (browsers — minted via POST /tickets just above). The preHandler
  // answers plain-HTTP probes and bad tickets with the 401 JSON envelope —
  // a ticket is consumed AT the handshake, so a refused upgrade never opens.
  const wsTicket = (request: FastifyRequest): string | null => {
    const query = request.query as { ticket?: unknown };
    return typeof query.ticket === "string" && query.ticket.length > 0 ? query.ticket : null;
  };

  interface WsUpgradeRequest extends FastifyRequest {
    /** Set by the preHandler when a ticket admits the upgrade. */
    wsPrincipal?: Principal;
  }

  const wsPreHandler = async (request: FastifyRequest) => {
    const { workspaceId } = request.params as { workspaceId: string };
    if (!z.string().uuid().safeParse(workspaceId).success) return; // handler answers with an error frame
    const upgrade = request as WsUpgradeRequest;
    const ticket = wsTicket(request);
    if (ticket !== null) {
      upgrade.wsPrincipal = ctx.tickets.consume(ticket, workspaceId);
      return;
    }
    requireCredential(ctx, request, workspaceId, "read");
  };

  app.get("/ws/:workspaceId", { websocket: true, preHandler: wsPreHandler }, (socket, request) => {
    const ws = socket as WebSocket;
    const { workspaceId } = request.params as { workspaceId: string };
    if (!z.string().uuid().safeParse(workspaceId).success) {
      ws.send(JSON.stringify({ type: "error", message: "invalid workspaceId" }));
      ws.close(1002, "invalid workspaceId");
      return;
    }
    let principal: Principal;
    try {
      principal =
        (request as WsUpgradeRequest).wsPrincipal ??
        requireCredential(ctx, request, workspaceId, "read");
    } catch {
      ws.close(1002, "unauthorized");
      return;
    }
    const send = (frame: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    send({
      type: "hello",
      wsProtocolVersion: WS_PROTOCOL_VERSION,
      restoreEpoch: ctx.relay.restoreEpoch(workspaceId),
      latestSeq: ctx.relay.latestSeq(workspaceId),
    });
    ctx.bus.subscribe(workspaceId, ws, principal);

    ws.on("message", (raw: Buffer | string) => {
      let frame: unknown;
      try {
        frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      } catch {
        send({ type: "error", message: "frame is not valid JSON" });
        return;
      }
      if (typeof frame !== "object" || frame === null) {
        send({ type: "error", message: "frame must be a JSON object" });
        return;
      }
      const typed = frame as {
        type?: unknown;
        wsProtocolVersion?: unknown;
        envelopes?: unknown;
        writeCapability?: unknown;
      };
      const type = typeof typed.type === "string" ? typed.type : undefined;
      // Fail loud on newer framing versions (WIRE.md).
      if (
        (type === "hello" || type === "ops") &&
        typeof typed.wsProtocolVersion === "number" &&
        typed.wsProtocolVersion > WS_PROTOCOL_VERSION
      ) {
        send({
          type: "error",
          message: `unsupported wsProtocolVersion ${typed.wsProtocolVersion} (server speaks ${WS_PROTOCOL_VERSION})`,
        });
        ws.close(1002, "unsupported framing version");
        return;
      }
      if (type === "batch") {
        const writeCapability = typeof typed.writeCapability === "string" ? typed.writeCapability : null;
        handleSocketBatch(typed.envelopes, writeCapability).catch(() => undefined);
        return;
      }
      if (type === "presence") {
        const parsed = presenceClientFrameSchema.safeParse(frame);
        if (!parsed.success) {
          send({ type: "error", message: "invalid presence frame" });
          return;
        }
        if (principal.kind === "user" && ctx.auth.membership(workspaceId, principal.userId) === null) {
          ws.close(1008, "workspace membership revoked");
          return;
        }
        const user = principal.kind === "user" ? ctx.auth.findUserById(principal.userId) : null;
        ctx.bus.broadcastPresence(workspaceId, ws, {
          type: "presence",
          workspaceId,
          actorId: principal.actorId,
          userId: principal.kind === "user" ? principal.userId : null,
          displayName: user?.displayName ?? (principal.kind === "apikey" ? "Operator" : null),
          deviceId: parsed.data.deviceId ?? "unknown",
          nodeId: parsed.data.nodeId,
          anchor: parsed.data.anchor,
          head: parsed.data.head,
          ...(parsed.data.typing !== undefined ? { typing: parsed.data.typing } : {}),
          at: Date.now(),
        });
        return;
      }
      // Unknown frame types are ignored (WIRE.md).
    });

    ws.on("close", () => {
      ctx.bus.unsubscribe(workspaceId, ws);
    });
    ws.on("error", () => {
      ctx.bus.unsubscribe(workspaceId, ws);
    });

    async function handleSocketBatch(rawEnvelopes: unknown, writeCapability: string | null): Promise<void> {
      let envelopes: WireEnvelope[];
      try {
        envelopes = validateRelayBatch({ envelopes: rawEnvelopes });
      } catch (error) {
        send({
          type: "error",
          message: error instanceof RelayValidationError ? error.message : "invalid batch frame",
        });
        return;
      }
      try {
        for (const envWorkspaceId of new Set(envelopes.map((env) => env.workspaceId))) {
          authorizeWorkspace(ctx, principal, envWorkspaceId, "write");
          const scoped = envelopes.filter((env) => env.workspaceId === envWorkspaceId);
          await guardRestrictedWrite(ctx, principal, envWorkspaceId, scoped, writeCapability);
          for (const env of scoped) assertCurrentWriteEpoch(ctx, envWorkspaceId, env.keyEpoch);
        }
        recordActorClaims(ctx, principal, request);
        const { savedIds } = await ctx.ingestBatch(envelopes, principal);
        send({ type: "ack", savedIds });
      } catch (error) {
        send({
          type: "error",
          message: error instanceof Error ? error.message : "ingest failed",
        });
      }
    }
  });
}
