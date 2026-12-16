/**
 * E2EE crypto primitives (client side). WebCrypto for AES-GCM; @noble/hashes
 * for scrypt/HMAC/SHA-256 (WebCrypto has no scrypt). Formats match the
 * server-side groundwork in apps/server/src/auth.ts: wrapped keys and
 * verifiers are base64url(iv ‖ tag ‖ ct) / base64url(HMAC-SHA256(...)).
 * Ports: GTK (cryptography), Flutter (Dart) — keep this file dependency-thin
 * and side-effect free; it is the reference for the lockstep corpus.
 */

import { hmac } from "@noble/hashes/hmac";
import { scrypt } from "@noble/hashes/scrypt";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToUtf8, utf8ToBytes } from "@noble/hashes/utils";
import {
  innerEnvelopeV4Schema,
  isEncryptedPayload,
  PROTOCOL_VERSION,
  wireEnvelopeSchema,
  type Envelope,
  type InnerEnvelopeV4,
  type WireEnvelope,
} from "./envelope.js";

// WebCrypto type names (CryptoKey, KeyUsage, BufferSource) are ambient in the
// DOM lib, but this package compiles against lib ES2022 + @types/node 20,
// which keeps them under the `webcrypto` namespace only. CryptoKey derives
// from the declared global `crypto` (same Promise<CryptoKey> return under
// both lib regimes); KeyUsage and BufferSource are the fixed WebIDL
// definitions, spelled out so the module compiles identically with and
// without the DOM lib (web consumers read this source via the development
// condition). No `node:crypto` import — the module stays runtime-agnostic.
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type KeyUsage =
  | "encrypt"
  | "decrypt"
  | "sign"
  | "verify"
  | "deriveKey"
  | "deriveBits"
  | "wrapKey"
  | "unwrapKey";
type BufferSource = ArrayBufferView<ArrayBuffer> | ArrayBuffer;
type DeriveBitsAlgorithm = Parameters<typeof crypto.subtle.deriveBits>[0];
type GeneratedKeyPair = { publicKey: CryptoKey; privateKey: CryptoKey };

/** Minting defaults for new KDF records (the server pins the same triple). */
export const SCRYPT_PARAMS = { N: 131072, r: 8, p: 1 } as const;

/**
 * The accepted window for the RECORD-CARRIED scrypt parameters. Unwrap
 * honors the record's N/r/p (the record is the versioned KDF contract — a
 * future strengthening opens on every shipped client without a format
 * break), bounded both ways: below the floor a record is weaker than the
 * accepted minimum (fail loud rather than unwrap under a weak KDF), above
 * the ceiling a corrupted or hostile record would allocate unreasonable
 * scrypt scratch before any verifier can be checked (worst case inside the
 * window is 256 MiB). The ports (GTK cryptography, Flutter pointycastle)
 * carry the same window — keep them in sync.
 */
export const SCRYPT_PARAM_LIMITS = { minN: 2 ** 14, maxN: 2 ** 18, maxR: 8, maxP: 4 } as const;

/** The record's scrypt parameters, validated against SCRYPT_PARAM_LIMITS. */
function scryptParamsFromRecord(record: Pick<KdfRecord, "N" | "r" | "p">): { N: number; r: number; p: number } {
  const { N, r, p } = record;
  const { minN, maxN, maxR, maxP } = SCRYPT_PARAM_LIMITS;
  if (!Number.isInteger(N) || N < minN || N > maxN || (N & (N - 1)) !== 0) {
    throw new Error(`unsupported scrypt N in kdf record: ${N}`);
  }
  if (!Number.isInteger(r) || r < 1 || r > maxR) {
    throw new Error(`unsupported scrypt r in kdf record: ${r}`);
  }
  if (!Number.isInteger(p) || p < 1 || p > maxP) {
    throw new Error(`unsupported scrypt p in kdf record: ${p}`);
  }
  return { N, r, p };
}

// --- base64url -----------------------------------------------------------------

export function b64uEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// --- small helpers ---------------------------------------------------------------

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

