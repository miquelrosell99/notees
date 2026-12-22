- **feat(web): the sidebar dock toggles go ghost — inactive toggles read
  like every other button.** the outline dock
  pair wore a visible border at rest, setting them apart from the rest of
  the (ghost) top bar; a toggle should only differ WHEN active. The
  dock-left/dock-right buttons move `outline → ghost`: at rest they are
  pixel-identical to the other buttons (transparent, borderless), and the
  active/pressed state (sidebar open / right panel open) wears the same
  ghost active fill as the focus/condensed/layout/calendar toggles — one
  pressed register across the bar. Verified live: at rest only the active
  toggle shows a fill; toggling the right panel moves the fill to its
  dock button. `TopBar.tsx` (two words); full suite green (1810).
