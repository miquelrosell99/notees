- **fix(web): the property value popups stop bleeding the page through —
  both pickers portal to the body, viewport-fixed; the stray hairline
  between a block and its children is gone; the property icon names its
  default-sourced value.** (1) The block-row property icon popover
  (`PropertyIconButton`) and the metadata select picker
  (`SelectionPropertyControl`) rendered in-flow absolute — inside stacked/
  transformed contexts the page content painted over their surface, the
  "transparent popup" the owner caught on the graph. Both now ride the
  established `useViewportPosition` pattern (body portal, fixed position,
  viewport flip + clamp) — the same mechanism the date picker uses.
  (2) The 1px line under metadata-carrying blocks was the per-block
  collapsed `Metadata` section's `border-top` (`.node-view-section`'s
  divider read as a stray hairline between a block and its children,
 ) — in-flow block metadata no longer draws the top
  divider; page-level sections keep theirs. (3) The effective-value
  semantics the owner asked about already hold — `effective = authored ??
  winning binding's defaultValue`, derived never stored
  (`packages/store/src/effective.ts`) — but the Task class's bindings carry
  no defaults, so unset status reads as unset; the property icon's tooltip
  now names default-sourced values (`Status: Backlog (default)`, the same
  hint the metadata table carries). Verified: the property icon / block
  metadata / properties panel / property view suites green; the hairline
  and popup fixes confirmed by Playwright probes against the live stack
  (the exact node from the owner's screenshot: zero border candidates
  after the fix path, scratch fixtures trashed).
