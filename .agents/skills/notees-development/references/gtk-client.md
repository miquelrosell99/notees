# GTK client (`clients/gtk`)

The Notees-specific development contract for `notees-gtk`, the Python/GTK4
lockstep desktop client. It ports the wire models (`core/protocol/`), REST/WS
clients (`core/api/`), sync engine (`core/sync/`), and derived SQLite
appliers (`data/`) to Python; the GTK chrome (`ui/`) stays thin over a
headless-testable core. Canonical protocol references: `packages/protocol/SCHEMA.md`
and `WIRE.md` — read them before touching the wire. Releases & packaging
(`gtk-v*` tags, CI, PKGBUILD) live in the `notees-gtk-operations` skill.

## Non-negotiable laws

1. **The fixture corpus is byte-pinned — never edit fixture bytes.**
   `clients/gtk/tests/fixtures/wire/` is sha256-identical to
   `packages/protocol/fixtures/` by fiat. The root `fixture-drift` workflow
   fails any commit that changes one copy without the others — never
   hand-patch a drifting copy; update every copy in the same commit.
2. **Lockstep law.** A wire/applier/payload change is NOT done until all
   three implementations converge (TS reference, GTK, Flutter), each with
   fixtures exercising every affected applier.
3. **The changelog is the record.** Skim `clients/gtk/CHANGELOG.md` before
   implementing; add one entry (what shipped, why, verification) in the same
   pass. A change without its changelog entry is not done.
4. **Docs are part of the change.** Wire changes update `SCHEMA.md`/`WIRE.md`;
   behavior changes update `clients/gtk/README.md`/`AGENTS.md` in the same pass.
5. **Fail loud; no backward compatibility.** Retired wire keys are rejected
   outright (`extra="forbid"`), mirroring the zod `.strict()` reference.
   Never add a compat read path.
6. **No legacy version names.** No narrative v1/v2 history or M1–M5 labels.
   Live identifiers stay: envelope v4, `/api/relay/v2`, WS framing v2,
   `tests/fixtures/wire/`, `v2.0.0-mN`-style tags, `SCHEMA_VERSION`.

## The lockstep recipe (a wire/applier change, GTK side)

1. Read `packages/protocol/SCHEMA.md` and `WIRE.md` — the core ships the
   change first (op schema, TS appliers, canonical fixtures, tests).
2. Copy changed/new fixtures from `packages/protocol/fixtures/` into
   `tests/fixtures/wire/` verbatim. Verify byte-pin:
   ```sh
   diff -r clients/gtk/tests/fixtures/wire packages/protocol/fixtures && echo "fixtures in lockstep"
   ```
3. Port the wire models in `src/notees_gtk/core/protocol/`: pydantic models
   are `extra="forbid"` zod-strict parity with camelCase alias generators;
   new payload keys get validators matching the TS shape rules (key-presence
   keep-vs-clear, null semantics, additive strip-not-reject on deliberately
   non-strict records like select options).
4. Port the applier semantics in `src/notees_gtk/data/store.py`: row-level
   LWW by `(hlc_physical, hlc_logical, actor_id)`, OR-Set membership with the
   tag-membership tiebreak asymmetry, extends closure, and the
   `SCHEMA_VERSION` migration chain (additive, guarded, idempotent). Bump
   `SCHEMA_VERSION` with a comment block naming what changed and the
   web-schema parity note when one exists.
5. Write the replay/unit tests: replay class in `tests/test_store_fixtures.py`,
   unit semantics in `tests/test_store.py`, payload shapes in
   `tests/test_payloads.py`, model invariants in `tests/test_envelope.py`.
6. Run the gate — two tiers:
   - **Scoped:** `uv run pytest tests/<touched-files>` + `uv run ruff check` + `uv run mypy src`.
   - **Full:** `uv sync && uv run pytest && uv run ruff check && uv run mypy src`
     (mirrors `.github/workflows/ci-gtk.yml`) at pre-landing, after a rebase
     onto a moved main, and for wire/applier/sync changes.
   - Host memory discipline: one suite at a time, never parallel full gates
     (two OOM the dev host); `uv run pytest -n 2` under pressure.
   - Wire-level changes also run the live e2e module against a built sync server:
     ```sh
     pnpm --filter @notees/server... build   # at the monorepo root (builds dep dists too)
     uv run pytest tests/test_live_server_e2e.py   # NOTEES_V2_ROOT=<checkout> overrides the root
     ```
7. Record + docs: `clients/gtk/CHANGELOG.md` entry + README/AGENTS updates.
   Not done until Flutter converges too.

## Coding conventions

- **Toolchain**: `uv` + Python 3.12, hatchling build. `ruff` (line-length
  120, pyupgrade, bugbear, comprehensions, simplify) and `mypy`
  (`disallow_untyped_defs`, `warn_return_any`) are blocking. `E501` is left
  to the formatter; `src/notees_gtk/ui/**` carries a per-file `E402` ignore
  because `gi.require_version()` must precede `gi.repository` imports.
- **Style**: Google-convention docstrings on public functions/classes;
  `from __future__ import annotations` in every module; double quotes;
  typed signatures everywhere mypy checks.
- **Module shape**: every module declares `__all__`; comments cite the TS
  source they port (`packages/...` paths) so a reader can diff against the
  reference; PG/PC/PB/F codes and owner-directive dates in comments are the
  accepted citation vocabulary — §-citations, milestone labels, and
  generation names (v1/v2 as history) are retired.
- **Headless-testable core**: nothing under `core/` or `data/` may import
  `gi` or GTK. Pure render/mapping logic (`ast_render.py`,
  `tokens_from_plaintext`, `tag_ops.py`, `alias_ops.py`, content helpers)
  stays GTK-free and unit-tested without the `ui` extra.
- **Fail loud**: validators raise `ValueError`/typed errors rather than
  coercing silently; unknown snapshot tables, unsafe identifiers, and unknown
  op types all reject rather than guess. Unknown op types and strict payload
  validation failures (`EnvelopeValidationError`) halt remote pull fail-loud
  before the page cursor advances — never logged-and-skipped past. Decrypted
  snapshots failing SQLite magic or `PRAGMA user_version = 0` preflight raise
  `SnapshotRestoreRefusedError` with local store, cursor, and outbox untouched;
  epoch changes validate before wiping, and `wipe_derived(keep_outbox=True)`
  preserves every outbox row including quarantined ones. Checkpoint publishing
  is opt-in (`SyncEngine(snapshot_upload_enabled=True)`, default off) and never
  gates normal push/pull/realtime sync.
- **Convergence discipline**: applier writes carry no wall-clock of their own
  beyond the envelope's HLC; derived reads are pure over stored rows so every
  replica converges byte-identical under any delivery order.
