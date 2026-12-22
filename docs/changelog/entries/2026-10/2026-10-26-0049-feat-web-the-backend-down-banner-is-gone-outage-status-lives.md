- **feat(web): the backend-down banner is gone — outage status lives on the
  avatar's sync badge, and a risk-gated lock replaces the banner→dismiss→lock
  ladder.** The
  `BackendUnavailableOverlay` escalation ladder (dismissible banner →
  full-screen lock on dismiss → non-dismissible persistent banner after the
  escape hatch) interrupted the shell on every outage however brief. Now the
  shell stays clean through short outages — the sync badge (red error state
  on the profile avatar's corner) plus the account popup's Sync entry carry
  the at-a-glance signal — and `BackendDownLock` renders the full-screen
  lock, with the same honest risk statement and "Continue anyway" escape,
  only once local work crosses into genuine risk: the outage has outlasted a
  10-minute grace window (routine restarts/deploys finish well inside it) or
  the local backlog (pending + failed ops) has crossed 200, either prong
  regardless of the other. "Continue anyway" acknowledges the risk once per
  outage and returns to the shell — there is no persistent-banner rung; the
  next outage is gated anew after recovery. Web-only surface (no wire/model
  change — no fixture gate). Component renamed
  `BackendUnavailableOverlay` → `BackendDownLock` (fleet barrel, AppOverlays,
  dedicated suite rewritten as `backend-down-lock.test.tsx`, the duplicated
  overlay block retired from `modals-overlays.test.tsx`); docs updated
  (`docs/features/offline-and-sync.md` ladder section, the
  `ui-primitives.md` feedback listing, the boot-flow comment). Verified by
  the rewritten jsdom suite (silent inside the grace window, immediate lock
  on backlog threshold, self-tripping lock at the grace boundary under fake
  timers, escape hatch, recovery reset) plus the repo gate.
