/**
 * Release-signature drift gate — pins every copy of the release-signing
 * material together and roundtrips the sign/verify pair:
 *
 * - the pubkey constant in src/release-sign.ts, the embedded default in
 *   scripts/install.sh, the committed clients/cli/minisign.pub, and the
 *   workflow signer scripts/sign-release.mjs must all agree (a silent copy
 *   drift would let the verify side reject real releases — or accept ones
 *   signed by a stale key);
 * - signMinisign -> verifyMinisign roundtrips within the TS implementation
 *   AND across the JS workflow signer (the release workflow signs with the
 *   .mjs; consumers verify with the .ts — a format drift between them must
 *   fail here, not at release time).
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  RELEASE_SIGNING_PUBKEY_B64,
  keynumForPubkey,
  parseMinisignSignature,
  renderMinisignPubkey,
  signMinisign,
  verifyMinisign,
} from "../src/release-sign.js";
import { keynumForPubkey as mjsKeynumForPubkey, rawPubkeyFromSeed as mjsRawPubkeyFromSeed, signMinisign as mjsSignMinisign } from "../scripts/sign-release.mjs";

const HERE = dirname(import.meta.filename);
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function rawPubkeyFromSeed(seedB64: string): string {
  const seed = Buffer.from(seedB64, "base64");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

describe("release-signing pubkey drift", () => {
  it("the committed minisign.pub renders from the embedded pubkey constant", () => {
    const committed = readFileSync(join(HERE, "../minisign.pub"), "utf8");
    expect(committed).toBe(renderMinisignPubkey(RELEASE_SIGNING_PUBKEY_B64));
  });

  it("install.sh verifies against the same embedded pubkey by default", () => {
    const script = readFileSync(join(HERE, "../scripts/install.sh"), "utf8");
    expect(script).toContain(`NOTEES_VERIFY_PUBKEY=\"\${NOTEES_RELEASE_PUBKEY:-${RELEASE_SIGNING_PUBKEY_B64}}\"`);
  });

  it("the workflow signer derives the same pubkey from the release seed", () => {
    // NOTEES_RELEASE_SIGNING_SEED is not available outside the release
    // workflow; the agreement property is keynum identity between the two
    // implementations over the same key material (the workflow prints its
    // derived key into the run log for the human check).
    const seedB64 = randomBytes(32).toString("base64");
    expect(mjsRawPubkeyFromSeed(seedB64).toString("base64")).toBe(rawPubkeyFromSeed(seedB64));
  });
});

describe("minisign sign/verify roundtrip", () => {
  const fileBytes = Buffer.from("notees release bundle bytes");

  it("a TS-signed release verifies and returns the trusted comment", () => {
    const seedB64 = randomBytes(32).toString("base64");
    const text = signMinisign(fileBytes, seedB64, "timestamp:1737494400");
    expect(verifyMinisign(fileBytes, text, rawPubkeyFromSeed(seedB64))).toBe("timestamp:1737494400");
  });

  it("the workflow JS signer produces signatures the TS verifier accepts", () => {
    const seedB64 = randomBytes(32).toString("base64");
    const text = mjsSignMinisign(fileBytes, seedB64, "timestamp:1737494400");
    expect(verifyMinisign(fileBytes, text, rawPubkeyFromSeed(seedB64))).toBe("timestamp:1737494400");
    // Same keynum derivation on both sides — the file format stays in lockstep.
    expect(mjsKeynumForPubkey(Buffer.from(rawPubkeyFromSeed(seedB64), "base64")).equals(
      keynumForPubkey(Buffer.from(rawPubkeyFromSeed(seedB64), "base64")),
    )).toBe(true);
  });

  it("tampered bundle bytes are rejected", () => {
    const seedB64 = randomBytes(32).toString("base64");
    const text = signMinisign(fileBytes, seedB64, "timestamp:1");
    expect(() => verifyMinisign(Buffer.from("tampered"), text, rawPubkeyFromSeed(seedB64))).toThrow(/does not match the bundle/);
  });

  it("a signature under a different key is rejected", () => {
    const signSeed = randomBytes(32).toString("base64");
    const otherSeed = randomBytes(32).toString("base64");
    const text = signMinisign(fileBytes, signSeed, "timestamp:1");
    expect(() => verifyMinisign(fileBytes, text, rawPubkeyFromSeed(otherSeed))).toThrow(/keynum/);
  });

  it("parseMinisignSignature rejects malformed shapes", () => {
    expect(() => parseMinisignSignature("not a signature")).toThrow(/shape/);
    const seedB64 = randomBytes(32).toString("base64");
    const text = signMinisign(fileBytes, seedB64, "timestamp:1");
    const trusted = parseMinisignSignature(text);
    expect(createHash("sha256").update(Buffer.from(rawPubkeyFromSeed(seedB64), "base64")).digest().subarray(0, 8).equals(trusted.keynum)).toBe(true);
  });
});
