- **fix(web): node-link underlines rest on the visible link token, not
  outline (dark-mode underlines are gray and
  almost invisible when the node has no color).** `.nt-link` (read mode)
  and `.nt-atom` (edit mode) drew their dashed underline from
  `--md-sys-color-outline`, which the dark graphite theme mixes to a near-
  invisible dark gray. Both now ride `--md-sys-color-on-surface-variant` —
  the token the class-link family already uses for its wavy underline, so
  the whole link family reads consistently; the hover lift to primary is
  unchanged. Web-only, CSS-only — no wire touch. **Verification:**
  `pnpm test` green (css-token-drift + the style-asserting suites).
