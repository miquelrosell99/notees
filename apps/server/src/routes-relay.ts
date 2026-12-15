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
import { gunzipSync, gzipSync } from "node:zlib";
import type { WebSocket } from "ws";

import { snapshotKeyEpoch, type Envelope } from "@notees/protocol";
import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import type { Principal } from "./identity.js";
import { resolvePrincipal, rethrowImageError } from "./routes-auth.js";
import { guardRestrictedWrite } from "./routes-grants.js";
import { RelayValidationError, validateRelayBatch } from "./validate.js";
import {
  type CompactResult,
  probeSnapshotSeedParity,
  seedParityOk,
  seedParitySummary,
  SnapshotGuardError,
  SnapshotUploadError,
  type SnapshotUploadBinding,
} from "./relay-storage.js";

const WS_PROTOCOL_VERSION = 2;

const catchUpBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    afterSeq: z.number().int().nonnegative().default(0),
    limit: z.number().int().default(1000),
  })
  .strict();

const compactBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    upToHlc: z.object({
      physical: z.number().int().nonnegative(),
      logical: z.number().int().nonnegative(),
    }),
    prune: z.boolean().default(false),
    dataBase64: z.string().default(""),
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
  physical: z.coerce.number().int().nonnegative(),
  logical: z.coerce.number().int().nonnegative(),
  upToSeq: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  keyEpoch: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

const snapshotPartPutQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  /** The multipart upload this part belongs to (client-generated uuid). */
  upload: z.string().uuid(),
  /** Zero-based part index; each index stages exactly once (duplicates 422). */
  index: z.coerce.number().int().nonnegative(),
  upToSeq: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

const snapshotCommitQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  upload: z.string().uuid(),
  /** The number of parts the client claims; must match the staged indexes exactly. */
  parts: z.coerce.number().int().positive(),
  physical: z.coerce.number().int().nonnegative(),
  logical: z.coerce.number().int().nonnegative(),
  upToSeq: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  keyEpoch: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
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

export function assertCurrentWriteEpoch(ctx: ServerContext, workspaceId: string, keyEpoch: number): void {
  const currentEpoch = ctx.auth.currentKeyEpoch(workspaceId);
  if (keyEpoch !== currentEpoch) {
    throw new AppError(409, "conflict", `write keyEpoch ${keyEpoch} does not match current workspace epoch ${currentEpoch}`);
  }
}

function checkedSnapshotEpoch(body: Buffer, declared: number | undefined): number {
  let embedded: number;
  try {
    embedded = snapshotKeyEpoch(body);
  } catch (error) {
    throw new AppError(422, "validation_failed", error instanceof Error ? error.message : "invalid snapshot epoch header");
  }
  if (declared !== undefined && declared !== embedded) {
    throw new AppError(422, "validation_failed", "declared keyEpoch does not match the snapshot epoch header");
  }
  return embedded;
}

function snapshotPrincipalId(principal: Principal): string {
  return principal.kind === "user" ? `user:${principal.userId}` : `apikey:${principal.actorId}`;
}

function assertSnapshotWatermark(currentSeq: number, upToSeq: number): void {
  if (upToSeq > currentSeq) {
    throw new AppError(
      422,
      "validation_failed",
      `snapshot upToSeq ${upToSeq} exceeds the workspace log watermark ${currentSeq}`,
    );
  }
}

function requireSnapshotUploadBinding(
  ctx: ServerContext,
  upload: string,
  expected: SnapshotUploadBinding,
): void {
  const binding = ctx.relay.snapshotUploadBinding(upload);
  if (binding === null) throw new AppError(404, "not_found", `no parts staged for upload ${upload}`);
  if (binding.workspaceId !== expected.workspaceId || binding.principalId !== expected.principalId) {
    throw new AppError(403, "forbidden", "snapshot upload belongs to another workspace or principal");
  }
  if (binding.upToSeq !== expected.upToSeq) {
    throw new AppError(422, "validation_failed", "snapshot commit upToSeq does not match the upload's first part");
  }
}

