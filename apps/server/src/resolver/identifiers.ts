/**
 * Identifier kinds + normalization — the cache key's identity half and the
 * provider dispatch key. DOIs case-fold (and a pasted doi.org URL unwraps
 * to the bare DOI); ISBNs keep digits + X only; arXiv ids drop the `arXiv:`
 * prefix and the `vN` version suffix (versions are one work); PMIDs keep
 * digits only; ADS bibcodes case-fold (the canonical form is uppercase).
 */

export type IdentifierKind = "doi" | "isbn" | "arxiv" | "pmid" | "ads";

export function normalizeIdentifier(kind: IdentifierKind, raw: string): string {
  const trimmed = raw.trim();
  switch (kind) {
    case "doi":
      return trimmed
        .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
        .toLowerCase();
    case "isbn":
      return trimmed.replace(/[^0-9Xx]/g, "").toUpperCase();
    case "arxiv":
      return trimmed.replace(/^arxiv:/i, "").replace(/v\d+$/, "").toLowerCase();
    case "pmid":
      return trimmed.replace(/\D/g, "");
    case "ads":
      return trimmed.toUpperCase();
  }
}
