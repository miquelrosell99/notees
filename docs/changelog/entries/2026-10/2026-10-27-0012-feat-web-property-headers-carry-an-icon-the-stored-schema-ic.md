- **feat(web): property headers carry an icon — the stored schema icon, or
  a type-derived fallback (read-time, nothing stored).** Every property
  name row in the properties sidebar and the metadata table renders an icon
  left of the label: `schema.icon` when set, otherwise
  `effectivePropertyIcon`'s per-type table (text → format-text, url →
  link-variant, email, image, number, select, multi_select, boolean,
  datetime → calendar-clock, object → target, asset → paperclip; schema-less
  rows and unknown types → tag-outline — all sprite-verified against
  `public/mdi-sprite.svg`). A new required `icon` prop threads through
  `GroupedPropertyRow` into the six per-type row components (same host→
  dispatcher→row pattern as the from-class flag); the web
  `EffectiveProperty` schema type gains the `icon` field the store read
  already carried at runtime. Verified: new `property-icon.test.ts` unit
  suite (stored-wins, per-type map, fallbacks) + sidebar/table integration
  cases (type fallback renders, stored icon replaces it); `pnpm typecheck` +
  `pnpm test` green.
