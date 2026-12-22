- **feat(web): the hub surfaces restructure — flush card-border scrollbars
  and the headers into a pinned in-card top bar.** The main content card's
  generic 800px centered cap pushed every internally-scrolling hub view's
  scrollbar to the floating column's right edge, mid-card; and each hub
  carried its own hand-rolled header block. Now all nine hub surfaces
  (Journal, Calendar, the collection hubs — Pages / Classes / Inbox /
  Whiteboards / Assets / Tasks — Trash, Archived, Shares, Search, Queries)
  are full-bleed exceptions in PageCard.css with one shared three-layer
  shape: a new fleet primitive, `SurfaceTopBar` (icon + title + muted count
  + freeform context + right-aligned actions cluster, the NodeView
  `.nt-node-topbar` register generalized), pinned at the card's top; a body
  scroller spanning the full card width so the scrollbar rides the card
  border; and the content measure kept on an inner capped column inside
  each view's own CSS. Each view converted: the journal's prev/Today/next
  day nav and the calendar's date line + day nav close over their existing
  handlers inside the bar (Today is a fleet ghost Button now — the custom
  pill retired); the tasks hub's bucketed surface prepends the collection
  inside the shared scrolling body (CollectionHub grew a `prepend` slot) so
  the whole hub keeps ONE bar; the queries hub's mode switcher joins the
  bar's actions cluster while the saved-view tabs stay in the body. The
  shared `.nt-hub-header` / `.nt-hub-title` / `.nt-hub-count` /
  `.nt-hub-switcher` / `.nt-hub-actions` registers in app.css are retired
  (no user remains — verified), and `.nt-hub`'s padding re-homed into the
  new co-located CollectionHub.css. The app-shell TopBar is untouched; the
  GraphView stays full-bleed as-is.
  - **Verification**: `pnpm typecheck` clean; `pnpm test` green (the
    windowing/shares count pins and the journals Today pressed-register pin
    updated to the new DOM — the count rides `.surface-topbar__count`, the
    pressed register rides the kit Button).
