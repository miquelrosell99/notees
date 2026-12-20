# AGENTS.md — notees-gtk

## Overview

notees-gtk is the first-class GTK4/libadwaita desktop client for Notees — a
self-hosted, privacy-first, local-first personal information environment whose
only authority is an immutable operation log (envelope **v4**, sealed metadata). This tree is
the Python lockstep implementation of the wire protocol, the derived SQLite
appliers, and the sync engine, living in the Notees monorepo at
`clients/gtk`; the TypeScript core in this repo (`packages/*` — the wire
authority + `apps/server`) is the reference implementation, and the Flutter
client (`clients/flutter`) is the third implementation of the same contracts.

The GTK client is offline-first: edits land in a local SQLite outbox and sync
through the relay (`/api/relay/v2`, WS framing v2) when the server is
reachable; the local mirror is a derived, wipe-rebuildable projection of the
log. Headless machines run the full test suite without the `ui` extra — the
`src/notees_gtk/core/` and `src/notees_gtk/data/` trees deliberately import no
GTK.

## Skills (mandatory)

```
AGENTS.md
    │
    ├── notees-development       (root project skill — ../../.agents/skills/notees-development/)
    │      └── GTK client workflow → references/gtk-client.md
    └── notees-gtk-operations    (project skill — .agents/skills/notees-gtk-operations/)
           └── releases & packaging → references/releases.md
```

- **Any code, wire, applier, fixture, sync, or UI change → invoke the
  `notees-development` skill first** (`references/gtk-client.md`) and follow
  its laws (lockstep fixture gate, the changelog-as-record rule,
  docs-part-of-change).
- **Any release/packaging task — tag, CI, PKGBUILD, GitHub Release →
  invoke the `notees-gtk-operations` skill first.**
- The skills summarize and enforce; the monorepo root's `docs/developers/`
  runbooks are the canonical protocol/wire reference for all three
  implementations.

## Layout

- `src/notees_gtk/core/protocol/` — wire models: envelopes (envelope v4 sealed metadata: `WireEnvelope` stub + `InnerEnvelopeV4`, flat local `RelayEnvelope`),
  strict op payload schemas (zod `.strict()` parity), the strict query-AST v2
  model (`query_ast.py` — the `query` content token's grammar), content grammar,
  deterministic date-node ids, the RR5 recurrence grammar (`recurrence.py` —
  the `packages/domain/src/recurrence.ts` port), HLC clock, feature map, E2EE
  payload/snapshot/asset crypto with key epochs, X25519 account
  key-distribution keypairs + AES-256-GCM sealed epoch wraps, and the RGA
  sequence CRDT (`text_crdt.py` — the `packages/domain/src/text-crdt.ts`
  port for `object.text.merge`, store schema v36 `node_text_crdt`). No GTK imports.
- `src/notees_gtk/core/api/` — synchronous REST client (`/api/relay/v2` +
  login + X25519 account keypair / member keyring / rotation routes), typed
  error taxonomy, threaded WebSocket client (WS framing v2).
- `src/notees_gtk/core/sharing.py` — headless X25519 keypair provisioning,
  all-epoch member invites, and key rotation / remove-and-rotate helpers.
- `src/notees_gtk/core/sync/` — the two-way sync engine (outbox drain,
  catch-up pull, realtime WS acceleration, op-id dedupe).
- `src/notees_gtk/core/recording.py` — durable workspace-scoped voice takes,
  deferred sealed upload, and the asset-node/audio-block/bookmark projection.
- `src/notees_gtk/core/source_resolver.py` — the shared source-input grammar
  and resolver-response normalization; `ui/source_ops.py` self-heals schemas
  and writes typed bibliographic fields.
- `src/notees_gtk/core/query/` — the query-AST v2 surface (the
  `packages/query` port): compile-time placeholders, the SQLite compiler +
  executor over the mirror, the pure global-search AST builder, the text
  query DSL (parser + name-resolution contract), and the condition-builder
  model (the `filterBlockModel.ts`/`filterQuery.ts` register port — the
  family/operator registers, the target-mode switch, the prune), and the
  pure v1→v2 query-AST migration mapping (the `map-query-ast-v1-v2.ts` port).
  No GTK imports.
- `src/notees_gtk/core/graph/` — the graph surface's headless layers (the
  `packages/store/src/graph.ts` reduced topology projection, the
  deterministic force-directed layout, breadth-first local focus, the viewport
  math, and the `colorGroups.ts` port with the at-load legacy migrations). No GTK imports.
- `src/notees_gtk/data/` — the local SQLite store: outbox, dedupe log, seq
  cursor, mirrored node table, and the appliers (row-LWW, OR-Set membership,
  extends closure, property wire semantics). No GTK imports.
