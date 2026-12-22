/**
 * Source display derivation — the pure half of the Sources hub's row
 * projection (SCHEMA.md "Sources — shared parity contracts"; parity
 * vectors: packages/domain/fixtures/sources/source-display.json):
 *
 *  - YEAR: `publicationYear` reads the publicationDate value's chain year —
 *    a date-node id's FIXED payload layout (00bb-YYYY… / 00aa-YYYYMM… /
 *    00dd-YYYYMMDD…), a point's nodeId, a range's start, or a plain
 *    string's first 4-digit run. Unlike the journal's display gate, this
 *    reads ANY content-addressed year — a bibliography import mints
 *    pre-1900 chain refs (Lovelace 1843), and the year column must read
 *    them.
 *  - VENUE: `sourceVenueFor` picks the FIRST container candidate
 *    (VENUE_CANDIDATES order) the class's SYSTEM_SOURCE_CLASS_BINDINGS list
 *    carries and reads the node's value for it ("" when unset or unbound).
 *  - ENTRY: `citationEntryFromRows` is the DUAL-TRACK citation read —
 *    authors text literals first; when none resolve, the linkedAuthors
 *    agent derivation (each target resolves through the caller's
 *    `agentName` — an agent's citation name is "Family, Given" from its
 *    effective givenName/familyName rows, either half optional, falling
 *    back to its display title); the year from the first publicationDate
 *    row with an extractable year; the title passes through. Neither track
 *    writes the other — the read only derives.
 *
 * The functions are client-free: rows arrive as plain
 * `{propertySchemaId, value}` records (the effective-property shape every
 * client projects), so the sibling clients replicate the derivation
 * byte-identically.
 */

import {
  SYSTEM_PROPERTY_UUIDS,
  type SystemClassName,
} from "../seeds.js";
import {
  SYSTEM_SOURCE_CLASS_BINDINGS,
  sourceBindingPropertyOf,
} from "./source-class-bindings.js";

/** The minimal effective-property row the display derivation reads. */
export interface SourceDisplayRow {
  propertySchemaId: string;
  value: unknown;
}

/** Every non-empty string an effective row carries for the schema, in row order. */
export function sourceTextLiterals(
  rows: readonly SourceDisplayRow[],
  schemaId: string,
): string[] {
  const literals: string[] = [];
  for (const row of rows) {
    if (row.propertySchemaId !== schemaId) continue;
    if (typeof row.value === "string" && row.value.trim().length > 0) literals.push(row.value);
  }
  return literals;
}

/** Every {nodeId} ref an effective row carries for the schema, in row order. */
export function sourceNodeRefs(
  rows: readonly SourceDisplayRow[],
  schemaId: string,
): string[] {
  const refs: string[] = [];
  for (const row of rows) {
    if (row.propertySchemaId !== schemaId) continue;
    const value = row.value;
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as { nodeId?: unknown }).nodeId === "string"
    ) {
      refs.push((value as { nodeId: string }).nodeId);
    }
  }
  return refs;
}

/**
 * The chain year straight off a date-node id's FIXED payload layout
 * (00bb-YYYY… / 00aa-YYYYMM… / 00dd-YYYYMMDD… — `dates.ts`, never
 * regenerated). Reads ANY content-addressed year, pre-1900 included.
 */
const CHAIN_ID_PREFIX = /^00000000-0000-0000-00(?:bb|aa|dd)-(\d{4})/;

export function chainYearOf(id: string): number | null {
  const match = CHAIN_ID_PREFIX.exec(id);
  if (match === null) return null;
  const year = Number(match[1]);
  return Number.isFinite(year) ? year : null;
}

/** The publicationDate year: the year-node ref's chain year — a point's
 *  nodeId, a range's start, a plain string's first 4-digit run, a legacy
 *  bare date-uuid's payload. */
