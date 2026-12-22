- **fix(web): the collapsed ring settles back at 28px — the 40px circle read
  too big; the grown bullet element stays.**"the outer circle was fine, now it's too big." The
  ring returns to the 28px the owner had approved, riding the 46px bullet
  box and the 9px dot from the register growth (which stays — only the
  circle's size walked back). `--bullet-wrapper-size` unchanged at 46px;
  the grouped rendering's spacing-3 separation stays (the grown bullet
  box still overhangs its row even with the smaller ring).
  - **Files**: `apps/web/src/ui/app.css` (`.nt-bullet-ring` 40 → 28px),
    `apps/web/test/view-modes.test.tsx` (the CSS spec follows).
  - **Verification**: `pnpm --filter @notees/web typecheck` and the FULL
    `pnpm --filter @notees/web test` — 1938 passed (167 files).
