- **feat(web): the collapsed-block count pill reads "+N".** The additive
  plus disambiguates the bare number from the app's numbered-list markers
  (`1.` / `a.` / `i.` render in the same bullet position on list-styled
  blocks) and reads as "N more inside" at a glance; the tooltip keeps the
  words ("N blocks inside"). Verified: collapsed-count tests updated and
  green, live probe PROBE-PASS, verify-min VERIFY-PASS.
