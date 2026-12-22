- **fix(store): parenting a parentless main node keeps it a page — the move
  acquires the standalone claim (treat-as-main).** Root
  cause: `object.move` never wrote `is_embedded`, and a node left parentless
  with the bit still `1` — an extracted-to-page block, a block un-parented via
  the breadcrumbs **Remove parent** — renders with document chrome by the
  parentless cascade branch until something parents it, where the untouched
  bit demoted it to an embedded block (it silently stopped being a page; the
  breadcrumbs **Add parent** gesture was the reported repro). `applyObjectMove`
  now acquires the standalone claim on the FIRST parenting of a parentless
  non-class node (`is_embedded = 0`, content stringified in the same op — the
  same lossy main-role boundary as the `object.update` promotion), so the node
  stays a page. The acquisition answers to the parent-page condition like any
  standalone claim (a class or embedded-block parent fails loud,
  `MoveGuardError`), and parentless members of an effectively
  `parentlessRole "block"` class keep the bit (block-role citizens by the
  2026-10-24 contract). SCHEMA.md: the `is_embedded` bullet and the
  parent-page condition bullet carry the new rule; the extraction section
  notes the later-parenting consequence. **LOCKSTEP SHIPPED (2026-10-26)** —
  the GTK port (`notees-gtk` `1c91511`) and the Flutter port
  (`notees-flutter` `fe651c9`) converge on the same rule, each with the four
  behavior tests ported; the wire and the fixture corpus are unchanged (an
  applier semantic, not a wire change — zero sha256 churn), so no re-vendor
  was needed. GTK caveat: its flatten keeps the captured-label content model
  (the `452983f96` no-stored-link-text ruling is a separate, still-unported
  change) — its treat-as-main stringify rides the same helper as its
  promotion, internally consistent until that ruling ports. Undo note: the
  undo journal inverts a move as a move, so undoing an Add-parent leaves the
  node parentless with the claim — rendered state (page chrome) is identical
  either way. Verified: four new store tests (claim acquisition + stringify,
  fail-loud under class/block parent, block-role class member exemption);
  `pnpm typecheck` + `pnpm test` green; GTK gate (`pytest` + `ruff` +
  `mypy`) and Flutter gate (`flutter analyze` + `flutter test`) green on the
  ported slices.
