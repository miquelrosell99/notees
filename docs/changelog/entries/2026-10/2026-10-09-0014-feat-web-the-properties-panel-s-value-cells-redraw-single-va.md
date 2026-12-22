- **feat(web): the properties panel's value cells redraw — single-value node
  and date properties are full-width selection dropdowns (the selected node
  rides the content area as a read-only block row, never a pill), multi-value
  node pills share the nodeview classes list's pill element tinted with the
  linked node's effective color, empty cells keep the full width with honest
  placeholders, and the sidebar separates its properties with hairlines.**
  (1) `NodePills`' pill shell is extracted into a shared `NodePill` element
  (`apps/web/src/ui/components/NodePills.tsx`) — the class pills render
  through it unchanged, and multi-value node-typed property cells now render
  their value pills through it too, colored by `effectiveNodeColor` of the
  linked node (own color, else its classes') with the same hover-reveal ×,
  label-click-opens-node, and broken-reference dashed chip. (2) Single-value
  (`multi: false`) node-typed and date properties render the new
  `PropertySelectCell` (`MetadataSection.tsx`): a full-width dropdown trigger
  whose content area shows the selected node as a READ-ONLY block row via
  `ReferenceSubtree` (date values show the date node's display name — a raw
  block row would leak the chain's compact YYYYMMDD storage label, the leak
  `dateDisplay.ts` exists to prevent); empty shows the muted "Select"
  placeholder; clicking opens the same ported pickers as before
  (NodeSelector / DatePickerPopup, now anchored at the trigger); a clear
  affordance unsets the authored slot; re-picking replaces the slot in place;
  the date repeat picker, link qualifiers, and asset annotations ride the
  cell's trailing chrome. The trigger is a `div[role=button]`, not a native
  button — the content area hosts the block row's own interactive bits,
  which a `<button>` cannot legally wrap. (3) Empty value cells keep the
  value column's full width so they read as empty fields: single-value node /
  date cells show the "Select" placeholder, and a bound-but-empty text
  property renders the full-width "Type something" placeholder input (typing
  authors the first carrier block). (4) The properties sidebar separates its
  properties with a hairline under each row (the previous "no horizontal
  rules" ruling is superseded). Multi-value rows keep their pills + "+ Add"
  affordance unchanged; the asset-typed row (Upload / Link list) is
  untouched. No model/wire change — display-state only, no fixtures. Verified
  by the web vitest suites (7 files, 82 tests around the panel re-run green;
  full gate green) including new coverage: the single-value dropdown's
  read-only block row + clear, the multi-pill effective-color tint, and the
  empty-text placeholder. Docs: `docs/ux.md`'s Properties paragraph.
