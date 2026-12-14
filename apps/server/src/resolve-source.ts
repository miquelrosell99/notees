/**
 * THE METADATA RESOLVER — the source-library resolver behind
 * GET /api/resolve?doi=…|?isbn=…|?arxiv=…|?pmid=…|?ads=… and
 * POST /api/resolve/pdf, the server's FIRST (and, so far, only) outbound
 * network egress. This module is the ROUTE FAÇADE: the pref gate, the 24 h
 * cache, the identifier dispatch, and the PDF flow. The providers
 * themselves live behind the registry (`resolver/registry.ts` — one
 * adapter per provider under `resolver/providers/`; adding a provider is
 * one adapter plus its registration plus golden fixtures).
 *
 * THE HONEST PRIVACY NOTE (the egress contract): nothing else in the server
 * process fetches out — no webhooks, no telemetry, no update checks. When a
 * caller asks the resolver to look up an identifier, exactly ONE thing leaves
 * the server: the queried identifier itself, embedded in the URL path/query
 * the metadata provider expects. There is no request body and no identifying
 * header beyond what a plain GET carries — ONE deliberate exception: the ADS
 * provider requires per-user authentication, so the calling user's own ADS
 * API token (their per-user pref, relay.db coordination state) rides the
 * Authorization header to api.adsabs.harvard.edu and nowhere else. Workspace
 * content — titles, notes, properties, anything — NEVER rides along. The
 * registry's providers are the complete METADATA egress list:
 *
 *  - Crossref    https://api.crossref.org/works/{doi}          (DOI)
 *  - doi.org CN  https://doi.org/{doi} (Accept: CSL JSON)       (DOI
 *                fallback — Crossref answers 404 for DOIs registered
 *                with OTHER registration agencies: mEDRA, and any RA
 *                that serves the CSL content negotiation; only ever
 *                asked after a Crossref 404, and then ONLY about the
 *                queried DOI — same egress contract as Crossref)
 *  - OpenLibrary https://openlibrary.org/isbn/{isbn}.json      (ISBN)
 *  - arXiv       http://export.arxiv.org/api/query?id_list={id} (arXiv id)
 *  - PubMed      https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi
 *                ?db=pubmed&id={pmid}&retmode=json             (PMID)
 *  - ADS         https://api.adsabs.harvard.edu/v1/search/query?q=bibcode:…
 *                (ADS bibcode — the caller's own API token rides the
 *                Authorization header; see the egress note above)
 *  - Unpaywall   https://api.unpaywall.org/v2/{doi}?email=…    (open-access
 *                PDF enrichment — only ever sees the resolved DOI and the
 *                generic notees-resolver contact constant, never workspace
 *                content; a failure degrades to "no prefilled PDF", never a
 *                failed resolve)
 *
 * Responses are normalized into ONE record shape (the create flow and the
 * web client consume it verbatim):
 *
 *    { classKey, title, authors[], editors[], fields{}, doi?, isbn?, pmid?,
 *      url?, year?, publisher? }
 *
 * The pref gate: the workspace's `sources` feature-row settings
 * (`resolverEnabled === false`) answer 403 resolver_disabled; an absent row
 * or absent key means ALLOWED (default ON — the web settings UI owns the
 * toggle). The cache: resolved records live in a server-state
 * `resolve_cache` table on the shared relay.db (the prefs/shares/plugins
 * ruling — coordination state, never log state), keyed on the NORMALIZED
 * identifier, 24 h TTL.
 *
 * Failure taxonomy: a provider error status, network failure, or timeout
 * (AbortController, NOTEES_RESOLVER_TIMEOUT_MS) answers 502
 * resolver_unavailable; an identifier the provider has never heard of
 * answers 404 not_found. Fail loud, never half-resolved.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { fetchProvider } from "./resolver/http.js";
import { normalizeIdentifier, type IdentifierKind } from "./resolver/identifiers.js";
import { RESOLVER_PROVIDERS } from "./resolver/registry.js";
import { enrichOpenAccessPdf } from "./resolver/providers/unpaywall.js";
import type { SourceMetadataRecord } from "./resolver/types.js";

// The moved contracts, re-exported so the historical import path keeps
// working (routes, tests, the capture flow).
export { normalizeIdentifier, type IdentifierKind } from "./resolver/identifiers.js";
export type { SourceMetadataRecord } from "./resolver/types.js";

/** Cache freshness: 24 h (server coordination state, not log state). */
export const RESOLVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const CACHE_DDL = `
CREATE TABLE IF NOT EXISTS resolve_cache (
    identifier TEXT PRIMARY KEY,
    response TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
);
`;

