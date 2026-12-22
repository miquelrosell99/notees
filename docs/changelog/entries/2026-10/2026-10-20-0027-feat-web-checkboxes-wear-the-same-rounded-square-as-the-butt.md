- **feat(web): checkboxes wear the same rounded square as the buttons.**
  (the task checkbox "looked weird" — a 4px
  corner against the bar's new register). Both checkbox primitives move
  to the shared shape: the fleet `Checkbox` (`rounded-shape-sm` →
  `rounded-shape-md`) and the catalog `checkbox` (`rounded-item` →
  `rounded-shape-md`, the Dropdown composables included). `rounded-
  shape-md` joins the Tailwind radius map as the shared rounded-square
  utility (buttons and checkboxes wear the switcher's
  `shape-medium`). Verified live: a table selection checkbox computes
  `border-radius: 6px`, identical to the top-bar buttons; drift gate
  green (12/12). Full-suite note: the 36 collect failures at this moment
  are entirely another session's in-progress
  `packages/store/src/schema.ts` (a backticked `` `scope` `` inside a SQL
  template string — a pre-parse error in THEIR uncommitted +85-line v24
  edit; zero tests reference the checkbox classes); reported, not
  touched, per the parallel-session law.