async function importAesKey(bytes: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes as BufferSource, "AES-GCM", false, usages);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** WebCrypto returns ct ‖ tag(16); the wire format (auth.ts) is iv ‖ tag ‖ ct. */
function splitCtTag(sealed: Uint8Array): { ct: Uint8Array; tag: Uint8Array } {
  return { ct: sealed.slice(0, sealed.length - 16), tag: sealed.slice(sealed.length - 16) };
}

/** iv ‖ tag ‖ ct, matching the server groundwork in apps/server/src/auth.ts. */
function joinIvTagCt(iv: Uint8Array, tag: Uint8Array, ct: Uint8Array): Uint8Array {
  const out = new Uint8Array(iv.length + tag.length + ct.length);
  out.set(iv, 0);
  out.set(tag, iv.length);
  out.set(ct, iv.length + tag.length);
  return out;
}

/** Inverse of joinIvTagCt: WebCrypto's unwrap wants the seal back as ct ‖ tag. */
function ivTagCtToSealed(raw: Uint8Array): { iv: Uint8Array; sealed: Uint8Array } {
  const iv = raw.slice(0, 12);
  const tag = raw.slice(12, 28);
  const ct = raw.slice(28);
  const sealed = new Uint8Array(ct.length + tag.length);
  sealed.set(ct, 0);
  sealed.set(tag, ct.length);
  return { iv, sealed };
}

/** Plain two-part concat (the payload slot's ct field is tag ‖ ct, no iv). */
function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * keyVerifier parity with auth.ts: HMAC-SHA256(passwordDerivedKey,
 * "notees-key-check") — over the scrypt-derived wrap key, not the master key,
 * so a wrong password is detectable before attempting the unwrap.
 */
function keyVerifierOf(derivedKeyBytes: Uint8Array): Uint8Array {
  return hmac(sha256, derivedKeyBytes, utf8ToBytes("notees-key-check"));
}

// --- master key (password-wrapped, Standard-Notes-style record) ---------------------

export interface KdfRecord {
  algorithm: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  wrappedMasterKey: string;
  keyVerifier: string;
  /**
   * b64u(HMAC-SHA256(masterKey, "notees-key-fp")) — a non-secret fingerprint
   * proving WHICH master key a record wraps. Lets the password-change route
   * verify the NEW record wraps the SAME master key before installing it
   * (without the fp, a mistyped new password would lock every other device
   * out). Absent on legacy records (pre): the server accepts those
   * but cannot verify key sameness.
   */
  keyFp?: string;
}

/**
 * The key fingerprint for raw master bytes (HMAC-SHA256(key=master,
 * message="notees-key-fp"), b64u). Non-secret by construction — an HMAC tag
 * reveals nothing about the key without the key.
 */
export function masterKeyFp(masterBytes: Uint8Array): string {
  return b64uEncode(hmac(sha256, masterBytes, utf8ToBytes("notees-key-fp")));
}

function scryptKeyBytes(password: string, salt: Uint8Array, params: { N: number; r: number; p: number } = SCRYPT_PARAMS): Uint8Array {
  return scrypt(utf8ToBytes(password), salt, { ...params, dkLen: 32 });
}

export function generateMasterKey(): Promise<CryptoKey> {
  // extractable: WebCrypto wrapKey exports the key being wrapped, so the
  // master key must be extractable even though we never call exportKey on it.
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
    "wrapKey",
    "unwrapKey",
  ]);
}

export async function createKdfRecord(
  masterKey: CryptoKey,
  password: string,
): Promise<KdfRecord> {
  const salt = randomBytes(16);
  const wrapKeyBytes = scryptKeyBytes(password, salt);
  const wrapKey = await importAesKey(wrapKeyBytes, ["wrapKey", "unwrapKey"]);
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.wrapKey("raw", masterKey, wrapKey, { name: "AES-GCM", iv: iv as BufferSource }),
  );
  const { ct, tag } = splitCtTag(sealed);
  // The key fingerprint rides along so a password change can be verified to
  // wrap the SAME master key. exportKey requires the master to be
  // extractable (generateMasterKey's are; the change-password flow re-imports
  // the bytes extractable for exactly this).
  const masterBytes = new Uint8Array(await crypto.subtle.exportKey("raw", masterKey));
  return {
    algorithm: "scrypt",
    ...SCRYPT_PARAMS,
    salt: b64uEncode(salt),
    wrappedMasterKey: b64uEncode(joinIvTagCt(iv, tag, ct)),
    keyVerifier: b64uEncode(keyVerifierOf(wrapKeyBytes)),
    keyFp: masterKeyFp(masterBytes),
  };
}

