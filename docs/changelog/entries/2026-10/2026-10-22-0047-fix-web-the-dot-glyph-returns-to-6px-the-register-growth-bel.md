- **fix(web): the dot glyph returns to 6px — the register growth belongs to
  the icon bullets.** collapsed nodes with icons
  "look nice", but the non-icon bullets read too big. The cause: the dot
  had grown 50% with the register (6 → 9px) while the ring settled back at
  28px — a bigger dot inside the same circle reads heavy. The dot returns
  to its long-standing 6px (the `--bullet-dot-size` token value, unchanged
  all along); the 46px bullet element and the 28px ring stay — the growth
  exists for the 19.2px class-icon glyph, and the dot doesn't participate
  in the icon rows at all (the glyph replaces it).
  - **Files**: `apps/web/src/ui/app.css` (`.nt-bullet-dot` 9 → 6px),
    `apps/web/test/view-modes.test.tsx` (the CSS spec follows).
  - **Verification**: `pnpm --filter @notees/web typecheck` and the FULL
    `pnpm --filter @notees/web test` — see the run below.
