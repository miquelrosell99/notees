- **fix(web): the class page's "Extended by" tree nests each extender under
  its DIRECT parent.** The first direct-only
  cut of this section (earlier today) rendered a FLAT list of the direct
  extenders — the owner clarified the wanted shape: source's section shows
  book with x nested as book's CHILD, and x never appears as its own
  top-level row under source. The section is a tree again, but built from
  DIRECT extends edges only (`getDirectClassChildren` per level, replacing
  the transitive-closure read that double-listed grandchildren at the top
  level); the badge counts the direct extenders. The test asserts DOM
  nesting via the rows' `data-block-id`s — the leaf row sits inside its
  direct parent's row, and the section carries exactly the two family rows.
  `docs/ux.md`'s class-page line: "a tree of direct extends edges". Gate:
  `pnpm test` green.
