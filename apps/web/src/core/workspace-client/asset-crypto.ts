/**
 * Asset-byte sealing for the CAS channel.
 *
 * The asset REST channel never enters the worker (asset-transport is pure
 * fetch on the main thread), and the custody cache is main-thread, so both
 * store modes resolve keys here. Layout contract (ports must match for
 * cross-client asset sharing): the sealed blob is `tag(16) ‖ ct` with a
 * per-asset random 12-byte IV that lives OUTSIDE the blob as server-side
 * asset metadata (never wire/op-log state) — `encryptAssetBytes` in
 * `@notees/protocol`.
 *
 * E2EE is the only mode: every upload seals under the workspace key (no
 * plaintext fallback). Downloads of sealed assets without a key throw
 * `AssetSealedLockedError` so callers render the honest fallback chip,
 * never a corrupted render or a hard failure.
 */

import {
  b64uDecode,
  b64uEncode,
  decryptAssetBytes,
  importWorkspaceKey,
} from "@notees/protocol";
import type { EnvelopeCrypto } from "@notees/sync";

import { getCachedWorkspaceKeyAtEpoch } from "../crypto-custody.js";

/** A sealed asset download with no key available: callers show the fallback. */
export class AssetSealedLockedError extends Error {
  constructor() {
    super("this asset is sealed and this session has no key — unlock the workspace to open it");
    this.name = "AssetSealedLockedError";
  }
}

export interface SealedAssetUpload {
  bytes: Uint8Array;
  /** Multipart declarations for the server's encrypted CAS arm (always sealed). */
  fields: { encrypted: string; mimeType: string; iv: string; keyEpoch?: string };
}

/** Seal asset bytes for upload under the workspace key (never falls back to plaintext). */
export async function sealAssetBytes(
  crypto: EnvelopeCrypto,
  bytes: Uint8Array,
  mimeType: string,
): Promise<SealedAssetUpload> {
  const { iv, blob, keyEpoch } = await crypto.encryptAsset(bytes);
  return {
    bytes: blob,
    fields: {
      encrypted: "1",
      mimeType,
      iv: b64uEncode(iv),
      ...(keyEpoch !== undefined ? { keyEpoch: String(keyEpoch) } : {}),
    },
  };
}

/**
 * Open a downloaded asset: plaintext (iv null) passes through unchanged;
 * sealed bytes decrypt with the cached workspace key; sealed without a key
 * throws `AssetSealedLockedError`; a decrypt failure throws an honest error
 * — callers must never render ciphertext.
 */
export async function openAssetIfSealed(
  workspaceId: string,
  iv: string | null,
  blob: Uint8Array,
  keyEpoch: number | null = null,
): Promise<Uint8Array> {
  if (iv === null) return blob;
  const raw = await getCachedWorkspaceKeyAtEpoch(workspaceId, keyEpoch ?? 0);
  if (raw === null) throw new AssetSealedLockedError();
  const key = await importWorkspaceKey(raw);
  try {
    return await decryptAssetBytes(key, b64uDecode(iv), blob);
  } catch (error) {
    throw new Error(
      `asset decryption failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
