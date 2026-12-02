/**
 * The normalization funnel — the loose-JSON helpers, the name-shape
 * inverters, the year readers, and `buildRecord` (the ONE place raw
 * provider fields become the unified record: only the resolved class's OWN
 * bindings survive into `fields`, and every display string decodes its XML
 * entities — Crossref/mEDRA carry XML-escaped text; identifiers stay
 * verbatim). Every adapter normalizes through here, so the record shape is
 * one implementation.
 */

import {
  SYSTEM_SOURCE_CLASS_BINDINGS,
  sourceBindingPropertyOf,
  type SystemClassName,
} from "@notees/domain";

import type { SourceMetadataRecord } from "./types.js";

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function firstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const text = str(entry);
    if (text !== undefined) return text;
  }
  return undefined;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** "Family, Given" from separate family/given parts (Crossref). */
export function familyGiven(family: string | undefined, given: string | undefined): string | undefined {
  if (family !== undefined && given !== undefined) return `${family}, ${given}`;
  return family ?? given;
}

/** "Family, Given" best-effort from one full name (OpenLibrary/arXiv). */
export function invertFullName(name: string): string {
  const cleaned = collapseWhitespace(name);
  const at = cleaned.lastIndexOf(" ");
  if (at <= 0) return cleaned;
  return `${cleaned.slice(at + 1)}, ${cleaned.slice(0, at)}`;
}

/**
 * "Family, Given" from a PubMed esummary author name — NCBI's convention is
 * FAMILY FIRST plus trailing initials ("Derks J", "van der Meer JJW"), the
 * opposite shape of invertFullName's "Given Family" input. The family is
 * everything before the LAST space when the final token reads as initials
 * (1–5 letters, dots/hyphens tolerated); anything else falls back to the
 * name unchanged.
 */
export function pubmedAuthorName(name: string): string {
  const cleaned = collapseWhitespace(name);
  const match = /^(.*?)\s+([A-Za-z][A-Za-z.-]{0,5})$/.exec(cleaned);
  if (match === null || match[1] === "") return cleaned;
  return `${match[1]}, ${match[2]}`;
}

export function yearFromDateParts(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const parts = (value as { "date-parts"?: unknown })["date-parts"];
  const first = Array.isArray(parts) ? parts[0] : undefined;
  const year = Array.isArray(first) ? first[0] : undefined;
  return typeof year === "number" && Number.isFinite(year) ? year : undefined;
}

export function yearFromDateString(value: unknown): number | undefined {
  const text = str(value);
  if (text === undefined) return undefined;
  const match = /(\d{4})/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** CSL venue/title fields are bare strings at doi.org but arrays from some RAs. */
export function stringOrFirst(value: unknown): string | undefined {
  return str(value) ?? firstString(value);
}

/** Build the unified record: only the class's OWN bindings survive into fields. */
export function buildRecord(input: {
  classKey: SystemClassName;
  title: string;
  authors: string[];
  editors: string[];
  candidates: Record<string, string | undefined>;
  doi?: string | undefined;
  isbn?: string | undefined;
  pmid?: string | undefined;
  pmcid?: string | undefined;
  url?: string | undefined;
  year?: number | undefined;
  publisher?: string | undefined;
}): SourceMetadataRecord {
  // Crossref/mEDRA carry XML-escaped text (`&amp;` in journal names) — decode
  // at the single funnel so every consumer (the web dialog, the CLI, the PDF
  // flow) reads clean strings; the arXiv arm already decodes at parse.
  // Identifiers stay verbatim (a DOI can't carry markup; never rewrite one).
  const fields: Record<string, string> = {};
  for (const ref of SYSTEM_SOURCE_CLASS_BINDINGS[input.classKey] ?? []) {
    const key = sourceBindingPropertyOf(ref);
    const value = input.candidates[key];
    if (value !== undefined && value.length > 0) fields[key] = decodeXmlEntities(value);
  }
  const record: SourceMetadataRecord = {
    classKey: input.classKey,
    title: decodeXmlEntities(input.title),
    authors: input.authors.map((name) => decodeXmlEntities(name)),
    editors: input.editors.map((name) => decodeXmlEntities(name)),
    fields,
  };
  if (input.doi !== undefined) record.doi = input.doi;
  if (input.isbn !== undefined) record.isbn = input.isbn;
  if (input.pmid !== undefined) record.pmid = input.pmid;
  if (input.pmcid !== undefined) record.pmcid = input.pmcid;
  if (input.url !== undefined) record.url = decodeXmlEntities(input.url);
  if (input.year !== undefined) record.year = input.year;
  if (input.publisher !== undefined) record.publisher = decodeXmlEntities(input.publisher);
  return record;
}
