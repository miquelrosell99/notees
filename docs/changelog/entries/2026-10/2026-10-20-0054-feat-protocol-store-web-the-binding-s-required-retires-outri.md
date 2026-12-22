- **feat(protocol+store+web)!: the binding's `required` retires outright and
  `defaultValue` moves to the property schema — ONE global default per
  property, the Logseq shape (the property-definition surfaces
  batch).** `required`'s only render effect was hiding the icon-button's
  "None" row — mild enforcement contradicting the render-contract law
  (suggestion only, never enforcement), and the designed highlight/lint never
  shipped — so it is gone outright; the strict `class.property.set` schema
  rejects it like any retired key. `defaultValue` follows the 2026-10-05
  render-contract precedent (binding → schema): `propertySchema.create/
  update` gain it (PC2-typed at apply — create against the payload's type,
  update against the stored type; keep/clear, the cleared spelling SQL NULL,
  retiring the stored-`"null"`-string wart), the effective read derives the
  schema's single default when a winning ACTIVE binding brings the property
  into the node's context (per-class default conflicts no longer exist), and
  the class-page inline editor is GONE with the move — the class page is now
  just the list of assigned properties (row click opens the base-definition
  modal, where the type-aware default editor lives, Logseq-style). A binding
  is genuinely per-class mechanics ONLY: `class.property.set {classId,
  propertySchemaId, sequence?, active?}`; store v24→v25 (class_property drops
  `required`/`default_value`, property_schema gains `default_value`; the
  v24→v25 rebuild + additive column, the v14/v24 precedent). The three
  default-bearing fixtures re-encode the global semantics (gate stays 36);
  the seeds' spec defaults (citekey's "") author on the schema create; the
  unassignClass default-mirror sweep reads the schema default. Server: the
  binding API echo is sequence/active only, the schema view carries
  `defaultValue`, the OpenAPI summaries re-point. Web: the type-aware
  `DefaultValueEditor` is shared by the S2 settings modal + the S1 create
  modal (the default rides the create payload now — no longer class-context
  only); PropertyConvertModal carries a type-valid default onto the new
  schema; the undo journal snapshots/restores the schema default and the
  binding inverse is sequence/active only. Live logs rewrite in place via
  `scripts/migrate-drop-binding-required.mts` (Path B: retired-key strip +
  per-schema `propertySchema.update` compensation + snapshot byte-patch +
  restore-epoch bump; LOCKSTEP GATE: after the GTK/Flutter ports).
  `docs/developers/migrations.md` + `releases.md` (current wire + batch row),
  SCHEMA.md "Class properties" rewritten. BREAKING (owner-sole-user): the
  retired keys reject at the strict envelope gate; no protocol-version bump
  (payload-key retirement with fixture updates, the established convention).
  (A parallel session's docs restructure retired `docs/usage.md`/`docs/ux.md`
  mid-flight — the user-facing wording for the retired binding fields lands
  in that session's new `docs/features/` tree; the `remap-reunion-evento.mts`
  seed binds sequence-only.)
