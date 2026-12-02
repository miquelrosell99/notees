/**
 * The UID-less vCard fingerprint (contacts-management slice 3) — the
 * documented stable identity for cards that carry no UID.
 *
 * `externalKey = UID` when the card has one; otherwise
 * `externalKey = "fp:" + fingerprint(contact)`, where the fingerprint hashes
 * the card's NORMALIZED identity fields:
 *
 *   - FN (trimmed, case-folded, whitespace-collapsed),
 *   - the N family + given components (same normalization),
 *   - the primary ORG name (same normalization),
 *   - every email (trimmed, case-folded), sorted,
 *   - every phone (digits only), sorted.
 *
 * Normalization is NFKD + combining-mark stripping (é ≡ e), so trivial
 * re-encodings never fork an identity. The hash is 64-bit FNV-1a rendered
 * as 16 lowercase hex chars — a fingerprint, not a security primitive.
 *
 * The conflict contract: when a UID-less card's fields change enough to
 * change the fingerprint, the new fingerprint is a NEW externalKey — the
 * import creates a new candidate node and reports a possible duplicate
 * against the earlier one; it never silently merges.
 */

import type { VCardContact } from "./contact.js";

/** The documented field normalization (NFKD, mark-stripped, case-folded,
 *  whitespace-collapsed). */
export function normalizeFingerprintField(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** 64-bit FNV-1a over the UTF-16 code units, 16 hex chars. */
function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i) & 0xff);
    hash = (hash * prime) & mask;
    hash ^= BigInt(input.charCodeAt(i) >> 8);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** The contact's stable fingerprint (the documented field set above). */
export function contactFingerprint(contact: VCardContact): string {
  const emails = contact.emails
    .map((channel) => normalizeFingerprintField(channel.value))
    .sort();
  const phones = contact.phones
    .map((channel) => channel.value.replace(/\D/g, ""))
    .filter((digits) => digits !== "")
    .sort();
  const material = [
    normalizeFingerprintField(contact.title),
    normalizeFingerprintField(contact.familyName ?? ""),
    normalizeFingerprintField(contact.givenName ?? ""),
    normalizeFingerprintField(contact.org ?? ""),
    emails.join("\u001f"),
    phones.join("\u001f"),
  ].join("\u001e");
  return fnv1a64(material);
}

/** The external_ref ref for a contact card (`vcard:contact:<externalKey>` —
 *  the caller-namespaced `<provider>:<kind>:<externalId>` shape,
 *  SCHEMA.md "External-id mappings"). */
export const VCARD_REF_PREFIX = "vcard:contact:";

export function vcardRefFor(contact: VCardContact): string {
  const key = contact.uid !== null && contact.uid !== "" ? contact.uid : `fp:${contactFingerprint(contact)}`;
  return `${VCARD_REF_PREFIX}${key}`;
}
