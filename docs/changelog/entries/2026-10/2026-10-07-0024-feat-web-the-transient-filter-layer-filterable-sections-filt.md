- **feat(web): the transient filter layer — `filterable` sections filter
  their rows post-resolution/pre-windowing.** The section data contract
  (components/useSectionData.ts) gains the filter step: a `FilterSpec`
  applies to a section's resolved rows AFTER the lazy resolution, BEFORE
  the collection's windowing — windowing sees the filtered set (a windowed
  table renders the filtered window, never the first-N-then-filtered), the
  resolution cache is untouched (a spec change re-derives from the cached
  rows and re-runs no query — pinned by a spy assertion), and the eager
  count stays UNFILTERED: an active filter reads "0 of N" in the bar and
  the section never vanishes. **The FilterSpec is one grammar with the
  stored custom views** (components/filterSpec.ts): the documented flat-AND
  subset of the query AST as plain serializable data —
  `{ text?, classId?, propertyPredicates[], dateRange? }` — writing forward
  through `filterSpecToQueryAst` and reading back through
  `queryAstToFilterSpec` (an AST outside the subset reads back null, never
  a lossy default); a strict `parseFilterSpec` fails loud on unknown keys
  and bad shapes. The row predicate mirrors the compiler's scalar
  semantics over the effective-values read model: title substring,
  hierarchy-aware class membership (the class or anything extending it),
  property ops (numeric-when-numeric, the ISO-date arms matching node-typed
  values by their deterministic date id), the inclusive created window with
  `{today}`-style placeholders resolving on the run clock. **The bar
  chrome** (components/FilterBar.tsx + .css) rides each section's body top
  (the section header is a single button — no nested controls; the skin's
  CollectionSection gains the `filterable` prop + slot the same way) and
  composes kit primitives only: SearchField for text, the structured panel
  (class picker, property predicate rows, the created window with the
  placeholder datalist — the query-builder precedent) behind a toggle, the
  honest "N of M" count and a clear. **State is component state — one
  FilterSpec instance per section view/tab, lost on reload, nothing
  persisted.** Enabled on the three filterable sections: the linked-
  references (Backlinks) and unlinked-mentions tabs (per-tab instances — a
  switch never leaks a filter across) and the classed-nodes table (the
  section now resolves through the hook directly — the Section wrapper's
  load path cannot host a post-resolution step; chrome and contracts
  unchanged); every other section renders no bar. `SectionSpec.filterable?:
  boolean | FilterBarConfig` records the contract for the future stacks.
  **Verification:** `npx tsc --noEmit` clean; new suites
  `test/filter-spec.test.ts` (12) and `test/filter-layer.test.tsx` (7)
  green; the sections/windowing/class-view/view-modes/css-drift suites pass;
  the full web suite runs 1350 passed / 1 failed — the one failure is a
  shared exact tab-list assertion in `test/system-sections.test.tsx` that the
  concurrent stored-views slice's added Default tab breaks (not this slice),
  and the known query-builder-guard load flake passed both in the full run
  and isolated.
