/**
 * Shared asset-upload mechanics for the CLI surface (the `notees asset`
 * commands and the shell's scripting helpers): input expansion (files +
 * recursive directory walks) and the multipart upload itself. One home so
 * the command and the REPL helper can never drift on batch semantics.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { b64uEncode } from "@notees/protocol";

import type { ApiClient } from "./client.js";
import { CliError, EXIT } from "./exit-codes.js";
import type { LocalWorkspace } from "./local-workspace.js";

/**
 * Expand bulk-upload inputs: files given directly plus every regular file
 * under any directory (recursive walk, name-sorted per level for
 * deterministic output). Nonexistent/unreadable paths and unreadable
 * directories are per-item failures, not usage errors — one bad path must
 * not abort a bulk import. Non-regular entries (sockets, fifos, …) are
 * skipped silently.
 */
export function expandAssetInputs(inputs: string[]): {
  files: string[];
  failures: Array<{ file: string; error: string }>;
} {
  const files: string[] = [];
  const failures: Array<{ file: string; error: string }> = [];
  const visit = (input: string): void => {
    let stat;
    try {
      stat = statSync(input);
    } catch (error) {
      failures.push({ file: input, error: `cannot read: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    if (stat.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(input, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch (error) {
        failures.push({ file: input, error: `cannot list: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      for (const entry of entries) visit(join(input, entry.name));
    } else if (stat.isFile()) {
      files.push(input);
    }
  };
  for (const input of inputs) visit(input);
  return { files, failures };
}

/**
 * Fail loud (exit domain via the local store's not-found mapping) when a
 * node id does not exist — asset.attach's applier upserts node_asset rows
 * without validating the node, so without this check an attach to a
 * dangling id would silently succeed and leave an orphan row.
 */
export async function assertObjectExists(local: LocalWorkspace, objectId: string): Promise<void> {
  await local.getObject(objectId);
}

/**
 * Extension fallback for the mime sniffer — common types get honest
 * metadata, anything else rides `application/octet-stream` (the upload is
 * never refused on type: the server trusts the declared mime for sealed
 * uploads and only uses it for the document/media size cap).
 */
const EXTENSION_MIME: Record<string, string> = {
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".opus": "audio/opus",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".tex": "application/x-latex",
  ".rtf": "application/rtf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".sqlite": "application/vnd.sqlite3",
  ".db": "application/vnd.sqlite3",
};

/**
 * Resolve the declared mime: magic bytes first (honest types for the
 * formats the sniffer knows), extension second, and for anything unknown
 * `application/octet-stream` — uploads are never refused on type (the
 * whitelist was a CLI-side decision; the server trusts the declared type
 * on sealed uploads). Pass `declaredMime` to override both (validated
 * `type/subtype`, ≤200 chars to respect the server field cap).
 */
function assetMimeType(bytes: Uint8Array, filePath: string, declaredMime?: string): string {
  if (declaredMime !== undefined) {
    if (!/^[-+.\w]+\/[-+.\w]+$/.test(declaredMime) || declaredMime.length > 200) {
      throw new CliError(EXIT.usage, `--mime expects a type/subtype mime string (got ${JSON.stringify(declaredMime)})`);
    }
    return declaredMime;
  }
  const ascii = (offset: number, length: number): string => Buffer.from(bytes.slice(offset, offset + length)).toString("latin1");
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 3) === "PNG") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "audio/wav";
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  if (ascii(0, 4) === "PK\u0003\u0004" && ascii(30, 31) === "mimetypeapplication/epub+zip") {
    return "application/epub+zip";
  }
  if (
    ascii(0, 3) === "ID3" ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2))
  ) {
    return "audio/mpeg";
  }
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 4) === "fLaC") return "audio/flac";
  if (ascii(4, 4) === "ftyp") return "audio/mp4";
  return EXTENSION_MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export interface UploadedAsset {
  assetId: string;
  hash: string;
  mimeType: string;
  size: number;
  originalName: string;
}

export async function uploadAssetBytes(
  client: ApiClient,
  local: LocalWorkspace,
  bytes: Uint8Array,
  mimeType: string,
  originalName: string,
): Promise<UploadedAsset> {
  const sealed = await local.sealAsset(bytes);
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(sealed.blob)]), originalName);
  form.append("encrypted", "1");
  form.append("mimeType", mimeType);
  form.append("iv", b64uEncode(sealed.iv));
  form.append("keyEpoch", String(sealed.keyEpoch));
  return client.postMultipart<UploadedAsset>("/api/assets", form);
}

/** Encrypt and upload one file under the workspace's current key epoch. */
export async function uploadAssetFile(
  client: ApiClient,
  local: LocalWorkspace,
  filePath: string,
  objectId?: string,
  options: { declaredMime?: string } = {},
): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw new CliError(EXIT.usage, `cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const mimeType = assetMimeType(bytes, filePath, options.declaredMime);
  const uploaded = await uploadAssetBytes(client, local, bytes, mimeType, basename(filePath));
  if (objectId !== undefined) {
    await local.submit("asset.attach", {
      objectId,
      assetId: uploaded.assetId,
      hash: uploaded.hash,
      mimeType: uploaded.mimeType,
      size: uploaded.size,
      originalName: uploaded.originalName,
    }, [objectId, uploaded.assetId]);
  }
  return uploaded.assetId;
}
