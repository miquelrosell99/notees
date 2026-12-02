/**
 * The Unpaywall enrichment — best-effort open-access PDF link for a
 * resolved record: ONE Unpaywall GET keyed on the record's DOI;
 * `best_oa_location.url_for_pdf` (falling back to the landing page) becomes
 * the attach intent the create form shows in its PDF field. NEVER fails the
 * resolve — a non-2xx, unparsable body, or absent OA location simply leaves
 * the record without a pdf.url. Only called when a DOI exists (PubMed
 * supplies it from articleids; ADS from its own index). Egress: Unpaywall
 * sees the resolved DOI and the generic contact constant, never workspace
 * content.
 */

import { fetchProvider } from "../http.js";
import { str } from "../normalize.js";

const UNPAYWALL_API = "https://api.unpaywall.org/v2";
/** The generic contact constant Unpaywall's API requires — no personal data. */
const UNPAYWALL_EMAIL = "notees-resolver@notees.local";

/** The enrichment's target shape (the pdf-mode answer carries the attach intent). */
export interface OpenAccessEnrichable {
  doi?: string | undefined;
  pdf?: { url?: string };
}

export async function enrichOpenAccessPdf(
  record: OpenAccessEnrichable,
  timeoutMs: number,
): Promise<void> {
  if (record.doi === undefined) return;
  let res: Response;
  try {
    res = await fetchProvider(
      `${UNPAYWALL_API}/${encodeURIComponent(record.doi)}?email=${UNPAYWALL_EMAIL}`,
      timeoutMs,
    );
  } catch {
    return;
  }
  if (!res.ok) return;
  try {
    const body = (await res.json()) as {
      best_oa_location?: { url_for_pdf?: unknown; url?: unknown } | null;
    };
    const location = body.best_oa_location;
    if (location === null || location === undefined) return;
    const pdfUrl = str(location.url_for_pdf) ?? str(location.url);
    if (pdfUrl !== undefined) record.pdf = { url: pdfUrl };
  } catch {
    // An unparsable Unpaywall body degrades to no prefilled PDF.
  }
}
