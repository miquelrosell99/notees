- **docs(protocol): the class `displayTemplate` contract lands in SCHEMA.md,
  with the citekey-centric doc sweep.** The normative bullet joins SCHEMA.md
  "Node structure" in the `parentlessRole` idiom: `class.create`/`class.update`
  carry the optional-nullable `displayTemplate` (`z.string().max(1024).nullish()`,
  envelope v3 additive, presence writes / present-null clears, the `color`
  contract); the tri-state (absent = extends-aware nearest-first inherit with
  the smallest-class-id within-level tie-break the ports must replicate, `""` =
  the explicit opt-out that stops inheritance for the class and its
  subclasses, non-empty = the template with `{{propertySchemaName}}`
  placeholders); the write-time placeholder-validation ruling (`class.update`
  fails loud on unknown/unavailable placeholder names — the domain
  `validateDisplayTemplate` contract; appliers map without validating, the
  `parentlessRole` precedent — a render contract, not write-enforced data);
  the render contract (reference chrome only — mentions, links, pickers,
  breadcrumbs, search rows, backlinks, the graph; a node's own page header
  stays the editable content title; class and date-chain nodes never
  templated; an empty resolution falls back to the content title); the seed
  declaration (`source`'s `"@{{citekey}}"`, the seven media-type `""`
  opt-outs, convergence by `scripts/migrate-display-template.mts` — strictly
  NULL-only, never overwriting a user-set template or opt-out); the canonical
  fixture `class-display-template.json`; and the LOCKSTEP-PENDING marker (the
  GTK/Flutter ports + the CLI vendor pin converge before the live migration
  runs). The bullet makes the fixture comment and the op-types payload
  doc-strings true. The sweep: the `SYSTEM_CLASS_DISPLAY_TEMPLATES` comment in
  `packages/domain/src/seeds.ts` trimmed to describe the manifest itself (the
  emission is discoverable in the seed/ensure paths), a user-facing
  display-template paragraph in `docs/features/classes.md`, and the earlier
  search-doc coverage verified accurate against the landed store fan-out
  (`docs/features/search.md`, `docs/api.md`, `docs/developers/development.md`,
  the query-README shorthand + Deferred pins). Verified: every claim checked
  against the landed code (store `resolveEffectiveDisplayTemplate`, `apps/web/
  src/ui/displayTemplateTitle.ts`, `packages/domain/src/display-template.ts`,
  the migration's NULL-only plan); `pnpm typecheck` + `pnpm test` green.
