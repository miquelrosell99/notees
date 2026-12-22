/**
 * The source reconcile planner — ONE pure plan behind every metadata-fill
 * surface (the web detail pane's "Fetch metadata", the CLI's
 * `notees source fetch-metadata`, and the bibliography imports' fill
 * planning). Notees-wins is the contract: an authored value survives, never
 * clobbered; the plan only FILLS.
 *
 * The planner validates, per candidate, before anything is planned:
 *
 *  - held state — a schema id the node already holds an authored non-empty
 *    value for never fills (single-value empty state: an empty/whitespace
 *    authored value does NOT count as held — the fill may land);
 *  - schema existence — a candidate whose schema the registry does not know
 *    is excluded `unknown-schema` (callers without a registry read omit the
 *    gate and it never fires);
 *  - eligibility — `scopeClassIds` is the sole locality authority: a schema
 *    the node's class closure may not carry is excluded `ineligible`
 *    (callers without the eligibility read omit the gate);
 *  - binding roster — a property the node's class does not bind is excluded
 *    `not-bound` (callers whose upstream already filtered to the resolved
 *    class's bindings omit the gate);
 *  - multi-value value-distinct normalization — creator lists trim, drop
 *    empties, and dedupe first-seen before they become a fill.
 *
 * Every exclusion is recorded with its reason — a partial plan identifies
 * the skipped item, never a silent partial success reported as complete.
 * The plan is previewable as-is (dry-run surfaces render it verbatim); the
 * APPLY stays with the caller (each surface keeps its own write semantics —
 * the planner plans, it never writes).
 *
 * Parity: packages/domain/fixtures/sources/source-fill.json.
 */

import { SYSTEM_PROPERTY_UUIDS, type SystemPropertyName } from "../seeds.js";

/** The resolver-record subset the planner reads (the server's unified record). */
export interface SourceFillRecord {
  /** Pool-key → value, already filtered upstream to SOME class's bindings. */
  fields: Record<string, string>;
  doi?: string | undefined;
  isbn?: string | undefined;
  pmid?: string | undefined;
  pmcid?: string | undefined;
  url?: string | undefined;
  publisher?: string | undefined;
  year?: number | undefined;
  /** "Family, Given" strings. */
  authors: string[];
  /** "Family, Given" strings; [] when the provider names no editors. */
  editors: string[];
}

/** The caller-supplied gates (each surface passes the reads it owns). */
export interface SourceFillGates {
  /** Schema ids with an authored non-empty value on the node (Notees-wins). */
  held: ReadonlySet<string>;
  /** Registry read: the schema exists. Absent = every schema reads known. */
  known?: ((schemaId: string) => boolean) | undefined;
  /** Locality read: the schema may be carried by the node. Absent = eligible. */
  eligible?: ((schemaId: string) => boolean) | undefined;
  /** The node's class binding roster (pool property names). Absent = ungated. */
  roster?: ReadonlySet<SystemPropertyName> | undefined;
}

export type SourceFillExclusionReason =
  | "held"
  | "unknown-schema"
  | "ineligible"
  | "not-bound"
  | "duplicate";

export interface SourceFillExclusion {
  /** The pool property name (creators report as "authors" / "editors"). */
  name: string;
  reason: SourceFillExclusionReason;
  /** The value that would have filled (dedupe reports the dropped copy). */
  value?: string;
}

export interface SourceFillPlan {
  /** Scalar fills, in candidate order (record fields first, then the base extras). */
  fills: Array<{ name: SystemPropertyName; schemaId: string; value: string }>;
  /** The year date-chain fill (null when held or the record carries no year). */
  dateYear: number | null;
  /** Normalized creator fills (null when held or the record names none). */
  authors: string[] | null;
  editors: string[] | null;
  /** Every candidate the gates refused, with its reason. */
  excluded: SourceFillExclusion[];
}

/** True when the plan fills nothing at all. */
export function sourceFillPlanIsEmpty(plan: SourceFillPlan): boolean {
  return (
    plan.fills.length === 0 &&
    plan.dateYear === null &&
    plan.authors === null &&
    plan.editors === null
  );
}

/**
 * Multi-value value-distinct normalization: trim, drop empties, dedupe
 * first-seen (exact compare after trim). Returns the normalized list plus
 * the dropped duplicates (the plan reports them).
 */
export function normalizeCreatorList(literals: readonly string[]): {
  values: string[];
  duplicates: string[];
} {
  const seen = new Set<string>();
  const values: string[] = [];
  const duplicates: string[] = [];
  for (const literal of literals) {
    const trimmed = literal.trim();
    if (trimmed === "") continue;
    if (seen.has(trimmed)) {
      duplicates.push(trimmed);
      continue;
    }
    seen.add(trimmed);
    values.push(trimmed);
  }
  return { values, duplicates };
}

