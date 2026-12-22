- **refactor(web): underline TextField fleet-wide + the Add source dialog
  composition.** The owner's annotated screenshot of the
  Add source dialog carried three items. **(1) The dialog composition** —
  `AddSourceDialog` now composes the fleet `Modal` exactly like the other
  first-class dialogs (QuickCreateModal, AssetUploadModal): the Cancel /
  Resolve actions ride the Modal's `footer` slot instead of an in-content
  button row, the size moves `sm → md` (the drop-zone surface wants the
  roomier register the upload modal rides), and the field stack carries the
  same section-label pattern. **(2) The field register** — the classic
  underline-when-active TextField (transparent/no-box, hairline at rest, 2px
  accent underline on focus via the `--shadow-field-focus/error` tokens)
  shipped with the catalog-migration slice; this pass completes the owner's
  description: the label now accents with the field (`group` wrapper scope +
  `group-focus-within:text-primary`, the Material focused-label idiom) and
  the error label takes the error token at rest as well as on focus. Pure
  class change, prop API unchanged — every TextField consumer inherits it;
  no consumer relied on a box look (the only className overrides in the tree
  set width/margin, not field geometry). A render-contract pin lands in
  `test/ui-primitives.test.tsx`. **(3) The PDF pick** — the bare native
  file input (the browser's "Examinar" button) retires in favor of the fleet
  `FileDropZone`, composed exactly as `AssetUploadModal` does it: pick-or-
  drop one PDF, the selected-file row with the document icon + filename +
  category chip + size (the `categoryOf` / `CATEGORY_LABELS` / `formatSize`
  helpers are exported from AssetUploadModal, single source). The test pins
  the drop-zone register (the change event fires on the zone's hidden input,
  the visible surface is the zone button) and the footer-slot actions; the
  two multipart flow tests retarget onto it. Docs: `docs/features/sources.md`
  names the drop zone. Review minors on the same branch: the "PDF file"
  section label is programmatically associated — `FileDropZone` gained an
  optional `labelledBy` prop (aria-labelledby on the zone button) and the
  dialog passes its section label's id. **Verification:** `apps/web` typecheck clean;
  `test/add-source.test.tsx`, `test/ui-primitives.test.tsx`,
  `test/asset-upload-modal.test.tsx`, `test/css-token-drift.test.ts`, and
  `test/quick-create.test.tsx` green (92 tests); the full `apps/web`
  suite runs 2254 passed / 3 failed — the 3 are `test/view-modes.test.tsx`
  fold-state tests verified red on the slice's original base (today's
  auto-collapse slices). The base also carried two repo-level reds in files
  this slice never touched — the `apps/server` migrate-authors-to-text
  failures and the `packages/export` dts build (an accidentally-staged 3-arg
  `deriveDisplayName` call vs the 2-arg domain src, breaking clean builds);
  main repaired both while this slice sat in review (b39755aef reverted the
  stray export hunk, 062bb4c97 fixed the migration script, and 452983f96
  landed the mention-name resolver the 3-arg form anticipated).
