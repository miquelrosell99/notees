- **feat(web): no section header counts anywhere — the active tab's badge is
  the one count, and every section counts the same way (displayed nodes).**
 
  a visible section already says it holds SOMETHING, and the hosted tab
  bar's active-tab badge names the number dynamically — so the
  NodeViewSection/Section header count badge DIED everywhere. The count
  prop and `.node-view-section__count` register are gone; every call site
  (system sections, classed nodes, class properties/templates, metadata
  panels, graph rail, calendar day sections, TOC) stops passing one. The
  eager reads that ONLY fed badges are dropped; the eager reads that GATE
  (hide-when-empty, the empty-starts-expanded states) stay — they answer
  "is there anything", never display. The block-level backlink gutter
  badge is untouched (a row affordance, not section chrome). The tab badge
  semantics are unchanged: the open tab's displayed row count.
  - **Files**: `apps/web/src/features/page-sections/NodeViewSection.tsx` +
    `.css` (the count prop + register removed), `apps/web/src/ui/Section.tsx`
    (the `badge` prop removed), and every call site: `SystemSections.tsx`,
    `CollectionSection.tsx`, `CommentsSection.tsx`, `CreatedSection.tsx`,
    `lassedNodesSection.tsx`, `PropertyDefinitionsSection.tsx`,
    `emplatesSection.tsx`, `xtendedBySection.tsx`, `PropertiesSection.tsx`,
    `PropertiesSidebar.tsx`, `PropertyView.tsx`, `GraphView.tsx`,
    `DayPageSections.tsx`, `sidebarSections.tsx`; `docs/features/links.md` +
    `queries.md` follow.
  - **Verification**: `pnpm --filter @notees/web typecheck` and the full web
    suite green.
