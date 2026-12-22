- **fix(web): the fleet Button is the rounded square again — the visible-box
  reset lost its specificity race.** the topbar
  buttons "are no longer a square with rounded corners". Measured live with
  a geometry probe: every fleet Button rendered 32x48 — `w-icon-only-
  visible-sm` (32px) wide but `min-h-touch` (48px) tall, a portrait
  rectangle. Cause: 146dd7623 widened the visible-box reset from
  `.btn.btn--icon-only` (specificity 0,2,0) to `.btn` (0,1,0) — the same
  specificity as the `.min-h-touch` utility, which wins the source-order
  race (the utilities are emitted unlayered, so the "unlayered beats
  layered" assumption in the old comment did not hold; the pre-change
  specificity edge was doing the real work). The reset is `.btn.btn` now —
  (0,2,0), beating the utility while keeping the reset on EVERY button
  (text buttons included). The 48dp floor lives on, unchanged, as the
  invisible hit-area overlay.
  - **Files**: `apps/web/src/components/ui/fleet/Button.css` (the doubled
    class + the corrected measured-live comment).
  - **Verification**: `node scripts/screenshots/button-shape-probe.mjs`
    against the rebuilt stack — topbar buttons measure 32x32,
    border-radius 6px; `pnpm typecheck` + the apps/web suite green.
