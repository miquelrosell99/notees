/**
 * The prefs wire shape: ONE opaque blob riding GET/PUT /me/prefs.
 *
 * - WRAPPED: `b64u(iv ‖ tag ‖ ct)` of the prefs JSON, sealed with the
 *   account master key (`encryptBytes` — the master key carries
 *   encrypt/decrypt usages). Opaque to the server; unwrapped after unlock.
 * - UNWRAPPED: the prefs JSON verbatim — the keyless self-host form, exactly
 *   what a session without a master key (or a legacy migration row) stores.
 *
 * The wrap/unwrap is transparent: with no master key in memory the blob
 * passes through unwrapped (keyless sessions keep working); with a key, a
 * decrypt failure falls back to reading the unwrapped form (a row written
 * keyless). MAIN-THREAD ONLY — the custody module lives there (the worker
 * never sees the master key).
 */

import { b64uDecode, b64uEncode, decryptBytes, encryptBytes } from "@notees/protocol";

import { currentMasterKey } from "./crypto-custody.js";
import {
  normalizeDefaultWorkspaceId,
  type UserPrefs,
} from "./workspace-client/prefs.js";

export interface PrefsWire {
  v: 1;
  favorites: string[];
  recents: string[];
  cardsAlgorithm: "sm2" | "fsrs";
  defaultWorkspaceId: string;
  adsApiToken: string;
}

/** The prefs object → the unwrapped wire JSON. */
export function serializePrefs(prefs: UserPrefs): string {
  const wire: PrefsWire = {
    v: 1,
    favorites: prefs.favorites,
    recents: prefs.recents,
    cardsAlgorithm: prefs.cardsAlgorithm,
    defaultWorkspaceId: prefs.defaultWorkspaceId,
    adsApiToken: prefs.adsApiToken,
  };
  return JSON.stringify(wire);
}

/**
 * Parse the unwrapped wire JSON back into a prefs object (per-field defaults
 * on drift). THROWS when the input is not a prefs JSON document at all — a
 * sealed blob that could not be opened (no master key in memory, or sealed
 * under a different account) must surface as UNREADABLE, never as "the server
 * holds empty lists": the silent-empty reading is what let a bare prefs read
 * clobber the device-side favorites/recents with [].
 */
export function parsePrefsWire(serialized: string): UserPrefs {
  const wire = JSON.parse(serialized) as Partial<PrefsWire>;
  if (wire === null || typeof wire !== "object" || Array.isArray(wire)) {
    throw new Error("prefs blob is not a JSON object");
  }
  return {
    favorites: Array.isArray(wire.favorites) ? wire.favorites.filter((id) => typeof id === "string") : [],
    recents: Array.isArray(wire.recents) ? wire.recents.filter((id) => typeof id === "string") : [],
    cardsAlgorithm: wire.cardsAlgorithm === "sm2" ? "sm2" : "fsrs",
    defaultWorkspaceId: normalizeDefaultWorkspaceId(wire.defaultWorkspaceId),
    adsApiToken: typeof wire.adsApiToken === "string" ? wire.adsApiToken : "",
  };
}

/** Store form of the wire JSON: sealed when a master key is in memory, verbatim otherwise. */
export async function sealPrefsBlob(serialized: string): Promise<string> {
  const master = currentMasterKey();
  if (master === null) return serialized;
  const sealed = await encryptBytes(master.key, new TextEncoder().encode(serialized));
  return b64uEncode(sealed);
}

/** Read form: opens a wrapped blob with the master key; unwrapped/legacy passes through. */
export async function openPrefsBlob(blob: string): Promise<string> {
  const master = currentMasterKey();
  if (master === null) return blob;
  try {
    const plain = await decryptBytes(master.key, b64uDecode(blob));
    return new TextDecoder().decode(plain);
  } catch {
    return blob; // unwrapped (keyless-written or legacy) — parse as JSON
  }
}
