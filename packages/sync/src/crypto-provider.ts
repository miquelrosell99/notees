/**
 * The stock EnvelopeCrypto: protocol envelope/byte encryption closed over a
 * workspace key (WebCrypto CryptoKey). Key custody lives in the client — the
 * engine only ever sees this provider interface.
 */

import {
  decryptAssetBytes,
  decryptBytes,
  decryptEnvelope,
  decryptSnapshotBytes,
  encryptAssetBytes,
  encryptBytes,
  encryptEnvelope,
  encryptSnapshotBytes,
  envelopeKeyEpoch,
  isEncryptedPayload,
  snapshotKeyEpoch,
} from "@notees/protocol";
import type { EnvelopeCrypto } from "./types.js";

// WebCrypto's CryptoKey is ambient in the DOM lib but not under @types/node 20
// (lib ES2022, no DOM) — derive it from the declared global `crypto`.
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** An EnvelopeCrypto backed by a workspace key (WebCrypto CryptoKey). */
export function keyCryptoProvider(workspaceKey: CryptoKey): EnvelopeCrypto {
  return {
    encryptEnvelope: (envelope) => encryptEnvelope(workspaceKey, envelope),
    decryptEnvelope: (envelope) => decryptEnvelope(workspaceKey, envelope),
    encryptSnapshot: (bytes) => encryptBytes(workspaceKey, bytes),
    decryptSnapshot: (bytes) => decryptBytes(workspaceKey, bytes),
    encryptAsset: (bytes) => encryptAssetBytes(workspaceKey, bytes),
    decryptAsset: (iv, blob) => decryptAssetBytes(workspaceKey, iv, blob),
  };
}

export interface WorkspaceKeyring {
  keys: ReadonlyMap<number, CryptoKey>;
  currentEpoch: number;
}

function keyForEpoch(keyring: WorkspaceKeyring, keyEpoch: number): CryptoKey {
  if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) {
    throw new Error(`keyEpoch must be a nonnegative safe integer: ${keyEpoch}`);
  }
  const key = keyring.keys.get(keyEpoch);
  if (key === undefined) throw new Error(`missing workspace key for epoch ${keyEpoch}`);
  return key;
}

/** Encrypt under the newest epoch and open historical data by its own epoch. */
export function keyringCryptoProvider(keyring: WorkspaceKeyring): EnvelopeCrypto {
  return {
    encryptEnvelope: async (envelope) => {
      const keyEpoch = keyring.currentEpoch;
      return encryptEnvelope(keyForEpoch(keyring, keyEpoch), envelope, keyEpoch);
    },
    decryptEnvelope: async (envelope) => {
      if (!isEncryptedPayload(envelope.payload)) throw new Error("plaintext envelopes are not accepted");
      const keyEpoch = envelopeKeyEpoch(envelope);
      return decryptEnvelope(keyForEpoch(keyring, keyEpoch), envelope);
    },
    encryptSnapshot: async (bytes) => {
      const keyEpoch = keyring.currentEpoch;
      return encryptSnapshotBytes(keyForEpoch(keyring, keyEpoch), bytes, keyEpoch);
    },
    decryptSnapshot: async (bytes) => {
      const keyEpoch = snapshotKeyEpoch(bytes);
      return decryptSnapshotBytes(keyForEpoch(keyring, keyEpoch), bytes);
    },
    encryptAsset: async (bytes) => ({
      ...(await encryptAssetBytes(keyForEpoch(keyring, keyring.currentEpoch), bytes)),
      keyEpoch: keyring.currentEpoch,
    }),
    decryptAsset: async (iv, blob, keyEpoch = keyring.currentEpoch) =>
      decryptAssetBytes(keyForEpoch(keyring, keyEpoch), iv, blob),
  };
}
