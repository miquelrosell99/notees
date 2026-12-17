# Query builder UI/UX audit — 2026-12-17

Scope: the structured query builder (FilterBlockBuilder + NodeCollectionToolbar)
and its three host surfaces: the query block (QueryNodeSection), the standalone
/query-builder page, and the hub/section filter bars. Web client only.

Method: code-grounded audit (every finding cites a location) + the owner's
live-workspace screenshot (block 01a1a574-…, "Bibliografía sobre periimplantitis")
+ post-fix playwright captures (test workspace, law 8) as the fix-loop evidence.

## Headline

The builder is a from-scratch authoring surface, not an editor of the active
query. On the query block the stored filter is invisible (W1) and editing gives
no feedback until an overwrite commit (W2). The /query-builder page and the hub
filter bars already run drafts live — the query block is the inconsistent
outlier.

## Findings

- **W1 — the query-block builder never shows the active query.**
  `apps/web/src/ui/QueryNodeSection.tsx:111` — `useState<FilterQuery>(EMPTY_FILTER_QUERY)`;
  the draft is never seeded from the token's `queryAst` (default tab) or the
  selected view row (custom tabs). Evidence: owner screenshot — the block runs a
  2-condition query (49 results) while the panel shows only "Add condition".
  Every surface does this (ContactsHub.tsx:113, CollectionSection.tsx:144,
  CollectionHub.tsx:323, lassedNodesSection.tsx:91, SystemSections.tsx:187) —
  harmless where the draft IS the filter (hubs), broken where a stored query
  exists (query block).
- **W2 — no live preview on the query block.** `QueryNodeSection.tsx:154` runs
  only `effectiveAst`; the draft affects nothing until Apply. Contrast
  `apps/web/src/ui/QueryBuilderPage.tsx:148-169`, which composes and runs the
  draft on every edit.
- **W3 — Apply is an icon-only ghost button** (`NodeCollectionToolbar.tsx:303-312`,
  `aria-label="Apply to Default"`, mdi-check): undiscoverable, no dirty
  indication, no way to discard edits.
- **N1 — a stored query can never be emptied through the builder.**
  `NodeCollectionToolbar.tsx:179` gates Apply on `composedGroup !== null`; a
  draft whose conditions were all removed prunes to null and the button
  vanishes.
- **N2 — the raw-AST register is blind too.** `FilterBlockBuilder.tsx:267-272`
  serializes the (empty) draft into the raw editor, not the active query — no
  lossless view of the stored AST on the query block.

## Verified good

- The builder chrome itself is sound: full v2 grammar rows, groups/NOT nesting,
  the preservation law (`builderSupport.ts`) with the read-only register and
  reasons, the acceptance register (`query-builder-acceptance.test.tsx`),
  keyboard-only building.
- Hub/section filter bars live-filter their rows as the draft changes (the
  section data hook applies the composed group post-resolution) — Notion-like
  already.
- /query-builder runs the draft live with the DSL serializing beside it; deep
  links, read-only seeds, and the error register all behave.
- Tab chrome: per-tab queries, counts, rename/reorder/delete, reset-to-default.

## Retracted

- "The filter is missing from the block" — the stored AST is intact (verified
  via the CLI/projection: class `source` + tag `periimplantitis`); only the UI
  failed to surface it.

## Scope not covered

- Mobile (≤390px) builder ergonomics beyond the existing narrow-search fold.
- The GTK/Flutter query surfaces (separate clients, out of scope for a web slice).
- DSL text editing inside the query block (the raw-AST register covers power users).

## Fix loop

Implemented in `.worktrees/query-builder-live` — shipped as one slice:
`.plans/2026-12-17-1300-query-builder-live-edit/proposal.md` (retired with the
slice) and `CHANGELOG.md` under 2026-12-17.

**Round 1 — the builder edits the stored query:** the panel seeds its draft
from the selected tab's stored AST, every edit live-previews in the results,
the labeled Apply-to-tab (dirty-gated, with Revert) commits, closing
discards, clearing every condition commits the unspecified query. Plus the
owner's row-chrome rulings: the TYPE slot is an editable dropdown (a kind
change rebuilds the row, clearing operator/value) and the row's dropdown
triggers step down to the compact `--height-md` register.

**Round 2 — the row contract (W4):** the owner called the row layout broken
— one condition wrapped into three ragged lines. The row is now ONE visual
line by contract (`nowrap`, value column shrinks first, pill cluster
collapses behind an explicit "+N" expansion pill, type/operator truncate);
the fat 3-icon target-mode switcher retired into a compact Manual/Query/Self
dropdown; the single designed fallback at ≤28rem containers drops the value
column to a full-width second line. No horizontal scroll at any width.

Post-fix captures (test workspace, law 8; probe data deleted after): 1 the
block at rest · 2 the builder open seeded · 3 the dirty draft live-previewing
with the labeled Apply/Revert · 3b the narrow fallback at 390px · 4 the
committed query driving the results.