/**
 * Re-import raw master-key bytes (the change-password flow's only sanctioned
 * export — the bytes exist transiently to build the new record). Defaults
 * non-extractable; pass extractable ONLY when a fingerprint/wrap needs the
 * material.
 */
export function importMasterKey(bytes: Uint8Array, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes as BufferSource, { name: "AES-GCM", length: 256 }, extractable, [
    "encrypt",
    "decrypt",
    "wrapKey",
    "unwrapKey",
  ]);
}

// --- recovery codes (the only account-recovery path) ---------------------
//
// A recovery code derives a key (fast scrypt — the work factor is the defense
// against offline guessing of a high-entropy code) that WRAPS THE MASTER KEY
// (wrapWorkspaceKey/unwrapWorkspaceKey verbatim). The server stores only the
// opaque wrap + a salt + an HMAC verifier, keyed by b64u(SHA256(code)) — the
// plaintext code never reaches any storage. Redeeming burns the record.

/** Fast-ish scrypt for the code→key derivation (offline-checked; the code's entropy is the real defense). */
export const RECOVERY_SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

/** Derive the recovery key from a code and the record's per-code salt. */
export function deriveRecoveryKey(code: string, salt: Uint8Array): Uint8Array {
  return scrypt(utf8ToBytes(code), salt, { ...RECOVERY_SCRYPT_PARAMS, dkLen: 32 });
}

/** HMAC the server compares at redeem time to prove the code was entered (wrong code → 401, record NOT burned). */
export function recoveryKeyVerifierOf(recoveryKeyBytes: Uint8Array): Uint8Array {
  return hmac(sha256, recoveryKeyBytes, utf8ToBytes("notees-recovery-check"));
}

/** The record's public lookup id — computable from the code alone (generation AND redeem). */
export function recoveryCodeIdOf(code: string): string {
  return b64uEncode(sha256(utf8ToBytes(code)));
}

/** A fresh plaintext recovery code (b64u of 10 random bytes, ~80 bits). */
export function generateRecoveryCode(): string {
  return b64uEncode(randomBytes(10));
}

// --- machine keys (API-key custody) --------------------------------------
//
// The recovery-code shape applied to API keys: a machine key token (nk_ +
// 32 chars, ~190 bits) derives a key (fast scrypt — the token's entropy is
// the defense) that WRAPS THE MASTER KEY (wrapWorkspaceKey/unwrapWorkspaceKey
// verbatim, the master in the wrapped slot). The server stores only the
// opaque wrap + a per-key salt + an HMAC verifier beside the api_key row —
// the token and the master key never reach custody storage. A client holding
// the machine key fetches the opaque record (GET /api-keys/self/custody) and
// unwraps locally: no password, ever, nothing cached. Minting is two-phase
// because the server generates the token and shows it once — the wrap can
// only be built after the client sees the token (POST /api-keys/:id/custody).

/** Fast scrypt for the token→key derivation (the token's entropy is the real defense). */
export const MACHINE_SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

/** Derive the machine key from an API-key token and the record's per-key salt. */
export function deriveMachineKey(token: string, salt: Uint8Array): Uint8Array {
  return scrypt(utf8ToBytes(token), salt, { ...MACHINE_SCRYPT_PARAMS, dkLen: 32 });
}

/** HMAC the installer posts so a garbage wrap is detectable server-side at install time. */
export function machineKeyVerifierOf(machineKeyBytes: Uint8Array): Uint8Array {
  return hmac(sha256, machineKeyBytes, utf8ToBytes("notees-machine-check"));
}

