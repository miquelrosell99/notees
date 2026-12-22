- **fix(web): the date-chain ensure resurrects trashed chain nodes — the
  journal's Today jump second root.** The live investigation of the owner
  bug (Jump to today landed on the 18th) found a second, deeper root
  alongside the missing-page one: `ensureDateChain` treated a TRASHED day
  page as "existing" — `getNodeRaw` reads rows regardless of active state,
  while every listing read filters `is_active = 1` — so the ensure no-op'd,
  no notification fired, and the journal could neither show today nor
  recreate it. Now each chain level is restored when present-but-inactive
  (`object.restore` — a no-op on live nodes, log-order LWW over the earlier
  delete), so the ensure's contract is honest: the chain for a date exists
  AND is live.
  - **Verification**: the journals suite green (8 tests, both Today-jump
    roots pinned); `pnpm typecheck` clean; probed live on the running stack
    (test workspace) — with today's page trashed the click restores it and
    the 22nd's header lands at the top of the feed.
  - **Flagged for a future slice**: the live probe also showed a browser
    worker holding a soft-trashed row that the server had since
    permanently deleted, within a fresh boot's catch-up — a possible
    convergence gap around today's epoch-bumped migration; the journal no
    longer trips over it, but the sync layer deserves a look.
