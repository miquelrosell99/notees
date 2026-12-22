- **feat(web): the events element relocates to the Journal's side panel —
  the grid is the calendar's agenda; the journal owns the day-page context
.** The calendar view's right
  panel was duplicating both the main grid (mini-month) and the agenda
  (the events element) — the Google/Apple register is ONE full-view
  calendar plus a navigator. The calendar's panel now carries only the
  mini-month (select a day; the month/year titles open the date-chain
  pages); the events element — the day/week/month zoom over the event
  family, grouped by containing page with breadcrumbs — moves to the
  Journal, extracted as the standalone `EventsPanel` component, stacked
  under a mini-month in a new `journals-panel` column. The journal is
  where the events list earns its depth: picking a day in the panel's
  mini-month **scroll-navigates the feed to that day page, materializing
  it through the same journal-gated ensure as the Today jump** when it
  doesn't exist yet (a `focusIso` anchor override generalizes the
   today-jump machinery; Today clears it). The
  events element's calendar-view state/CSS retire with the move
  (`eventRowsForDays` stays — the grid blocks' read model).
  - **Verification**: journal specs (panel renders mini-month + events;
    a mini-month pick re-anchors the feed; a pick on a missing day
    materializes the page and navigates) + the calendar suites rewritten
    against the grid — full gate below. Deployed: verify-min VERIFY-PASS
    + the calendar-panel probe (grid + mini-month, no events element,
    ladder at Month) green.
