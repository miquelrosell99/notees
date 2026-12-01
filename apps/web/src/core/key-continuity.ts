/**
 * Key-continuity pinning (TOFU) — the active-attacker defense.
 *
 * The E2EE threat model covers a passive server completely: content is
 * ciphertext, keys are user custody. An ACTIVE server could try serving a
 * DIFFERENT wrapped master key — one it can unwrap — to a later sign-in.
 * The password verifier doesn't catch that (the attacker picks a wrap under
 * a key it derived from your password). What catches it is continuity: the
 * master key's public fingerprint (masterKeyFp — a non-secret HMAC tag) is
 * pinned on first sight per (server, account), and every later derive must
 * reproduce it. A swapped key cannot reproduce the pinned fp, so the
 * mismatch lands here, loudly, before any workspace opens.
 *
 * Legitimate causes of a mismatch, stated in the copy: the account was
 * re-created on the server, or a backup was restored — both replace the
 * master key. The escape hatch is deliberate: Settings → Security →
 * "Account key" → reset the pin (and only then does the new fp pin).
 *
 * TOFU, honestly: the first sight of an account on a device is pinned
 * unasked — an attacker who presents the VERY FIRST key a device ever sees
 * wins. The pin protects continuity, not first contact; out-of-band
 * comparison of the fingerprint (it is safe to read aloud or photograph)
 * closes even that, if you care.
 */

import { currentMasterKey } from "./crypto-custody.js";
import { readStored, writeStored, clearStored } from "../ui/app/storage.js";

export const KEY_MISMATCH_COPY =
  "This server's account key differs from the one this device has seen before. " +
  "That can mean an attack — or that the account was re-created or restored from a backup on the server. " +
  "If you expect this, reset the key pin in Settings → Security, then sign in again.";

/** The fail-loud refusal: thrown at the derive site, surfaces on the form/modal error line. */
export class KeyFingerprintMismatchError extends Error {
  constructor() {
    super(KEY_MISMATCH_COPY);
    this.name = "KeyFingerprintMismatchError";
  }
}

/** The pin's storage key — scoped to the exact server + account pair. */
function pinStorageKey(serverUrl: string, email: string): string {
  return `notees.keyFp.${serverUrl.trim().toLowerCase()}::${email.trim().toLowerCase()}`;
}

export type ContinuityOutcome = "first-seen" | "match" | "mismatch";

/**
 * Check a freshly derived fingerprint against the pin. First sight RECORDS
 * the pin and reports it; a match is silent; a mismatch reports without
 * recording (the pin stands until deliberately reset). With no fp to check
 * (a pre-fp custody record restored), reports "match" and lets the next
 * derive pin.
 */
export function checkKeyContinuity(serverUrl: string, email: string, fp: string | null): ContinuityOutcome {
  const key = pinStorageKey(serverUrl, email);
  const pinned = readStored(key);
  if (fp === null) return "match";
  if (pinned === "") {
    writeStored(key, fp);
    return "first-seen";
  }
  return pinned === fp ? "match" : "mismatch";
}

/** The pinned fingerprint for a server + account, or null when unseen. */
export function pinnedKeyFp(serverUrl: string, email: string): string | null {
  const pinned = readStored(pinStorageKey(serverUrl, email));
  return pinned === "" ? null : pinned;
}

/** Deliberate escape hatch (Settings → Security): drops the pin, next derive re-pins. */
export function resetKeyPin(serverUrl: string, email: string): void {
  clearStored(pinStorageKey(serverUrl, email));
}

/**
 * The one-line call every master-key derive site makes right after
 * `deriveMasterKey`: checks the current handle's fingerprint against the
 * pin and THROWS `KeyFingerprintMismatchError` on a mismatch (the caller's
 * existing error surface shows the copy). No master key in memory (a
 * keyless API-key session never derives) is a silent no-op.
 */
export function assertKeyContinuity(serverUrl: string, email: string): void {
  const master = currentMasterKey();
  if (master === null) return;
  if (checkKeyContinuity(serverUrl, email, master.fp) === "mismatch") {
    throw new KeyFingerprintMismatchError();
  }
}
