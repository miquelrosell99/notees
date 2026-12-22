- **feat(store,protocol): validationRules value enforcement at `property.set`
  — the R2 companion to the property-scope batch (commit b8548e0e).**
  SCHEMA.md's Properties section promised "values validated at
  `property.set`, fail loud"; this slice implements it in the TS reference
  applier. A schema carrying stored `validationRules` validates every
  `property.set` value BEFORE the write (`assertValueForSchema` extension,
  `packages/store/src/property-values.ts`): `number` schemas bound the value
  with inclusive `min`/`max`, checked AFTER the existing legacy
  numeric-string normalization (a migrated epoch-millis string normalizes,
  then validates); `text`/`url`/`email` schemas full-string-test SCALAR
  values against `pattern` (implicit anchors — the HTML `pattern`
  semantics; a text carrier ref `{nodeId}` is not a string and rides
  unchecked, the shape family owns refs). Each multi element is its own
  `property.set` (PG5), so every element is validated at its own add and one
  bad element rejects its op while the surviving elements stay. Rule-free
  schemas and schema-less writes (unknown schema id) stay unchecked, exactly
  like the shape checks; types outside applicability (boolean/select/
  multi_select/datetime/object/asset/image) can never carry rules — the
  update-path applicability enforcement guarantees it. **New apply-time
  guard:** `propertySchema.update` carrying a non-compilable `pattern` now
  fails loud at the rule write (a stored pattern that threw at value-check
  time would be an applier crash — never acceptable); the value check also
  fails loud (never crashes) on a corrupt stored pattern as defense in
  depth. Canonical fixture `property-validation-rules.json` (fixture gate
  35→36): an accepting prefix (boundaries, the normalized numeric string,
  min-only/max-only, rule-free, schema-less) replays on both adapters; the
  six-envelope reject tail (below-min/above-max, two pattern misses, one bad
  multi element, one un compilable pattern) throws on apply by design — the
  file joins the replay-excluded set and each reject is pinned in the store
  suite (both adapters). Docs: SCHEMA.md's validationRules + PG6 paragraphs
  tightened (value enforcement shipped, no pending hedge), the development
  runbook's fixture-gate count 35→36. LOCKSTEP-PENDING: GTK/Flutter converge
  on the three fixtures before the live migration runs. Verified:
  `pnpm typecheck` green; store suite 615 green (incl. the new
  `validationRules value enforcement` + fixture-pinning tests on both
  adapters); protocol suite 528 green (the 36-file gate).
