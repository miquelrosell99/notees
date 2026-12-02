# Sources parity corpus

Language-independent golden vectors for the source-library shared contracts
(`packages/protocol/SCHEMA.md` "Sources — shared parity contracts"). Every
vector file is plain JSON so the sibling clients (GTK, Flutter) can replicate
the exact behavior the TypeScript reference pins here; the TS harnesses live
in:

- `packages/domain/test/sources-golden.test.ts` — citekey pattern,
  generation, input classification, duplicates grouping, display derivation,
  reconcile planning, legacy-citekey migration classification.
- `packages/store/test/merge-golden.test.ts` — merge planning
  (`merge-plan.json` lives beside this corpus).
- `apps/server/test/resolve-records-golden.test.ts` — resolver provider
  normalization (`resolver-records.json` lives in `apps/server/test/fixtures/`).

## Files

| File | Contract |
|------|----------|
| `citekey-pattern.json` | Pattern compile + render (tokens, modifiers, literals, fail-loud errors) |
| `citekey-generate.json` | Generation + deterministic collision suffixing |
| `source-input.json` | Add-source input classification (DOI/ISBN/PMID/ADS/arXiv/URL) |
| `source-duplicates.json` | Duplicate detection (identifier + fuzzy title keys, union-find, determinism) |
| `source-display.json` | Publication-year extraction + the dual-track citation entry |
| `source-fill.json` | Reconcile planner (Notees-wins fills, gating, exclusion reasons) |
| `citekey-derive.json` | Derived citekeys — the cutover read (pin reservation, node-id-order collision assignment) |
| `citekey-migration.json` | Legacy stored-citekey classification (the pin-or-reset inventory) |
| `merge-plan.json` | Merge planner (op sequence, summary, guards) |

## Vector annotations

- `expect` is the parity contract: the behavior every client must reproduce.
- A vector carrying `change` records an INTENTIONAL behavior change (never a
  parity failure): `change.superseded` is the pre-change behavior, kept for
  the record; `expect` is the current contract. Harnesses always assert
  `expect`.
