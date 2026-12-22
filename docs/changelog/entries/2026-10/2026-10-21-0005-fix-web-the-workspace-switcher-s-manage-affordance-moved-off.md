- **fix(web): the workspace-switcher's Manage affordance moved off the
  duplicated cog, and the per-row cog stopped reserving space.** The popup
  footer (cog icon + "Manage workspaces") is gone — that cog duplicated the
  per-row settings gear and read as workspace settings. Manage Workspaces is
  now an icon-only sliders button (`mdi-tune`, the "configure this set"
  glyph) on the right of the popup's search row, keeping the same accessible
  name so the settings-modals test only needed its title updated. Separately,
  the per-row settings cog was always rendered (28px, `opacity: 0`), quietly
  truncating every workspace name to make invisible room; it now collapses
  to `width: 0` with an overflow guard and grows to 28px on row
  hover/focus-within. Verification: `pnpm build` in `apps/web`; the 28
  settings-modals tests pass.
