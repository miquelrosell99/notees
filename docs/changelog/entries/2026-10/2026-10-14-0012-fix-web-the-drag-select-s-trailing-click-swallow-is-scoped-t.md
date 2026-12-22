- **fix(web): the drag-select's trailing-click swallow is scoped to the
  release row — clicks on any other block edit immediately (owner:
  "two clicks are still needed to enter edit mode with blocks selected").**
  The first mutual-exclusion fix resolved click-made selections (live probes:
  ctrl/shift selections all edit in one click), but the drag-select path kept
  its old global one-shot: `signalDragClick` swallowed the NEXT click
  ANYWHERE — so after drag-selecting blocks, the first click on a different
  block was eaten as "trailing" and only the second entered edit mode. The
  swallow now records the drag's release row and only a click on THAT row is
  treated as the accidental release click; a click on any other row is
  deliberate and edits (and clears the one-shot either way). **Verification:**
  new spec (drag ending on row N: a click on a different row edits in one
  click; the release row's own click stays swallowed) + the existing
  trailing-click and edit-mode-drag specs; live probe extended with the
  drag-select → one-click-edit sequence.
