- **fix(web): NodeCard chrome polish — the rail top bar loses its surface,
  the header trail hugs the collapse chevron, and the actions popup steps
  up off the card.** Three owner-caught visuals: (1) the rail's top bar is
  background-less chrome now — the Add / Clear-all ghost buttons ride the
  canvas directly instead of inside a surfaced strip that repeated the
  card shape. (2) The breadcrumb trail no longer stretches the whole header
  width (the flex-grow pushed it away from the chevron toward the actions):
  it sizes to its content and hugs the collapse chevron, and the actions
  pin right via their own auto margin — the right-anchored occlusion
  survives (under shrink the upper parents still clip behind the lead "…",
  the current levels stay). (3) The three-dot popup shipped the kit Card's
  DEFAULT surface — the same step as the card, invisible against its
  header; it now rides `surface-container-high` + the elevation-2 shadow
  (the ContextMenu precedent), with a specificity-proof selector. Docs in
  the same pass.
