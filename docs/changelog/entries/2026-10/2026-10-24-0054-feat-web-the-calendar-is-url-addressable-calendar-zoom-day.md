- **feat(web): the calendar is URL-addressable — `/calendar/<zoom>/<day>`
.** The calendar's zoom and
  selected day ride the URL: `/calendar/day`, `/calendar/week`,
  `/calendar/month`, `/calendar/year`, `/calendar/agenda`, optionally with
  the selected day in the path (`/calendar/week/2026-10-20`). Parse: boot
  and back/forward deep links set the view's zoom + day from the path —
  valid zooms only (anything else falls back to the bare-calendar default:
  the `calendarZoom` device setting, then month) and a malformed/absent iso
  is ignored (today). Set: a **zoom change pushes** history
  (`/calendar/<newZoom>/<selectedIso>`); a **selected-day change replaces**
  the current entry (day picking never spams history) — the in-app nav
  stack's current slot follows the replaced URL so the top-bar arrows stay
  consistent. The `calendarZoom` device setting still updates on every zoom
  change (it fills the bare-path default) — the URL wins whenever present.
  The seam: `routing.ts` owns the pure path logic (`CalendarZoom`,
  `calendarRouteFromPath`, `pathForCalendar`, `calendarPeriodTitle`, the
  tab-title's calendar branch); the App owns the parsed `calendarRoute`
  state (boot-initialized, set by `popStateNavHandler`'s new
  `setCalendarRoute` seam on every landing, cleared by every other
  navigation funnel) and `navigateCalendar` (push via `pushNav`, replace via
  `history.replaceState` + the stack-slot rewrite); `CalendarView` derives
  its zoom from the route (device setting as the bare fallback), re-syncs
  the selection when the route changes underneath the mounted view (live
  back/forward, no remount), claims a bare/invalid calendar URL once with a
  replace (the sidebar entry lands on `/calendar/<deviceZoom>/<today>`),
  and hands its tab title up while mounted — "October 2026 — Calendar" for
  the month, "Week of 19 Oct – 25 Oct — Calendar" for the week, the
  formatted day for Day, the visible period for Year/Agenda — cleared on
  unmount per law 9 (the App's single title writer). The sidebar Calendar
  row and the top-bar calendar popup keep working (they land on the bare
  path). Verified: `apps/web` suite green (calendar-routing spec: parse/
  build round-trips, invalid-segment fallbacks, the nav-parse branch, the
  popstate seam, the title register; CalendarView spec: route-derived
  zoom/day, push-on-zoom, replace-on-day-pick, live route-change restore,
  the title seam), the calendar-panel probe extended (URL claim after the
  sidebar entry + a `/calendar/week/2026-10-20` deep link boot in the same
  auth context asserting the week grid and the selected 20th).
