- **refactor(web): day selection retires from the time grid (the owner's
  post-mortem); agenda day headers gain the hover open-page arrow.** (1) "Why would we want full day column selection?" —
  honest answer: inertia from the mini-month era, when selection WAS the
  navigation; in the grid register it answers a question nobody asks
  (Google's week view selects nothing). The time-grid header is no longer
  a selection target (the number just opens the day page); the anchor day
  survives INTERNALLY — the period navigator, Jump-to-today, and the
  /calendar/<zoom>/<iso> URL keep feeding it. (2) The agenda's day group
  headers wear the journal-feed hover-reveal register: an open-page arrow
  (visible on hover/focus on fine pointers, always on touch) opens that
  day's page, chain ensured.
  - **Verification**: web suite green (the header spec flips to the
    no-selection register; a new agenda-arrow spec pins the open).
    Deployed: verify-min VERIFY-PASS + the panel probe green.
