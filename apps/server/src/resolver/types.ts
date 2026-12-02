/**
 * The resolver's shared types — the unified record every provider adapter
 * normalizes into, and the adapter contract itself. Adding a provider is
 * ONE adapter module plus its registry entry (registry.ts) plus golden
 * normalized-record fixtures (apps/server/test/fixtures/resolver-records.json).
 */

import type { SystemClassName } from "@notees/domain";

import type { IdentifierKind } from "./identifiers.js";

/** The unified resolver record (the route + the web/CLI clients consume it verbatim). */
export interface SourceMetadataRecord {
  classKey: SystemClassName;
  title: string;
  /** "Family, Given" strings (the source base creator format). */
  authors: string[];
  /** "Family, Given" strings; [] when the provider names no editors. */
  editors: string[];
  /** pool-key → value, the class's own bindings only (never base fields). */
  fields: Record<string, string>;
  doi?: string;
  isbn?: string;
  /** The PubMed identifier (the PMID provider's own record). */
  pmid?: string;
  /** The PubMed Central identifier (the PMID provider's own record; NCBI
   *  includes the "PMC" prefix, e.g. "PMC4321079" — passed through verbatim). */
  pmcid?: string;
  url?: string;
  year?: number;
  /** The publishing house (Crossref `publisher` / OpenLibrary `publishers[0]`). */
  publisher?: string;
}

/** The per-call context an adapter receives (the route owns timeout + credentials). */
export interface ProviderContext {
  timeoutMs: number;
  /** The calling user's own ADS API token (the one egress exception — the
   *  ADS adapter requires it; every other adapter ignores it). */
  adsApiToken?: string | undefined;
}

/**
 * One metadata provider. `resolve` answers the normalized record, or null
 * when the provider has never heard of the identifier (the route maps null
 * to 404 not_found); provider errors/timeouts throw 502
 * resolver_unavailable (fail loud, never half-resolved).
 */
export interface ResolverProvider {
  readonly kind: IdentifierKind;
  /** The provider's display name (error messages). */
  readonly name: string;
  resolve(normalizedId: string, ctx: ProviderContext): Promise<SourceMetadataRecord | null>;
}
