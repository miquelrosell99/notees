- **feat(web): the shared hub's header creation button per mode — New page /
  New whiteboard.** The collection hub's header action existed only for
  Classes ("New class"); Pages and Whiteboards had no creation affordance
  from the hub itself. `HubView`'s header action is now per-mode: Pages
  writes one main page (the command palette's New-page write) and opens it;
  Whiteboards reuses the sidebar New flow's write with the whiteboard system
  class picked (the created node lists in the hub's members); Inbox — a
  filtered view of the unclassed — deliberately offers none. New
  `hub-create-buttons` suite pins the three modes (3 tests).
  **Verification:** the hub-create-buttons suite green; the full monorepo
  gate green on the shipping tree (132 files / 1359 web tests) — landed by
  the owner's order from a sibling session's verified in-flight slice.
