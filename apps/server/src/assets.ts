/**
 * Content-addressed asset storage (a port of app/features/assets):
 *  - POST   /api/assets         multipart upload; magic-byte sniffing
 *                                  (jpeg/png/webp/pdf/epub/audio) with an
 *                                  audio extension fallback (aac/m4a/ogg/flac)
 *                                  when sniffing is inconclusive; size caps
 *                                  (50MB media / 100MB documents, the original
 *                                  caps); sha256; bytes at
 *                                  <dataDir>/workspaces/<ws>/assets/<hash[:4]>/<hash>;
 *                                  emits asset.attach when an objectId is given.
 *  - GET    /api/assets         workspace asset index, newest first (?limit=,
 *                                  default 100, max 1000), with the object ids
 *                                  each asset is attached to.
 *  - GET    /api/assets/:id     auth; Range requests supported (206).
 *  - GET    /api/assets/:id/info
 *
 * The id in the API is an asset uuid; bytes are content-addressed by hash,
 * so identical uploads dedupe to one file with multiple refs (asset_ref).
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { resolvePrincipal } from "./routes-auth.js";
import { assertCurrentWriteEpoch, authorizeWorkspace } from "./routes-relay.js";

interface SniffResult {
  mimeType: string;
  category: "media" | "document";
}

function matchesAt(bytes: Buffer, offset: number, signature: readonly number[]): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(bytes: Buffer, offset: number, length: number): string | null {
  if (bytes.length < offset + length) return null;
  return bytes.subarray(offset, offset + length).toString("latin1");
}

/** Magic-byte sniffing (app/features/assets/utils.py signature table). */
export function sniffAssetType(bytes: Buffer): SniffResult | null {
  if (matchesAt(bytes, 0, [0xff, 0xd8, 0xff])) return { mimeType: "image/jpeg", category: "media" };
  if (matchesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mimeType: "image/png", category: "media" };
  }
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return { mimeType: "image/webp", category: "media" };
  }
  if (ascii(bytes, 0, 5) === "%PDF-") return { mimeType: "application/pdf", category: "document" };
  // EPUB: ZIP container whose first entry is the OCF mimetype member.
  if (matchesAt(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) && ascii(bytes, 30, 31) === "mimetypeapplication/epub+zip") {
    return { mimeType: "application/epub+zip", category: "document" };
  }
  if (ascii(bytes, 0, 3) === "ID3" || matchesAt(bytes, 0, [0xff, 0xfb]) || matchesAt(bytes, 0, [0xff, 0xf3]) || matchesAt(bytes, 0, [0xff, 0xf2])) {
    return { mimeType: "audio/mpeg", category: "media" };
  }
  if (ascii(bytes, 0, 4) === "OggS") return { mimeType: "audio/ogg", category: "media" };
  if (ascii(bytes, 0, 4) === "fLaC") return { mimeType: "audio/flac", category: "media" };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE") {
    return { mimeType: "audio/wav", category: "media" };
  }
  if (ascii(bytes, 4, 4) === "ftyp") return { mimeType: "audio/mp4", category: "media" };
  return null;
}

/**
 * Audio extensions accepted when content sniffing is inconclusive. The
 * allowlist advertises audio, but several real-world audio containers carry
 * no magic bytes in their first frames (ADTS.aac — observed 
 * rejecting a real voice memo) or only past byte offsets the sniffer does
 * not reach. The extension is a hint of last resort: sniffing wins whenever
 * it produces an answer, and genuinely unknown binaries still reject.
 * All ride the media size cap.
 */
const AUDIO_EXTENSION_FALLBACK: Record<string, string> = {
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
};

export function resolveAssetType(bytes: Buffer, filename: string | undefined): SniffResult | null {
  const sniffed = sniffAssetType(bytes);
  if (sniffed !== null) return sniffed;
  const mimeType = AUDIO_EXTENSION_FALLBACK[extname(filename ?? "").toLowerCase()];
  if (mimeType !== undefined) return { mimeType, category: "media" };
  return null;
}

/** b64u decoding an exact 12-byte nonce (the per-asset GCM IV). */
function isB64uNonce(text: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return false;
  try {
    return Buffer.from(text, "base64url").length === 12;
  } catch {
    return false;
  }
}

