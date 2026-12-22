- **refine(web): every empty table cell reads "Empty" — the placeholder
  ruling settles, and multi-value node/asset cells join the idiom.** the "Add \<name\>" placeholder trialed
  on the picker/scalar cells reads like a button label, not a state — date
  fields etc. show "Empty" like the text cells already did; and the
  multi-value node/asset clusters should not wear a separate "+ Add" pill
  before the first value — the same "Empty" placeholder opens the picker on
  click, one UI for every empty property cell. The visible placeholder is
  now "Empty" across text, node, date, asset, and scalar (url/email/number
  input placeholder) cells; a picker cell's accessible name still names the
  action ("Add \<name\>"), the NodeCell and the cluster empties carrying the
  aria label; the "+ Add \<name\>" pill now rides the VALUED cluster cells
  only (adding more), the metadata row's idiom.
  - **Files**: `apps/web/src/features/collection/TableView.tsx` (DateCell +
    NodeCell visible placeholders, InlineInput placeholder, MultiNodeCell +
    AssetCell empty branches opening the picker — the picker element shares
    both branches, the header comment's settled ruling), `apps/web/test/view-modes.test.tsx`
    (the Owner spec's visible "Empty" + action aria name; the new spec:
    empty multi node/asset cells read Empty, open the picker from the
    placeholder, and render no add pill before the first value).
  - **Verification**: web `tsc` green; `view-modes.test.tsx` 45/45.
