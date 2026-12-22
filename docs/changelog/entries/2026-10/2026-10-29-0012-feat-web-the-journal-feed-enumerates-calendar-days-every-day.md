- **feat(web): the journal feed enumerates calendar days — every day
  renders an entry, realized or virtual (the permanent-address model).**
  The feed no longer lists existing day pages; it renders a contiguous
  window of days anchored on today (the bottom sentinel grows the past
  unbounded; future realized pages ride above), where a realized day
  renders its full embedded page view and an unrealized day renders a slim
  virtual entry — the same date header plus one muted start affordance
  that materializes the node (journal-gated `ensureDateChain`), or a
  restore affordance for a pre-lock trashed day. Navigation — Today, the
  mini-month pick — became pure state moves: the anchor is present by
  construction, one layout effect scrolls on anchor change, and NO
  navigation materializes a node (the pendingJump machinery and the
  empty state died with the existence-gated model). The mini-month's
  has-note dot reads live pages only. Verified: journals-view suite
  rewritten to the day-window model (15 tests: window contiguity,
  virtual/realized mixes, pick-navigates-without-creating,
  start-affordance materializes, Today display-only, trashed-day restore,
  wire-delete lock) — green with the day-features suite.
