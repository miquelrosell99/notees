/**
 * The DOI provider — a TWO-HOP chain behind one adapter: Crossref FIRST
 * (the rich, primary index), and on its 404 — the DOI is registered with a
 * DIFFERENT registration agency — doi.org CONTENT NEGOTIATION (one GET, the
 * Accept header asking for CSL JSON), which proxies to the DOI's own agency
 * (mEDRA's data.medra.org, and any RA serving the negotiation). Crossref
 * provider ERRORS stay loud 502s; only its 404 delegates. Egress: only the
 * queried DOI ever leaves the server (the header contract in
 * resolve-source.ts).
 */

import { ZOTERO_ITEM_TYPE_TO_CLASS, type ZoteroItemType } from "@notees/domain";

import { AppError } from "../../errors.js";
import { fetchProvider, providerError } from "../http.js";
import {
  buildRecord,
  collapseWhitespace,
  familyGiven,
  firstString,
  str,
  stringOrFirst,
  yearFromDateParts,
} from "../normalize.js";
import type { ResolverProvider, SourceMetadataRecord } from "../types.js";

const CROSSREF_WORKS = "https://api.crossref.org/works";
/**
 * The DOI fallback endpoint: doi.org CONTENT NEGOTIATION (one GET, the
 * Accept header asking for CSL JSON) — the RA-agnostic lookup for DOIs
 * Crossref has never heard of (mEDRA-registered journals, other agencies).
 * A DOI resolving here redirects to the registering agency's metadata
 * service (e.g. data.medra.org) and answers CSL JSON; unknown DOIs 404.
 */
const DOI_CONTENT_NEGOTIATION = "https://doi.org";
const CSL_JSON_ACCEPT = "application/vnd.citationstyles.csl+json";

/**
 * Crossref type → Zotero citable type; the class then comes from
 * ZOTERO_ITEM_TYPE_TO_CLASS (the one manifest — this table is a pure
 * type-name bridge). posted-content resolves by subtype: only a real
 * preprint lands on the preprint class, anything else falls back to
 * document. reference-book/entry map encyclopedia/dictionary respectively.
 */
const CROSSREF_TYPE_TO_ZOTERO: Record<string, ZoteroItemType> = {
  "journal-article": "journalArticle",
  "book-chapter": "bookSection",
  book: "book",
  "proceedings-article": "conferencePaper",
  report: "report",
  standard: "standard",
  dataset: "dataset",
  dissertation: "thesis",
  "magazine-article": "magazineArticle",
  "newspaper-article": "newspaperArticle",
  "reference-book": "encyclopediaArticle",
  "reference-entry": "dictionaryEntry",
};

interface CrossrefContributor {
  family?: unknown;
  given?: unknown;
}

function crossrefContributors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value as CrossrefContributor[]) {
    const name = familyGiven(str(entry.family), str(entry.given));
    if (name !== undefined) names.push(name);
  }
  return names;
}

async function resolveViaCrossref(
  normalized: string,
  timeoutMs: number,
): Promise<SourceMetadataRecord | null> {
  const res = await fetchProvider(
    `${CROSSREF_WORKS}/${encodeURIComponent(normalized)}`,
    timeoutMs,
  );
  if (res.status === 404) return resolveDoiViaContentNegotiation(normalized, timeoutMs);
  if (!res.ok) throw providerError("Crossref", res.status);
  let body: { message?: Record<string, unknown> };
  try {
    body = (await res.json()) as { message?: Record<string, unknown> };
  } catch {
    throw new AppError(502, "resolver_unavailable", "Crossref returned an unparsable payload");
  }
  const work = body.message ?? {};
  const typeName = str(work.type);
  const zoteroType: ZoteroItemType =
    typeName === "posted-content" && str(work.subtype) === "preprint"
      ? "preprint"
      : (typeName !== undefined ? CROSSREF_TYPE_TO_ZOTERO[typeName] : undefined) ?? "document";
  const title = firstString(work.title);
  if (title === undefined) {
    throw new AppError(502, "resolver_unavailable", "Crossref work carried no title");
  }
  return buildRecord({
    classKey: ZOTERO_ITEM_TYPE_TO_CLASS[zoteroType],
    title: collapseWhitespace(title),
    authors: crossrefContributors(work.author),
    editors: crossrefContributors(work.editor),
    candidates: {
      publicationTitle: firstString(work["container-title"]),
      volume: str(work.volume),
      issue: str(work.issue),
      pages: str(work.page),
      issn: firstString(work.ISSN),
      place: str(work["publisher-location"]),
    },
    doi: str(work.DOI) ?? normalized,
    url: str(work.URL),
    year: yearFromDateParts(work.issued),
    publisher: str(work.publisher),
  });
}

