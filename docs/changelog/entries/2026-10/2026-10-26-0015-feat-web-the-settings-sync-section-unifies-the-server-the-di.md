- **feat(web): the settings Sync section unifies the server, the disconnect
  action, and a remembered-servers radio list.**
  The Sync Server card now carries everything in one surface: the current
  server with its reachability, a vertical radio list of every sync server
  address the device remembers (`notees.settings.knownSyncServers`,
  device-local like the rest of the remembered session — the current server
  is remembered on first sight so it survives a later disconnect, and a
  successful **Connect to a different server** joins the list), and the
  danger **Disconnect** button (the old standalone Disconnect section
  retires). The current server always leads the list and is flagged with a
  **Current** pill; each row's trash icon forgets that address, and the
  current server's trash IS the disconnect flow — the same confirmed
  sign-out. Choosing another remembered server runs the same connect path
  as the URL probe. Compose from fleet primitives only (`RadioGroup`/`Radio`,
  `Pill`, ghost icon-only `Button`, token-only CSS in `SettingsPage.css`).
  Docs: `docs/features/offline-and-sync.md` (Settings → Sync rewritten).
  Verified: `settings-page.test.tsx` grows six specs (list order + flag,
  device-local remember, radio-list connect, per-entry trash, current-row
  trash as confirmed disconnect, typed-URL remember); `pnpm typecheck` +
  `pnpm test` green.
