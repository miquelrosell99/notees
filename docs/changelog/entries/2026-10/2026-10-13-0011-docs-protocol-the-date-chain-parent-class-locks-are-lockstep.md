- **docs(protocol): the date-chain parent/class locks are LOCKSTEP-COMPLETE —
  the GTK and Flutter appliers carry the same guards.** The
  sibling ports of the date-chain slice (`notees-gtk` `b90beb2`,
  `notees-flutter` `1c4aff7`) implement the five guards with TS-identical
  semantics and messages: `object.move` onto anything but the deterministic
  chain parent, `object.create` claiming a non-chain parent, `object.create`'s
  classIds carrier with a foreign class (running before the OR-Set seeding and
  the re-create early return), `class.unassign` of the precision's system
  class, and `class.create` on a date id — all `MoveGuardError`-typed so each
  client's existing replay-quarantine path covers historical violations. Each
  repo gained the domain helpers (`date_chain_parent_id`/`date_chain_class_id`,
  `dateChainParentId`/`dateChainClassId`), a guard test suite modeled on the TS
  store tests, and its changelog entry; GTK gate `pytest` 782 passed + `ruff` +
  `mypy` clean, Flutter gate `flutter analyze` clean + 630 tests passed.
  SCHEMA.md's two Datetime bullets flip from LOCKSTEP-PENDING to the
  all-three-implementations statement; development.md's lockstep paragraph
  records the TS-first-then-ports precedent.