/**
 * CSL type → Zotero citable type (CSL names, not Crossref's: article-journal
 * not journal-article). manuscript is the CSL preprint shape. Anything
 * unmapped falls to document, the same default the Crossref arm uses.
 */
const CSL_TYPE_TO_ZOTERO: Record<string, ZoteroItemType> = {
  "article-journal": "journalArticle",
  chapter: "bookSection",
  book: "book",
  "paper-conference": "conferencePaper",
  report: "report",
  thesis: "thesis",
  "article-magazine": "magazineArticle",
  "article-newspaper": "newspaperArticle",
  "entry-encyclopedia": "encyclopediaArticle",
  "entry-dictionary": "dictionaryEntry",
  manuscript: "preprint",
};

interface CslRecord {
  type?: unknown;
  title?: unknown;
  author?: unknown;
  editor?: unknown;
  "container-title"?: unknown;
  volume?: unknown;
  issue?: unknown;
  page?: unknown;
  ISSN?: unknown;
  DOI?: unknown;
  URL?: unknown;
  issued?: unknown;
  publisher?: unknown;
  "publisher-place"?: unknown;
}

/**
 * The Crossref-404 fallback: ONE doi.org GET asking for CSL JSON. doi.org
 * redirects to the registering agency's own metadata endpoint (the Accept
 * header rides the redirect) — the server talks only to doi.org and the
 * agency's data host, about the DOI alone. A 404 here means the DOI exists
 * nowhere any agency serves → null (404 not_found downstream); any other
 * failure answers 502, never a half-record. The CSL JSON field names match
 * Crossref's closely enough to share the year/contributor helpers.
 */
async function resolveDoiViaContentNegotiation(
  normalized: string,
  timeoutMs: number,
): Promise<SourceMetadataRecord | null> {
  const res = await fetchProvider(
    `${DOI_CONTENT_NEGOTIATION}/${encodeURIComponent(normalized)}`,
    timeoutMs,
    { Accept: CSL_JSON_ACCEPT },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw providerError("doi.org", res.status);
  let work: CslRecord;
  try {
    work = (await res.json()) as CslRecord;
  } catch {
    throw new AppError(502, "resolver_unavailable", "doi.org returned an unparsable payload");
  }
  const typeName = str(work.type);
  const zoteroType: ZoteroItemType =
    (typeName !== undefined ? CSL_TYPE_TO_ZOTERO[typeName] : undefined) ?? "document";
  const title = stringOrFirst(work.title);
  if (title === undefined) {
    throw new AppError(502, "resolver_unavailable", "doi.org record carried no title");
  }
  // CSL joins multiple ISSNs into ONE comma-joined string — the unified
  // record carries ONE issn value (the Crossref first-element precedent).
  const issn = stringOrFirst(work.ISSN);
  return buildRecord({
    classKey: ZOTERO_ITEM_TYPE_TO_CLASS[zoteroType],
    title: collapseWhitespace(title),
    authors: crossrefContributors(work.author),
    editors: crossrefContributors(work.editor),
    candidates: {
      publicationTitle: stringOrFirst(work["container-title"]),
      volume: str(work.volume),
      issue: str(work.issue),
      pages: str(work.page),
      issn: issn === undefined ? undefined : issn.split(",")[0]!.trim(),
      place: str(work["publisher-place"]),
    },
    doi: str(work.DOI) ?? normalized,
    url: str(work.URL),
    year: yearFromDateParts(work.issued),
    publisher: str(work.publisher),
  });
}

/** The DOI adapter: the Crossref → doi.org content-negotiation chain. */
export const doiProvider: ResolverProvider = {
  kind: "doi",
  name: "Crossref",
  resolve: (normalizedId, ctx) => resolveViaCrossref(normalizedId, ctx.timeoutMs),
};
