/**
 * The derived-citekey engine — the web read half of the citekey-authority
 * cutover (SCHEMA.md "Citations — citekey authority"). Under
 * `citekeyAuthority: "derived"` (the migration script owns the flip) an
 * UNPINNED citekey is computed on read from the node's current metadata —
 * NEVER a semantic write: the rewrite watcher and the open-backfill guard
 * retire (citekeyTrack's gate), and a metadata edit changes the key on the
 * next read. A PINNED citekey keeps its authored value (the reserved
 * `pinned: true` per-value metadata) and reserves its spelling against the
 * library's derivations.
 *
 * The derivation itself is the domain's `deriveLibraryCitekeys` (the
 * shared, replica-independent contract — node-id-order collision
 * assignment; parity vectors: citekey-derive.json). This module adapts the
 * client reads to the domain inputs and memoizes the library map under the
 * domain's `derivedCitekeyFingerprint` — the key covers the COMPLETE
 * derivation inputs (pattern, every member's id, pin state, and entry), so
 * any metadata edit, pin flip, pattern change, or membership change
 * invalidates, and wiping the cache recomputes byte-identical output
 * (`resetDerivedCitekeyCache` is the test seam proving it).
 *
 * Read surfaces: the Sources hub rows (sourcesQuery), the create-time
 * collision scan (quick-create's citation draft), the regenerate
 * affordance, and the "@{{citekey}}" display template (the override slot
 * registered into displayTemplateTitle — the template's citekey
 * placeholder reads the derived value for unpinned nodes instead of a
 * stale stored row). Under the legacy authority every function answers
 * null and the stored values keep their authority.
 */

import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  agentCitationNameFromRows,
  citationEntryFromRows,
  deriveDisplayName,
  deriveLibraryCitekeys,
  derivedCitekeyFingerprint,
  type DerivedCitekeyNode,
} from "@notees/domain";

import type { ClientNode } from "../../core/workspace-client/index.js";
import { titleOf } from "../../ui/dateDisplay.js";
import { registerCitekeyTitleOverride } from "../../ui/displayTemplateTitle.js";
import { readSourceSettings } from "./sourceSettings.js";
import { citekeyIsPinned, citekeyTextOf } from "./citekeyValue.js";

/** The structural client surface the engine reads. The reads are OPTIONAL
 *  so minimal hosts (the quick-create narrowed clients) type-check — the
 *  engine answers null for them (the honest legacy fallback), exactly the
 *  "absent on minimal hosts" contract the quick-create seams document. */
/** The minimal effective row the engine reads (the full EffectiveProperty
 *  and the quick-create narrowed row both satisfy it). */
export interface DerivedCitekeyRow {
  propertySchemaId: string;
  value: unknown;
  metadata?: Record<string, unknown> | null;
}

export interface DerivedCitekeyClient {
  getNode?(id: string): ClientNode | undefined;
  getDisplayName?(id: string): string | null;
  getEffectiveProperties?(id: string): DerivedCitekeyRow[];
  getClassMembers?(classId: string): ClientNode[];
  listFeatureRows?(): Array<{
    feature: string;
    enabled: boolean;
    settings?: Record<string, unknown> | undefined;
  }>;
}

/** True when the client carries every read the engine needs (both full
 *  client classes do; minimal hosts fall back to the legacy reads). */
function engineReadsPresent(
  client: DerivedCitekeyClient,
): client is DerivedCitekeyClient & {
  getNode: NonNullable<DerivedCitekeyClient["getNode"]>;
  getDisplayName: NonNullable<DerivedCitekeyClient["getDisplayName"]>;
  getEffectiveProperties: NonNullable<DerivedCitekeyClient["getEffectiveProperties"]>;
  getClassMembers: NonNullable<DerivedCitekeyClient["getClassMembers"]>;
} {
  return (
    typeof client.getNode === "function" &&
    typeof client.getDisplayName === "function" &&
    typeof client.getEffectiveProperties === "function" &&
    typeof client.getClassMembers === "function"
  );
}

/** An agent's citation name for the dual-track read: the domain's
 *  "Family, Given" derivation over the agent's rows, the client's display
 *  title as the fallback (the sourcesQuery read contract). */
export function sourceAgentCitationName(
  client: DerivedCitekeyClient,
  agentId: string,
): string | null {
  if (!engineReadsPresent(client)) return null;
  return (
    agentCitationNameFromRows(client.getEffectiveProperties(agentId)) ??
    titleOf(client as unknown as Parameters<typeof titleOf>[0], agentId)
  );
}

