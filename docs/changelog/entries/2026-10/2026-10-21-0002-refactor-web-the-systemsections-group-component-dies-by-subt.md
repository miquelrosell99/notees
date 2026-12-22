- **refactor(web): the SystemSections group component dies by subtraction —
  Child pages / Backlinks / Unlinked mentions become self-gating descriptor
  sections (the 2026-10-20 follow-through).** Yesterday's ruling retired the
  wrapper chrome, the all-empty gate, and the single-boundary hairline; the
  group COMPONENT survived one day as a pure mount site. It is gone: the
  three system sections are exported self-gating components (the
  ExtendedBySection pattern — eager count read, `null` at 0, then the lazy
  section mounts; each owns its hide-when-empty ruling, its hooks, its
  FilterQuery), and every variant's `systemSections` list places them as
  DATA (`pageVariant.ts`): plain pages carry [Child pages, Backlinks,
  Unlinked mentions], the class page prepends Extended by (the old mount
  order preserved), and the date family carries [Child pages, Backlinks] —
  the date-page ruling gains a cleaner mechanism: the descriptor OMITS the
  unlinked spec, so neither the section nor its FTS count mounts there at
  all (the old runtime gate forced the count to 0 inside the group; the
  exception becomes spec absence). `embedded` (read-only feeds: no Child
  pages create action) threads through the variant render context — the
  old `<SystemSections embedded>` prop's only payload. PageView loses both
  `<SystemSections/>` mounts and the import; the whiteboard branch's stack
  and the main stack render `variantSystemSections` alone. No visible
  behavior change: same sections, same order, same gates, same focus-mode
  and preview guards — the seams move, the surfaces don't.
  `SystemSections.tsx` (the three sections + module doc re-anchored;
  `ReferenceList` stays exported for the block-level backlink gutter — its
  import path is unchanged), `pageVariant.ts` (the specs, the `embedded`
  context field, the date omission), `PageView.tsx` (mounts + context).
  Full gate green.
