/**
 * Derived citekeys — the cutover authority model (SCHEMA.md "Citations —
 * citekey authority"). An UNPINNED citekey is COMPUTED ON READ from the
 * node's current metadata (the dual-track entry), the workspace pattern,
 * and the library's collision order; a PINNED citekey is the authored
 * override (the reserved `pinned: true` per-value metadata) and reserves
 * its key verbatim. Neither track writes the other: derivation never
 * becomes a semantic write.
 *
 * The collision order is the DERIVED-MODE tie-break: nodes are processed
 * in NODE-ID ORDER (stable, replica-independent — every client derives the
 * same assignment from the same log), pinned keys reserving theirs first.
 * This deliberately replaces the legacy sequential assignment (the stored
 * value's insertion order) — the cutover contract, recorded in the golden
 * vectors (packages/domain/fixtures/sources/citekey-derive.json).
 *
 * The cache contract: a derived value may be memoized ONLY under a key
 * covering the COMPLETE derivation inputs — `derivedCitekeyFingerprint`
 * is that key (pattern + every node's id, pin state, and entry). Wiping
 * the cache and recomputing yields identical output by construction.
 */

import {
  DEFAULT_CITEKEY_PATTERN,
  citekeyCollisionSuffix,
  renderCitekeyPattern,
  type CitekeyEntry,
} from "./citekey.js";

/** One library member's derivation input. */
export interface DerivedCitekeyNode {
  nodeId: string;
  entry: CitekeyEntry;
  /** The pinned override (the authored value, verbatim); null/undefined = unpinned. */
  pinnedKey?: string | null;
}

/**
 * Derive the whole library's citekeys: pinned nodes keep their authored
 * key (and reserve it case-insensitively); unpinned nodes render the
 * pattern from their entry (absent/uncompilable pattern → the workspace
 * default; a valid empty render stays empty) and take the first free
 * a/b/c… suffix against the pinned keys plus the already-assigned derived
 * keys, processing in node-id order. Deterministic: the same inputs yield
 * the same map in any input order.
 */
export function deriveLibraryCitekeys(
  pattern: string | undefined,
  nodes: readonly DerivedCitekeyNode[],
): Map<string, string> {
  const sorted = [...nodes].sort((a, b) =>
    a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0,
  );
  const out = new Map<string, string>();
  const taken = new Set<string>();
  // Pinned overrides reserve their keys first — an authored key always
  // wins its spelling, whatever the node-id order.
  for (const node of sorted) {
    const pinned = node.pinnedKey ?? null;
    if (pinned === null || pinned.trim() === "") continue;
    out.set(node.nodeId, pinned);
    taken.add(pinned.trim().toLowerCase());
  }
  for (const node of sorted) {
    if (out.has(node.nodeId)) continue;
    const stored =
      pattern !== undefined ? renderCitekeyPattern(pattern, node.entry) : null;
    const base = stored ?? renderCitekeyPattern(DEFAULT_CITEKEY_PATTERN, node.entry) ?? "";
    if (base === "") {
      out.set(node.nodeId, "");
      continue;
    }
    if (!taken.has(base.toLowerCase())) {
      out.set(node.nodeId, base);
      taken.add(base.toLowerCase());
      continue;
    }
    for (let index = 0; ; index++) {
      const candidate = `${base}${citekeyCollisionSuffix(index)}`;
      if (!taken.has(candidate.toLowerCase())) {
        out.set(node.nodeId, candidate);
        taken.add(candidate.toLowerCase());
        break;
      }
    }
  }
  return out;
}

/**
 * The cache key covering the COMPLETE derivation inputs: the pattern plus
 * every node's id, pin state, and entry, sorted by node id. Two input sets
 * with the same fingerprint derive the same map; ANY input change (a
 * metadata edit, a pin flip, a pattern change, a member joining or
 * leaving — the collision-set changes) changes the fingerprint.
 */
export function derivedCitekeyFingerprint(
  pattern: string | undefined,
  nodes: readonly DerivedCitekeyNode[],
): string {
  const sorted = [...nodes].sort((a, b) =>
    a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0,
  );
  return JSON.stringify([
    pattern ?? null,
    sorted.map((node) => [
      node.nodeId,
      node.pinnedKey ?? null,
      node.entry.authors,
      node.entry.year,
      node.entry.title,
    ]),
  ]);
}