/**
 * Unwrap the account master key: ONE scrypt derivation honoring the
 * RECORD's parameters (scryptParamsFromRecord — the record is the versioned
 * KDF contract) yielding BOTH the non-extractable handle (the session's
 * working key) and the raw 32-byte material. `bytes` exists so a caller
 * that must persist the key through a storage layer refusing CryptoKey
 * structured-clone (Firefox + IndexedDB) can do so without a
 * second scrypt; the caller must not retain it beyond the put. The verifier
 * is checked before touching the wrapped key so a wrong password fails loud.
 */
export async function unwrapMasterKeyWithBytes(
  password: string,
  record: KdfRecord,
): Promise<{ key: CryptoKey; bytes: Uint8Array }> {
  const salt = b64uDecode(record.salt);
  const wrapKeyBytes = scryptKeyBytes(password, salt, scryptParamsFromRecord(record));
  if (!constantTimeEqual(keyVerifierOf(wrapKeyBytes), b64uDecode(record.keyVerifier))) {
    throw new Error("master-key verifier mismatch (wrong password)");
  }
  const { iv, sealed } = ivTagCtToSealed(b64uDecode(record.wrappedMasterKey));
  const decryptKey = await importAesKey(wrapKeyBytes, ["decrypt"]);
  const bytes = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, decryptKey, sealed as BufferSource),
  );
  const key = await importAesKey(bytes, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
  return { key, bytes };
}

export function unwrapMasterKey(password: string, record: KdfRecord): Promise<CryptoKey> {
  return unwrapMasterKeyWithBytes(password, record).then(({ key }) => key);
}

// --- workspace keys (master-key-wrapped) ---------------------------------------------

export function generateWorkspaceKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
}

export async function wrapWorkspaceKey(
  masterKey: CryptoKey,
  workspaceKey: CryptoKey,
): Promise<string> {
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.wrapKey("raw", workspaceKey, masterKey, { name: "AES-GCM", iv: iv as BufferSource }),
  );
  const { ct, tag } = splitCtTag(sealed);
  return b64uEncode(joinIvTagCt(iv, tag, ct));
}

export async function unwrapWorkspaceKey(
  masterKey: CryptoKey,
  wrapped: string,
): Promise<CryptoKey> {
  const { iv, sealed } = ivTagCtToSealed(b64uDecode(wrapped));
  return crypto.subtle.unwrapKey(
    "raw",
    sealed as BufferSource,
    masterKey,
    { name: "AES-GCM", iv: iv as BufferSource },
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

// --- envelope payload encryption (the {"$e": {iv, ct}} slot) -------------------------

export interface EncryptedPayloadSlot {
  $e: { iv: string; ct: string };
}

/**
 * GCM AAD binds ciphertext to its envelope AND its clear routing key selectors:
 * `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ""}`. A relay cannot downgrade
 * `keyEpoch` or swap `keyId` without failing authentication.
 */
export function envelopeAad(envelope: {
  id: string;
  workspaceId: string;
  keyEpoch?: number | undefined;
  keyId?: string | undefined;
}): string {
  return `${envelope.id}.${envelope.workspaceId}.${envelope.keyEpoch ?? 0}.${envelope.keyId ?? ""}`;
}

/** Validated workspace key epoch of an envelope (absent = epoch 0). */
export function envelopeKeyEpoch(envelope: Pick<Envelope, "keyEpoch">): number {
  const epoch = envelope.keyEpoch ?? 0;
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error(`keyEpoch must be a nonnegative safe integer: ${epoch}`);
  }
  return epoch;
}

export const PADDING_BUCKET_SIZES = [256, 1024, 4096, 16384] as const;

/**
 * Round an inner record's serialized byte length up to a multiple of
 * `bucketSize` (one of PADDING_BUCKET_SIZES; 0 = off) by adding a random
 * `pad` field, so ciphertext length leaks only `ceil(len / bucketSize)`.
 */
export function padInnerEnvelope(inner: InnerEnvelopeV4, bucketSize: number): InnerEnvelopeV4 {
  if (bucketSize <= 0) return inner;
  const base = utf8ToBytes(JSON.stringify(inner)).length;
  // JSON overhead for `,"pad":""` (10 bytes) + base64url expansion (4/3).
  const target = Math.ceil((base + 10) / bucketSize) * bucketSize;
  const rawPadBytes = Math.max(1, Math.ceil(((target - base - 10) * 3) / 4));
  return { ...inner, pad: b64uEncode(randomBytes(rawPadBytes)) };
}

export async function encryptPayload(
  workspaceKey: CryptoKey,
  aad: string,
  payload: Record<string, unknown>,
): Promise<EncryptedPayloadSlot> {
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: utf8ToBytes(aad) as BufferSource },
      workspaceKey,
      utf8ToBytes(JSON.stringify(payload)) as BufferSource,
    ),
  );
  const { ct, tag } = splitCtTag(sealed);
  return { $e: { iv: b64uEncode(iv), ct: b64uEncode(concatBytes(tag, ct)) } };
}

