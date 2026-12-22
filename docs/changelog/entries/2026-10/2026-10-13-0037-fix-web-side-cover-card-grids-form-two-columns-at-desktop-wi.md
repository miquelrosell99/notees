- **fix(web): side-cover card grids form TWO columns at desktop widths
.** The owner: "make the side cover layouts have 2
  columns when screen is this width, not one." Root cause measured in a
  playwright repro: `column-width: min(400px, 100%)` computes to FULL WIDTH
  inside a multicol (the percentage resolves against the multicol box
  itself — circular), collapsing the masonry to one column. The `:has()`
  override drops the `min()`: `column-width: var(--layout-size-9xl)` gives
  two ~470px columns at the owner's ~990px content width and degrades to
  one column naturally below that. **Verification:** the static repro pins
  the before/after (2 vs 1 columns); the card suites green.
