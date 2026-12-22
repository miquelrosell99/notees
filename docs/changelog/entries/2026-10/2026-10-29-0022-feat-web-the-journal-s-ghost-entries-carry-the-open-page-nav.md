- **feat(web): the journal's ghost entries carry the "Open page" navigate —
  navigating a ghost day realizes it.** The virtual entry's title row now
  wears the written entries' own Open-page button (the PageChrome embedded
  register + the title-row hover reveal, both already in place): the click
  journal-gates `ensureDateChain` and opens the full page view — the day
  is born on navigate (scaffolding only, no content block; the ghost add
  row remains the write path that lands a ready block). Pure scrolling
  (reload, Today, mini-month picks) still creates nothing. Verified: new
  journals-view test (materialize + onOpenPage + zero children);
  journals-view suite 19 green; typecheck green.
