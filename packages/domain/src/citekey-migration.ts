/**
 * The legacy citekey migration inventory — the classification behind the
 * derived-citekey cutover (SCHEMA.md "Citations — citekey authority"). An
 * UNPINNED citekey is computed on read; a PINNED citekey is the authored
 * override (the reserved `pinned: true` per-value metadata). Stored values
 * written before the cutover are legacy CACHE CANDIDATES, never silently
 * deleted:
 *
 *  - `pinned` — the authored override; the migration never touches it;
 *  - `unpinned-match` — the stored value equals its derivation: a valid
 *    cache candidate, ignored by the derived read;
 *  - `conflict` — the stored value DIFFERS from the derivation: the owner
 *    decides pin (keep the stored value as the override) or reset (the
 *    derived value wins; the stored row is retained until verification
 *    ends) — never a silent discard;
 *  - `unkeyed` — nothing stored, a derivation exists: the derived read
 *    supplies the key, no stored row to migrate;
 *  - `no-derivation` — nothing stored and nothing derivable (no authors/
 *    family, no title, no date): the source simply has no key.
 *
 * Pure classification over caller-read rows — the inventory records, it
 * never writes. Parity: packages/domain/fixtures/sources/citekey-migration.json.
 */

export type LegacyCitekeyClass =
  | "pinned"
  | "unpinned-match"
  | "conflict"
  | "unkeyed"
  | "no-derivation";

export interface LegacyCitekeyRow {
  nodeId: string;
  /** The stored citekey text (null/"" = no authored value). */
  stored: string | null;
  /** The reserved per-value `pinned: true` metadata on the citekey row. */
  pinned: boolean;
  /** The current derivation from live metadata ("" = no derivation). */
  derived: string;
}

/** Classify ONE stored-value row against its derivation. */
export function classifyLegacyCitekey(row: LegacyCitekeyRow): LegacyCitekeyClass {
  if (row.pinned) return "pinned";
  const stored = (row.stored ?? "").trim();
  if (stored === "") return row.derived === "" ? "no-derivation" : "unkeyed";
  return stored === row.derived ? "unpinned-match" : "conflict";
}

export interface LegacyCitekeyInventory {
  /** One row per input, sorted by node id (deterministic reports). */
  rows: Array<LegacyCitekeyRow & { class: LegacyCitekeyClass }>;
  counts: Record<LegacyCitekeyClass, number>;
}

/**
 * Build the pin-or-reset inventory: every row classified, sorted by node id
 * so two runs over the same library produce byte-identical reports.
 */
export function buildLegacyCitekeyInventory(
  rows: readonly LegacyCitekeyRow[],
): LegacyCitekeyInventory {
  const classified = rows
    .map((row) => ({ ...row, class: classifyLegacyCitekey(row) }))
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const counts: Record<LegacyCitekeyClass, number> = {
    pinned: 0,
    "unpinned-match": 0,
    conflict: 0,
    unkeyed: 0,
    "no-derivation": 0,
  };
  for (const row of classified) counts[row.class] += 1;
  return { rows: classified, counts };
}
