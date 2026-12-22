- **feat(web): one add-affordance register — the page-header add actions join
  the dashed AddPill.** "Add icon" / "Add
  description" / "Add aliases" in the page header were plain ghost Buttons —
  a second dialect for the same meaning the metadata sections speak with the
  dashed `AddPill` ("+ Add class" / "+ Add tag" / "+ Add property"). They
  now compose `AddPill` (dashed hairline + plus + label; the aliases pill
  keeps its popup anchor ref + `aria-expanded`). The add-affordance audit:
  every optional field already has exactly one affordance at its locus —
  cover/banner at the banner's empty-slot Add, classes/tags/properties at
  their rows, description/aliases/icon at the header — so no new buttons;
  more header chrome would be noise. Gate: full `pnpm typecheck` + `pnpm
  test` green.