/**
 * Actor → user attribution: for USER principals, every envelope's actorId is
 * claimed for that user at first authenticated ingest (the operator key and
 * scoped keys record nothing — their writes read as the server actor or are
 * rejected upstream). Feeds `GET /actors`, the client-side "created/edited
 * by" name resolution.
 */
function recordActorClaims(ctx: ServerContext, principal: Principal, envelopes: Envelope[]): void {
  if (principal.kind !== "user") return;
  for (const env of envelopes) {
    ctx.auth.recordActorClaim(env.actorId, principal.userId);
  }
}

export function registerRelayRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/batch", async (request) => {
    const principal = requireCredential(ctx, request);
    let envelopes: Envelope[];
    try {
      envelopes = validateRelayBatch(request.body);
    } catch (error) {
      if (error instanceof RelayValidationError) {
        throw new AppError(422, "validation_failed", error.message);
      }
      throw error;
    }
    for (const workspaceId of new Set(envelopes.map((env) => env.workspaceId))) {
      authorizeWorkspace(ctx, principal, workspaceId, "write");
      const workspaceEnvelopes = envelopes.filter((env) => env.workspaceId === workspaceId);
      await guardRestrictedWrite(
        ctx,
        principal,
        workspaceId,
        workspaceEnvelopes.flatMap((env) => env.affectedNodeIds),
      );
    }
    recordActorClaims(ctx, principal, envelopes);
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
      nextAfterSeq: page.nextAfterSeq,
      hasMore: page.hasMore,
      restoreEpoch: ctx.relay.restoreEpoch(workspaceId),
      totalRemaining: page.totalRemaining,
    };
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
    if (snapshot === null) {
      return {
        snapshotId: "",
        hlc: { physical: 0, logical: 0 },
        hasSnapshot: false,
        restoreEpoch,
        upToSeq: null,
        sealed: false,
        keyEpoch: 0,
        oldestSeq,
        prunedEnvelopeCount,
      };
    }
    return {
      snapshotId: snapshot.id,
      hlc: { physical: snapshot.hlc_physical, logical: snapshot.hlc_logical },
      hasSnapshot: true,
      restoreEpoch,
      upToSeq: snapshot.up_to_seq,
      sealed: snapshot.sealed === 1,
      keyEpoch: snapshot.key_epoch,
      oldestSeq,
      prunedEnvelopeCount,
    };
  });

  app.get("/snapshot/data", async (request, reply) => {
    const parsed = snapshotDataQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid) query parameter required");
    }
    requireCredential(ctx, request, parsed.data.workspaceId, "read");
    // Optional snapshotId pin: serve THAT image or 404 (superseded by
    // retention or an epoch bump — the caller retries from a fresh meta).
    // Without it the latest image rides; the row only moves forward, so an
    // unpinned fetch can be newer than the caller's meta, never older.
    const snapshot =
      parsed.data.snapshotId !== undefined
        ? ctx.relay.snapshotById(parsed.data.snapshotId)
        : ctx.relay.latestSnapshot(parsed.data.workspaceId);
    if (snapshot === null || snapshot.workspace_id !== parsed.data.workspaceId) {
      throw new AppError(404, "not_found", "no snapshot for this workspace");
    }
    const bytes = ctx.relay.readSnapshotData(snapshot.id);
    if (bytes === null) {
      throw new AppError(404, "not_found", "snapshot blob missing on disk");
    }
    // Content-Encoding negotiation (transfer only, no wire change): gzip when
    // the client advertises it (browsers always do and decompress
    // transparently), identity otherwise — GTK/Flutter clients parse the
    // body themselves and keep receiving the raw blob.
    if (encodingHeaderHasGzip(request.headers["accept-encoding"])) {
      return reply
        .header("content-type", "application/octet-stream")
        .header("content-encoding", "gzip")
        .send(gzipSync(bytes));
    }
    return reply.header("content-type", "application/octet-stream").send(bytes);
  });

  app.put("/snapshot/data", { bodyLimit: SNAPSHOT_PUT_BODY_LIMIT }, async (request, reply) => {
    const parsed = snapshotPutQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId, physical, logical and upToSeq query parameters required");
    }
    const { workspaceId, physical, logical, upToSeq, keyEpoch: declaredEpoch } = parsed.data;
    const principal = requireCredential(ctx, request, workspaceId, "write");
    if ("mode" in (request.query as Record<string, unknown>)) {
      // mode=import is RETIRED with the E2EE-only removal: the branch
      // installed a PLAINTEXT derived image by construction — exactly what a
      // sealed log's server cannot honestly accept. The refusal delegates to
      // the client-side sealed import flows (a keyed client's import/clone
      // surfaces write sealed envelopes through the boundary).
      throw new AppError(
        404,
        "not_found",
        "snapshot mode=import is retired — the server never installs a plaintext image (E2EE is the only mode). " +
          "Import through a keyed client (the web client's import flows, the CLI's sealed import).",
      );
    }
    const rawBody = request.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      throw new AppError(422, "validation_failed", "snapshot data must be a non-empty binary body");
    }
    // Content-Encoding negotiation (transfer only): a gzipped upload is
    // decompressed HERE — before the sanity gates, the mode=import install
    // path, and saveSnapshot — so every downstream check and the stored blob
    // see the original image exactly as an identity upload would (the route's
    // 512 MiB cap bounds the COMPRESSED body, which is the intended effect).
    // A client that sends gzip it cannot produce correctly fails loud instead
    // of storing corrupt bytes.
    let body = rawBody;
    if (encodingHeaderHasGzip(request.headers["content-encoding"])) {
      try {
        body = gunzipSync(rawBody);
      } catch {
        throw new AppError(
          400,
          "validation_failed",
          "request carries Content-Encoding: gzip but the body is not valid gzip data",
        );
      }
    }
    if (body.length === 0) {
      throw new AppError(422, "validation_failed", "snapshot data must be a non-empty image");
    }
    // The checkpoint is SEALED by construction — E2EE is the only mode, so
    // every upload is a keyed client's opaque blob (a corrupt sealed image
    // fails loudly at client restore; the server cannot and does not
    // inspect it). The sanity/seed-parity gates that judged PLAINTEXT
    // checkpoints died with the plaintext upload; the parity probe survives
    // for the server-side PLAINTEXT images (the compact prune baseline, the
    // clone/install path).
    const snapshotId = uuidv7();
    const keyEpoch = checkedSnapshotEpoch(body, declaredEpoch);
    await ctx.workspaceWrites.runExclusive(workspaceId, () => {
      authorizeWorkspace(ctx, principal, workspaceId, "write");
      assertCurrentWriteEpoch(ctx, workspaceId, keyEpoch);
      assertSnapshotWatermark(ctx.relay.latestSeq(workspaceId), upToSeq);
      try {
        ctx.relay.saveSnapshot(workspaceId, snapshotId, { physical, logical }, upToSeq, body, true, keyEpoch);
      } catch (error) {
        if (error instanceof SnapshotGuardError) throw new AppError(409, "conflict", error.message);
        throw error;
      }
    });
    reply.code(201);
    return {
      snapshotId,
      workspaceId,
      upToHlc: { physical, logical },
      upToSeq,
      keyEpoch,
    };
  });

  app.put("/snapshot/data/part", async (request, reply) => {
    const parsed = snapshotPartPutQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid), upload (uuid), index (int) and upToSeq (int) query parameters required");
    }
    const { workspaceId, upload, index, upToSeq } = parsed.data;
    const principal = requireCredential(ctx, request, workspaceId, "write");
    const rawBody = request.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      throw new AppError(422, "validation_failed", "snapshot part must be a non-empty binary body");
    }
    // Transfer-only gzip, mirroring the single PUT: decompressed BEFORE the
    // part lands in staging, so the committed bytes reassemble exactly.
    let body = rawBody;
    if (encodingHeaderHasGzip(request.headers["content-encoding"])) {
      try {
        body = gunzipSync(rawBody);
      } catch {
        throw new AppError(
          400,
          "validation_failed",
          "request carries Content-Encoding: gzip but the body is not valid gzip data",
        );
      }
    }
    try {
      ctx.relay.saveSnapshotPart(upload, { workspaceId, principalId: snapshotPrincipalId(principal), upToSeq }, index, body);
    } catch (error) {
      if (error instanceof SnapshotUploadError && error.code === "binding_mismatch") {
        throw new AppError(403, "forbidden", "snapshot upload belongs to another workspace, principal, or watermark");
      }
      if (error instanceof SnapshotUploadError && error.code === "duplicate_part") {
        throw new AppError(422, "validation_failed", error.message);
      }
      throw error;
    }
    reply.code(201);
    return { upload, index };
  });

  app.post("/snapshot/data/commit", async (request, reply) => {
    const parsed = snapshotCommitQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId, upload, parts, physical, logical and upToSeq query parameters required");
    }
    const { workspaceId, upload, parts, physical, logical, upToSeq, keyEpoch: declaredEpoch } = parsed.data;
    const principal = requireCredential(ctx, request, workspaceId, "write");
    requireSnapshotUploadBinding(ctx, upload, { workspaceId, principalId: snapshotPrincipalId(principal), upToSeq });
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
    const body = Buffer.concat(ctx.relay.readSnapshotParts(upload, parts));
    if (body.length === 0) {
      throw new AppError(422, "validation_failed", "snapshot data must be a non-empty image");
    }
    // The committed checkpoint is SEALED by construction (E2EE is the only
    // mode) — the plaintext sanity/parity gates are retired with the
    // plaintext upload (see the single PUT).
    const snapshotId = uuidv7();
    const keyEpoch = checkedSnapshotEpoch(body, declaredEpoch);
    await ctx.workspaceWrites.runExclusive(workspaceId, () => {
      authorizeWorkspace(ctx, principal, workspaceId, "write");
      assertCurrentWriteEpoch(ctx, workspaceId, keyEpoch);
      assertSnapshotWatermark(ctx.relay.latestSeq(workspaceId), upToSeq);
      try {
        ctx.relay.saveSnapshot(workspaceId, snapshotId, { physical, logical }, upToSeq, body, true, keyEpoch);
      } catch (error) {
        if (error instanceof SnapshotGuardError) throw new AppError(409, "conflict", error.message);
        throw error;
      }
    });
    ctx.relay.deleteSnapshotParts(upload);
    reply.code(201);
    return {
      snapshotId,
      workspaceId,
      upToHlc: { physical, logical },
      upToSeq,
      keyEpoch,
    };
  });

  app.post("/compact", async (request) => {
    const parsed = compactBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid compact request");
    }
    const { workspaceId, upToHlc, prune, dataBase64 } = parsed.data;
    const principal = requireCredential(ctx, request, workspaceId, "write");
    if (ctx.auth.workspaceKeyStatus(workspaceId) !== "missing" || ctx.relay.isSealedWorkspace(workspaceId)) {
      // The server's derived projection skips `$e` envelopes — imaging it
      // would replace the sealed checkpoint with a stripped plaintext store
      // (the sealed-snapshot data-loss vector). Only a keyed client holds
      // the plaintext graph and can mint an honest checkpoint.
      throw new AppError(
        409,
        "e2ee_required",
        "workspace is end-to-end encrypted — /compact cannot snapshot the server's stripped derived projection. " +
          "Upload a fresh sealed checkpoint from a keyed client (PUT /api/relay/v2/snapshot/data) " +
          "and prune covered envelopes via POST /api/admin/prune.",
      );
    }
    if (dataBase64.length === 0) {
      throw new AppError(
        422,
        "validation_failed",
        "dataBase64 is required — /compact never stores an empty snapshot image",
      );
    }
    const data = Buffer.from(dataBase64, "base64");
    if (data.length === 0) {
      throw new AppError(422, "validation_failed", "dataBase64 did not decode to any bytes");
    }
    // Seed-parity gate on the prune baseline: pruning drops the log below
    // the watermark, leaving this image as the ONLY source for the pruned
    // envelopes — if it lacks the platform-fixed seed manifest, every seed
    // entity below the watermark is gone for every fresh client (the
    // incident: seed creates pruned, baseline never checked).
    const parity = probeSnapshotSeedParity(data);
    if (parity === null) {
      throw new AppError(
        422,
        "validation_failed",
        "prune failed the sanity gate: dataBase64 is not a parseable derived store",
      );
    }
    if (!seedParityOk(parity)) {
      throw new AppError(
        422,
        "validation_failed",
        `prune failed the seed-parity gate: ${seedParitySummary(parity)} — ` +
          "refusing to prune against a seed-incomplete baseline (rebuild the baseline from a converged projection first)",
      );
    }
    let result: CompactResult;
    try {
      result = await ctx.workspaceWrites.runExclusive(workspaceId, () => {
        authorizeWorkspace(ctx, principal, workspaceId, "write");
        assertCurrentWriteEpoch(ctx, workspaceId, 0);
        return ctx.relay.compact(
          workspaceId,
          uuidv7(),
          uuidv7(),
          upToHlc,
          prune,
          data,
        );
      });
    } catch (error) {
      if (error instanceof SnapshotGuardError) {
        throw new AppError(409, "conflict", error.message);
      }
      throw error;
    }
    return {
      snapshotId: result.snapshotId,
      segmentId: result.segmentId,
      workspaceId,
      upToHlc,
      operationCount: result.operationCount,
    };
  });

  app.get("/stats", async (request) => {
    const parsed = workspaceQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new AppError(422, "validation_failed", "workspaceId (uuid) query parameter required");
    }
    requireCredential(ctx, request, parsed.data.workspaceId, "read");
    // The projection-readiness signal (the reindex-observability slice): the
    // server answers content queries from a derived projection that is
    // UNTRUSTWORTHY while it rehydrates (post-boot replay inside the bulk
    // window defers derived maintenance to the end — mid-rebuild reads
    // silently miss rows). Surface it so clients can warn instead of
    // silently returning incomplete results.
    const convergence = ctx.workspaces.convergence(parsed.data.workspaceId);
    const stats = ctx.relay.stats(parsed.data.workspaceId);
    return {
      ...stats,
      // Readiness collapses to hydration: the drift audit (created entities
      // missing from the projection) still latches `diverged`, reported on
      // its own flag — seed-parity has no server-side arm anymore (sealed
      // logs are opaque; the client reconcile owns seed convergence).
      projectionReady: convergence.hydrated,
      projectionPending: convergence.pending,
      projectionDiverged: convergence.diverged,
      // Live rebuild progress: while projectionReady is false, phase names
      // the hydration stage and appliedSeq/targetSeq measure it against the
      // log watermark captured when the pass began.
      projectionPhase: convergence.hydration?.phase ?? null,
      projectionAppliedSeq: convergence.hydration?.seq ?? convergence.lastSeq,
      projectionTargetSeq: convergence.hydration?.targetSeq ?? convergence.latestSeq,
      projectionStartedAt: convergence.hydration?.startedAt ?? null,
    };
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
      authorizeWorkspace(ctx, principal, workspaceId, "read");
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
      keyEpoch: ctx.auth.currentKeyEpoch(workspaceId),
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
      const typed = frame as { type?: unknown; wsProtocolVersion?: unknown; envelopes?: unknown };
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
        handleSocketBatch(typed.envelopes).catch(() => undefined);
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

    async function handleSocketBatch(rawEnvelopes: unknown): Promise<void> {
      let envelopes: Envelope[];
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
          await guardRestrictedWrite(
            ctx,
            principal,
            envWorkspaceId,
            envelopes
              .filter((env) => env.workspaceId === envWorkspaceId)
              .flatMap((env) => env.affectedNodeIds),
          );
        }
        recordActorClaims(ctx, principal, envelopes);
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
