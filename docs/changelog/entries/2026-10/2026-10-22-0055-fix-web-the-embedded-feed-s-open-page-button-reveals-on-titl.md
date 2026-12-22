- **fix(web): the embedded feed's "Open page" button reveals on title-row
  hover.** the button beside the journal/calendar
  feed titles shows only while the pointer is on the title row — hidden at
  rest (opacity, not visibility, so it stays in the tab order), revealed by
  `.nt-page-title-wrap:hover` (the wrap spans the row's free width, so the
  words AND the space beside them trigger it) and by `:focus-within` for
  keyboard users; coarse pointers (touch) keep it always visible. The reserved
  width means the reveal never shifts the title, and a pointer over the
  button's box is necessarily hovering the row — no invisible-click trap.
  - **Files**: `apps/web/src/ui/PageChrome.tsx` (the button takes
    `.nt-page-title-embed__open`),
    `apps/web/src/features/calendar/JournalsView.css` (the reveal block),
    `apps/web/test/hover-press-register.test.ts` (the reveal contract).
  - **Verification**: the affected suites (48 tests across the four files);
    the FULL web suite green.
