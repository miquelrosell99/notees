/**
 * The ADS provider — ONE Solr search GET (q=bibcode:"…", rows 1), the
 * caller's own API token on the Authorization header — THE ONE EGRESS
 * EXCEPTION (the header contract in resolve-source.ts): the token rides to
 * api.adsabs.harvard.edu and nowhere else. Authors already arrive
 * "Family, G." (the creator family format — no inversion). A 403 means the
 * token was rejected (check it in Settings → Account); a 200 with no docs
 * means the bibcode is unknown → null (404 downstream). The record's URL is
 * the ADS abstract page.
 */

import { ZOTERO_ITEM_TYPE_TO_CLASS } from "@notees/domain";

import { AppError } from "../../errors.js";
import { providerError } from "../http.js";
import { buildRecord, collapseWhitespace, firstString, str } from "../normalize.js";
import type { ResolverProvider, SourceMetadataRecord } from "../types.js";

const ADS_SEARCH = "https://api.adsabs.harvard.edu/v1/search/query";

interface AdsDocument {
  title?: unknown;
  author?: unknown;
  pub?: unknown;
  pub_raw?: unknown;
  year?: unknown;
  volume?: unknown;
  page?: unknown;
  doi?: unknown;
  abstract?: unknown;
}

async function resolveAds(
  normalized: string,
  apiToken: string,
  timeoutMs: number,
): Promise<SourceMetadataRecord | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(
      `${ADS_SEARCH}?q=${encodeURIComponent(`bibcode:"${normalized}"`)}` +
        `&fl=title,author,pub,pub_raw,year,volume,page,doi,abstract&rows=1`,
      { signal: controller.signal, headers: { Authorization: `Bearer ${apiToken}` } },
    );
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new AppError(502, "resolver_unavailable", `metadata provider timed out (${ADS_SEARCH})`);
    }
    throw new AppError(
      502,
      "resolver_unavailable",
      `metadata provider unreachable (${error instanceof Error ? error.message : String(error)})`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 404) return null;
  if (res.status === 403) {
    throw new AppError(
      502,
      "resolver_unavailable",
      "ADS rejected the API token (403) — check the token in Settings → Account",
    );
  }
  if (!res.ok) throw providerError("ADS", res.status);
  let body: { response?: { docs?: unknown } };
  try {
    body = (await res.json()) as { response?: { docs?: unknown } };
  } catch {
    throw new AppError(502, "resolver_unavailable", "ADS returned an unparsable payload");
  }
  const doc = Array.isArray(body.response?.docs) ? (body.response.docs[0] as AdsDocument | undefined) : undefined;
  if (doc === undefined || typeof doc !== "object") return null;
  const title = firstString(doc.title);
  if (title === undefined) {
    throw new AppError(502, "resolver_unavailable", "ADS document carried no title");
  }
  const authors = Array.isArray(doc.author)
    ? (doc.author as unknown[]).filter((name): name is string => typeof name === "string")
    : [];
  const yearValue = typeof doc.year === "string" || typeof doc.year === "number" ? Number(doc.year) : NaN;
  return buildRecord({
    classKey: ZOTERO_ITEM_TYPE_TO_CLASS.journalArticle,
    title: collapseWhitespace(title),
    authors,
    editors: [],
    candidates: {
      publicationTitle: str(doc.pub_raw) ?? str(doc.pub),
      volume: str(doc.volume),
      pages: firstString(doc.page),
      abstract: str(doc.abstract),
    },
    doi: firstString(doc.doi),
    url: `https://ui.adsabs.harvard.edu/abs/${normalized}`,
    year: Number.isFinite(yearValue) ? yearValue : undefined,
  });
}

/** The ADS adapter (authenticated Solr search — the caller's own token). */
export const adsProvider: ResolverProvider = {
  kind: "ads",
  name: "ADS",
  resolve: (normalizedId, ctx) => resolveAds(normalizedId, ctx.adsApiToken ?? "", ctx.timeoutMs),
};
