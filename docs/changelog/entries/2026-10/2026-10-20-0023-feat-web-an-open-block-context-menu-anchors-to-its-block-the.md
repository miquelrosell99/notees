- **feat(web): an open block context menu anchors to its block — the
  bullet carries the hover/active highlight while the menu floats.**
  the node menu renders free at the pointer, so
  the block it belongs to must name itself. Both menu entries (grip and
  prose right-click) ride the same row-level `gripMenu` state — the block
  root wears `nt-block--menu-open` while it is set, and the bullet
  dot/class-icon/list-marker mirrors the hover-active register (accent +
  scale 1.2, the same register as the editing bullet); the highlight
  survives the pointer wandering (it out-specifies the row-hover rule)
  and clears with the menu. Probe: right-click opens the anchored
  highlight, Escape clears it. Docs: BlockRow header.
