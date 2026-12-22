- **fix(web): the child-blocks ghost row gets real clearance before the next
  section's separator — the negative-margin cancellation is gone.** The
  2026-10-08 morning fix pulled the empty child-blocks surface up by exactly
  the ghost row's 2px bottom padding so the next section's border sat "flush"
  — flush turned out to mean the hairline touches the `+ Add block` label's
  line box, which in dark theme reads as the label sitting on (overlapping)
  the separator, on every surface (class view's Class properties, the day
  page's Created section). The `.nt-select-surface--empty` pull and its
  PageView class toggle are removed: the ghost keeps its own bottom padding,
  so empty and non-empty surfaces share one rhythm and the separator has
  genuine clearance. **Verification:** the throwaway probe stack measured the
  day page and the class page before/after (border flush against the label
  box before, ~4px clear after); full monorepo gate green.
