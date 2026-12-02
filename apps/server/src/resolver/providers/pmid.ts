/**
 * The PMID provider — ONE NCBI esummary GET, JSON (no XML parse). Authors
 * arrive in NCBI's FAMILY-FIRST convention ("Derks J") and map to the
 * creator family format ("Derks, J" — pubmedAuthorName); the journal rides
 * fulljournalname (falling back to the MEDLINE abbreviation); volume/issue/
 * pages arrive as plain strings — supplements like "42 Suppl 16:S158-S171"
 * are an ordinary volume+issue+pages triple; the DOI is picked out of
 * articleids. NCBI's unauthenticated rate budget (3 req/s) is a non-issue
 * for a single-user resolver and the 24 h cache absorbs repeats — no
 * API-key config. An unknown PMID answers a 200 with no entry for the id
 * (or an error field) → null (404 not_found downstream).
 */

import { ZOTERO_ITEM_TYPE_TO_CLASS } from "@notees/domain";

import { AppError } from "../../errors.js";
import { fetchProvider, providerError } from "../http.js";
import {
  buildRecord,
  collapseWhitespace,
  pubmedAuthorName,
  str,
  yearFromDateString,
} from "../normalize.js";
import type { ResolverProvider, SourceMetadataRecord } from "../types.js";

const NCBI_ESUMMARY = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi";

interface PubmedSummaryEntry {
  uid?: unknown;
  title?: unknown;
  authors?: unknown;
  source?: unknown;
  fulljournalname?: unknown;
  pubdate?: unknown;
  volume?: unknown;
  issue?: unknown;
  pages?: unknown;
  articleids?: unknown;
}

async function resolvePmid(
  normalized: string,
  timeoutMs: number,
): Promise<SourceMetadataRecord | null> {
  const res = await fetchProvider(
    `${NCBI_ESUMMARY}?db=pubmed&id=${encodeURIComponent(normalized)}&retmode=json`,
    timeoutMs,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw providerError("PubMed", res.status);
  let body: { result?: Record<string, unknown> };
  try {
    body = (await res.json()) as { result?: Record<string, unknown> };
  } catch {
    throw new AppError(502, "resolver_unavailable", "PubMed returned an unparsable payload");
  }
  const entry = body.result?.[normalized] as PubmedSummaryEntry | undefined;
  if (entry === undefined || typeof entry !== "object") return null;
  const title = str(entry.title);
  if (title === undefined) {
    throw new AppError(502, "resolver_unavailable", "PubMed summary carried no title");
  }
  const authors = Array.isArray(entry.authors)
    ? (entry.authors as Array<{ name?: unknown }>)
        .map((author) => str(author.name))
        .filter((name): name is string => name !== undefined)
        .map(pubmedAuthorName)
    : [];
  const ids = Array.isArray(entry.articleids)
    ? (entry.articleids as Array<{ idtype?: unknown; value?: unknown }>)
    : [];
  const articleId = (idtype: string): string | undefined => {
    for (const id of ids) {
      if (id.idtype === idtype) {
        const value = str(id.value);
        if (value !== undefined) return value;
      }
    }
    return undefined;
  };
  const doi = articleId("doi");
  // NCBI includes the "PMC" prefix (e.g. "PMC4321079") — passed through verbatim.
  const pmcid = articleId("pmc");
  return buildRecord({
    classKey: ZOTERO_ITEM_TYPE_TO_CLASS.journalArticle,
    title: collapseWhitespace(title),
    authors,
    editors: [],
    candidates: {
      publicationTitle: str(entry.fulljournalname) ?? str(entry.source),
      volume: str(entry.volume),
      issue: str(entry.issue),
      pages: str(entry.pages),
    },
    doi,
    pmid: normalized,
    pmcid,
    url: `https://pubmed.ncbi.nlm.nih.gov/${normalized}/`,
    year: yearFromDateString(entry.pubdate),
  });
}

/** The PMID adapter (NCBI esummary). */
export const pmidProvider: ResolverProvider = {
  kind: "pmid",
  name: "PubMed",
  resolve: (normalizedId, ctx) => resolvePmid(normalizedId, ctx.timeoutMs),
};
