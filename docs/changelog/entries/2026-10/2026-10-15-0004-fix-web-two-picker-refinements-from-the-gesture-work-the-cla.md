- **fix(web): two picker refinements from the gesture work — the classes
  picker's create row no longer duplicates an existing class, and the
  assigned-row gestures are advertised.** (1) An exact-name query (`correo`
  with a class correo already in the graph — assigned or not) used to offer
  `Create "correo"` next to the existing class's row: a duplicate-class trap;
  the create row now suppresses whenever the query exactly names an existing
  class. (2) Nothing in the UI named the checkmarked rows' gestures: the
  picker renders a footer hint while an assigned row is on screen —
  `↵ remove · ⌃↵ convert to link` where the toggle lives (the editor's `+`
  popup), `✓ already assigned` at the idempotent-acknowledgment pickers.
  Also the turn's headline fix: the Ctrl+Enter convert in the `+` popup
  spliced PLAIN TEXT — the owner meant an inline class LINK; the gesture now
  splices the `class_link` token (render-only class reference, wavy
  underline, no membership effect). `test/suggestion-popup.test.tsx` gains
  the specs (create-row suppression, hint on/off, the chip token in the
  converted AST — updated from the text assertion); `docs/ux.md` and the
  `BlockTextEditor` header doc carry the contract.
  **Verification:** `pnpm typecheck` + `pnpm test` green; web-only until the
  rename slice shipped it.
