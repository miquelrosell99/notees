- **fix(web): the context-menu flyout actually leaves the DOM on close —
  the mount lifecycle rides our state, not Radix Presence.** an open submenu flyout stayed visible after hovering a
  different menu entry — sometimes. Live-browser probes (Playwright against
  the running stack, fresh disposable workspaces) pinned it: the controlled
  `Sub`'s state DID close every time (`data-state="closed"`, the `active`
  class dropped), but Radix `Presence` only detached the `SubContent` node on
  alternate close cycles — the flyout element lingered, fully interactive,
  over the page. The jsdom suite couldn't catch it (no animation lifecycle in
  jsdom). Fix: `SubContent` now renders only while our `activeSubmenu` state
  says open, with `forceMount` — React owns the mount/unmount and Presence's
  unmount heuristic is out of the picture. No exit animation is lost (the
  register carries enter-only `panelFadeIn`).
  - **Verification**: `submenu-chevron` / `copy-submenu` /
    `block-context-menu` suites green (14/14); `tsc --noEmit` clean; the
    Playwright hover probe (8 dwell timings × open→hover-sibling) fails 8/8
    before the fix and passes 8/8 after, against the redeployed stack.
