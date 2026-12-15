/**
 * The stock EnvelopeCrypto: protocol v4 envelope/byte/asset encryption closed
 * over a workspace keyring (epoch keys + optional subtree capability keys).
 * Key custody lives in the client — the engine only sees EnvelopeCrypto.
 */

import {
  decryptAssetBytes,
  decryptBytes,
  decryptEnvelope,
  encryptAssetBytes,
  encryptBytes,
  encryptEnvelope,
} from "@notees/protocol";
import type { EnvelopeCrypto } from "./types.js";

type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface WorkspaceKeyring {
  activeEpoch: number;
  epochKeys: ReadonlyMap<number, CryptoKey>;
  subtreeKeys?: ReadonlyMap<string, CryptoKey>;
  /** Size-bucket multiple in bytes (0/undefined = unpadded). */
  paddingBucket?: number;
}

function requireEpochKey(keyring: WorkspaceKeyring, epoch: number): CryptoKey {
  const key = keyring.epochKeys.get(epoch);
  if (key === undefined) {
    throw new Error(`workspace key epoch ${epoch} is not in this device's keyring — unlock or sync key wraps`);
  }
  return key;
}

function requireSubtreeKey(keyring: WorkspaceKeyring, keyId: string): CryptoKey {
  const key = keyring.subtreeKeys?.get(keyId);
  if (key === undefined) {
    throw new Error(`subtree key ${keyId} is not in this device's keyring`);
  }
  return key;
}

/** A keyring-backed EnvelopeCrypto (v4 sealed metadata + epoch snapshots + CAS). */
export function keyringCryptoProvider(keyring: WorkspaceKeyring): EnvelopeCrypto {
  return {
    activeEpoch: keyring.activeEpoch,
    encryptEnvelope: async (envelope) => {
      const key = envelope.keyId !== undefined
        ? requireSubtreeKey(keyring, envelope.keyId)
        : requireEpochKey(keyring, keyring.activeEpoch);
      return encryptEnvelope(
        key,
        { ...envelope, keyEpoch: keyring.activeEpoch },
        keyring.paddingBucket !== undefined ? { paddingBucket: keyring.paddingBucket } : undefined,
      );
    },
    decryptEnvelope: async (wire) => {
      const key = wire.keyId !== undefined
        ? requireSubtreeKey(keyring, wire.keyId)
        : requireEpochKey(keyring, wire.keyEpoch ?? 0);
      return decryptEnvelope(key, wire);
    },
    encryptSnapshot: (bytes) => encryptBytes(requireEpochKey(keyring, keyring.activeEpoch), bytes),
    decryptSnapshot: (bytes, keyEpoch) => decryptSnapshotWithKeyring(keyring, bytes, keyEpoch),
    encryptAsset: (bytes) => encryptAssetBytes(requireEpochKey(keyring, keyring.activeEpoch), bytes),
    decryptAsset: (iv, blob) => decryptAssetBytes(requireEpochKey(keyring, keyring.activeEpoch), iv, blob),
  };
}

function decryptSnapshotWithKeyring(keyring: WorkspaceKeyring, bytes: Uint8Array, keyEpoch?: number): Promise<Uint8Array> {
  return decryptBytes(requireEpochKey(keyring, keyEpoch ?? keyring.activeEpoch), bytes);
}

/** Single-key EnvelopeCrypto (epoch 0 unless `activeEpoch` is given). */
export function keyCryptoProvider(
  workspaceKey: CryptoKey,
  options?: { activeEpoch?: number; paddingBucket?: number },
): EnvelopeCrypto {
  return keyringCryptoProvider({
    activeEpoch: options?.activeEpoch ?? 0,
    epochKeys: new Map([[options?.activeEpoch ?? 0, workspaceKey]]),
    ...(options?.paddingBucket !== undefined ? { paddingBucket: options.paddingBucket } : {}),
  });
}
