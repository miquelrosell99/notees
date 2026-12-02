/**
 * The citekey value's text in EITHER storage shape — the scalar string the
 * create form / regenerate / auto-write paths author, or the node-backed
 * carrier a manual panel edit mints (its content flattened; a dead ref reads
 * ""). The collision scans (`existingCitekeys`), the duplicate warning
 * (`findSourceByIdentifier`), the regeneration's own-key exclusion, and the
 * auto-track engine's drift compare ALL read through this one contract, so a
 * manually typed (carrier-shaped) citekey participates everywhere a
 * generated (scalar) one does. A dead carrier ref contributes "" — the row
 * reads empty, never as raw uuid text.
 */

import { plainTextExcerpt, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import type { AnyClient } from "../collection/types.js";
import { carrierStateOf } from "../metadata/carrierState.js";

/** The reserved per-value metadata key marking a citekey pinned. */
export const CITEKEY_PINNED_METADATA_KEY = "pinned";

/** The pin-write metadata: pin flips ride a value rewrite (LWW at the row). */
export function citekeyPinMetadata(pinned: boolean): Record<string, unknown> {
  return { [CITEKEY_PINNED_METADATA_KEY]: pinned };
}

/**
 * The pinned read: true when ANY effective citekey row's authored metadata
 * pins it. Only `true` pins — an explicit `false` (the unpin write) or
 * absent metadata reads unpinned.
 */
export function citekeyIsPinned(
  rows: ReadonlyArray<{ propertySchemaId: string; metadata: Record<string, unknown> | null }>,
): boolean {
  return rows.some(
    (row) =>
      row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.citekey &&
      row.metadata?.[CITEKEY_PINNED_METADATA_KEY] === true,
  );
}

/** The citekey's current text ("" when absent, dead, or whitespace-only). */
export function citekeyTextOf(client: AnyClient, value: unknown): string {
  const state = carrierStateOf(client, value);
  if (state.kind === "carrier") {
    const node = client.getNode(state.id);
    return node === undefined ? "" : plainTextExcerpt(node.contentAst).trim();
  }
  if (state.kind === "dead") return "";
  return typeof value === "string" ? value.trim() : "";
}
