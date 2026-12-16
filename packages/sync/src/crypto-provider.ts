/**
 * The stock EnvelopeCrypto: protocol v4 envelope/byte/asset encryption closed
 * over a workspace keyring (epoch keys + optional subtree capability keys).
 * Key custody lives in the client — the engine only sees EnvelopeCrypto.
 */

import {
  decryptAssetBytes,
  decryptBytes,
  decryptEnvelope,
  decryptLegacyEnvelope,
  encryptAssetBytes,
  encryptBytes,
  encryptEnvelope,
  exportWorkspaceKey,
  importWorkspaceKey,
} from "@notees/protocol";
import type { EnvelopeCrypto } from "./types.js";

type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface WorkspaceKeyring {
  activeEpoch: number;
  epochKeys: ReadonlyMap<number, CryptoKey>;
  subtreeKeys?: ReadonlyMap<string, CryptoKey>;
  /** Bearer write-capability tokens by subtree keyId (sent as X-Write-Capability on /batch). */
  writeCapabilities?: ReadonlyMap<string, string>;
  /** Size-bucket multiple in bytes (0/undefined = unpadded). */
  paddingBucket?: number;
}

/** Structured-cloneable keyring (worker init / RPC boundary). Memory-only on every side. */
export interface SerializedWorkspaceKeyring {
  activeEpoch: number;
  epochs: Array<{ epoch: number; key: Uint8Array }>;
  subtreeKeys?: Array<{ keyId: string; key: Uint8Array }>;
  writeCapabilities?: Array<{ keyId: string; token: string }>;
  paddingBucket?: number;
}

export async function serializeWorkspaceKeyring(keyring: WorkspaceKeyring): Promise<SerializedWorkspaceKeyring> {
  const epochs = await Promise.all(
    [...keyring.epochKeys.entries()].map(async ([epoch, key]) => ({ epoch, key: await exportWorkspaceKey(key) })),
  );
  const subtreeKeys =
    keyring.subtreeKeys !== undefined
      ? await Promise.all(
          [...keyring.subtreeKeys.entries()].map(async ([keyId, key]) => ({ keyId, key: await exportWorkspaceKey(key) })),
        )
      : undefined;
  return {
    activeEpoch: keyring.activeEpoch,
    epochs,
    ...(subtreeKeys !== undefined ? { subtreeKeys } : {}),
    ...(keyring.writeCapabilities !== undefined
      ? { writeCapabilities: [...keyring.writeCapabilities.entries()].map(([keyId, token]) => ({ keyId, token })) }
      : {}),
    ...(keyring.paddingBucket !== undefined ? { paddingBucket: keyring.paddingBucket } : {}),
  };
}

export async function deserializeWorkspaceKeyring(serialized: SerializedWorkspaceKeyring): Promise<WorkspaceKeyring> {
  const epochKeys = await Promise.all(
    serialized.epochs.map(async (entry) => [entry.epoch, await importWorkspaceKey(entry.key)] as const),
  );
  const subtreeKeys =
    serialized.subtreeKeys !== undefined
      ? await Promise.all(
          serialized.subtreeKeys.map(async (entry) => [entry.keyId, await importWorkspaceKey(entry.key)] as const),
        )
      : undefined;
  return {
    activeEpoch: serialized.activeEpoch,
    epochKeys: new Map(epochKeys),
    ...(subtreeKeys !== undefined ? { subtreeKeys: new Map(subtreeKeys) } : {}),
    ...(serialized.writeCapabilities !== undefined
      ? { writeCapabilities: new Map(serialized.writeCapabilities.map((entry) => [entry.keyId, entry.token])) }
      : {}),
    ...(serialized.paddingBucket !== undefined ? { paddingBucket: serialized.paddingBucket } : {}),
  };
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
    decryptLegacyEnvelope: (legacy) => decryptLegacyEnvelope(requireEpochKey(keyring, legacy.keyEpoch ?? 0), legacy),
    encryptSnapshot: (bytes) => encryptBytes(requireEpochKey(keyring, keyring.activeEpoch), bytes),
    decryptSnapshot: (bytes, keyEpoch) => decryptSnapshotWithKeyring(keyring, bytes, keyEpoch),
    encryptAsset: async (bytes) => ({
      ...(await encryptAssetBytes(requireEpochKey(keyring, keyring.activeEpoch), bytes)),
      keyEpoch: keyring.activeEpoch,
    }),
    decryptAsset: (iv, blob, keyEpoch) =>
      decryptAssetBytes(requireEpochKey(keyring, keyEpoch ?? keyring.activeEpoch), iv, blob),
    writeCapabilityFor: (keyId) => keyring.writeCapabilities?.get(keyId),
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
