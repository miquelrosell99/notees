- **refactor(web): the node display-name family unifies into one funnel —
  `titleOf` / `titleOfNode` with four explicit axes.** The
  per-ruling proliferation of display-name helpers (`displayNameFromClient`,
  `labelFromClient`, `fullTitleFromClient`, `plainTitleOf`, plus the direct
  `nodeDisplayName` / `fullTitleForSettings` / `deriveDisplayName` call-site
  imports) had no way to say which surface semantics a given call carried —
  the bug class behind the groupBy raw-markdown header. `apps/web/src/ui/
  dateDisplay.ts` now exposes ONE seam: `titleOf(client, id, opts)` and
  `titleOfNode(node, opts)` with axes `budget` ("capped" default | "full"),
  `flatten` ("raw" default | "chrome" — markdown link spans reduced to their
  label + class chips resolved), `read` ("live" default | "fallback" — the
  never-a-bare-UUID raw-read seam), `empty` ("blank" default | "untitled").
  The old presentation helpers are deleted outright (no aliases); the
  settings-aware capped/full derivations are module-private funnel branches.
  Every presentation call site migrates to the funnel with semantics
  preserved exactly; the domain's `deriveDisplayName`/`fullTitleOf` stay the
  worker/log-feeding seam (client-core reads, op payloads, search indexes
  keep them — the client-core files and log-feeding feature sites are
  untouched). The "chrome" flatten on the raw-read fallback arm additionally
  resolves class chips (previously the raw arm excerpted them bare) — an
  intentional, strictly-better corner. Web-only internal refactor: no wire/
  model/applier change, no fixtures, no client lockstep.
  - **Verification**: full monorepo typecheck green; the full test gate
    green, including the migrated `date-display` suite.
