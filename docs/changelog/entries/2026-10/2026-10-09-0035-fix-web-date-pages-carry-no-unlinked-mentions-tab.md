- **fix(web): date pages carry no Unlinked mentions tab.** The whole
  deterministic day/month/year family drops the Unlinked mentions tab from
  the bottom references strip: the literal date text
  those pages accumulate is noise, never a discovery surface — a date page's
  strip shows Backlinks only, and hides entirely when it has none. The
  unlinked count read (a full FTS pass per render) is skipped for date pages
  too — the journal feed renders one embedded day page per entry. Ordinary
  pages are unchanged (both tabs always show once the strip renders).
  Verified: web suites green.
