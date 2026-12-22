- **refactor(web)!: the color system is single-track Material You — every
  color token is a `--md-sys-color-*` role, and the selected accent IS the
  primary role (derived, not duplicated).** The old dual-track palette (a
  fixed monochrome `--color-primary*` family beside a user-selectable
  `--color-accent*` family) meant active states could render in an
  accent-independent color (the settings nav's "weird" active tab). Now:
  the five `[data-accent]` presets set ONLY `--md-sys-color-primary` +
  `--md-sys-color-on-primary`, and `primary-container`,
  `on-primary-container`, `primary-hover`, `primary-pressed`, and
  `inverse-primary` derive from them via `color-mix` in the theme blocks —
  one source of truth per theme, the Material You dynamic-color model with
  the curated seed standing in for wallpaper-derived color. The entire
  accent token family is gone (`--color-accent*`, `--color-on-accent`),
  the legacy bare color aliases are deleted (`--accent-color`, `--surface`,
  `--text-secondary`, … — ~65 indirections; their ~14 real consumers now
  reference the canonical role), and every remaining `--color-*` reference
  across ~143 files (CSS, TS `getComputedStyle`/string readers, test
  expectations) was renamed to `--md-sys-color-*`. Also swept: two sizing
  tokens that wrongly carried a `--color-` prefix (`--color-btn-size-*` →
  `--btn-size-*`), the duplicate `--shadow-inset-accent-ring` (→
  `--shadow-inset-primary-ring`), and the dead `--color-accent-subtle`.
  The settings accent picker is unchanged behaviorally (swatch previews
  still preview each preset; the monochrome preview keeps its
  theme-constant token, renamed `--md-sys-color-swatch-monochrome`).
  Note: `colorPresets.ts`'s legacy-var fold now matches
  `var(--md-sys-color-preset-*)` — safe because the 2026-10-03 migration
  rewrote all stored data off the retired `var(--color-preset-*)`
  encoding. Web-only CSS/token rename — no wire/store/sync touch, no
  client lockstep. **Verification:** `pnpm install && pnpm -r build &&
  pnpm typecheck && pnpm test` green in the worktree (protocol 366,
  domain 80, export 240, store 552, sync 25, query 203, server 231, web
  1645 — the css-token-drift gate passes against the new namespace), plus
  the four zero-residue greps (`--color-`, bare aliases,
  `--shadow-inset-accent-ring`). Docs: the ui-primitives law gains the
  Material You color-role rule (renumbered 1–6).