- `src/notees_gtk/ui/` — GTK4/libadwaita chrome (window, tree, editor,
  page view, worker, `sharing_dialog.py` for X25519 member custody, sealed
  static/live/confidential publications, per-node grants, recipient
  decryption, and isolated shared spaces); `outline.py` is the headless recursive
  outliner model and `context_panel.py` the on-demand class/property editor;
  `ast_render.py` is the pure token-stream → view-record
  renderer and stays headless-testable; `selection_model.py` and
  `undo_journal.py` own ordered block selection and cross-surface inverses;
  the query-token section
  (`query_section.py` + the headless `query_run.py` controller) renders the
  token's AST as a live section and opens the condition builder with coalesced
  plain/aggregate preview and original-state revert (`query_preview.py`)
  (`query_builder.py`), whose commits rewrite the token's `queryAst`
  through the content-update op path (`query_tokens.py`, headless);
  `transfer_ops.py`/`transfer_pdf.py` implement rich document formats and
  version-2 JSON archive re-import; `page_sections.py` hosts reference and
  history tabs while `page_toc.py` derives heading navigation; the
  graph surface (`graph_view.py`) draws the headless `core/graph/`
  projection (topology, deterministic layout, viewport, color groups — all
  GTK-free and unit-tested) behind the "Graph" sidebar row; the Tasks hub
  (`tasks_hub.py` over the headless `core/tasks.py` reads — sections,
  Review queue, Projects grouping, reminder moments, postpone eligibility)
  writes through the pure `task_ops.py`/`task_capture.py` envelope builders
  (the shared close/reopen command, postpone, explicit-target capture), with
  live filters/grouping and the full RR5 editor (`recurrence_dialog.py`).
- `tests/` — pytest suite; `tests/fixtures/wire/` is the GTK copy of the
  canonical protocol fixture corpus (see the lockstep law below — never
  edit those bytes).
- `PKGBUILD` + the monorepo root's `.github/workflows/` (`ci-gtk.yml`,
  `release-gtk.yml`) — Arch packaging and CI/release
  (operations detail in the operations skill).

## Commands

- Setup: `uv sync` (Python 3.12; the `ui` extra pulls PyGObject and is only
  needed to run the app, not the checks).
- Gate (blocking, mirrors `ci-gtk.yml`): `uv run pytest && uv run ruff check &&
  uv run mypy src`.
- Arch package locally: `makepkg -si` from a clone.
- Live end-to-end check: build the sync server + its package dists in this
  monorepo (`pnpm --filter @notees/server... build` at the repo root — the
  `...` builds the workspace deps' dists tsup resolves on a cold checkout).
  `tests/test_live_server_e2e.py` locates the monorepo root automatically
  (`NOTEES_V2_ROOT` overrides) and self-skips when the server build or node
  is absent; `ci-gtk.yml` builds the server so CI always runs it.

## Invariants

- **The fixture corpus is byte-pinned.** The canonical corpus lives in this
  monorepo at `packages/protocol/fixtures/`; `tests/fixtures/wire/` is the
  GTK copy, sha256-identical by fiat — the root `fixture-drift.yml` workflow
  fails any commit that changes one copy without the other (the Flutter copy
  at `clients/flutter/test/fixtures/wire/` is the third leg). Never edit,
  reformat, or regenerate those bytes; a fixture change updates every copy in
  the same commit.
- **Lockstep law.** A wire/applier change is not done until the three
  implementations converge — the TS reference, this client, and Flutter — each
  with fixtures exercising every affected applier. Recipe:
  `references/development-workflow.md`.
- **displayTemplate render consumption is PENDING (store done, schema v24,
  2026-10-29).** The store/applier layer accepts and resolves the class-level
  `displayTemplate` (fixture `class-display-template.json`), but no GTK
  surface renders it yet — the web reference chrome (mentions, pickers,
  breadcrumbs, search rows) does. When building class-aware titles, read the
  contract in this monorepo's `packages/protocol/SCHEMA.md` (reference-chrome
  only, the tri-state, the dual-key/folded placeholder rule, the
  equal-rank first-index-wins alias precedence).
- **Fail loud; no backward compatibility.** Retired wire keys are rejected
  outright by the strict schemas; the stored log is rewritten in place by
  one-time migrations, never read compatibly.
- **Title-is-content.** No `name` field exists on the wire; a node's title IS
  its text content. A page's own content MAY carry inline rich tokens
  (mentions, external links — the header title is a full editor row); class
  content stays text-only, and create-as-main plus promotion remain the
  lossy flatten boundaries. Display-name derivation flattens to text.
- **The operation log is the only authority.** Every SQLite database this
  client writes (mirror, outbox bookkeeping) is derived state.
- **Fleet-agnostic artifacts.** Never hardcode machine names, IPs, or tailnet
  names in code, templates, or docs; concrete values live only in
  gitignored host-local files.

## Records index (scan, don't embed)

| Record | Home |
|--------|------|
| Shipped work | `CHANGELOG.md` in this tree (newest first, one entry per slice) |
| In-flight proposals | none today; if the repo grows proposal folders they follow `.plans/YYYY-MM-DD-HHMM-<slug>/` (the monorepo root's `.plans/`) |
| Project skills | `.agents/skills/` (auto-discovered by Kimi Code, Project scope) |

## Working rules (owner)

- **The changelog is the record:** what shipped and why lives in
  `CHANGELOG.md` — one entry per shipped slice, newest first. `AGENTS.md` is
  static guidance: never append history, dates, or work-record entries to it;
  edit it only when the guidance changes. Before implementing, skim
  `CHANGELOG.md`. A change without its changelog +
  doc updates is not done.
- **Docs are part of the change:** behavior, wire, or UX changes update
  the relevant docs in the same pass — this monorepo's
  `packages/protocol/SCHEMA.md`/`WIRE.md` when the wire changes, this file
  and the skills when they describe changed reality.
- **No legacy version names:** narrative v1/v2 history and milestone labels
  (M1–M5) stay out of comments, docs, and test titles. Live version
  identifiers are the only exceptions — envelope v4, `/api/relay/v2`, WS
  framing v2, fixture paths under `tests/fixtures/wire/`, `v2.0.0-mN`-style
  client tags, and DB-schema version numbers (`SCHEMA_VERSION`, web-schema
  v5→v15 parity notes).
