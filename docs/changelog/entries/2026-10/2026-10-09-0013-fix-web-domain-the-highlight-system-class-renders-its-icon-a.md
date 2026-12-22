- **fix(web,domain): the Highlight system class renders its icon again — the
  seed carried a name that never existed in MDI.** `SYSTEM_CLASS_ICONS.highlight`
  was `mdiFormatHighlight`; the real Material Design Icons name is
  `mdiFormatColorHighlight` (verified against the shipped sprite and the
  upstream project — `format-highlight` 404s there). Every other system class
  icon resolves; only Highlight's silently rendered nothing. Two layers:
  the seed now carries the real name (new workspaces, any future deploy),
  and the web `Icon` resolver — whose contract is already normalizing legacy
  stored values (JSON-wrapped rows, `mdi mdi-` prefixes) — gains a
  `LEGACY_ALIASES` table mapping `format-highlight` → `format-color-highlight`
  so every existing workspace's stored rows render without a log migration
  (the seed/self-heal paths are existence-checked and never rewrite an
  existing class). Verified: new `apps/web/test/icon-resolve.test.tsx` (6
  specs: camel/kebab/`mdi mdi-` forms, the alias both prefixed and bare, JSON
  unwrap, emoji passthrough, empty), domain package 74 green, `pnpm
  typecheck` green. No wire/model change — no fixtures, no lockstep.
