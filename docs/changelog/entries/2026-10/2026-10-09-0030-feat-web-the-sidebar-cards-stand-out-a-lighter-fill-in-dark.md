- **feat(web): the sidebar cards stand out — a lighter fill in dark — and
  the footer retires from the card bottom to become the context column's
  bottom section.** (1) New token `--color-sidebar-card` (variables.css):
  light keeps the main card's own surface; dark steps one tone LIGHTER
  (`--color-surface-container-highest`, accent-washed graphite) so the
  nested cards read against the near-black surface — the rest of the card
  element is unchanged (hairline frame, `--shape-card` radius,
  `--shadow-elevation-1`). (2) The card-bottom bar (word count +
  Created/Updated stamps) is deleted from the middle column — it overlapped
  the sidebar cards — and moves into `.nt-page-context` as its bottom
  section (`.nt-page-context__footer`, `margin-top: auto` pins it to the
  card bottom; the panelled footer neutralizes the compact layout's sticky
  + full-bleed insets and rides transparent over the sidebar card).
  Compact surfaces (class pages, peek cards) keep the footer at the card
  bottom — they have no context column. Docs: `docs/ux.md` +
  `docs/usage.md` (footer location + context-column contents). Verified:
  web build green, web suites green; verified live with a probe against the
  redeployed stack (computed styles + screenshots, dark and light).
