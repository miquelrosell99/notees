- **fix(web): breadcrumbs drop the self crumb — the trail is ancestors only
.** The breadcrumb trail no longer appends the current
  node as a highlighted trailing crumb: the page header already names the
  page, so the crumb duplicated it (and duplicated it a second time in the
  right-anchored card header and the clipped-trail popup). The `showCurrent`
  prop retires with it; the parent-edit gestures are untouched — the direct
  parent crumb still carries the chevron/right-click menu editing the page's
  own parentage, and a parentless page still offers only "+ Add parent".
  **Verification:** `pnpm typecheck` green; web suite green (the touched
  breadcrumb specs re-verified in isolation after two unrelated timeout
  flakes under full-suite load).
