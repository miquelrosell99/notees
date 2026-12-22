/**
 * Release-bundle signer — the sign-side twin of `src/release-sign.ts` (the
 * verify side the CLI and install.sh ride on). Plain ESM with zero
 * dependencies so the release workflow can run it with a bare `node`, and
 * the drift test can import it directly to roundtrip the two
 * implementations against each other.
 *
 * Keep this in lockstep with `src/release-sign.ts`
 * (test/release-sign.test.ts roundtrips one against the other and pins the
 * pubkey copies together). The private half lives ONLY in the
 * `NOTEES_RELEASE_SIGNING_SEED` repo secret (a raw ed25519 seed, base64).
 *
 * Usage (release workflow):
 *   NOTEES_RELEASE_SIGNING_SEED=… [NOTEES_BUNDLE_PATH=cli.mjs] [NOTEES_SIGNATURE_OUT=…] \
 *     node clients/cli/scripts/sign-release.mjs
 */

import { createHash, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SIG_MAGIC = Buffer.from("ED", "latin1");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The minisign keynum: the first 8 bytes of the pubkey's digest. */
export function keynumForPubkey(rawPub) {
  return createHash("sha256").update(rawPub).digest().subarray(0, 8);
}

/** The raw 32-byte ed25519 public half of a seed (base64) — drift-test aid. */
export function rawPubkeyFromSeed(seedB64) {
  const seed = Buffer.from(seedB64, "base64");
  if (seed.length !== 32) throw new Error("signing seed must be a raw 32-byte ed25519 seed");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32));
}

/** Sign bytes and return the minisign signature file text (same shape as src/release-sign.ts). */
export function signMinisign(fileBytes, seedB64, trustedComment) {
  const rawPub = rawPubkeyFromSeed(seedB64);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seedB64, "base64")]), format: "der", type: "pkcs8" });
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

function main() {
  const bundlePath = process.env.NOTEES_BUNDLE_PATH || "cli.mjs";
  const outPath = process.env.NOTEES_SIGNATURE_OUT || `${bundlePath}.minisign`;
  const seedB64 = process.env.NOTEES_RELEASE_SIGNING_SEED;
  if (!seedB64) {
    console.error("sign-release: NOTEES_RELEASE_SIGNING_SEED is not set — refusing to sign without the release key");
    process.exit(1);
  }
  const bytes = readFileSync(bundlePath);
  const trustedComment = `timestamp:${Math.floor(Date.now() / 1000)}`;
  writeFileSync(outPath, signMinisign(bytes, seedB64, trustedComment));
  // Print the derived release key so a secret/expectation mismatch is
  // visible in the run log (the drift test pins this against the embedded copy).
  console.log(`sign-release: wrote ${outPath} (release key ${rawPubkeyFromSeed(seedB64).toString("base64")})`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
