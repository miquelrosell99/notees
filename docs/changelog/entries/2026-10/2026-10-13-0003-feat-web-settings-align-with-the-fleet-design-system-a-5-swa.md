- **feat(web): settings align with the fleet design system — a 5-swatch accent
  picker, a 4-option theme control, and a deep-linkable full settings page at
  /settings/<section> beside the slimmed quick-tweaks modal.**
  (1) **The accent picker is exactly five curated presets** — Margin Green
  (default), Monochrome, Brown (#a16b45), Teal (#1fbdad), Purple (#8c47d1) —
  replacing sage/rose/navy and retiring the custom color wheel together with
  its `--color-accent-custom` plumbing (variables.css, deviceSettings.ts, the
  index.html bootstrap, the drift-gate allowlist). Dark variants are the light
  value lightened ~L+20% (the copper precedent) and every on-accent foreground
  is computed per pair against WCAG ≥4.5:1 — margin 7.48/6.88, monochrome
  15.81/16.57, brown 4.70/8.09 (brown-light pairs with black — white lands at
  4.46), teal 8.16/12.46, purple 5.33/8.12 (light/dark). A stored retired
  preset falls back to Margin Green on the next apply — device-local, no
  migration. (2) **The theme control is one 4-option segmented control** —
  Light / Dark / OLED / Auto over the unchanged `notees.settings.*` keys
  (Light→theme:light; Dark→theme:dark,oled:false; OLED→theme:dark,oled:true;
  Auto→theme:system,oled:false) — replacing the 3-icon picker and the separate
  "Pure Black" toggle; a stored system+OLED combo resolves to Dark on the next
  save (no migration). (3) **User Settings is now two surfaces**: Ctrl/Cmd+,
  and the sidebar gear open the quick modal (theme, accent, focus mode, and an
  **Advanced settings →** row), and the eight full sections
  (appearance/editor/general/sync/account/security/support/about) live on a
  full settings page in the PageCard slot with a sidebar section nav (a
  horizontal scroll row on narrow widths), rendered behind the same
  session/offline gate as the modal. (4) **/settings/<section> routes ride the
  existing pushState/popstate seam** — deep links boot straight into the
  section, section nav pushes state, back/forward swaps sections, unknown
  sections land on appearance, and hub/node navigation leaves the route.
  Verified: `pnpm typecheck` + `pnpm test` green (1496 web tests)
