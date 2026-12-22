- **fix(web): classed-nodes cards show EVERY bound property per member —
  unset ones as empty fields.** The owner: "why don't I
  see class properties as assigned in class view for classed nodes?" Two
  layers hid them. (1) The card's scoped rows filtered to properties with a
  non-empty display text. (2) Worse, the store's effective-properties read
  (`effective.ts`) emits NO row for a binding with no authored value and no
  default ("bound without a default → continue"), so the unset properties
  never even reached the card. Now, when the container scopes
  `cardProperties` (the classed-nodes section passes its bound columns), the
  card materializes the FULL scoped set in order — a schema with no effective
  row renders as an empty field (the table's full-column-set contract: a
  member card shows exactly the class's columns, valued or empty). The
  unscoped default (every effective property with a value, the v1 register)
  is unchanged. Docs: `docs/ux.md` + `docs/usage.md` carry the full-column
  rule. **Verification:** the card spec gains a second bound-but-unset
  property asserting the row renders with an empty value; `tsc` clean apart
  from the graph session's in-flight files; view-modes/class-view/
  class-bindings suites green (36 + 18).
