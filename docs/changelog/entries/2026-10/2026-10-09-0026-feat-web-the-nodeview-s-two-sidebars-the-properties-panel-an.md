- **feat(web): the nodeview's two sidebars — the properties panel and the
  context column — become raised cards over the main content surface.**
  Each column retired its continuous full-height vertical divider (and the
  negative-margin reach into the page padding) and now rides as its own
  card: surface fill, hairline frame, the layout-card radius, one elevation
  step above the card it sits on (`--shadow-elevation-2`), inset padding,
  stopping a step above the card bottom like the top bar. The panels
  unmount on collapse as before; only the frame changed. Docs: `docs/ux.md`
  + `docs/usage.md` describe the raised-card columns instead of the
  divider. Verified: web build green; web suites green except two reds in
  the in-flight aliases/icon-picker slice (another session's files — a CSS
  change cannot affect them); verified live with a probe against the
  redeployed stack (computed styles + screenshots, dark and light).
