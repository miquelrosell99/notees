- **fix(web): one corner radius for every text button — the md/lg sizes drop
  from 16px to the shared 12px.** The 16px `--shape-button-large` token made
  big text buttons ("Resync now", dialog actions) read nearly pill-shaped
  against the rest of the chrome, while square icon-only buttons sat at
  6–12px; the two no longer looked like one family. All text-button sizes
  (base/xs/sm/md/lg) now use `--shape-button-small` (12px), icon-only sizes
  keep their per-size radii, and the now-unused `--shape-button-large` token
  is gone (its only consumers were the two md/lg rules). Verified:
  `css-token-drift` gate green, full suite green.
