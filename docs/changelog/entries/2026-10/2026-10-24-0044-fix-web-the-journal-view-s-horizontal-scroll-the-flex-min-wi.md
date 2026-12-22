- **fix(web): the journal view's horizontal scroll — the flex min-width
  trap.** `.journals-body` and `.journals-list` are
  flex children without `min-width: 0`, so the row would not shrink below
  the feed's intrinsic content width and the view scrolled horizontally.
  Both gain `min-width: 0` (the panel already carried it); content wraps
  inside the entries' centered measure as designed.
  - **Verification**: browser-verified — the calendar-panel probe now
  opens the Journal and asserts `scrollWidth <= clientWidth` (1326 = 1326
  on the test workspace); the css-token-drift + journals suites green.
  Deployed: verify-min VERIFY-PASS.
