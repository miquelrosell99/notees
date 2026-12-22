- **fix(web): no focus ring on the content card when clicking the graph, and
  a minimap that reads.** (1) Clicking the canvas focuses
  the graph stage for keyboard navigation; the stage's `:focus-visible`
  outline drew a 2px accent ring inset at the stage edge — indistinguishable
  from a border around the whole content card. The stage is a chrome-less
  keyboard surface: both `:focus` and `:focus-visible` outlines are now none
  (the keyboard behavior is unchanged). (2) The minimap at 7.4k nodes was an
  unreadable black blob: the dark-theme dot token (`#a9a59f` at 0.55 alpha)
  vanished on the dark surface and thousands of overlapping dots compounded
  into a solid mass. The dark dot token now matches the brightened node color
  (`#d0d0d0`), the viewport rectangle rides the app accent
  (`--graph-minimap-viewport: var(--color-accent)`), and the viewed region
  gets a faint accent wash (`minimapViewportFill`, 0.12) under the stroke so
  it reads at a glance. **Verification:** the five graph suites green (the
  graph-view suite file was blocked mid-run by another session's transient
  `block-dnd.ts` syntax error — unrelated, re-verified after) + `pnpm
  --filter @notees/web typecheck` green on the graph files.