export async function decryptPayload(
  workspaceKey: CryptoKey,
  aad: string,
  slot: EncryptedPayloadSlot,
): Promise<Record<string, unknown>> {
  const iv = b64uDecode(slot.$e.iv);
  const raw = b64uDecode(slot.$e.ct);
  const tag = raw.slice(0, 16);
  const ct = raw.slice(16);
  const sealed = concatBytes(ct, tag); // WebCrypto expects ct ‖ tag
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: utf8ToBytes(aad) as BufferSource },
      workspaceKey,
      sealed as BufferSource,
    ),
  );
  return JSON.parse(bytesToUtf8(plain)) as Record<string, unknown>;
}

/**
 * Seal an envelope into the v4 wire stub: ONLY `{ id, protocolVersion: 4,
 * workspaceId, keyEpoch, keyId?, payload: { $e } }` stays clear; actor,
 * device, client, HLC, timestamp, opType, affectedNodeIds, and the op payload
 * all seal inside the inner record.
 */
export async function encryptEnvelope(
  workspaceKey: CryptoKey,
  envelope: Envelope,
  options?: { paddingBucket?: number },
): Promise<WireEnvelope> {
  const inner: InnerEnvelopeV4 = {
    actorId: envelope.actorId,
    deviceId: envelope.deviceId,
    ...(envelope.client !== undefined ? { client: envelope.client } : {}),
    hlc: envelope.hlc,
    timestamp: envelope.timestamp,
    opType: envelope.opType,
    affectedNodeIds: envelope.affectedNodeIds,
    payload: envelope.payload,
  };
  const sealedInner = padInnerEnvelope(inner, options?.paddingBucket ?? 0);
  const slot = await encryptPayload(workspaceKey, envelopeAad(envelope), sealedInner);
  return {
    id: envelope.id,
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: envelope.workspaceId,
    keyEpoch: envelope.keyEpoch ?? 0,
    ...(envelope.keyId !== undefined ? { keyId: envelope.keyId } : {}),
    payload: slot,
  };
}

/**
 * Open a sealed v4 wire envelope back into the flat in-memory `Envelope`.
 * Plaintext payloads, v3 stubs, and malformed inner records fail loud.
 */
export async function decryptEnvelope(workspaceKey: CryptoKey, wire: WireEnvelope): Promise<Envelope> {
  const parsed = wireEnvelopeSchema.parse(wire);
  if (!isEncryptedPayload(parsed.payload)) {
    throw new Error(`refusing plaintext envelope ${parsed.id} on the E2EE wire`);
  }
  const opened = innerEnvelopeV4Schema.parse(
    await decryptPayload(workspaceKey, envelopeAad(parsed), parsed.payload),
  );
  return {
    id: parsed.id,
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: parsed.workspaceId,
    keyEpoch: parsed.keyEpoch,
    ...(parsed.keyId !== undefined ? { keyId: parsed.keyId } : {}),
    actorId: opened.actorId,
    deviceId: opened.deviceId,
    ...(opened.client !== undefined ? { client: opened.client } : {}),
    hlc: opened.hlc,
    affectedNodeIds: opened.affectedNodeIds,
    opType: opened.opType,
    timestamp: opened.timestamp,
    payload: opened.payload,
  };
}

