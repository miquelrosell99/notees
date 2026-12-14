/**
 * Content-addressed asset storage (E2EE-only):
 *  - POST   /api/assets         multipart upload of client-sealed bytes;
 *                                  REQUIRES the declared-encrypted fields
 *                                  (`encrypted=1`, `mimeType`, b64u 12-byte
 *                                  `iv`) — plaintext uploads are refused (422);
 *                                  size caps (50MB media / 100MB documents);
 *                                  sha256 of the ciphertext; bytes at
 *                                  <dataDir>/workspaces/<ws>/assets/<hash[:4]>/<hash>.
 *  - GET    /api/assets         workspace asset index, newest first (?limit=,
 *                                  default 100, max 1000).
 *  - GET    /api/assets/:id     auth; Range requests supported (206); sealed
 *                                  assets carry `x-notees-asset-iv`.
 *  - GET    /api/assets/:id/info
 *
 * The id in the API is an asset uuid; bytes are content-addressed by
 * ciphertext hash, so identical sealed uploads dedupe to one file
 * (`asset_ref` refcount). Attaching an asset to a node is a sealed
 * `asset.attach` op authored by the keyed client.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";

/** b64u decoding an exact 12-byte nonce (the per-asset GCM IV). */
function isB64uNonce(text: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return false;
  try {
    return Buffer.from(text, "base64url").length === 12;
  } catch {
    return false;
  }
}

/** Cap category for a declared mime: documents vs media. */
function categoryForDeclared(mimeType: string): "media" | "document" {
  return mimeType === "application/pdf" || mimeType === "application/epub+zip" ? "document" : "media";
}

function workspaceFor(ctx: ServerContext, request: FastifyRequest): string {
  const header = request.headers["x-workspace-id"];
  if (typeof header === "string" && z.string().uuid().safeParse(header).success) {
    return header;
  }
  return ctx.defaultWorkspace;
}

