- **feat(web): the node-creation modal is class-driven — EVERY class picked
  from the quick-create flow opens it, with the properties form loaded
  dynamically from the class's bound properties and values staged until
  Create.** The modal was specialized for the
  source/agent families (hardcoded citation fields, a source subclass
  switch, an agent person/organization toggle); now the class pick IS the
  form: the rows resolve extends-aware and ALPHABETICAL by property name
  (the read-time derivation law) off the class's bindings — a pure read for
  system classes (the seed-spec synthesis mirrors a server-seeded
  workspace), so opening the modal — and cancelling it — leaves ZERO log
  entries. Covered row types: text/url/email (multi schemas are one
  monoblock split on ";" or newline — the authors convention), number,
  boolean (tri-state — untouched writes no op), datetime (a partial ISO
  resolved through the date chain at flush — the publicationDate case lands
  the chain's year node, the SCHEMA.md "Datetime" contract), and
  select/multi_select (the metadata panel's SelectionPropertyControl, a
  purely controlled surface, stages verbatim). Object/asset properties are
  excluded (they need a live node's picker surfaces; settable later from
  the node's metadata panel). On Create ONE undo batch performs the
  archived-class un-archive (generalized `beginSourceCreate` →
  `beginClassedCreate`) + the create + every staged property write — one
  undo restores the whole gesture; a failed staged date/number validation
  throws before anything writes. The citation-family behaviors key off the
  class LINEAGE, not hardcoded field sets: auto-citekey fills an empty
  staged citekey from the settings pattern (deterministic a/b/c suffix),
  and the duplicate warning now covers DOI, ISBN, **and citekey**
  (case-insensitive ) — plus an **exact title match** (a live
  class member whose flattened title equals the staged title, trim-only,
  case-sensitive), re-checked live as the title
  edits, the same non-blocking warning + open-existing affordance; the
  publicationDate date-chain write
  and the ensureCitationFamily self-heal (now authoring class-local venue
  bindings for a resolver prefill) ride the same flush. Routing:
  `routeNewNodeClass` sends every class pick to the modal (the bare source
  base keeps its book default; asset keeps the upload flow);
  `resolveQuickCreate`/`activeSourceSubclassOptions`/`createSourceObject`/
  `createAgentObject` are retired (fail-loud — no dead registers); the
  AppTopBar's source-specific state is gone; the NodeSelector create row
  opens the modal for any single class filter (multi-class filters stay
  plain) and keeps the identifier-shaped-query reroute to the add-source
  dialog; AddSourceDialog's prefill is now seeded staged values keyed by
  property schema id. Docs: `docs/features/sources.md`, `classes.md`,
  `feature-status.md`. Web-only surface (no wire/model change — no fixture
  gate). Verified by the rewritten `quick-create` suite (39 tests: every-
  class routing, the staged-type filter, the one-batch undo gesture, cancel
  writes nothing, auto-citekey, the DOI/ISBN/citekey duplicate warnings,
  the exact-title-match duplicate warning, the archived-class auto-enable,
  the resolver prefill) + the full web suite.
