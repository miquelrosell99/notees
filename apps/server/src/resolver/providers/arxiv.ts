/**
 * The arXiv provider — ONE Atom query GET, parsed DOM-less (a minimal tag
 * reader over the <entry> block). An id with no entry answers null (404
 * downstream).
 */

import { AppError } from "../../errors.js";
import { fetchProvider, providerError } from "../http.js";
import {
  buildRecord,
  collapseWhitespace,
  decodeXmlEntities,
  invertFullName,
  yearFromDateString,
} from "../normalize.js";
import type { ResolverProvider, SourceMetadataRecord } from "../types.js";

const ARXIV_API = "http://export.arxiv.org/api/query";

/** Minimal tag reader over one Atom <entry> block (the whole parse — no DOM). */
function arxivTag(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(block);
  return match === null ? null : decodeXmlEntities(match[1]!);
}

function arxivTags(block: string, tag: string): string[] {
  const matches = block.match(new RegExp(`<${tag}[^>]*>[\\s\\S]*?</${tag}>`, "g"));
  return matches === null ? [] : matches;
}

async function resolveArxiv(
  normalized: string,
  timeoutMs: number,
): Promise<SourceMetadataRecord | null> {
  const res = await fetchProvider(
    `${ARXIV_API}?id_list=${encodeURIComponent(normalized)}`,
    timeoutMs,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw providerError("arXiv", res.status);
  const xml = await res.text();
  const entryMatch = /<entry[^>]*>([\s\S]*?)<\/entry>/.exec(xml);
  if (entryMatch === null) return null;
  const entry = entryMatch[1]!;
  const title = arxivTag(entry, "title");
  if (title === null) {
    throw new AppError(502, "resolver_unavailable", "arXiv entry carried no title");
  }
  const authors = arxivTags(entry, "author")
    .map((block) => arxivTag(block, "name"))
    .filter((name): name is string => name !== null)
    .map(invertFullName);
  const published = arxivTag(entry, "published");
  const year = published === null ? undefined : yearFromDateString(published);
  return buildRecord({
    classKey: "preprint",
    title: collapseWhitespace(title),
    authors,
    editors: [],
    candidates: {
      abstract: (() => {
        const summary = arxivTag(entry, "summary");
        return summary === null ? undefined : collapseWhitespace(summary);
      })(),
      repository: "arXiv",
    },
    doi: arxivTag(entry, "arxiv:doi") ?? undefined,
    url: arxivTag(entry, "id") ?? undefined,
    year,
  });
}

/** The arXiv adapter. */
export const arxivProvider: ResolverProvider = {
  kind: "arxiv",
  name: "arXiv",
  resolve: (normalizedId, ctx) => resolveArxiv(normalizedId, ctx.timeoutMs),
};
