- **fix(web): the card's breadcrumb row starts at the card's top-left.** The card's Breadcrumbs instance had copied the sidebar
  card's `anchor="right"` — the trail hugged the row's right edge instead of
  starting at the left corner (owner screenshot). The anchor prop drops; the
  component's default left packing applies. **Verification:** `pnpm
  typecheck` + the view-modes suite green (35).
