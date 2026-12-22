- **fix(web,export): the export block zone loads child blocks recursively and
  excludes main nodes at every level — and a page parented under a block is
  hoisted into the child-page list instead of silently dropped.** Verified
  the semantics across every export path: the markdown bundle nests inline
  blocks to arbitrary depth in the page file (pinned by a package spec) with
  child pages filed separately, never as bullets; the PDF body recurses the
  inline zone with main nodes filtered per level (pinned by a component
  spec), and its end list now walks through inline blocks for main
  descendants (`childPagesOf`) so a page nested under a block still appears
  as a titled entry instead of vanishing between the zones. Verified:
  packages/export 236 tests green, web export-pdf 16 green.