/**
 * One archived pre-v4 envelope row served by `POST /api/relay/v2/legacy-catch-up`
 * (clear v3 metadata + `$e` payload sealed under the legacy `${id}.${workspaceId}` AAD).
 */
export interface LegacyEnvelopeInput {
  id: string;
  workspaceId: string;
  keyEpoch?: number;
  actorId: string;
  deviceId: string;
  client?: string;
  hlc: { physical: number; logical: number };
  timestamp: string;
  opType: string;
  affectedNodeIds: string[];
  payload: unknown;
}

/**
 * Open an archived pre-v4 envelope during the relay v4 migration. Sealed rows
 * authenticate against the legacy `${id}.${workspaceId}` AAD; pre-E2EE
 * plaintext rows (only possible on workspaces keyed after the fact) pass
 * through so the member client re-seals them into the v4 E2EE checkpoint.
 */
export async function decryptLegacyEnvelope(
  workspaceKey: CryptoKey,
  legacy: LegacyEnvelopeInput,
): Promise<Envelope> {
  const payload = isEncryptedPayload(legacy.payload)
    ? await decryptPayload(workspaceKey, `${legacy.id}.${legacy.workspaceId}`, legacy.payload)
    : (legacy.payload as Record<string, unknown>);
  return {
    id: legacy.id,
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: legacy.workspaceId,
    keyEpoch: legacy.keyEpoch ?? 0,
    actorId: legacy.actorId,
    deviceId: legacy.deviceId,
    ...(legacy.client !== undefined ? { client: legacy.client } : {}),
    hlc: legacy.hlc,
    affectedNodeIds: legacy.affectedNodeIds,
    opType: legacy.opType,
    timestamp: legacy.timestamp,
    payload,
  };
}

// --- byte encryption (snapshot blobs) --------------------------------------------------

export async function encryptBytes(workspaceKey: CryptoKey, bytes: Uint8Array): Promise<Uint8Array> {
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, workspaceKey, bytes as BufferSource),
  );
  const { ct, tag } = splitCtTag(sealed);
  return joinIvTagCt(iv, tag, ct); // iv ‖ tag ‖ ct
}

export async function decryptBytes(workspaceKey: CryptoKey, bytes: Uint8Array): Promise<Uint8Array> {
  const { iv, sealed } = ivTagCtToSealed(bytes); // wire tag ‖ ct → WebCrypto ct ‖ tag
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, workspaceKey, sealed as BufferSource),
  );
}

export function importWorkspaceKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
}

export function exportWorkspaceKey(workspaceKey: CryptoKey): Promise<Uint8Array> {
  return crypto.subtle.exportKey("raw", workspaceKey).then((buf) => new Uint8Array(buf));
}

// --- subtree capability keys (scoped writes + live links) -----------------------------

/** Fresh random 256-bit subtree key (raw bytes). */
export function generateSubtreeKeyBytes(): Uint8Array {
  return randomBytes(32);
}

/** Public routing id of a subtree key: b64u(SHA-256(key))[0..32] (128 bits, non-secret). */
export function subtreeKeyIdOf(subtreeKeyBytes: Uint8Array): string {
  return b64uEncode(sha256(subtreeKeyBytes)).slice(0, 32);
}

/** Fresh random 256-bit bearer write-capability token (raw bytes). */
export function generateWriteCapabilityToken(): Uint8Array {
  return randomBytes(32);
}

/** Server-stored hash of a write-capability token: b64u(SHA-256(token)). */
export function writeCapabilityHashOf(tokenBytes: Uint8Array): string {
  return b64uEncode(sha256(tokenBytes));
}

/**
 * Derive the 32-byte bearer write-capability token from the subtree key
 * (domain-separated HMAC-SHA256). Anyone holding `subtreeKey` (the owner and
 * sealed-wrap grantees) derives the write token locally; the relay only ever
 * stores `writeCapabilityHashOf(token)` and can neither read subtree content
 * nor mint a write token itself.
 */
