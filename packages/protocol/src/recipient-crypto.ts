import { sha256 } from "@noble/hashes/sha2";
import { bytesToUtf8, utf8ToBytes } from "@noble/hashes/utils";
import { b64uDecode, b64uEncode } from "./crypto.js";

type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type BufferSource = ArrayBufferView<ArrayBuffer> | ArrayBuffer;

export const RECIPIENT_WRAP_SUITE = "notees-p256-ecdh-hkdf-sha256-aes-256-gcm" as const;
export const RECIPIENT_WRAP_VERSION = 1 as const;

export interface AccountAgreementPublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface AccountAgreementPrivateJwk extends AccountAgreementPublicJwk {
  d: string;
}

export interface AccountAgreementKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

export interface RecipientKeyContext {
  workspaceId: string;
  recipientId: string;
  keyEpoch: number;
}

export interface RecipientWorkspaceKeyWrap extends RecipientKeyContext {
  suite: typeof RECIPIENT_WRAP_SUITE;
  version: typeof RECIPIENT_WRAP_VERSION;
  ephemeralPublicJwk: AccountAgreementPublicJwk;
  salt: string;
  sealedKey: string;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function assertKeyEpoch(keyEpoch: number): void {
  if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) {
    throw new Error(`keyEpoch must be a nonnegative safe integer: ${keyEpoch}`);
  }
}

function assertContext(context: RecipientKeyContext): void {
  if (typeof context.workspaceId !== "string" || context.workspaceId.length === 0) {
    throw new Error("recipient wrap workspaceId must be a nonempty string");
  }
  if (typeof context.recipientId !== "string" || context.recipientId.length === 0) {
    throw new Error("recipient wrap recipientId must be a nonempty string");
  }
  assertKeyEpoch(context.keyEpoch);
}

function decodeCanonicalBytes(value: string, length: number, field: string): Uint8Array {
  const bytes = b64uDecode(value);
  if (bytes.length !== length || b64uEncode(bytes) !== value) {
    throw new Error(`${field} must be canonical base64url for ${length} bytes`);
  }
  return bytes;
}

function decodeCanonicalBase64(value: string, field: string): Uint8Array {
  try {
    const bytes = b64uDecode(value);
    if (b64uEncode(bytes) !== value) throw new Error("noncanonical");
    return bytes;
  } catch {
    throw new Error(`${field} must be canonical base64url`);
  }
}

function canonicalPublicJwk(jwk: AccountAgreementPublicJwk): AccountAgreementPublicJwk {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") {
    throw new Error("agreement public key must be an EC P-256 JWK");
  }
  if ("d" in jwk) throw new Error("agreement public JWK must not contain private material");
  decodeCanonicalBytes(jwk.x, 32, "P-256 x");
  decodeCanonicalBytes(jwk.y, 32, "P-256 y");
  return { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
}

function canonicalPrivateJwk(jwk: AccountAgreementPrivateJwk): AccountAgreementPrivateJwk {
  const publicJwk = canonicalPublicJwk({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
  decodeCanonicalBytes(jwk.d, 32, "P-256 d");
  return { ...publicJwk, d: jwk.d };
}

function publicJwkThumbprintBytes(jwk: AccountAgreementPublicJwk): Uint8Array {
  const canonical = canonicalPublicJwk(jwk);
  return utf8ToBytes(JSON.stringify(canonical));
}

export function accountAgreementPublicKeyFingerprint(jwk: AccountAgreementPublicJwk): string {
  return b64uEncode(sha256(publicJwkThumbprintBytes(jwk)));
}

export async function generateAccountAgreementKeyPair(): Promise<AccountAgreementKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

export async function exportAccountAgreementPublicKey(key: CryptoKey): Promise<AccountAgreementPublicJwk> {
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as unknown as AccountAgreementPublicJwk;
  return canonicalPublicJwk(jwk);
}

export async function exportAccountAgreementPrivateKey(key: CryptoKey): Promise<AccountAgreementPrivateJwk> {
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as unknown as AccountAgreementPrivateJwk;
  return canonicalPrivateJwk(jwk);
}

export function importAccountAgreementPublicKey(jwk: AccountAgreementPublicJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", canonicalPublicJwk(jwk), { name: "ECDH", namedCurve: "P-256" }, true, []);
}

export function importAccountAgreementPrivateKey(
  jwk: AccountAgreementPrivateJwk,
  extractable = false,
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    canonicalPrivateJwk(jwk),
    { name: "ECDH", namedCurve: "P-256" },
    extractable,
    ["deriveBits"],
  );
}

function splitCtTag(sealed: Uint8Array): { ct: Uint8Array; tag: Uint8Array } {
  return { ct: sealed.slice(0, sealed.length - 16), tag: sealed.slice(sealed.length - 16) };
}

function joinIvTagCt(iv: Uint8Array, tag: Uint8Array, ct: Uint8Array): Uint8Array {
  const out = new Uint8Array(iv.length + tag.length + ct.length);
  out.set(iv, 0);
  out.set(tag, iv.length);
  out.set(ct, iv.length + tag.length);
  return out;
}

function ivTagCtToSealed(raw: Uint8Array): { iv: Uint8Array; sealed: Uint8Array } {
  if (raw.length < 28) throw new Error("sealed key is shorter than iv ‖ tag");
  const iv = raw.slice(0, 12);
  const tag = raw.slice(12, 28);
  const ct = raw.slice(28);
  const sealed = new Uint8Array(ct.length + tag.length);
  sealed.set(ct, 0);
  sealed.set(tag, ct.length);
  return { iv, sealed };
}

export async function wrapAccountAgreementPrivateKey(
  masterKey: CryptoKey,
  privateKey: CryptoKey,
): Promise<string> {
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.wrapKey("jwk", privateKey, masterKey, { name: "AES-GCM", iv: iv as BufferSource }),
  );
  const { ct, tag } = splitCtTag(sealed);
  return b64uEncode(joinIvTagCt(iv, tag, ct));
}

