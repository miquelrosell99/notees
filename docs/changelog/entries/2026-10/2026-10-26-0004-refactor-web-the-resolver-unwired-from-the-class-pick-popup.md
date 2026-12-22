- **refactor(web): the resolver unwired from the class-pick popup — the
  palette is the magic wand.** Picking a source class
  in the New-node popup is Zotero's MANUAL entry creation again: the
  citation form, always (the round-2 route to the locked add-source dialog
  is retired, lock machinery and all). Identifier-based creation lives in
  the command palette's "Add source…" row (already wired — the Zotero wand
  equivalent, DOI/ISBN/arXiv/PDF/URL). The picker's identifier-shaped
  create-row reroute stays but loses the class lock: the resolved record's
  own type picks the prefill. Asset-class → upload-modal routing unchanged.
  Also: an export-package type mismatch the stale dist had hidden
  (`nameOf` undefined-vs-null at the `deriveDisplayName` boundary) fixed so
  the dts build is green.
