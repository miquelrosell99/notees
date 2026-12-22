- **fix(web): the SPA stops serving stale app versions after a redeploy —
  index.html is never cached, hashed assets are immutable.** 
  2026-10-20: "I redeployed and still see the old checkbox" — the
  deployed image WAS the new build (bundle verified: `rounded-shape-md`
  present), but nginx served `index.html` with only Last-Modified/ETag,
  so browsers heuristic-cached it for hours: a stale index pins the OLD
  hashed CSS/JS URLs and the user runs the pre-deploy app no matter how
  many redeploys ship. `nginx-spa.conf` now sends `Cache-Control:
  no-cache` on the SPA shell (ETag 304s keep reloads cheap) and
  `public, max-age=31536000, immutable` on `/assets/*` and the sprite
  (content-hashed — a new build is a new URL). Verified on the running
  container: all three headers correct. One hard refresh is needed now
  to drop the already-cached shell; every future redeploy lands on a
  plain reload. (Also that session's store refactor has since landed —
  its changelog entry follows.)
