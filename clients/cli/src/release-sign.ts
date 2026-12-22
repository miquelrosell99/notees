/**
 * Release-signature seam: minisign-compatible detached signatures over the
 * release bundle, verified with a release-signing ed25519 key whose PUBLIC
 * half is embedded here (and mirrored in `clients/cli/minisign.pub` +
 * `clients/cli/scripts/install.sh`, pinned by a drift test).
 *
 * Format (the minisign signature file, so holders of the minisign CLI can
 * verify releases independently):
 *   untrusted comment: <free text>
 *   base64( "ED" || keynum[8] || sig[64] )            — sig = ed25519(file)
 *   trusted comment: <free text>
 *   base64( "ED" || keynum[8] || global_sig[64] )     — over sig || trusted comment
 *
 * Verification is dependency-free: node:crypto's native ed25519, SPKI/PKCS8
 * DER wrapping for the raw 32-byte keys. The private half lives ONLY in the
 * `NOTEES_RELEASE_SIGNING_SEED` repo secret (a raw ed25519 seed, base64) and
 * is used solely by the release workflow's sign step.
 */

import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
/** The release-signing public key (raw ed25519, base64) — embedded so an
 *  update never has to trust the channel it downloaded from. */
export const RELEASE_SIGNING_PUBKEY_B64 = "BLz6HNTwOjoUrk+LDqWpy5YX1lpZMzMAoysgwu3LdeA=";

const SIG_MAGIC = Buffer.from("ED", "latin1");
const PUB_MAGIC = Buffer.from("Ed", "latin1");

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Wrap a raw 32-byte ed25519 public key as SPKI (node:crypto verify). */
export function publicKeyFromRaw(raw: Uint8Array): ReturnType<typeof createPublicKey> {
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw)]), format: "der", type: "spki" });
}

/** Wrap a raw 32-byte ed25519 seed as PKCS8 (node:crypto sign). */
function privateKeyFromSeed(seed: Uint8Array): ReturnType<typeof createPrivateKey> {
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed)]), format: "der", type: "pkcs8" });
}

/** The minisign keynum: the first 8 bytes of the pubkey's digest. */
export function keynumForPubkey(rawPub: Uint8Array): Buffer {
  return createHash("sha256").update(rawPub).digest().subarray(0, 8);
}

export interface MinisignSignature {
  /** Free-text untrusted comment (display only). */
  untrustedComment: string;
  /** The trusted comment (covered by the global signature). */
  trustedComment: string;
  /** Raw 64-byte ed25519 signature over the file. */
  signature: Buffer;
  /** Raw 64-byte global signature over signature || trusted comment. */
  globalSignature: Buffer;
  /** The 8-byte keynum embedded in the file. */
  keynum: Buffer;
}

export class SignatureVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignatureVerificationError";
  }
}

/** Parse a minisign signature file into its parts (strict shape). */
export function parseMinisignSignature(text: string): MinisignSignature {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length !== 4 || !lines[0]!.startsWith("untrusted comment: ") || !lines[2]!.startsWith("trusted comment: ")) {
    throw new SignatureVerificationError("malformed signature file shape");
  }
  const blob = Buffer.from(lines[1]!, "base64");
  const globalBlob = Buffer.from(lines[3]!, "base64");
  if (blob.length !== 2 + 8 + 64 || globalBlob.length !== 2 + 8 + 64) {
    throw new SignatureVerificationError("malformed signature blob length");
  }
  if (!blob.subarray(0, 2).equals(SIG_MAGIC) || !globalBlob.subarray(0, 2).equals(SIG_MAGIC)) {
    throw new SignatureVerificationError("unsupported signature algorithm (expected ed25519)");
  }
  const keynum = blob.subarray(2, 10);
  if (!globalBlob.subarray(2, 10).equals(keynum)) {
    throw new SignatureVerificationError("keynum mismatch between the signature lines");
  }
  return {
    untrustedComment: lines[0]!.slice("untrusted comment: ".length),
    trustedComment: lines[2]!.slice("trusted comment: ".length),
    signature: blob.subarray(10, 74),
    globalSignature: globalBlob.subarray(10, 74),
    keynum,
  };
}

/**
 * Verify a minisign signature over `fileBytes` against an expected raw
 * pubkey. Throws `SignatureVerificationError` on any mismatch. Returns the
 * trusted comment on success (callers can assert the fingerprint there).
 */
export function verifyMinisign(fileBytes: Uint8Array, signatureText: string, rawPubkeyB64: string): string {
  let rawPub: Buffer;
  try {
    rawPub = Buffer.from(rawPubkeyB64, "base64");
  } catch {
    throw new SignatureVerificationError("release-signing public key is not valid base64");
  }
  if (rawPub.length !== 32) throw new SignatureVerificationError("release-signing public key is not a raw ed25519 key");
  const parsed = parseMinisignSignature(signatureText);
  const expectedKeynum = keynumForPubkey(rawPub);
  if (!parsed.keynum.equals(expectedKeynum)) {
    throw new SignatureVerificationError("signature keynum does not match the embedded release key");
  }
  const publicKey = publicKeyFromRaw(rawPub);
  // The global signature binds the raw signature + trusted comment.
  if (!edVerify(null, Buffer.concat([parsed.signature, Buffer.from(parsed.trustedComment, "utf8")]), publicKey, parsed.globalSignature)) {
    throw new SignatureVerificationError("global signature mismatch (tampered signature or trusted comment)");
  }
  if (!edVerify(null, Buffer.from(fileBytes), publicKey, parsed.signature)) {
    throw new SignatureVerificationError("signature does not match the bundle");
  }
  return parsed.trustedComment;
}

/** Render the minisign pubkey file text (committed as clients/cli/minisign.pub). */
export function renderMinisignPubkey(rawPubkeyB64: string): string {
  const rawPub = Buffer.from(rawPubkeyB64, "base64");
  return `untrusted comment: notees release-signing key\n${Buffer.concat([PUB_MAGIC, keynumForPubkey(rawPub), rawPub]).toString("base64")}\n`;
}

/** Sign bytes and return the minisign signature file text (release workflow + tests). */
export function signMinisign(fileBytes: Uint8Array, seedB64: string, trustedComment: string): string {
  const seed = Buffer.from(seedB64, "base64");
  if (seed.length !== 32) throw new SignatureVerificationError("signing seed must be a raw 32-byte ed25519 seed");
  const privateKey = privateKeyFromSeed(seed);
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const keynum = keynumForPubkey(rawPub);
  const signature = edSign(null, Buffer.from(fileBytes), privateKey);
  const globalSignature = edSign(null, Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]), privateKey);
  return [
    "untrusted comment: notees release signature",
    Buffer.concat([SIG_MAGIC, keynum, signature]).toString("base64"),
    `trusted comment: ${trustedComment}`,
    Buffer.concat([SIG_MAGIC, keynum, globalSignature]).toString("base64"),
    "",
  ].join("\n");
}
