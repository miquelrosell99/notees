- **feat(protocol+store): property scope becomes `scopeClassIds` — the sole
  locality authority — and the schema's base definition gains icon,
  targetClassFilter/multi/validationRules on update.** (the property-definition surfaces batch, slices 1–2; web UI is
  slice 3, not in this entry). The display-only `scope:
  "global"|"class"|"object"` enum retires: the strict `propertySchema.create`
  payload rejects the key outright, and `scopeClassIds` replaces it —
  absent/null = global, a non-empty class-id list = local to those classes
  AND their extends-ancestors (the empty array is rejected). Bindings
  (`class_property`) keep zero availability semantics (per-class config
  only). Enforcement: `property.set` on an ineligible node fails loud (R3,
  extends-aware closure walk), `class.property.set` outside the scope fails
  loud (R5, dead config), and `getEffectiveProperties` tags every row
  `eligible: boolean` while never deriving a default for an ineligible node
  (R4) — narrowing a scope is never retroactive (authored rows survive,
  tagged). `propertySchema.update` gains `icon`, `scopeClassIds`,
  `targetClassFilter`, `multi`, and `validationRules` (`{min?, max?,
  pattern?}`, keep/clear; min/max on number schemas, pattern on
  text/url/email, enforced at apply time). Store schema v24 rebuilds
  `property_schema` (the `scope` column retires; `icon`/`scope_class_ids`/
  `validation_rules` land). Seeds/self-heals (server seed, task/meeting/
  template/alias/quick-create families) emit the list; the object-scope
  audit found a single emitter (`generatedFrom`), demoted to global.
  Fixtures: two new canonical files (`property-schema-scope.json`,
  `property-schema-update-fields.json`; the exact-list gate 33 → 35) and the
  retired-key fixtures re-encoded. `scripts/migrate-property-scope.mts`
  (Path B, dry-run default) rewrites stored logs in place after the GTK/
  Flutter lockstep. Verified: `pnpm typecheck` + `pnpm test` green (incl. the
  fixture replay on both adapters); LOCKSTEP-PENDING on the GTK/Flutter
  ports (`releases.md`).
