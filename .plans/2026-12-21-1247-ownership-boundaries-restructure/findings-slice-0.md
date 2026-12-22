# Slice 0 findings — investigations (exit criteria: command + dataset + go/no-go)

Date: 2026-12-21. Base: worktree at `e7b65dc4f`.

## 1. Change coupling (web bounded-context validation)

Command (90-day window, 2026-12-21):

```sh
git log --since="90 days ago" --format="COMMIT:%h" --name-only -- apps/web/src/features \
| <pair/frequency counter over top-level feature dirs>
```

Dataset: 554 commits touched `apps/web/src/features/`.

Top co-changed pairs (count = commits touching both in the same commit):

    38 collection <> page-sections        18 command-palette <> pickers
    38 classview <> collection            18 metadata <> pickers
    33 classview <> metadata              18 block-editor <> metadata
    29 classview <> page-sections         18 calendar <> metadata
    27 calendar <> classview              17 calendar <> page-sections
    27 collection <> metadata             16 classview <> pickers
    25 block-editor <> collection         16 metadata <> node-menu
    24 calendar <> collection             15 modals <> settings
    23 metadata <> modals                 15 block-editor <> node-menu
    21 modals <> sources                  15 metadata <> page-sections
    20 modals <> pickers                  ...

Change frequency by dir (commits, 90d): collection 161, classview 92,
calendar 92, metadata 89, modals 82, block-editor 67, page-sections 61,
pickers 52, sources 50, settings 45, node-menu 40, workspaces 37,
command-palette 31, sharing 28, date-pickers 22, export 18, sidebar 16,
import/templates 11, icon-picker/trash 8, everything else ≤7.

Reading:
- `modals`, `pickers`, `node-menu`, `settings`, `workspaces`,
  `command-palette`, `date-pickers` co-change with EVERYTHING — they are app
  chrome / integration points, not bounded contexts.
- Two real clusters: records/views (`collection`+`classview`+`metadata`
  +`page-sections`) and time (`calendar`+`date-pickers`). `block-editor` is
  the editor core; `sources` pairs mostly with `metadata`/`modals`.

**Go/no-go for the slice-5 module map: GO — adjusted.** Proposed modules:
`records` (collection, classview, metadata, cards), `outliner`
(block-editor, page-sections, editor), `calendar` (calendar, date-pickers),
`sources`, `sharing`, and a `shell` integration module (modals, pickers,
node-menu, settings, workspaces, command-palette, sidebar, trash,
icon-picker, find-in-page) — the measured cross-cutting dirs become explicit
integration points with public APIs, exactly the §3.5 contract.

## 2. Build and test economics

Command: `time pnpm --filter @notees/web typecheck` / `time pnpm --filter
@notees/web test` (worktree, warm caches, this host).

Measured (warm, worktree at e7b65dc4f):
- web typecheck: 16.2s
- web test: 227.8s wall, 114 files, exit 0 (green at this base)
- server suite: 44.5s wall (385 tests) · package suites: protocol 2.9s
  (1067 tests), domain 361, export 334, store 1245+2 skipped, sync 117,
  query 540 · cli suite green (measured in the pre-landing gate below).

Reading: F1's "web changes pay the full platform gate" holds at the serial
`pnpm test` level — any slice touching packages triggers every suite.
Scoped-gate discipline (the runbook's "gate economics") is the relief valve;
module boundaries (slice 5) add import-level scoping but do NOT cut suite
runtime by themselves. Score slice 5's value on ownership/decay resistance,
not minutes saved.

**Go/no-go: GO — proceed with slice 5 as designed; no CI-economics blocker.**