/** One fill candidate (the gated unit every caller lowers onto). The value
 *  is a string for scalar fills; the imports' creator fills carry the
 *  literal list — the gate only ever drops EMPTY strings. */
export interface SourceFillCandidate<V = string> {
  name: SystemPropertyName;
  value: V;
}

/**
 * The gating core — every candidate passes the gates in the pinned order
 * (held → unknown-schema → ineligible → not-bound); survivors keep their
 * input order, refusals are reported with their reason. The bibliography
 * imports lower their own candidate builders (the CSL spec fields, the
 * Zotero extras, the venue set) onto THIS function, so the gating contract
 * is one implementation across fetch-metadata and every import format.
 */
export function gateSourceFillCandidates<V>(
  candidates: readonly SourceFillCandidate<V>[],
  gates: SourceFillGates,
): {
  fills: Array<{ name: SystemPropertyName; schemaId: string; value: V }>;
  excluded: SourceFillExclusion[];
} {
  const fills: Array<{ name: SystemPropertyName; schemaId: string; value: V }> = [];
  const excluded: SourceFillExclusion[] = [];
  for (const { name, value } of candidates) {
    if (typeof value === "string" && value.length === 0) continue;
    const schemaId = SYSTEM_PROPERTY_UUIDS[name];
    const reported = typeof value === "string" ? value : undefined;
    if (gates.held.has(schemaId)) {
      excluded.push({ name, reason: "held", ...(reported !== undefined ? { value: reported } : {}) });
      continue;
    }
    if (gates.known !== undefined && !gates.known(schemaId)) {
      excluded.push({ name, reason: "unknown-schema", ...(reported !== undefined ? { value: reported } : {}) });
      continue;
    }
    if (gates.eligible !== undefined && !gates.eligible(schemaId)) {
      excluded.push({ name, reason: "ineligible", ...(reported !== undefined ? { value: reported } : {}) });
      continue;
    }
    if (gates.roster !== undefined && !gates.roster.has(name)) {
      excluded.push({ name, reason: "not-bound", ...(reported !== undefined ? { value: reported } : {}) });
      continue;
    }
    fills.push({ name, schemaId, value });
  }
  return { fills, excluded };
}

/**
 * Plan the fills for ONE record against ONE node. Pure: same record + gates
 * → same plan. The candidate order is the record's `fields` order, then the
 * base-family extras (doi, isbn, pmid, pmcid, url, publisher) — both current
 * callers share it, so the plan reads identically on every surface.
 */
export function planSourceFill(
  record: SourceFillRecord,
  gates: SourceFillGates,
): SourceFillPlan {
  const candidates: SourceFillCandidate[] = [];
  for (const [key, value] of Object.entries(record.fields)) {
    candidates.push({ name: key as SystemPropertyName, value });
  }
  // Base-family extras the record carries top-level (a PMID-resolved record
  // may still hand back the DOI — and vice versa).
  const extras: Array<[SystemPropertyName, string | undefined]> = [
    ["doi", record.doi],
    ["isbn", record.isbn],
    ["pmid", record.pmid],
    ["pmcid", record.pmcid],
    ["url", record.url],
    ["publisher", record.publisher],
  ];
  for (const [name, value] of extras) {
    if (value !== undefined) candidates.push({ name, value });
  }
  const { fills, excluded } = gateSourceFillCandidates(candidates, gates);

  // The publication date rides the year date-chain node; its only gate is
  // the held check (the import/fetch surfaces never eligibility-gate it —
  // publicationDate rides the source base every source class extends).
  const dateYear =
    record.year !== undefined && !gates.held.has(SYSTEM_PROPERTY_UUIDS.publicationDate)
      ? record.year
      : null;
  if (record.year !== undefined && dateYear === null) {
    excluded.push({ name: "publicationDate", reason: "held", value: String(record.year) });
  }

  const creators = (
    name: "authors" | "editors",
    literals: readonly string[],
  ): string[] | null => {
    const { values, duplicates } = normalizeCreatorList(literals);
    for (const duplicate of duplicates) {
      excluded.push({ name, reason: "duplicate", value: duplicate });
    }
    if (values.length === 0) return null;
    if (gates.held.has(SYSTEM_PROPERTY_UUIDS[name])) {
      excluded.push({ name, reason: "held" });
      return null;
    }
    return values;
  };

  return {
    fills,
    dateYear,
    authors: creators("authors", record.authors),
    editors: creators("editors", record.editors),
    excluded,
  };
}
