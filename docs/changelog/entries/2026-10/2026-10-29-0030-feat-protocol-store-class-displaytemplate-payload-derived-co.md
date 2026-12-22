- **feat(protocol,store): class `displayTemplate` payload + derived column
  (store schema v36).** The wire slice: `class.create`/`class.update` gain the
  strict additive optional-nullable `displayTemplate` key (`z.string().max(1024).nullish()`)
  and the canonical fixture `class-display-template.json` joins the gate
  (46→47: the seeded `"@{{citekey}}"` template, extends-inheritance, the
  own-`""` opt-out winning over a live ancestor, the present-null clear). The
  store projection: `class.display_template` — REGISTRY-ONLY (unlike
  `parentless_role` the node row is NOT a carrier), a guarded additive ALTER,
  the create COALESCE + the update presence-write/present-null-clear mapping,
  and the two read helpers — `getClassDisplayTemplate` plus the extends-aware
  `resolveEffectiveDisplayTemplate` (BFS over `class_extends` nearest-first,
  the smallest class id deciding within-level ties, an own or ancestor `""`
  stopping the walk with nothing — a pure read, deterministic on every
  replica). Verified: new dual/triple-adapter block in `packages/store/test/
  store.test.ts` (payload mapping, the re-issued-create COALESCE, the
  presence/present-null arms, the full inheritance walk incl. the tie-break
  and the `""` stop); the fixture-gate pin; protocol + store suites green.
