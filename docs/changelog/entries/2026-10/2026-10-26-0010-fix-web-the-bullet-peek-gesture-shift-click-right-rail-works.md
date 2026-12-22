- **fix(web): the bullet peek gesture (Shift+click → right rail) works on
  every surface that renders block bullets ("shift click on
  block bullet to open in sidebar does not work").** The gesture reads
  `openInSidebar` from the surface's own OutlinerContext; three surfaces
  dropped the wiring, so the bullet's advertised "Shift+click: open in
  sidebar" silently no-oped there. A real-browser probe (playwright against
  the live stack, the test workspace) pinned the gaps: the **focused block
  view** (the bullet-zoom surface — `FocusedBlockView` passed only
  `onNodeClick` to the self-hosting `NodeCollection`), the **right-rail
  cards** (`NodeCardFrame`'s `NodeView` got no `onOpenInSidebar`), and the
  **floating editor windows** (`FloatingNodeView` the same). The main page
  body was always wired (probe-verified: plain, parent-with-kids,
  while-editing, selection-live, and inside-an-open-rail variants all peek).
  The fix threads the existing callback — `NodeView.onOpenInSidebar` →
  `FocusedBlockView.onNodeShiftClick`; `AppBody.openInSidebar` →
  `NodeCardFrame` and `FloatingEditorHost` → their `NodeView`s; no new op,
  no wire change, no client applier impact. (Focus mode still hides the rail
  by the 2026-10-24 ruling — the gesture adds the card there and the rail
  appears on mode exit, unchanged.) One known remaining gap, deliberately
  out of scope: the property-carrier `ReferenceSubtree` (a bullet inside a
  property value cell) has no peek wiring — six files of threading for a
  read-only peripheral cell. Verified: new `apps/web/test/bullet-peek.test.tsx`
  — four specs (page body / focused view / rail card / floating window) that
  failed on the three unwired surfaces before the fix; `pnpm typecheck` +
  `pnpm test` green; the live-stack probe re-run after deploy.