export function publicationYear(value: unknown): number | null {
  if (typeof value === "string") {
    const fromId = chainYearOf(value);
    if (fromId !== null) return fromId;
    const match = /(\d{4})/.exec(value);
    const year = match !== null ? Number(match[1]) : NaN;
    return Number.isFinite(year) && year >= 1000 ? year : null;
  }
  if (typeof value === "object" && value !== null) {
    const point = (value as { nodeId?: unknown }).nodeId;
    if (typeof point === "string") return chainYearOf(point);
    const start = (value as { start?: { nodeId?: unknown } | null }).start;
    if (start !== null && typeof start === "object" && typeof start.nodeId === "string") {
      return chainYearOf(start.nodeId);
    }
  }
  return null;
}

/** The class's container binding, candidate-ordered: the
 *  FIRST binding of this list the class carries names its venue field. */
export const SOURCE_VENUE_CANDIDATES: readonly (keyof typeof SYSTEM_PROPERTY_UUIDS)[] = [
  "publicationTitle",
  "bookTitle",
  "proceedingsTitle",
  "websiteTitle",
  "blogTitle",
  "forumTitle",
  "programTitle",
  "seriesTitle",
];

/**
 * The venue read for ONE class key over ONE node's effective rows — the
 * FIRST container candidate the class's binding list carries, the node's
 * value for it ("" when unset; the class may bind no container field at
 * all — artwork, email, …).
 */
export function sourceVenueFor(
  classKey: SystemClassName,
  rows: readonly SourceDisplayRow[],
): string {
  const bindings = SYSTEM_SOURCE_CLASS_BINDINGS[classKey];
  const boundNames = bindings?.map(sourceBindingPropertyOf);
  const venueKey = SOURCE_VENUE_CANDIDATES.find(
    (candidate) => boundNames !== undefined && boundNames.includes(candidate),
  );
  return venueKey !== undefined
    ? (sourceTextLiterals(rows, SYSTEM_PROPERTY_UUIDS[venueKey])[0] ?? "")
    : "";
}

/**
 * An agent's citation name from its effective rows: "Family, Given" from
 * the givenName/familyName property rows, either half optional. Null when
 * neither row carries a value — the caller falls back to the agent's
 * display title (it owns the title read).
 */
export function agentCitationNameFromRows(
  rows: readonly (SourceDisplayRow & { source?: string })[],
): string | null {
  let family: string | undefined;
  let given: string | undefined;
  for (const row of rows) {
    if (row.source !== undefined && row.source !== "authored") continue;
    if (typeof row.value !== "string") continue;
    if (row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.familyName) family = row.value;
    if (row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.givenName) given = row.value;
  }
  const parts = [family, given].filter(
    (part): part is string => part !== undefined && part.trim().length > 0,
  );
  if (parts.length > 0) return parts.map((part) => part.trim()).join(", ");
  return null;
}

/** The citation entry one source node renders from (the pattern renderer's input). */
export interface SourceCitationEntry {
  authors: string[];
  year: number | null;
  title: string;
}

/**
 * The DUAL-TRACK citation entry for ONE node over its effective rows:
 * authors text literals first; when none resolve, the linkedAuthors agent
 * derivation through the caller's `agentName` (agent rows → "Family,
 * Given", title fallback — the caller owns both reads); the year from the
 * first publicationDate row with an extractable year; the title is the
 * caller's display-name derivation.
 */
export function citationEntryFromRows(
  rows: readonly SourceDisplayRow[],
  opts: {
    agentName: (agentId: string) => string | null;
    title: string;
  },
): SourceCitationEntry {
  const authorLiterals = sourceTextLiterals(rows, SYSTEM_PROPERTY_UUIDS.authors);
  const authors =
    authorLiterals.length > 0
      ? authorLiterals
      : sourceNodeRefs(rows, SYSTEM_PROPERTY_UUIDS.linkedAuthors)
          .map((ref) => opts.agentName(ref))
          .filter((name): name is string => name !== null && name.length > 0);
  let year: number | null = null;
  for (const row of rows) {
    if (row.propertySchemaId !== SYSTEM_PROPERTY_UUIDS.publicationDate) continue;
    const extracted = publicationYear(row.value);
    if (extracted !== null) {
      year = extracted;
      break;
    }
  }
  return { authors, year, title: opts.title };
}
