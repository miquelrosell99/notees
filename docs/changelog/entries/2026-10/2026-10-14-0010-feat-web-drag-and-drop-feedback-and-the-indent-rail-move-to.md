- **feat(web): drag-and-drop feedback and the indent rail move to the accent
  color; the child intent is a line, not a bar; the rail reaches the bullet
  and collapses per height; the pink-purple accent retires in favor of a
  dusty blue.** (1) Accent: the selection card, the drop
  indicator lines, the child-intent line, and the drag-source tint rode
  `--color-primary` — the neutral ink, which never follows the chosen
  accent — so a green-accent workspace still got grey selection/drop chrome.
  They now ride `--color-accent` (and accent-tinted surface mixes), the same
  engagement color as the focus ring and the editing bullet. (2) The child
  intent ("first child of X") rendered as a 3px bar + row tint ON the row —
  at the child-offset x it read as a stray caret mid-text (owner: "I get the
  vertical line again"). It is now the same 2px divider line as the sibling
  intents, starting at the child indentation — "insert here, one level
  deeper" reads as a line. (3) The indent rail (the collapse line under a
  block with children) started below the block's metadata sections and its
  click always collapsed the owner: it now extends from the row's bottom
  edge (measured + ResizeObserver — the line reaches the bullet, across the
  properties section) and targets per height — the segment beside a direct
  child collapses THAT child's children, the segment across the owner's
  metadata collapses the owner's, and a childless block's segment is inert.
  (4) The curated accent presets swap Purple (#8c47d1, reading pink —
  "looks super ugly") for Blue (#3d6a96 light / #6d99c2 dark, on-accent
  contrast ≥4.5:1 both schemes); stored "purple" selections fall back to the
  default Advance Green through the existing retired-preset path.
  **Verification:** `pnpm typecheck` + `pnpm test` green (settings accent
  specs updated to Blue); three live probes on the deployed stack — rail
  (top == row bottom across a 50px metadata gap; per-height clicks collapse
  the child / no-op on childless / owner from the gap), drop-targets (three
  x-bands land correctly, child line at the element bottom, clean release;
  magenta override moved to `--color-accent`), selection card (differential
  pixel check still passes with the accent tint).
