- **refine(web): the Class filter block defaults to "contains", not "is".**
  the m2m families' block creation defaults to the membership
  reading. For **Class** the default condition is now `class` (closure
  membership — "the class among others", extends-aware); "is" stays
  available as the deliberate narrow exact-set-equality reading. The other
  node-target families need no change: their single-target "is" already
  compiles to membership (`linkedTo`/`tag` are EXISTS-over-the-set probes —
  there is no exact-set trap there). `createCondition("class")` returns
  `{ type: "class", classId: "" }`; the builder tests now assert
  contains-by-default and pick "is" explicitly for the exact-register case.
  - **Files**: `apps/web/src/features/collection/filterQuery.ts`
    (`createCondition`), `apps/web/test/filter-builder.test.tsx`,
    `apps/web/test/filter-layer.test.tsx`, `apps/web/test/filter-query.test.ts`
    (the default assertions + comments).
  - **Verification**: `vitest run test/filter-builder.test.tsx
    test/filter-layer.test.tsx test/filter-query.test.ts` green — the
    Class-default test now reads: default "contains" keeps all three rows,
    switching to "is" drops the double-classed row.