/**
 * The resolved-record cache: identifier → response JSON + fetch time on the
 * shared relay.db (the plugin-registry pattern — additive CREATE-IF-NOT-EXISTS
 * migration, WAL, one writer among the server's own storages).
 */
export class ResolveCache {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(CACHE_DDL);
  }

  /** The fresh cached record, or null (miss, or older than the TTL). */
  get(identifier: string, now = Date.now()): SourceMetadataRecord | null {
    const row = this.db
      .prepare("SELECT response, fetched_at FROM resolve_cache WHERE identifier = ?")
      .get(identifier) as { response: string; fetched_at: number } | undefined;
    if (row === undefined) return null;
    if (now - row.fetched_at > RESOLVE_CACHE_TTL_MS) return null;
    return JSON.parse(row.response) as SourceMetadataRecord;
  }

  /** Upsert the record under its normalized identifier. */
  set(identifier: string, record: SourceMetadataRecord, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO resolve_cache (identifier, response, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(identifier) DO UPDATE SET response = excluded.response, fetched_at = excluded.fetched_at`,
      )
      .run(identifier, JSON.stringify(record), now);
  }

  close(): void {
    this.db.close();
  }
}

// --- the route entry ------------------------------------------------------------

/**
 * THE PREF GATE: the workspace's `sources` feature-row settings; absent row
 * or absent key means ALLOWED (default ON — the web settings UI owns the
 * toggle in task 5). Exported because the PDF flow must run the gate BEFORE
 * its own outbound fetch (?url= mode) — a hard-off resolver never touches
 * the network.
 */
export async function assertResolverEnabled(ctx: ServerContext, workspaceId: string): Promise<void> {
  const store = await ctx.workspaces.storeFor(workspaceId);
  const settings = store.getFeatureRow(workspaceId, "sources")?.settings;
  if (settings?.resolverEnabled === false) {
    throw new AppError(403, "resolver_disabled", "the metadata resolver is disabled (sources settings)");
  }
}

/**
 * Resolve one metadata identifier to the unified record. Exactly one of
 * doi/isbn/arxiv/pmid/ads (400 otherwise — the route only delegates here when
 * at least one is present, so this is the two-or-more guard). The pref gate
 * runs before the cache: a hard-off resolver answers 403 even for cached
 * records. The ADS provider needs the calling user's own API token (their
 * per-user pref, read by the route) — an ads lookup without one is a 422,
 * never a silent skip. After a successful resolve with a DOI, the Unpaywall
 * enrichment adds the open-access PDF link when one exists (never fails the
 * resolve). Provider misses answer 404; provider failures/timeouts answer 502.
 */
export async function resolveSourceMetadata(
  ctx: ServerContext,
  workspaceId: string,
  params: {
    doi?: string | undefined;
    isbn?: string | undefined;
    arxiv?: string | undefined;
    pmid?: string | undefined;
    ads?: string | undefined;
  },
  options: { adsApiToken?: string | undefined } = {},
): Promise<SourceMetadataRecord> {
  const present = (
    [
      ["doi", params.doi],
      ["isbn", params.isbn],
      ["arxiv", params.arxiv],
      ["pmid", params.pmid],
      ["ads", params.ads],
    ] as Array<[IdentifierKind, string | undefined]>
  ).filter((entry): entry is [IdentifierKind, string] => entry[1] !== undefined);
  if (present.length !== 1) {
    throw new AppError(
      400,
      "validation_failed",
      "exactly one of ?doi=, ?isbn=, ?arxiv=, ?pmid=, or ?ads= is required",
    );
  }
  const [kind, raw] = present[0]!;

  await assertResolverEnabled(ctx, workspaceId);

  const key = `${kind}:${normalizeIdentifier(kind, raw)}`;
  const cached = ctx.resolverCache.get(key);
  if (cached !== null) return cached;

  if (kind === "ads" && (options.adsApiToken ?? "") === "") {
    throw new AppError(
      422,
      "validation_failed",
      "an ADS API token is required for bibcode lookups — add yours in Settings → Account",
    );
  }

  const record = await RESOLVER_PROVIDERS[kind].resolve(normalizeIdentifier(kind, raw), {
    timeoutMs: ctx.config.resolverTimeoutMs,
    adsApiToken: options.adsApiToken,
  });
  if (record === null) {
    throw new AppError(404, "not_found", `no metadata found for ${kind} "${raw}"`);
  }
  await enrichOpenAccessPdf(record, ctx.config.resolverTimeoutMs);
  ctx.resolverCache.set(key, record);
  return record;
}


// --- the PDF flow (POST /api/resolve/pdf, task 4) --------------------------------

/**
 * The owner's PDF flow: hand the server a PDF (multipart upload or `?url=`)
 * and get the source-metadata record for the DOI printed in it. The scan is
 * deliberately primitive — NO new dependency, NO PDF parser: the raw bytes
 * latin1-decoded, run over with the DOI pattern. A DOI lives in the first
 * pages' uncompressed text layer for the vast majority of papers (fonts
 * uncompressed enough for the ASCII to survive verbatim), and deflate-encoded
 * object streams simply yield no hit — an honest 422, never a half-guess.
 */

/** The PDF intake cap for BOTH paths (multipart and ?url=): 25MB. */
export const RESOLVE_PDF_MAX_BYTES = 25 * 1024 * 1024;

/**
 * The Crossref DOI pattern (their own documented shape): `10.` + 4–9 digits +
 * `/` + one or more of the allowed suffix characters. `g` + `i` flags, reset
 * per scan (`lastIndex` is shared module state otherwise).
 */
const PDF_DOI_PATTERN = /10\.\d{4,9}\/[-._;()/:A-Z0-9]+/gi;

/** The trailing punctuation the raw match may swallow (PDF text-layer noise). */
const DOI_TRAILING_PUNCTUATION = /[.,;)\]}]+$/u;

/**
 * The first stable hit: first regex match whose normalized form is non-empty.
 * The latin1 text is percent-DECODED before scanning (best-effort, `%XX` →
 * byte) so href-style DOIs (`10.1000%2Fxyz123`) surface as ordinary DOIs.
 * Per-match normalization: trim trailing `. , ; ) ] }`, decode (again —
 * idempotent for plain text), then trim again. A trailing `/pdf`-style suffix
 * is KEPT — it is part of the matched token and Crossref's normalization
 * sorts the lookup out. Multiple DOIs in one document: first hit wins
 * (documented; the owner's flow points at one paper per PDF).
 */
export function extractDoiFromPdfBytes(bytes: Buffer): string | null {
  const text = bytes
    .toString("latin1")
    .replace(/%[0-9A-Fa-f]{2}/g, (hex) => String.fromCharCode(Number.parseInt(hex.slice(1), 16)));
  PDF_DOI_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PDF_DOI_PATTERN.exec(text)) !== null) {
    const candidate = match[0]
      .replace(DOI_TRAILING_PUNCTUATION, "")
      .replace(/%[0-9A-Fa-f]{2}/g, (hex) =>
        String.fromCharCode(Number.parseInt(hex.slice(1), 16)),
      )
      .replace(DOI_TRAILING_PUNCTUATION, "");
    if (candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * The v4 special-use ranges the guard refuses: loopback (127/8), private
 * (10/8, 172.16/12, 192.168/16, 100.64/10), link-local (169.254/16),
 * unspecified (0.0.0.0), multicast/reserved (≥224). Shared by literal IPv4
 * hosts and the tails of IPv4-mapped IPv6 literals (`::ffff:…`).
 */
function isRefusedIpv4(first: number, second: number): boolean {
  return (
    first === 127 ||
    first === 10 ||
    first === 0 ||
    first >= 224 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

/**
 * The SSRF guard for `?url=` — the server fetches a caller-named URL, so the
 * bar is higher than for the fixed provider hosts above: http(s) ONLY, and
 * host literals that are loopback / private / link-local / unspecified are
 * refused outright. IPv4: 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16,
 * 0.0.0.0, 100.64/10, ≥224 (isRefusedIpv4). IPv6: ::, ::1, fc00::/7, and the
 * WHOLE link-local fe80::/10 (first hextet & 0xffc0 == 0xfe80 — a plain
 * `fe80:` prefix check misses fe90::…febf::). IPv4-mapped literals
 * (`::ffff:a.b.c.d`, `::ffff:hex:hex`) are unwrapped and the mapped v4 tail
 * runs isRefusedIpv4 — undici treats `::ffff:127.0.0.1` as loopback, so
 * without this clause the guard was bypassable with a literal address.
 * `localhost` is refused by name. DNS names are NOT re-resolved per redirect
 * hop — the deployment contract is a single-user self-hosted server; the
 * guard blocks the literal-address attacks, redirect-following to a private
 * address stays the operator's network-trust call. Anything refused → 422
 * validation_failed, never a fetch.
 */
export function assertFetchablePdfUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError(422, "validation_failed", `url is not a valid URL ("${rawUrl}")`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError(
      422,
      "validation_failed",
      `url must be http(s) (got "${parsed.protocol}")`,
    );
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  let refused: boolean;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (ipv4 !== null) {
    refused = isRefusedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  } else if (mappedDotted !== null) {
    refused = isRefusedIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]));
  } else if (mappedHex !== null) {
    const tail =
      (Number.parseInt(mappedHex[1]!, 16) << 16) | Number.parseInt(mappedHex[2]!, 16);
    refused = isRefusedIpv4((tail >>> 24) & 0xff, (tail >>> 16) & 0xff);
  } else if (host.includes(":")) {
    // Any other IPv6 literal: link-local is the full fe80::/10, not just the
    // fe80:: spelling (fe90::…febf:: are the same range).
    const firstHextet = Number.parseInt(host.split(":", 1)[0] ?? "", 16);
    refused =
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      (!Number.isNaN(firstHextet) && (firstHextet & 0xffc0) === 0xfe80);
  } else {
    refused = host === "localhost" || host === "0.0.0.0";
  }
  if (refused) {
    throw new AppError(
      422,
      "validation_failed",
      `url host "${host}" is loopback/private/link-local (SSRF guard)`,
    );
  }
  return parsed;
}

/**
 * Fetch the PDF bytes for `?url=` mode: SSRF guard first, then the one
 * outbound GET (same AbortController timeout budget as the providers). The
 * cap is enforced twice — on the declared content-length before reading and
 * on the actual bytes after (chunked responses may declare nothing). A host
 * failure or non-2xx answers 502 resolver_unavailable (the resolver's
 * upstream fetch failed); a size breach answers 422 validation_failed.
 */
async function fetchPdfBytes(rawUrl: string, timeoutMs: number): Promise<Buffer> {
  const target = assertFetchablePdfUrl(rawUrl);
  let res: Response;
  try {
    res = await fetchProvider(target.toString(), timeoutMs);
  } catch (error) {
    if (error instanceof AppError) {
      throw new AppError(502, "resolver_unavailable", `pdf could not be fetched (${error.message})`);
    }
    throw error;
  }
  if (!res.ok) {
    throw new AppError(502, "resolver_unavailable", `pdf host answered ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > RESOLVE_PDF_MAX_BYTES) {
    throw new AppError(
      422,
      "validation_failed",
      `pdf exceeds the ${RESOLVE_PDF_MAX_BYTES}-byte cap (declared ${declared})`,
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > RESOLVE_PDF_MAX_BYTES) {
    throw new AppError(
      422,
      "validation_failed",
      `pdf exceeds the ${RESOLVE_PDF_MAX_BYTES}-byte cap (received ${bytes.length})`,
    );
  }
  return bytes;
}


