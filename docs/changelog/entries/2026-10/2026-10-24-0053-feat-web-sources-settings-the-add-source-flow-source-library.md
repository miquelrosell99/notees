- **feat(web): Sources settings + the add-source flow (source-library
  slices 3–6 tasks 5–6, with both review rounds).** The Sources settings
  section under the workspace settings' Features tab — the first feature
  settings section: the **citekey pattern** input compiles the shared pattern
  language (`apps/web/src/features/sources/citekey.ts`, the task-6 generation
  surface imports the SAME module): tokens `[auth]`/`[auth:lower]`/`[year]`/
  `[title]`/`[title:lower]`/`[title:lower:N]` + literals, default
  `[auth:lower][year][title:lower:3]`; a LIVE PREVIEW of the 
  sample (Lovelace, Ada / 1843 / "Notes on the Analytical Engine" →
  `lovelace1843notesonthe`); an invalid pattern shows the inline compile
  error and the write is refused client-side; commits on blur/Enter (the
  rename precedent). The **metadata resolver** toggle carries the honest
  sub-note (a lookup reveals the queried identifier to the provider, never
  workspace content) and mirrors the server's default-ON contract (absent
  row/key = allowed — the old absent-means-off reading showed OFF against a
  server that allowed). The **auto-citekey** toggle gates the import-time
  citekey fill. The **Source types** visibility list renders all 39 source
  type-classes (the SYSTEM_SOURCE_CLASS_BINDINGS roster order, live display
  names) as checked rows: unchecked = archived — the SAME `active` bit the
  classes gallery and the pickers respect (two doors to one switch; enable =
  un-archive, disable = archive, the `setArchived` object.update seam).
  Every settings write is ONE `workspace.feature.set {feature: "sources",
  enabled: true, settings}` with the caller read-modify-merging the current
  record (new client surface `setFeatureSettings`, worker-plumbed), and the
  SHARED family-toggle writer (`setFeatureEnabled` — family toggles, the
  journal toggle, the gallery's F4 inverse) now merges too: a toggle off/on
  against a row carrying `settings` no longer clears the record via
  whole-row LWW (when the row is old-shape, the plain write stays legal —
  nothing to lose). The undo journal's feature-set capture records the
  captured prior enabled AND prior settings and restores both — the key is
  omitted when the prior row was old-shape (NULL is the honest prior state,
  never approximated with `{}`); a write whose toggle AND settings both
  match is a no-op; the routed family-base arms (object.delete / class.create
  inverses) restore the settings too. SCHEMA.md "Workspace features" names
  the `sources` settings vocabulary normatively (`{citekeyPattern?,
  autoCitekey?, resolverEnabled?}`). The retired inert General-tab "Sources"
  block (the archived modal's "not available in this build" citekey row)
  leaves with this slice.
  **The add-source flow** (the user-facing heart): entries are the
  command-palette **Add source…** row (primary; hidden offline, the
  shareTarget pattern), an **Add source…** button in the Sources settings
  section, and a picker **Create source from link** row whenever a node's
  create-row query is shaped like a DOI (`10.xxxx/…`), an arXiv id/URL, an
  ISBN, or an http(s) URL (identifier detection in
  `features/sources/resolver.ts`; the row routes through the app-level
  `AddSourceHost` request queue — the PropertyCreateHost idiom). The dialog
  (`features/sources/AddSourceDialog.tsx`): one input for DOI/ISBN/arXiv/URL
  plus a PDF file input; doi/isbn/arxiv → `GET /api/resolve`, a plain URL →
  `POST /api/resolve/pdf?url=` (the bytes stay server-side; the record's
  `pdf:{url}` becomes the source's full-text URL), a file → multipart
  `POST /api/resolve/pdf` and THAT file uploads to CAS + links on the
  created source (upload-before-create: a failed upload means no
  half-source). On success the QuickCreateModal opens PREFILLED (class from
  `classKey`, title, authors/editors monoblock, the class's venue fields by
  display name, year → year-chain publicationDate, doi/isbn/url/publisher).
  **QuickCreateModal rewiring:** the authors field writes PLAIN `authors`
  TEXT values — split on `;`/newline (a comma lives inside a "Family, Given"
  name), one element each, NO person find-or-create; the type list FILTERS
  archived type-classes (a resolved archived class stays selected, marked
  "(archived)" — auto-enable at create, the un-archive riding the SAME undo
  batch as the create via the new `client.beginSourceCreate` gesture +
  `UndoJournal.batchAsync`, worker-RPC concrete since a closure cannot cross
  the worker boundary); an empty citekey auto-fills from the settings
  pattern when auto-citekey is on — `generateCitekey` renders the pattern
  with the deterministic `a`/`b`/`c` collision suffix against live citekeys
  (case-insensitive, continuing past `z` into `aa`); the default-pattern
  fallback applies ONLY to an uncompilable stored pattern — a pattern that
  merely RENDERS empty (`[year]` with no year) skips the citekey write (the
  one behavior change of the review round). A prefilled doi/isbn already on
  a live source surfaces "Already in your library: <title>" with a link —
  create stays allowed, the warning is honest. `beginSourceCreate`'s doc
  pins the ordering contract: the un-archive commits even if the create
  throws (both land as one undo entry via the finally-flush — an idempotent,
  undoable preference, never half-created data) and the property writes run
  after the gesture (a late write failure can leave a titled but
  property-less source, the pre-existing pattern). `ensureCitationFamily`
  self-heals from `SYSTEM_PROPERTY_SPECS`/`SYSTEM_PROPERTY_DISPLAY_NAMES`
  now (authors text multi per the 2026-10-23 retype) and authors the venue
  schemas a prefill carries. Errors are inline and honest: 422
  `no_identifier_found` says the PDF carried no DOI, 403
  `resolver_disabled` points at the Sources settings (the client-side
  resolver-off setting shows the same note and disables Resolve), 404/502
  surface the provider message, unrecognized input never fires a request. A
  bare URL with the resolver OFF creates a plain `web_page` weblink instead
  (the dialog would only show the note). Tests: the citekey module
  (compile/render/fold/word-count/literal/error), the section through the
  real modal + client (rendering, live preview, merge-semantics writes,
  archived-list round-trip, undo restores prior settings, the toggle-merge
  round-trip off → settings survive → on → settings survive + the old-shape
  row staying old-shape), 17 add-source cases (classification, resolve →
  prefill mapping for DOI/ISBN/URL/PDF-multipart with a mocked server + CAS
  attach, every error path, host routing), 15 new/rewired quick-create cases
  (plain-text authors, the a/b/c collision, archived filtering, the
  duplicate warning + override, same-batch undo), 2 `batchAsync` journal
  units; the settings-modals inert-controls test follows the moved control.
  Docs: SCHEMA.md "Sources as containers", classes.md's Sources section, the
  resolver client's taxonomy documented in its module header.
