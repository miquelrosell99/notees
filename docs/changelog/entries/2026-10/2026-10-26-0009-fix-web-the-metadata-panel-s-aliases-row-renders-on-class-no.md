- **fix(web): the metadata panel's Aliases row renders on class nodes.** Adding an alias to a class node — the header's "Add aliases"
  action writes the backward alias there — updated nothing visible: the
  button retired once the alias existed and the panel never grew the row.
  Root cause: `AliasesRow`'s render guard rode `rendersWithDocumentChrome`,
  whose first cascade branch excludes classes (`is_class → ClassView`) — so
  the row rendered null on exactly the nodes whose header offers the add.
  Classes are Page-role citizens with full document chrome (the right panel
  itself renders there); the guard now takes the explicit `node.isClass ||`
  arm, the `SearchPage` / `NodeSelector` idiom. The write path, the carrier
  page restriction (`aliasedNodeTargetError` still rejects non-page carriers),
  and the alias-side pseudo-property row are untouched. Verified: two new
  full-stack regression tests over the real worker wiring (WorkerClient +
  WorkerCore over sql.js, panelled PageView) — the LOCAL direction (the
  picker's backward write through the worker cache) and the REMOTE direction
  (a second core authoring the alias, the open panel converging via the
  relay); `pnpm test` green.