/** One library member's derivation input, read off the client. */
function derivationNodeOf(
  client: DerivedCitekeyClient & {
    getEffectiveProperties: NonNullable<DerivedCitekeyClient["getEffectiveProperties"]>;
  },
  member: ClientNode,
): DerivedCitekeyNode {
  const rows = client.getEffectiveProperties(member.id);
  const entry = citationEntryFromRows(rows, {
    agentName: (agentId) => sourceAgentCitationName(client, agentId),
    title: deriveDisplayName(member),
  });
  const citekeyRows = rows
    .filter((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.citekey)
    .map((row) => ({ propertySchemaId: row.propertySchemaId, value: row.value, metadata: row.metadata ?? null }));
  const storedRow = citekeyRows.find((row) => citekeyTextOf(client as unknown as Parameters<typeof citekeyTextOf>[0], row.value) !== "");
  const pinnedKey =
    citekeyIsPinned(citekeyRows) && storedRow !== undefined
      ? citekeyTextOf(client as unknown as Parameters<typeof citekeyTextOf>[0], storedRow.value)
      : null;
  return { nodeId: member.id, entry, pinnedKey };
}

// The single-slot memo: the fingerprint covers every derivation input, so a
// hit is always valid and a miss always recomputes (wiping = recomputing).
let memo: { fingerprint: string; map: Map<string, string> } | null = null;

/** The test seam: drop the memo (the next read recomputes — identical output). */
export function resetDerivedCitekeyCache(): void {
  memo = null;
}

/**
 * The library's derived citekeys, or null under the legacy authority (the
 * caller falls back to the stored-value reads). Pinned nodes carry their
 * authored value in the map; unpinned nodes carry the derivation ("" when
 * nothing renders).
 */
export function derivedCitekeysFor(client: DerivedCitekeyClient): Map<string, string> | null {
  const settings = readSourceSettings(client);
  if (settings.citekeyAuthority !== "derived") return null;
  if (!engineReadsPresent(client)) return null;
  const nodes: DerivedCitekeyNode[] = [];
  for (const member of client.getClassMembers(SYSTEM_CLASS_UUIDS.source)) {
    if (member.isClass) continue;
    nodes.push(derivationNodeOf(client, member));
  }
  const fingerprint = derivedCitekeyFingerprint(settings.citekeyPattern, nodes);
  if (memo !== null && memo.fingerprint === fingerprint) return memo.map;
  const map = deriveLibraryCitekeys(settings.citekeyPattern, nodes);
  memo = { fingerprint, map };
  return map;
}

/**
 * The derived value for ONE node, or null when the read should fall back
 * to the stored value (legacy authority, or the node is not a library
 * member). A derived "" is a real answer (no key renders) — callers must
 * distinguish it from null.
 */
export function derivedCitekeyFor(client: DerivedCitekeyClient, nodeId: string): string | null {
  const map = derivedCitekeysFor(client);
  if (map === null) return null;
  return map.get(nodeId) ?? null;
}

/**
 * The display-template override: for an UNPINNED library member under the
 * derived authority the "@{{citekey}}" template reads the derivation, never
 * a stale stored row; every other case (legacy authority, non-source node,
 * pinned override) answers null and the template's stored-row resolution
 * stands. Registered into displayTemplateTitle at module load (App imports
 * this module for the watcher gate's sibling engine).
 */
export function citekeyTitleOverrideFor(client: DerivedCitekeyClient, nodeId: string): string | null {
  const map = derivedCitekeysFor(client);
  if (map === null) return null;
  if (!engineReadsPresent(client)) return null;
  const derived = map.get(nodeId);
  if (derived === undefined) return null;
  // A pinned node's map value IS its authored key — the stored-row read
  // would render the same text; answering null keeps the template on the
  // ordinary path (and its carrier-flattening) for pins.
  const rows = client.getEffectiveProperties(nodeId);
  if (
    citekeyIsPinned(
      rows
        .filter((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.citekey)
        .map((row) => ({ propertySchemaId: row.propertySchemaId, metadata: row.metadata ?? null })),
    )
  ) {
    return null;
  }
  return derived;
}

/** Register the display-template override (idempotent; App calls it once). */
export function ensureDerivedCitekeyTitleOverride(): void {
  registerCitekeyTitleOverride((client, nodeId) =>
    citekeyTitleOverrideFor(client as unknown as DerivedCitekeyClient, nodeId),
  );
}
