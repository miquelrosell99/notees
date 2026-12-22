- **fix(web): the block row's "+ Add class" pill stops reserving a permanent
  gap.** the icon-only add pill rides the chips
  hover-reveal contract (`Pill.css` fades it out until the chips group is
  hovered), but opacity-hiding still occupies its flex slot — a permanent
  gap after the last class pill in the block row's right-hand column,
  pushing the backlink toggle away from the row-end group. The block-row
  override collapses the hidden pill entirely (`display: none`), so the gap
  exists only while the classes list is hovered; `:focus-within` keeps the
  pill reachable and revealed on keyboard entry, and an expanded class
  picker keeps it in flow because the anchored `NodeSelector` re-measures
  its anchor on scroll (a collapsed anchor would jump the popup). The rest
  of the metadata surfaces (page header, tags, aliases, property cells)
  keep the opacity-only contract untouched.
  - **Files**: `apps/web/src/ui/app.css` (the scoped rules beside
    `.nt-block-classes`), `docs/features/pages.md` (the block-row column
    contract clause).
  - **Verification**: `pnpm typecheck` + the apps/web suite green.
