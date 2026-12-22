- **fix(web): unchecked boolean property checkboxes are visible on the
  panel card again.** The catalog checkbox border rides `border-outline`,
  tuned against the app surface — one tone darker than the sidebar card
  fill (`--md-sys-color-sidebar-card`), so the FALSE state blended into the
  card (reported on a `libro` page's Consumido/Consumiendo rows). The
  metadata panels now pin the unchecked border to on-surface-variant (70%)
  and keep the fleet hover contract (`border-primary`). Both panels (the
  properties sidebar and the in-flow metadata table) ride the same
  `.nt-property-boolean` hook. Verified: visual + full gate green.
