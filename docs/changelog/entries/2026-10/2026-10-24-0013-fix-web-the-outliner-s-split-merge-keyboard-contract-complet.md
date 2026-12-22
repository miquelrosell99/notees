- **fix(web): the outliner's split / merge keyboard contract completes — the
  mid-text Enter split nests the tail as the FIRST CHILD when the block has
  children (the Roam rule; they stayed with the head only for the empty/end
  Enter), Enter with a selected range cuts the selection before splitting at
  its start (previously the range made the caret read as null and Enter fell
  into the end-of-block branch, silently dropping the split the owner reported
  as "not reliable"), and Delete at the end with NO next sibling merges an
  ONLY CHILD into the block (content splices at the caret, the child's
  children move up into its place, the child is deleted).** The Backspace
  merge guards (previous sibling / only-child-into-parent) already matched
  the ruling and are now pinned by tests. All eight gestures are covered by
  new `outliner-editor` cases: mid-text split with children (tail lands
  before the existing first child), end-Enter with children (already
  correct), range-cut split, Backspace-at-start into the previous sibling,
  Backspace-at-start as an only child into its parent, Delete-at-end into the
  next sibling, Delete-at-end into a single child, and the several-children
  no-op. The header contract in `BlockTextEditor` and the
  `docs/features/outliner.md` gesture table say the same rules. Verification:
  web `outliner-editor` suite 34 green, `tsc --noEmit` clean, full gate
  below.