/** The pdf-mode answer: the unified record, flattened, plus the asset-attach intent. */
export type PdfResolveResult = SourceMetadataRecord & { pdf?: { url?: string } };

/**
 * The PDF flow's core: intake bytes (multipart) or fetch them (`?url=`),
 * extract the DOI, resolve it through the ordinary DOI path (pref gate —
 * which also runs BEFORE the outbound PDF fetch — cache, Crossref, the whole
 * contract). No DOI in the bytes → 422 no_identifier_found (a pinned taxonomy
 * code beside resolver_disabled/resolver_unavailable).
 */
export async function resolvePdfSource(
  ctx: ServerContext,
  workspaceId: string,
  input: { bytes?: Buffer | undefined; url?: string | undefined },
): Promise<PdfResolveResult> {
  // The gate runs before ANY egress: a hard-off resolver never fetches the PDF.
  await assertResolverEnabled(ctx, workspaceId);

  let bytes: Buffer;
  let sourceUrl: string | undefined;
  if (input.bytes !== undefined) {
    bytes = input.bytes;
  } else if (input.url !== undefined) {
    sourceUrl = input.url;
    bytes = await fetchPdfBytes(input.url, ctx.config.resolverTimeoutMs);
  } else {
    throw new AppError(422, "validation_failed", "a multipart file part or ?url= is required");
  }
  if (bytes.length > RESOLVE_PDF_MAX_BYTES) {
    throw new AppError(
      422,
      "validation_failed",
      `pdf exceeds the ${RESOLVE_PDF_MAX_BYTES}-byte cap (received ${bytes.length})`,
    );
  }

  const doi = extractDoiFromPdfBytes(bytes);
  if (doi === null) {
    throw new AppError(422, "no_identifier_found", "the PDF carried no extractable DOI");
  }
  const record = await resolveSourceMetadata(ctx, workspaceId, { doi });
  return sourceUrl !== undefined ? { ...record, pdf: { url: sourceUrl } } : { ...record };
}