export function deriveSubtreeWriteToken(subtreeKeyBytes: Uint8Array): Uint8Array {
  check32("subtree key", subtreeKeyBytes);
  return hmac(sha256, subtreeKeyBytes, utf8ToBytes("notees-subtree-write-token-v1"));
}

// --- account key-distribution keypairs + sealed key wraps ---------------------
//
// Each account holds an X25519 keypair: the public key is published on the
// server so workspace owners can seal epoch/subtree keys to a member without
// knowing their password; the private key is stored only wrapped under the
// account master key (`wrapWorkspaceKey`). Sealed wrap layout (92 raw bytes):
//   b64u(ephemeralPublic(32) ‖ iv(12) ‖ tag(16) ‖ ct(32))
// ECDH = X25519(ephemeralPrivate, recipientPublic);
// wrapKey = HKDF-SHA256(ECDH, salt = ephemeralPublic ‖ recipientPublic,
//                       info = "notees-sealed-key-v1", len = 32);
// ct‖tag = AES-256-GCM(wrapKey, iv, plaintext = keyBytes, aad = recipientPublic).
// Binding both public keys into the salt and the recipient key into the AAD
// prevents unknown-key-share and cross-recipient replay.

export const SEALED_KEY_INFO = "notees-sealed-key-v1";
export const X25519_KEY_BYTES = 32;
export const SEALED_KEY_RAW_BYTES = 32 + 12 + 16 + 32;

/** RFC 8410 PKCS#8 DER prefix for X25519 (followed by the 32-byte seed). */
const X25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

export interface KeyDistributionKeypair {
  /** Raw 32-byte X25519 public key (published on the server). */
  publicKey: Uint8Array;
  /** Raw 32-byte X25519 seed (stored only wrapped under the account master key). */
  privateKey: Uint8Array;
}

function check32(name: string, bytes: Uint8Array): void {
  if (bytes.length !== X25519_KEY_BYTES) {
    throw new Error(`${name} must be ${X25519_KEY_BYTES} bytes, got ${bytes.length}`);
  }
}

function importX25519PrivateSeed(seed: Uint8Array): Promise<CryptoKey> {
  check32("X25519 private seed", seed);
  return crypto.subtle.importKey(
    "pkcs8",
    concatBytes(X25519_PKCS8_PREFIX, seed) as BufferSource,
    { name: "X25519" },
    true,
    ["deriveBits"],
  );
}

function importX25519Public(bytes: Uint8Array): Promise<CryptoKey> {
  check32("X25519 public key", bytes);
  return crypto.subtle.importKey("raw", bytes as BufferSource, { name: "X25519" }, false, []);
}

async function x25519SharedBits(privateSeed: Uint8Array, publicKeyBytes: Uint8Array): Promise<Uint8Array> {
  const [priv, pub] = await Promise.all([
    importX25519PrivateSeed(privateSeed),
    importX25519Public(publicKeyBytes),
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "X25519", public: pub } as unknown as DeriveBitsAlgorithm,
    priv,
    256,
  );
  return new Uint8Array(bits);
}

async function hkdfWrapKey(shared: Uint8Array, salt: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", shared as BufferSource, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt as BufferSource,
      info: utf8ToBytes(SEALED_KEY_INFO) as BufferSource,
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}

/** Generate a fresh X25519 account key-distribution keypair (raw 32-byte keys). */
export async function generateKeyDistributionKeypair(): Promise<KeyDistributionKeypair> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, [
    "deriveBits",
  ])) as unknown as GeneratedKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const [publicKey] = await Promise.all([
    crypto.subtle.exportKey("raw", pair.publicKey).then((b) => new Uint8Array(b)),
  ]);
  return { publicKey, privateKey: pkcs8.slice(X25519_PKCS8_PREFIX.length) };
}

