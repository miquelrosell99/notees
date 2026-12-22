- **feat(store,web): priority-ranked search — exact title matches first, `"…"`
  exact mode, `^` starts-with mode, alias terminals, parent-name matches;
  the node picker composes the kit SearchField.** The
  reported failure — searching `gmi dental` returned nothing (not even the
  **GMI Dental Implantology, S.L** page) — was the old bm25 ordering
  burying the exact-title node under content-heavy pages and mention blocks,
  past the picker's 50-hit window: live data confirmed the node was indexed
  and matched all along, just ranked out of existence. Search is rebuilt as
  priority ranking (`packages/store/src/search.ts`): the FTS match
  generates candidates (multi-term OR, so partials enter the set), one
  shared JS tier scorer orders every hit identically on FTS5 and FTS4 —
  0 exact query (case-insensitive substring) in a main node's title → 1
  exact in a block's text → 2
  all terms in order (non-adjacent) in a main title → 3 all terms in order
  anywhere → 4 the first parent's title matches (blocks surface under a
  matching page) → 5 partial (more matched terms first) — with position /
  span, then text length, then the FTS score, recency, and id inside a
  tier. Query modes: a fully quoted query (`"gmi dental"`) is exact
  (exact case-insensitive substring only, no partials), a leading caret
  (`^gmi dental`) is starts-with (position 0 only); a quoted phrase inside
  a larger query keeps its exact-adjacency AND semantics, and the
  query-package `contains` filter stays conjunctive (documented
  divergence). A matching node alias also contributes its terminal (chain
  walked like `resolveAlias`), so the canonical page appears when searched
  by an alias name; alias text values already rode the FTS row. The
  client's unlinked-references pass rides the exact mode too — its
  every-hit-counts assumption broke under OR (single-word hits counted as
  name mentions), and adjacency is the honest "typed the page's name"
  semantics. In the web
  app the `@` mention picker (NodeSelector) now composes the kit
  `SearchField` — the standard rounded bar with icon and clear affordance —
  replacing its ad-hoc raw input and its one-off CSS (dead
  `node-selector__search*` rules gone). Candidate volume is capped on FTS5
  (bm25-ranked top 1000 UNIONed with an exact-phrase arm, so exact
  matches can never be capped away; the asset-name lookup prepares once
  per connection) — measured on the live-size projection: `gmi dental`
  909 ms → 28 ms, a common-term query 3.2 s → 0.2 s, the org page at rank
  2 behind its own shorter-titled child page. Docs: `architecture.md` (the
  FTS4/5 + ranking paragraph), `development.md` (the store-suite row),
  `usage.md` (the `/api/search` row + the palette paragraph's ranking and
  mode syntax), `ux.md` (the blocks-display paragraph). **Verification:**
  `pnpm typecheck` + `pnpm test` green; the store suite carries the new
  tier contract on both adapters (the GMI scenario, mode constraints,
  parent-name surfacing, alias expansion) and the re-pointed picker-input
  tests (`node-link-gestures`, `block-selection`) pass against the
  SearchField.
