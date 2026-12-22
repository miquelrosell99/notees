- **feat(web): the bullet is the multi/single text-property discriminator.**
  Value rows are uniform between multi and single rows except the bullet:
  multi-value rows show it (a value list reads as blocks), single-value
  rows keep it hidden — a `nt-property-text--multi`/`--single` modifier on
  the row scopes the existing hide rule to single only. **Verification:**
  web property suites + css-token-drift green; full suite in the landing run.
