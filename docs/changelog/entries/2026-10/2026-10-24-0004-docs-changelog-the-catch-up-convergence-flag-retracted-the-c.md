- **docs(changelog): the catch-up convergence flag retracted — the clean
  repro converges.** The 2026-10-22 Today-jump entry flagged a possible
  convergence gap (a fresh-boot browser seemingly holding a soft-trashed row
  the server had permanently deleted). The clean reproduction shows none:
  with NO browser connected, a node created then permanently deleted via the
  API; one fresh-profile browser booting afterwards converges — the ghost is
  absent from the Pages hub AND a direct navigation to its id renders the
  missing-page state (the local store has no live row). The original
  observation was an artifact of interleaved probing (API purges racing
  already-open browser sessions before their realtime/catch-up delivered).
  No sync-layer follow-up needed.
