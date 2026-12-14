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

export interface UploadedAssetInfo {
  assetId: string;
  hash: string;
  mimeType: string;
  size: number;
  originalName: string;
}

/** Fetch CAS asset metadata (used to author the sealed `asset.attach` op locally). */
export async function fetchAssetInfo(client: ApiClient, assetId: string): Promise<UploadedAssetInfo> {
  return client.getJson<UploadedAssetInfo>(`/api/assets/${encodeURIComponent(assetId)}/info`);
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".mp3": "audio/mpeg",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/**
 * Seal one file's bytes under the workspace key and upload to CAS — returns
 * the asset id. Attaching to a node is a separate sealed `asset.attach` op
 * authored by the keyed client (the zero-knowledge server never writes
 * workspace envelopes). An unreadable file is a usage error, matching the
 * CLI contract.
 */
export async function uploadAssetFile(client: ApiClient, local: LocalWorkspace, filePath: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw new CliError(EXIT.usage, `cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { iv, blob } = await local.requireCrypto().encryptAsset(new Uint8Array(bytes));
  const mimeType = MIME_BY_EXTENSION[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const form = new FormData();
  form.append("encrypted", "1");
  form.append("mimeType", mimeType);
  form.append("iv", b64uEncode(iv));
  form.append("file", new Blob([Buffer.from(blob)]), basename(filePath));
  const body = await client.postMultipart<{ assetId: string }>("/api/assets", form);
  return body.assetId;
}
