/**
 * SearchReadinessHint — the one-line warning under a search input while the
 * server's derived projection is rebuilding (the reindex-observability
 * slice): mid-rebuild reads silently miss rows, so every search surface says
 * so instead of looking empty. Renders nothing when ready/unknown — the
 * steady state pays zero UI.
 */

import { useServerReadiness } from "@/core/server-readiness.js";
import "./SearchReadinessHint.css";

export function SearchReadinessHint() {
  const readiness = useServerReadiness();
  if (readiness === null || readiness.ready) return null;
  return (
    <p className="search-readiness-hint" role="status">
      The server is rebuilding its search index — results may be incomplete until it
      finishes.
    </p>
  );
}
