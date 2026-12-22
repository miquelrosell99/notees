# Changelog

Notees records shipped work **one file per change** under [`docs/changelog/entries/`](docs/changelog/entries/), compiled into monthly pages by `pnpm changelog:build` so parallel slices never fight over one file.

- **Read:** [changelog index](docs/changelog/README.md) — links to every monthly page and the latest entries.
- **Write:** add one fragment in `docs/changelog/entries/YYYY-MM/` and run `pnpm changelog:build`. Rules, file naming, and the entry template are in [Adding an entry](docs/changelog/README.md#adding-an-entry).
- The shipped-work record lives in the fragments and monthly pages — never in `AGENTS.md` or runbooks. Anything before 2026-10-06 lives in git history.

`node scripts/gates/check-changelog.mjs` checks that every fragment is valid and every generated page is in sync.
