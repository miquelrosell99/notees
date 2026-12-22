- **refactor(web): `displayNameForSettings` → `nodeDisplayName`.** The old
  name promised a settings-only helper; it is the general setting-aware
  display-name funnel for a node — the dateFormat device setting applied to
  date pages, everything else deferring to the domain's `deriveDisplayName`
  (title-is-content) — and titles, table cells, breadcrumbs, the palette,
  exports, and the new sidebar list labels all read through it (the wrong name invited wrong uses). Pure identifier
  rename, zero behavior change (106 references across 33 files, all in
  apps/web). Verification: `pnpm typecheck` clean repo-wide; `pnpm test`
  green. No redeploy — no runtime delta.
