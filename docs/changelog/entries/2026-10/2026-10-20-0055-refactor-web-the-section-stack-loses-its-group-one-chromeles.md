- **refactor(web): the section stack loses its group — one chromeless
  container, a hairline per section, no group-level hiding.** The page-bottom sections ran two visual systems: the
  system sections (Child pages / Backlinks / Unlinked mentions) stacked
  hairline-free inside the `.nt-page-sections` wrapper — one boundary
  hairline, borders suppressed, an all-empty gate whose only job was
  protecting that wrapper — while every other section (Classed nodes,
  Created, the date aggregations, Extended by) rode bare with its own
  hairline. The split forced duplicated separation chrome and already
  shipped one bug (the class page's first section hugging the ghost row,
  fixed this morning). The ruling: the group owns nothing. The sections now
  mount inside a single `nt-page-section-stack` container that is pure
  presentational anchor — no hairline, no margin of its own, no gap, no
  hide. Each section's own top border IS its separator (it renders iff the
  section does, so "is there anything to separate?" stops being a
  question), and one CSS rule (`.nt-page-section-stack >
  .node-view-section { margin-top: spacing-4 }`, margins collapsing
  between siblings) spaces the survivors — ghost row to first section and
  section to section read the same. The system sections' all-empty gate
  and the `.nt-page-sections` wrapper are gone (an all-empty render is
  visually nothing either way); the morning's `.nt-variant-sections`
  wrapper is subsumed. DayPageSections' container div rides the stack slot
  explicitly (its inner sections keep their own rhythm); the whiteboard
  branch's sections ride a stack container too. Focus mode's ruling is
  unchanged (Classed nodes stays, the system sections step aside — the
  guards live inside the container, one per family). Sections outside the
  page flow (side panel, graph cards) are untouched. `PageView.tsx` (the
  stack mounts), `SystemSections.tsx` (gate + wrapper die; comments
  re-anchored), `SystemSections.css` (wrapper chrome deleted, the stack
  rule), `NodeViewSection.css` (the spacing comment re-anchored: spacing-2
  is the header's under-hairline clearance; the hairline is the section's
  own border), `focus-mode.test.tsx` (asserts no section renders inside
  the always-mounted chromeless stack). Structural follow-up, deliberately
  deferred while the parallel session's collection refactor is in flight:
  descriptor-ize the three system sections out of `SystemSections.tsx`
  into the variant's `systemSections` list (Extended by already rides it)
  so the component itself can die by subtraction. (Gate note: the gate is
  red from the parallel session's in-flight breaking property-scope slice —
  `packages/store/src/appliers.ts:1918` on typecheck, `no such column:
  cp.default_value` across ~15 web test files — unrelated and untouched;
  every test exercising the changed files passes: `focus-mode` 7/7 with the
  re-anchored assertion, `dates` 20/20.)
