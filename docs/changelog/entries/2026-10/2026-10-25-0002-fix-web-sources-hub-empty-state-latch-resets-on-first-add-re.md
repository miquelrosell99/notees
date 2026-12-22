- **fix(web): Sources hub empty-state latch resets on first add (review
  follow-up).** The `libraryEmpty` latch in SourcesHub never reset — the
  effect returned early when rows appeared without `setLibraryEmpty(false)`
  (pre-existing, moved verbatim by the shell lift), so adding the first
  source to an empty library kept the "No sources yet" pane until a
  remount. The early return now resets the latch; new test: empty library
  → first add through the client → the row renders in place, no remount.
  Gate: the six sources suites 71/71 + `tsc --noEmit` green.
