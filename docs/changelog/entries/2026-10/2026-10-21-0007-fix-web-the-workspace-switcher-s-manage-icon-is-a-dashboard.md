- **fix(web): the workspace-switcher's Manage icon is a dashboard grid, not
  sliders.** `mdi-tune` described configuring; the Manage Workspaces view is
  a responsive card grid of workspaces, so the affordance now previews the
  destination with `mdi-view-dashboard-outline`. The plain
  `mdi-view-grid-outline` was not an option — `CardsView` already spends it
  as the grid-view mode toggle, where it would have read as a view switch.
  Verification: `pnpm build` in `apps/web`; the 28 settings-modals tests
  pass.
