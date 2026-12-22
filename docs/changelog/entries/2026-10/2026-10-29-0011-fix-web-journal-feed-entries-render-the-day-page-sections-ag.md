- **fix(web): journal feed entries render the day-page sections again —
  Tasks / Dated / Created.** `PageView` suppressed both `DayPageSections`
  and `CreatedSection` on embedded renders (the Oct-4 ruling assumed the
  feed "already sits on aggregation surfaces"); the journal is the day-page
  context and renders nothing else, so every entry showed less than the
  full page view. The gate drops to `!preview` (the preview seam still
  carries no aggregations); the month/year Created section inherits the
  same correction. Verified: new journals-view test (a feed entry renders
  the Dated/Created headers and lists their rows on expand); journals-view
  suite 14 green.
