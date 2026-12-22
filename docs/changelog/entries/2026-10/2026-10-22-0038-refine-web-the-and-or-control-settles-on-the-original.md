- **refine(web): the AND/OR control settles on the original
  overlapping-circles icons.** Owner reversal, same day (2026-10-21): the
  bold-uppercase AND/OR text segments "look terrible" — the control returns
  to the v1 register (`mdi-set-all` AND / `mdi-set-center` OR, the
  overlapping-circles pair) inside the bordered SelectionButton. The
  SelectionButton `text` segment register, trialed three ways this session, retires unused — the primitive is restored to its pre-experiment form.
  - **Files**: `apps/web/src/features/collection/FilterBlockBuilder.tsx`
    (LOGIC_OPTIONS back to set-all/set-center), `apps/web/src/components/ui/fleet/SelectionButton.tsx`
    + `.css` (restored).
  - **Verification**: `npx tsc --noEmit`; `filter-builder` + `graph-view`
    46/46 green (the logic radios keep their accessible names, assertions
    unchanged).
