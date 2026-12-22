- **feat(store,web): the system-extends lock — a system class's extends mapping
  is frozen to the seeded set; deviations fail loud with
  `SystemExtendsLockError`.** the seeded extends
  edges (`meeting`/`birthday`/`trip` → `event`, the source family, `weblink` →
  `source`, `person`/`organization` → `agent`, …) are platform structure that
  TWO product behaviors derive from — the feature-toggle cascade
  (`systemClassAncestors`) and binding inheritance (the `class_extends`
  walk) — so a user edit would silently diverge the toggle's assumptions from
  the store's actual hierarchy. `class.setExtends` on a system class now
  applies ONLY when the payload's parent set equals the seeded set (compared
  as sets — the seed/ensure re-issue convergence path,
  `apps/server/src/seed.ts` + the web `deploySystemClass`/`meetingFamily`
  ensures); every deviation (detaching a seeded parent, adding an extra
  parent, parenting a parentless system base) throws and is never applied.
  User classes stay freely extensible onto system bases (a runtime subclass
  of `source`/`meeting` is the designed extension point). Enforcement is
  never retroactive — the lock gates new writes only, so no live migration.
  The web class page's extends corner renders READ-ONLY (static pills) for
  system classes instead of advertising edits that must fail. New canonical
  fixture `class-extends-system-lock.json` (gate 36→37; accepting prefix =
  user→system extension + the seeded re-issue, rejecting tail = detach /
  extra parent / parenting a system base).
  - **Files**: `packages/domain/src/seeds.ts` (`SYSTEM_CLASS_EXTENDS_IDS` +
    `isSystemClassId`), `packages/store/src/errors.ts`
    (`SystemExtendsLockError`), `packages/store/src/appliers.ts`
    (`applyClassSetExtends` guard), `packages/protocol/fixtures/`, the
    protocol/store gate tests, `apps/web/src/features/page-sections/pageVariant.ts`
    (the read-only corner), `packages/protocol/SCHEMA.md`,
    `docs/developers/development.md` + `releases.md`. **Verification:** full
    gate green — `pnpm typecheck` clean; `pnpm test` all suites (protocol 546
    incl. the 37-fixture exact list; store 627 on both adapters incl. the new
    lock test; web 1948 incl. the read-only corner test). **Lockstep:**
    GTK 870 passed + ruff + mypy; Flutter analyze clean + 679 tests; fixture
    sha256-matched in both (gate 37/37).
