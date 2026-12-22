- **feat(web): the rail's cards reorder by grip drag, and the hover preview
  renders the shared NodeView in preview mode.** Two registered follow-ups
  land together. **Rail card reorder:** the cards-only right rail's stack
  order becomes user-authored — each card frame's header carries a drag
  GRIP (the block-row grip precedent: a small distinct handle, so the
  reorder gesture never conflicts with the header's block-drop gesture or
  the breadcrumb clicks). The grip registers the card with the ONE
  workspace drag session as a reorder source; a card drag runs its own
  session kind — no zone measuring, no drop line, no transient expands —
  with the overlay name chip + the target header's reorder edge (a line
  above/below, the pointer's half of the header) as the feedback. At drop
  the host reports { activeCard, targetCard, edge } to the App's
  `onRailCardReorder`; the App owns the stack and its device-local
  persistence — the recents-order precedent (`notees.sidebarCards`, the
  `recordRecent` shape: a validated localStorage list, no server
  counterpart, never an op), written by one effect on every open/close/
  reorder, with ids the current workspace doesn't know filtered on
  connect. The header drop stays exactly the append-as-last-child code
  path — a block dragged onto a grip-bearing header still lands as the
  card node's last child (one new suite pins both gestures side by side).
  **The hover preview → NodeView swap:** `NodeHoverPreview`'s bespoke
  card (icon/title/excerpt/backlink-count) is deleted; the card now
  renders the shared `NodeView` in its `preview` mode — the real chrome
  and the real read-only rendering (the title row, the body capped at the
  first level), with the write machinery stepped aside on the preview
  surface: no corner menu (already), and now no banner/cover affordances,
  no properties list, no aliases/tags editors, no icon picker, no header
  context menu, no whiteboard lazy-authoring, no block multi-selection —
  plus two seam completions the swap surfaced: the page header's title row
  and block targets' `ReferenceSubtree` accept read-only (a click
  navigates, never edits — the trampoline contract), threaded from
  NodeView's `preview` prop. The behavior contract is unchanged: the same
  dwell/grace state machine, the same dismissal layer, the same
  pin-to-floating-editor promotion, the broken-mention fallback, the
  backlink count + Pin footer (now under the real view). Docs: `usage.md`
  (the preview card + the rail paragraphs) and `ux.md` (the right-rail
  paragraph, stale since the cards-only restructure) re-homed.
  **Verification:** `npx tsc --noEmit` clean for the touched surface; the
  three suites green — workspace-dnd 12 (the rail reorder suite: before/
  after reports, the reorder-edge indicator, the self-drop no-op, the
  append drop intact), rail-card-order 9 (the pure move + the
  device-local persistence round-trip), node-hover-preview 19 (the real
  chrome, the read-only title/body navigation, the block target's
  read-only focused-block chrome, pin → floating editor). The full-suite
  run at this commit also shows the in-flight hosted-views/filter work
  area red (section-views, filter-layer, system-sections, node-aliases —
  that slice is mid-implementation; this change touches none of it).
