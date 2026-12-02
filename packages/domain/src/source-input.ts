/**
 * Add-source input classification — one pasted string classifies as an
 * arXiv id/URL, a DOI (bare or a doi.org URL), a PMID ("PMID: …", a
 * pubmed.ncbi.nlm.nih.gov URL, or a bare ≤8-digit number — never
 * ISBN-shaped), an ADS bibcode (bare 19-char or an adsabs.harvard.edu/abs
 * URL), an ISBN (10/13, hyphens tolerated), or a plain http(s) URL (treated
 * as a PDF link — the server's ?url= flow). Anything else answers null (the
 * caller shows the honest empty/error state). A File never classifies; the
 * dialog routes file inputs to the multipart path directly.
 *
 * Shared contract (SCHEMA.md "Sources — shared parity contracts"; parity
 * vectors: packages/domain/fixtures/sources/source-input.json).
 */

/** One classified add-source input. */
export type ClassifiedSourceInput =
  | { kind: "doi"; value: string }
  | { kind: "isbn"; value: string }
  | { kind: "arxiv"; value: string }
  | { kind: "pmid"; value: string }
  | { kind: "ads"; value: string }
  | { kind: "url"; url: string };

const ARXIV_INPUT = /(?:^arxiv:|arxiv\.org\/(?:abs|pdf)\/)([a-z.-]*\/?\d{4}[\d.]*|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i;
const DOI_INPUT = /^(?:https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i;
const PMID_PREFIXED = /^(?:pmid|pubmed)[:\s]+(\d{1,8})$/i;
const PMID_URL = /(?:pubmed\.ncbi\.nlm\.nih\.gov\/|ncbi\.nlm\.nih\.gov\/pubmed\/)(\d{1,8})/i;
const ADS_URL = /(?:ui\.)?adsabs\.harvard\.edu\/(?:abs|link_gateway)\/([^\s/?#]+)/i;
/** The canonical 19-char bibcode shape (the Zotero translator pattern):
 *  year + journal abbrev + volume + page + author initial. */
const ADS_BIBCODE = /^\d{4}[A-Za-z&.]{5}[\w.]{4}[\w.]{5}[\w.]$/u;
const URL_INPUT = /^https?:\/\/\S+$/i;

/**
 * Classify one pasted string: arXiv id/URL → arxiv; a DOI (bare or a
 * doi.org URL) → doi; a PMID (explicit "PMID:"/"pubmed:" prefix, a PubMed
 * URL, or a bare ≤8-digit number — 8 digits can never be an ISBN) → pmid;
 * an ADS bibcode (bare 19-char or an adsabs URL) → ads; an ISBN (10/13
 * digits + X, separators tolerated) → isbn; a plain http(s) URL → url (the
 * PDF-link flow). Anything else null.
 */
export function classifySourceInput(raw: string): ClassifiedSourceInput | null {
  const text = raw.trim();
  if (text === "") return null;
  const arxiv = ARXIV_INPUT.exec(text);
  if (arxiv !== null) return { kind: "arxiv", value: arxiv[1]! };
  const doi = DOI_INPUT.exec(text);
  if (doi !== null) return { kind: "doi", value: doi[1]!.replace(/[.,;)\]}]+$/u, "") };
  const pmidPrefixed = PMID_PREFIXED.exec(text);
  if (pmidPrefixed !== null) return { kind: "pmid", value: pmidPrefixed[1]! };
  const pmidUrl = PMID_URL.exec(text);
  if (pmidUrl !== null) return { kind: "pmid", value: pmidUrl[1]! };
  const adsUrl = ADS_URL.exec(text);
  if (adsUrl !== null) return { kind: "ads", value: adsUrl[1]! };
  if (ADS_BIBCODE.test(text)) return { kind: "ads", value: text };
  // Bare short numbers are PubMed ids (current PMIDs are ≤8 digits and an
  // 8-digit number is never ISBN-shaped); 9+/10/13-digit shapes stay ISBN.
  if (/^\d{1,8}$/.test(text)) return { kind: "pmid", value: text };
  const isbnish = text.replace(/[- ]/g, "");
  if (/^(\d{9}[\dX]|\d{13})$/i.test(isbnish)) return { kind: "isbn", value: text };
  if (URL_INPUT.test(text)) return { kind: "url", url: text };
  return null;
}
