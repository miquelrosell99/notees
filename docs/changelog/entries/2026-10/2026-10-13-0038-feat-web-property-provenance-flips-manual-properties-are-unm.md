- **feat(web): property provenance flips — manual properties are unmarked,
  class-sourced ones wear a "C" badge.** The owner turned
  the marking scheme around: don't mark "manual" properties (the retired
  "unbound" pill), mark the ones that come FROM a class. Both properties
  surfaces (the panel's table + the sidebar's name rows, and the card's
  table with it) now render a single **C** badge (title "From a class") on
  rows whose effective value is class-sourced (`boundBy !== null` — an
  authored value on a bound schema or a derived default), riding the
  property-NAME cell (the earlier move — between label and value it grouped
  with the value); manual values carry nothing. The retired "default" pill
  folds into the same badge; the derived default's muted value color
  (`nt-property-default`) is unchanged. **Verification:** the panel and
  annotation specs re-pinned (manual rows unmarked; a bound default wears C;
  a surviving bound default keeps C after a class unassign while the
  unbound row stays bare); 100 tests green across the properties/card
  suites.
