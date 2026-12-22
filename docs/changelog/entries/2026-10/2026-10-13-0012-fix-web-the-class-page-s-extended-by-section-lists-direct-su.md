- **fix(web): the class page's "Extended by" section lists DIRECT subclasses
  only.** The section previously built a multi-level tree
  from the transitive extends closure, so a grandchild subclass (x extends
  book extends source) rendered under BOTH source and book. Now the section
  renders only the one-edge extenders under each class — x shows under book's
  section, source's shows book alone. New read alongside the transitive
  `classChildIds`/`getClassChildren` (kept — the section-view class closures
  still need the closure): store `directClassChildIds` (a
  `class_extends`-table query), `WorkspaceClient.getDirectClassChildren`,
  and the worker-client/worker-core scope-read plumbing; the section drops
  the recursive tree build (the `tree` flag stays so rows render childless
  tree rows rather than the flat view's live-children fallback). The
  ExtendedBySection test flips from asserting the transitive tree to
  asserting the leaf renders under its direct parent only; `docs/ux.md`'s
  class-page line says "direct subclasses only". Gate: `pnpm typecheck` +
  `pnpm test` green.