function assetPath(ctx: ServerContext, workspaceId: string, hash: string): string {
  return join(ctx.config.dataDir, "workspaces", workspaceId, "assets", hash.slice(0, 4), hash);
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | "invalid" {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "invalid";
  if (rawStart === "") {
    // Suffix range: last N bytes.
    const suffix = Number.parseInt(rawEnd ?? "", 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number.parseInt(rawStart ?? "", 10);
  const end = rawEnd === "" || rawEnd === undefined ? size - 1 : Math.min(Number.parseInt(rawEnd, 10), size - 1);
  if (!Number.isFinite(start) || start > end || start >= size) return "invalid";
  return { start, end };
}

export function registerAssetRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/assets", async (request, reply) => {
    const file = await request.file();
    if (file === undefined) {
      throw new AppError(422, "validation_failed", "multipart body must include a file part");
    }
    let bytes: Buffer;
    try {
      bytes = await file.toBuffer();
    } catch {
      throw new AppError(422, "validation_failed", "upload exceeded the multipart size limit");
    }
    // E2EE-only CAS: every upload MUST declare encryption via multipart
    // fields (encrypted=1 / mimeType / iv). Plaintext uploads are refused.
    const fields = file.fields as Record<string, unknown>;
    const textField = (name: string): string | null => {
      const field = fields[name];
      return typeof field === "object" && field !== null && "value" in field
        ? String((field as { value: unknown }).value)
        : null;
    };
    if (textField("encrypted") !== "1") {
      throw new AppError(422, "validation_failed", "plaintext asset uploads are retired — seal the bytes client-side and declare encrypted=1, mimeType, and iv");
    }
    const declaredMime = textField("mimeType");
    if (declaredMime === null || declaredMime === "" || declaredMime.length > 200) {
      throw new AppError(422, "validation_failed", "encrypted uploads must declare a mimeType");
    }
    const declaredIv = textField("iv");
    if (declaredIv === null || !isB64uNonce(declaredIv)) {
      throw new AppError(422, "validation_failed", "encrypted uploads must carry a b64u 12-byte iv");
    }
    const mimeType = declaredMime;
    const iv = declaredIv;
    const category = categoryForDeclared(mimeType);
    const cap = category === "document" ? ctx.config.maxDocumentBytes : ctx.config.maxMediaBytes;
    if (bytes.length > cap) {
      throw new AppError(422, "validation_failed", `file exceeds the ${category} size cap (${cap} bytes)`);
    }
    const workspaceId = workspaceFor(ctx, request);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const path = assetPath(ctx, workspaceId, hash);
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    const assetId = uuidv7();
    const uploadedAt = new Date().toISOString();
    ctx.relay.recordAsset({
      assetId,
      workspaceId,
      hash,
      mimeType,
      size: bytes.length,
      originalName: file.filename ?? assetId,
      uploadedAt,
      iv,
    });

    // Attaching an asset to a node is a SEALED `asset.attach` op authored by
    // the keyed client after upload — the zero-knowledge server stores CAS
    // bytes + metadata only and never writes workspace envelopes.
    reply.code(201);
    return {
      assetId,
      hash,
      mimeType,
      size: bytes.length,
      originalName: file.filename ?? assetId,
      refs: ctx.relay.assetRefs(hash),
      iv,
    };
  });

  app.get("/assets", async (request) => {
    const workspaceId = workspaceFor(ctx, request);
    const rawLimit = (request.query as { limit?: string }).limit;
    let limit = 100;
    if (rawLimit !== undefined) {
      const parsed = Number.parseInt(rawLimit, 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1000) {
        throw new AppError(422, "validation_failed", "limit must be an integer between 1 and 1000");
      }
      limit = parsed;
    }
    const rows = ctx.relay.listAssets(workspaceId, limit);
    return {
      assets: rows.map((row) => ({
        assetId: row.assetId,
        hash: row.hash,
        mimeType: row.mimeType,
        size: row.size,
        originalName: row.originalName,
        uploadedAt: row.uploadedAt,
        refs: ctx.relay.assetRefs(row.hash),
      })),
      limit,
      total: ctx.relay.assetCount(workspaceId),
    };
  });

  app.get("/assets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const workspaceId = workspaceFor(ctx, request);
    const asset = /^[0-9a-f]{64}$/.test(id) ? null : ctx.relay.assetById(id);
    if (!/^[0-9a-f]{64}$/.test(id) && asset === null) {
      throw new AppError(404, "not_found", `asset ${id} does not exist`);
    }
    const hash = asset !== null ? asset.hash : id;
    const path = assetPath(ctx, workspaceId, hash);
    if (!existsSync(path)) {
      throw new AppError(404, "not_found", `asset bytes for ${id} do not exist`);
    }
    const size = statSync(path).size;
    const mimeType = asset?.mimeType ?? "application/octet-stream";
    const range = parseRange(request.headers.range, size);
    if (range === "invalid") {
      throw new AppError(416, "validation_failed", `range is not satisfiable for ${size}-byte asset`);
    }
    reply.header("accept-ranges", "bytes").header("content-type", mimeType);
    if (asset?.iv != null) {
      // The sealed asset's external IV rides the download itself so clients
      // decrypt without a separate /info round-trip (canonical metadata
      // still lives at GET /assets/:id/info).
      reply.header("x-notees-asset-iv", asset.iv);
    }
    if (range !== null) {
      const { start, end } = range;
      return reply
        .code(206)
        .header("content-range", `bytes ${start}-${end}/${size}`)
        .header("content-length", end - start + 1)
        .send(createReadStream(path, { start, end }));
    }
    return reply.header("content-length", size).send(createReadStream(path));
  });

  app.get("/assets/:id/info", async (request) => {
    const { id } = request.params as { id: string };
    const asset = ctx.relay.assetById(id);
    if (asset === null) {
      throw new AppError(404, "not_found", `asset ${id} does not exist`);
    }
    return {
      assetId: asset.assetId,
      hash: asset.hash,
      mimeType: asset.mimeType,
      size: asset.size,
      originalName: asset.originalName,
      refs: ctx.relay.assetRefs(asset.hash),
      ...(asset.iv !== null ? { iv: asset.iv } : {}),
    };
  });
}
