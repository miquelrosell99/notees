/**
 * The ISBN provider — OpenLibrary. ONE edition GET plus a best-effort
 * SECOND fetch for the first author's name (the edition lists author keys,
 * not names; a multi-author edition resolves its first author and no more —
 * documented, deliberate). An unknown ISBN answers null (404 downstream).
 */

import { AppError } from "../../errors.js";
import { fetchProvider, providerError } from "../http.js";
import {
  buildRecord,
  collapseWhitespace,
  firstString,
  invertFullName,
  str,
  yearFromDateString,
} from "../normalize.js";
import type { ResolverProvider, SourceMetadataRecord } from "../types.js";

const OPENLIBRARY_ISBN = "https://openlibrary.org/isbn";

interface OpenLibraryWork extends Record<string, unknown> {
  title?: unknown;
  publish_date?: unknown;
  publishers?: unknown;
  publish_places?: unknown;
  number_of_pages?: unknown;
  isbn_13?: unknown;
  isbn_10?: unknown;
  authors?: unknown;
}

/** OpenLibrary place/publisher entries are strings or {name: …} objects. */
function openLibraryName(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    return str((value as { name?: unknown }).name);
  }
  return undefined;
}

function firstOpenLibraryName(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const name = openLibraryName(entry);
    if (name !== undefined) return name;
  }
  return undefined;
}

async function resolveIsbn(
  normalized: string,
  timeoutMs: number,
): Promise<SourceMetadataRecord | null> {
  const res = await fetchProvider(
    `${OPENLIBRARY_ISBN}/${encodeURIComponent(normalized)}.json`,
    timeoutMs,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw providerError("OpenLibrary", res.status);
  let work: OpenLibraryWork;
  try {
    work = (await res.json()) as OpenLibraryWork;
  } catch {
    throw new AppError(502, "resolver_unavailable", "OpenLibrary returned an unparsable payload");
  }
  const title = str(work.title);
  if (title === undefined) {
    throw new AppError(502, "resolver_unavailable", "OpenLibrary edition carried no title");
  }
  // Authors: the edition lists author KEYS, not names. Best-effort within the
  // egress budget — ONE extra fetch, for the first author only; a multi-author
  // edition resolves its first author and no more (documented, deliberate).
  const authors: string[] = [];
  if (Array.isArray(work.authors) && work.authors.length > 0) {
    const first = work.authors[0] as { key?: unknown };
    const key = str(first?.key);
    if (key !== undefined) {
      const authorRes = await fetchProvider(`https://openlibrary.org${key}.json`, timeoutMs);
      if (authorRes.ok) {
        try {
          const author = (await authorRes.json()) as { name?: unknown };
          const name = str(author.name);
          if (name !== undefined) authors.push(invertFullName(name));
        } catch {
          // A malformed author payload degrades to no authors, not a 502 —
          // the edition metadata itself already resolved.
        }
      }
    }
  }
  return buildRecord({
    classKey: "book",
    title: collapseWhitespace(title),
    authors,
    editors: [],
    candidates: {
      place: firstOpenLibraryName(work.publish_places),
      numPages: typeof work.number_of_pages === "number" ? String(work.number_of_pages) : undefined,
    },
    isbn: firstString(work.isbn_13) ?? firstString(work.isbn_10) ?? normalized,
    url: `${OPENLIBRARY_ISBN}/${normalized}`,
    year: yearFromDateString(work.publish_date),
    publisher: firstOpenLibraryName(work.publishers),
  });
}

/** The ISBN adapter (OpenLibrary). */
export const isbnProvider: ResolverProvider = {
  kind: "isbn",
  name: "OpenLibrary",
  resolve: (normalizedId, ctx) => resolveIsbn(normalizedId, ctx.timeoutMs),
};