/** Derive the raw 32-byte X25519 public key from a raw 32-byte private seed. */
export async function publicKeyFromPrivate(privateKeySeed: Uint8Array): Promise<Uint8Array> {
  const priv = await importX25519PrivateSeed(privateKeySeed);
  const jwk = await crypto.subtle.exportKey("jwk", priv);
  if (typeof jwk.x !== "string") {
    throw new Error("WebCrypto did not expose the X25519 public coordinate");
  }
  return b64uDecode(jwk.x);
}

/**
 * Seal 32 key bytes to a recipient's X25519 public key.
 * `options.ephemeralPrivateKey` / `options.iv` exist for deterministic
 * known-answer vectors; production callers omit them.
 */
export async function sealKeyForPublicKey(
  recipientPublicKey: Uint8Array,
  keyBytes: Uint8Array,
  options?: { ephemeralPrivateKey?: Uint8Array; iv?: Uint8Array },
): Promise<string> {
  check32("sealed key", keyBytes);
  await importX25519Public(recipientPublicKey);
  const ephPriv = options?.ephemeralPrivateKey ?? randomBytes(32);
  const ephPublic = await publicKeyFromPrivate(ephPriv);
  const shared = await x25519SharedBits(ephPriv, recipientPublicKey);
  const wrapKey = await hkdfWrapKey(shared, concatBytes(ephPublic, recipientPublicKey), ["encrypt"]);
  const iv = options?.iv ?? randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: recipientPublicKey as BufferSource },
      wrapKey,
      keyBytes as BufferSource,
    ),
  );
  const { ct, tag } = splitCtTag(sealed);
  return b64uEncode(concatBytes(concatBytes(ephPublic, iv), concatBytes(tag, ct)));
}

/** Open a `sealKeyForPublicKey` wrap with the recipient's raw 32-byte X25519 seed. */
export async function openSealedKey(recipientPrivateKey: Uint8Array, sealedText: string): Promise<Uint8Array> {
  check32("X25519 private seed", recipientPrivateKey);
  const raw = b64uDecode(sealedText);
  if (raw.length !== SEALED_KEY_RAW_BYTES) {
    throw new Error(`malformed sealed key: expected ${SEALED_KEY_RAW_BYTES} bytes, got ${raw.length}`);
  }
  const ephPublic = raw.slice(0, 32);
  const { iv, sealed } = ivTagCtToSealed(raw.slice(32));
  const [shared, recipientPublic] = await Promise.all([
    x25519SharedBits(recipientPrivateKey, ephPublic),
    publicKeyFromPrivate(recipientPrivateKey),
  ]);
  const wrapKey = await hkdfWrapKey(shared, concatBytes(ephPublic, recipientPublic), ["decrypt"]);
  const opened = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: recipientPublic as BufferSource },
      wrapKey,
      sealed as BufferSource,
    ),
  );
  check32("opened sealed key", opened);
  return opened;
}

// --- asset-byte sealing ------------------------------------------------
//
// CAS asset bytes seal with a PER-ASSET random 12-byte IV that lives OUTSIDE
// the blob as server-side asset metadata (never wire/op-log state). The blob
// layout is tag(16) ‖ ct — TAG FIRST, same convention as the envelope payload
// slot's ct field. Ports (GTK cryptography, Flutter package:cryptography)
// must match this layout for cross-client asset sharing.

/** Seal asset bytes: returns the external IV and the tag-first sealed blob. */
export async function encryptAssetBytes(
  workspaceKey: CryptoKey,
  bytes: Uint8Array,
): Promise<{ iv: Uint8Array; blob: Uint8Array }> {
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      workspaceKey,
      bytes as BufferSource,
    ),
  );
  const { ct, tag } = splitCtTag(sealed);
  return { iv, blob: concatBytes(tag, ct) };
}

/** Open a sealed asset blob (tag ‖ ct) with its external IV. */
export async function decryptAssetBytes(
  workspaceKey: CryptoKey,
  iv: Uint8Array,
  blob: Uint8Array,
): Promise<Uint8Array> {
  const tag = blob.slice(0, 16);
  const ct = blob.slice(16);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      workspaceKey,
      concatBytes(ct, tag) as BufferSource,
    ),
  );
}