/** Cap category for a declared (or sniffed) mime: documents vs media. */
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

/**
 * Read CAS bytes for an asset hash (the workspace-zip export bundles them).
 * Returns null when the bytes are absent — the export then skips the file
 * and keeps the raw uuid reference in the Markdown.
 */
export function readAssetBytes(ctx: ServerContext, workspaceId: string, hash: string): Buffer | null {
  const path = assetPath(ctx, workspaceId, hash);
  if (!existsSync(path)) return null;
  return readFileSync(path);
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
    // E2EE uploads: the client DECLARES encryption via multipart
    // fields (encrypted=1 / mimeType / iv) — sniffing is impossible over
    // ciphertext, so the declared type is trusted ONLY on this arm; a
    // plaintext client cannot smuggle a declared type past sniffing.
    const fields = file.fields as Record<string, unknown>;
    const textField = (name: string): string | null => {
      const field = fields[name];
      return typeof field === "object" && field !== null && "value" in field
        ? String((field as { value: unknown }).value)
        : null;
    };
    const declaredEncrypted = textField("encrypted") === "1";
    const workspaceId = workspaceFor(ctx, request);
    const resolved = resolvePrincipal(ctx, request);
    if (resolved === null) throw new AppError(401, "unauthenticated", "invalid or missing credentials");
    authorizeWorkspace(ctx, resolved.principal, workspaceId, "write");
    if (
      (ctx.auth.workspaceKeyStatus(workspaceId) !== "missing" || ctx.relay.isSealedWorkspace(workspaceId)) &&
      !declaredEncrypted
    ) {
      throw new AppError(
        409,
        "e2ee_required",
        "workspace is end-to-end encrypted — asset uploads must declare encrypted=1 with sealed bytes",
      );
    }
    let mimeType: string;
    let iv: string | null;
    if (declaredEncrypted) {
      const declaredMime = textField("mimeType");
      if (declaredMime === null || declaredMime === "" || declaredMime.length > 200) {
        throw new AppError(422, "validation_failed", "encrypted uploads must declare a mimeType");
      }
      const declaredIv = textField("iv");
      if (declaredIv === null || !isB64uNonce(declaredIv)) {
        throw new AppError(422, "validation_failed", "encrypted uploads must carry a b64u 12-byte iv");
      }
      mimeType = declaredMime;
      iv = declaredIv;
    } else {
      const sniffed = resolveAssetType(bytes, file.filename);
      if (sniffed === null) {
        throw new AppError(
          422,
          "validation_failed",
          "unsupported file type (sniffed: not jpeg/png/webp/pdf/epub/audio; extension fallback: none of aac/m4a/ogg/flac)",
        );
      }
      mimeType = sniffed.mimeType;
      iv = null;
    }
    const sniffed = { mimeType, category: categoryForDeclared(mimeType) };
    const cap = sniffed.category === "document" ? ctx.config.maxDocumentBytes : ctx.config.maxMediaBytes;
    if (bytes.length > cap) {
      throw new AppError(422, "validation_failed", `file exceeds the ${sniffed.category} size cap (${cap} bytes)`);
    }
    const rawEpoch = textField("keyEpoch");
    const keyEpoch = rawEpoch === null ? 0 : Number(rawEpoch);
    if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0 || (rawEpoch !== null && String(keyEpoch) !== rawEpoch)) {
      throw new AppError(422, "validation_failed", "keyEpoch must be a nonnegative safe integer");
    }
    const objectId = textField("objectId");
    if (objectId !== null && !z.string().uuid().safeParse(objectId).success) {
      throw new AppError(422, "validation_failed", "objectId multipart field must be a uuid");
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    const path = assetPath(ctx, workspaceId, hash);
    const assetId = uuidv7();
    const uploadedAt = new Date().toISOString();
    await ctx.workspaceWrites.runExclusive(workspaceId, () => {
      authorizeWorkspace(ctx, resolved.principal, workspaceId, "write");
      const encryptionRequired = ctx.auth.workspaceKeyStatus(workspaceId) !== "missing" || ctx.relay.isSealedWorkspace(workspaceId);
      if (encryptionRequired && !declaredEncrypted) {
        throw new AppError(
          409,
          "e2ee_required",
          "workspace is end-to-end encrypted — asset uploads must declare encrypted=1 with sealed bytes",
        );
      }
      if (encryptionRequired && objectId !== null) {
        throw new AppError(
          409,
          "e2ee_required",
          "workspace is end-to-end encrypted — author asset.attach through a keyed client instead of the plaintext upload route",
        );
      }
      assertCurrentWriteEpoch(ctx, workspaceId, keyEpoch);
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
      }
      ctx.relay.recordAsset({
        assetId,
        workspaceId,
        hash,
        mimeType: sniffed.mimeType,
        size: bytes.length,
        originalName: file.filename ?? assetId,
        uploadedAt,
        iv,
        keyEpoch,
      });
    });

    // Optional attach to an object: multipart text field "objectId".
    let attachedTo: string | null = null;
    if (objectId !== null) {
      const { outcome } = await ctx.submit({
        workspaceId,
        principal: resolved.principal,
        keyEpoch,
        opType: "asset.attach",
        payload: {
          objectId,
          assetId,
          hash,
          mimeType: sniffed.mimeType,
          size: bytes.length,
          originalName: file.filename ?? assetId,
        },
        affectedNodeIds: [objectId, assetId],
        client: "api",
      });
      if (outcome.savedIds.length === 0) {
        // Fail loud, never half-attach: the CAS bytes are already stored, but
        // an unsaved attach envelope leaves the node without its node_asset
        // row and the UI without bytes (observed: 801 of 1,351
        // bulk uploads returned 201 with the attach silently unsaved). The
        // objects route's empty-save
        // analog answers 409; here the 500 says the write SHOULD have
        // landed (its own taxonomy code — `internal` is the handler
        // fallback only).
        throw new AppError(500, "attach_failed", `asset.attach for ${assetId} was not saved to the log`);
      }
      attachedTo = objectId;
    }

    reply.code(201);
    return {
      assetId,
      hash,
      mimeType: sniffed.mimeType,
      size: bytes.length,
      originalName: file.filename ?? assetId,
      refs: ctx.relay.assetRefs(hash),
      keyEpoch,
      ...(iv !== null ? { iv } : {}),
      ...(attachedTo !== null ? { objectId: attachedTo } : {}),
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
    // Attached object ids come from the derived node_asset projection (cheap:
    // primary key on (node_id, asset_id)); an uploaded-but-unattached asset
    // simply has none.
    const store = await ctx.workspaces.storeFor(workspaceId);
    const attached = store.database.prepare("SELECT node_id FROM node_asset WHERE asset_id = ?");
    return {
      assets: rows.map((row) => ({
        assetId: row.assetId,
        hash: row.hash,
        mimeType: row.mimeType,
        size: row.size,
        originalName: row.originalName,
        uploadedAt: row.uploadedAt,
        keyEpoch: row.keyEpoch,
        refs: ctx.relay.assetRefs(row.hash),
        objects: (attached.all(row.assetId) as { node_id: string }[]).map((r) => r.node_id),
      })),
      limit,
      total: ctx.relay.assetCount(workspaceId),
    };
  });

  app.get("/assets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const workspaceId = workspaceFor(ctx, request);
    const asset = /^[0-9a-f]{64}$/.test(id) ? null : ctx.relay.assetById(id);
    if (!/^[0-9a-f]{64}$/.test(id) && (asset === null || asset.workspaceId !== workspaceId)) {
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
    if (asset !== null) reply.header("x-notees-asset-key-epoch", String(asset.keyEpoch));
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
    const workspaceId = workspaceFor(ctx, request);
    const asset = ctx.relay.assetById(id);
    if (asset === null || asset.workspaceId !== workspaceId) {
      throw new AppError(404, "not_found", `asset ${id} does not exist`);
    }
    return {
      assetId: asset.assetId,
      hash: asset.hash,
      mimeType: asset.mimeType,
      size: asset.size,
      originalName: asset.originalName,
      keyEpoch: asset.keyEpoch,
      refs: ctx.relay.assetRefs(asset.hash),
      ...(asset.iv !== null ? { iv: asset.iv } : {}),
    };
  });
}
