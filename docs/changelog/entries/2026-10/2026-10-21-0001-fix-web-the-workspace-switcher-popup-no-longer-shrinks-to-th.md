- **fix(web): the workspace-switcher popup no longer shrinks to the trigger's
  width.** The panel was stretched to the sidebar trigger (`left: 0; right:
  0`), so on a narrow sidebar the search input, the badge + per-row gear, and
  the "Manage workspaces" footer cramped or wrapped. It now carries
  `min-width: 16rem` (the same floor `TemplateListPopup` uses) and grows past
  the trigger when needed. Verification: `pnpm build` in `apps/web`.
