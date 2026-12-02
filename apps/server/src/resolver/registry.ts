/**
 * The resolver provider registry — the CLOSED, privacy-documented egress
 * set (the header contract in resolve-source.ts names every host). One
 * adapter per provider; adding a provider is ONE adapter module under
 * `providers/` plus its entry here plus golden normalized-record fixtures
 * (apps/server/test/fixtures/resolver-records.json). The route dispatches
 * through `RESOLVER_PROVIDERS[kind]` — no provider logic lives in the
 * route.
 */

import type { IdentifierKind } from "./identifiers.js";
import { adsProvider } from "./providers/ads.js";
import { arxivProvider } from "./providers/arxiv.js";
import { doiProvider } from "./providers/doi.js";
import { isbnProvider } from "./providers/isbn.js";
import { pmidProvider } from "./providers/pmid.js";
import type { ResolverProvider } from "./types.js";

export const RESOLVER_PROVIDERS: Record<IdentifierKind, ResolverProvider> = {
  doi: doiProvider,
  isbn: isbnProvider,
  arxiv: arxivProvider,
  pmid: pmidProvider,
  ads: adsProvider,
};