export function unwrapAccountAgreementPrivateKey(masterKey: CryptoKey, wrapped: string): Promise<CryptoKey> {
  const { iv, sealed } = ivTagCtToSealed(decodeCanonicalBase64(wrapped, "account private wrap"));
  return crypto.subtle.unwrapKey(
    "jwk",
    sealed as BufferSource,
    masterKey,
    { name: "AES-GCM", iv: iv as BufferSource },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
}

function hkdfContext(context: RecipientKeyContext): Uint8Array {
  return utf8ToBytes(
    JSON.stringify([
      "notees-recipient-workspace-key",
      RECIPIENT_WRAP_SUITE,
      RECIPIENT_WRAP_VERSION,
      context.workspaceId,
      context.recipientId,
      context.keyEpoch,
    ]),
  );
}

async function deriveWrapKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  salt: Uint8Array,
  context: RecipientKeyContext,
): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256,
  );
  const hkdfKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt as BufferSource,
      info: hkdfContext(context) as BufferSource,
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

function assertExactKeys(value: Record<string, unknown>, expected: string[], label: string): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} has missing or unknown fields`);
  }
}

function validateWrap(wrap: RecipientWorkspaceKeyWrap): void {
  if (typeof wrap !== "object" || wrap === null || Array.isArray(wrap)) {
    throw new Error("recipient workspace-key wrap must be an object");
  }
  assertExactKeys(
    wrap as unknown as Record<string, unknown>,
    [
      "suite",
      "version",
      "workspaceId",
      "recipientId",
      "keyEpoch",
      "ephemeralPublicJwk",
      "salt",
      "sealedKey",
    ],
    "recipient workspace-key wrap",
  );
  if (wrap.suite !== RECIPIENT_WRAP_SUITE) throw new Error(`unsupported recipient wrap suite: ${wrap.suite}`);
  if (wrap.version !== RECIPIENT_WRAP_VERSION) throw new Error(`unsupported recipient wrap version: ${wrap.version}`);
  assertContext(wrap);
  canonicalPublicJwk(wrap.ephemeralPublicJwk);
  decodeCanonicalBytes(wrap.salt, 16, "recipient wrap salt");
  if (typeof wrap.sealedKey !== "string" || wrap.sealedKey.length === 0) {
    throw new Error("recipient wrap sealedKey must be nonempty base64url");
  }
  decodeCanonicalBase64(wrap.sealedKey, "recipient wrap sealedKey");
}

export async function wrapWorkspaceKeyForRecipient(
  recipientPublicKey: CryptoKey,
  workspaceKey: CryptoKey,
  context: RecipientKeyContext,
): Promise<RecipientWorkspaceKeyWrap> {
  assertContext(context);
  const ephemeral = await generateAccountAgreementKeyPair();
  const salt = randomBytes(16);
  const wrapKey = await deriveWrapKey(ephemeral.privateKey, recipientPublicKey, salt, context);
  const iv = randomBytes(12);
  const sealed = new Uint8Array(
    await crypto.subtle.wrapKey("raw", workspaceKey, wrapKey, { name: "AES-GCM", iv: iv as BufferSource }),
  );
  const { ct, tag } = splitCtTag(sealed);
  return {
    suite: RECIPIENT_WRAP_SUITE,
    version: RECIPIENT_WRAP_VERSION,
    ...context,
    ephemeralPublicJwk: await exportAccountAgreementPublicKey(ephemeral.publicKey),
    salt: b64uEncode(salt),
    sealedKey: b64uEncode(joinIvTagCt(iv, tag, ct)),
  };
}

export async function openWorkspaceKeyForRecipient(
  recipientPrivateKey: CryptoKey,
  wrap: RecipientWorkspaceKeyWrap,
  expectedContext: RecipientKeyContext,
): Promise<CryptoKey> {
  assertContext(expectedContext);
  validateWrap(wrap);
  if (
    wrap.workspaceId !== expectedContext.workspaceId ||
    wrap.recipientId !== expectedContext.recipientId ||
    wrap.keyEpoch !== expectedContext.keyEpoch
  ) {
    throw new Error("recipient wrap context does not match the expected workspace, recipient, and epoch");
  }
  const ephemeralPublicKey = await importAccountAgreementPublicKey(wrap.ephemeralPublicJwk);
  const wrapKey = await deriveWrapKey(
    recipientPrivateKey,
    ephemeralPublicKey,
    b64uDecode(wrap.salt),
    expectedContext,
  );
  const { iv, sealed } = ivTagCtToSealed(b64uDecode(wrap.sealedKey));
  return crypto.subtle.unwrapKey(
    "raw",
    sealed as BufferSource,
    wrapKey,
    { name: "AES-GCM", iv: iv as BufferSource },
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

export function recipientWrapHkdfContext(context: RecipientKeyContext): string {
  assertContext(context);
  return bytesToUtf8(hkdfContext(context));
}
