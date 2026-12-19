# Web performance and UX audit

Date: 2026-12-19 · Stack: `apps/web` production build, React 19, worker SQLite, E2EE relay · Method: Playwright against an isolated synthetic relay and disposable keyed workspaces. No owner workspace or personal data was touched.

## Headline

The dominant editing problem is main-thread rendering, not SQLite. A 500-block page degrades from 53.7 ms median Enter-create latency at 80 blocks to 224.5 ms, with 541 long tasks. Search remains usable at this size but slows with page complexity. The sweep also confirmed an offline-mode error loop, stale search titles, a misleading Shares permission error, and a 200%-text truncation. The first structural-cache change did not improve latency; subsequent render-focused changes target the measured cause.

Baseline captures: `baseline-online*/`, `ux-baseline/`, `cpu-baseline-100/`. Findings use Warning for broken or blocking behavior and Note for polish or scale-dependent degradation.

## Findings

### W1 — Block creation scales through repeated whole-tree React work

Evidence: `baseline-online/metrics.json`, `baseline-online-500/metrics.json`, `cpu-baseline-100/cpu-profile.json`, `apps/web/src/ui/EditThread.tsx`, `apps/web/src/ui/outliner-context.ts`.

- 80 blocks: Enter-create p50 53.7 ms, p95 82.2 ms, 3 long tasks.
- 500 blocks: p50 224.5 ms, p95 424.8 ms, max 513.8 ms, 541 long tasks.
- Palette open rises from 49 ms to 243 ms; common palette search 196 → 344 ms; full search 309 → 607 ms.
- `getBlockTree` averages about 2 ms and `multiRead` about 1 ms in the 200-block diagnostic run. SQLite is not the dominant stage.
- CPU sampling names repeated icon resolution, row rendering, and native layout work. The edit-thread provider also replaces its context value on every editing transition, broadcasting a render to every row.

Fix shape: resolve icons without a thrown JSON parse per render; skip offscreen layout/paint while keeping rows mounted; deliver focus and edit-thread updates only to the target row and overlay. Keep selection behavior and dnd-kit's single re-registration floor intact.

### W2 — Deliberate offline mode runs a failing sync loop and warns against local work

Evidence: `baseline-create-stall/failure--1440.png`, `baseline-smoke-2/after-add--1440.png`, `apps/web/src/core/workspace-client/client-sync.ts`, `client-context.ts`.

Choosing **Work offline** immediately reports `Sync: error`, repeatedly logs `TransportError: not connected to a sync server (offline mode)`, and can show the backend-down risk lock. This is a deliberate local-only mode, not an outage. The failed background work also interferes with first-block creation.

Fix shape: offline bootstrap seeds locally without sync or realtime; background pushes stay parked for later adoption and report no error.

### W3 — Fresh search hits can render as “Untitled”

Evidence: `baseline-online/search-results--1440.png`, `ux-baseline/search--768--dark.png` (DOM text in `ux-sweep.json`), `apps/web/src/features/pickers/NodeResultItem.tsx`.

Some rows display **Untitled** while their snippet contains the actual block text. The row always preferred the cached node over the fresh search response, including a creation-era empty content row.

Fix shape: render the node with the newer `updatedAt`, allowing either the fresh response or a later cache refresh to win.

### W4 — Members without share-management rights see a failure/retry surface

Evidence: `ux-baseline/shares--1440--dark.png` and `ux-sweep.json`, `apps/web/src/features/sharing/SharesHub.tsx`.

The Shares hub renders **Failed to load shares** plus the raw lowercase `managing shares is owner/admin only` message and **Try again** for an expected permission boundary.

Fix shape: an explanatory owner/admin permission state, with retry reserved for operational failures.

### W5 — The read replica applies local creates without advancing read revisions

Evidence: offline creation initially completed `applyOps` while the new row stayed absent, `apps/web/src/worker/reader-core.ts`, `apps/web/test/reader-core.test.ts`.

The replica forwarded and applied local envelopes but never called the revision notification used by remote batches. A previously served `getBlockTree` therefore answered `READ_UNCHANGED` forever. Online relay catch-up masked it by keeping reads on the writer longer.

Fix shape: convert forwarded apply summaries into `notifyFromInfo`, and fully invalidate after bootstrap/reset/restore. Acceptance: a served page tree re-serves a forwarded child create, and the real offline create/search flow passes.

### N1 — Long profile names break mid-word at 200% text

Evidence: `ux-baseline/editor--390--text200.png`, `apps/web/src/ui/app/Sidebar.css`.

The two-line clamp renders account text as `au` / `d…`. Fix shape: one readable line with ellipsis.

### N2 — Search state is not deep-link stable across navigation

Evidence: `ux-baseline/ux-sweep.json` records `/search` after navigating with `?q=shared%20vocabulary`; `apps/web/src/ui/SearchPage.tsx` keeps the query only in component state.

The query survives the field but the URL drops it, so refresh/share/back behavior cannot reconstruct the same search. Fix shape: synchronize debounced query state with the `/search?q=` URL while retaining the existing title and route.

### N3 — Rapid authoring can flood the relay and produce HTTP 429

Evidence: `baseline-online-500/metrics.json` records hundreds of 429 responses; `apps/web/src/core/workspace-client/client-context.ts`.

Every local write could start a relay push. Fix shape: coalesce bursts, keep one request in flight, and queue one drain. Slow sequential creates can still exceed a relay's rate policy, so coalescing alone is not a complete throttle.

## Verified good (baseline)

- All 16 default hubs own a route and tab title. No unnamed interactive controls or horizontal document overflow was found in the scanned surfaces.
- Journal, calendar, populated editor, search, and settings have live regions; the search result scan found no missing accessible names.
- Empty hubs generally provide next-step guidance. Classes, tasks, sources, contacts, assets, graph, trash, archive, and settings render populated/default states without shell overflow.
- Keyboard stops have visible focus indicators. The history chevron expands on `:focus-visible`.
- Export, share, delete/restore, compact/mobile, and both-theme checks are recorded separately under `flows-after/` and the final capture pass.

## Retracted and rejected hypotheses

- **Structural cache breadth is the primary latency cause:** rejected by measurement. `after-cache-scope-500` was 237.6 ms median, no better than baseline. The scoped invalidation remains useful for avoiding unrelated reads, but is not a performance claim.
- **Batching update/create fixes end-of-block creation:** rejected for this gesture. End-of-block Enter is one create; batching applies to mid-text splits and other multi-op gestures.
- **The history chevron is keyboard-inaccessible:** retracted. It is zero-width at rest but expands on keyboard focus.
- **Mobile surfaces are obscured by a layout defect:** rejected as a probe artifact. The drawer was open from the prior surface; final captures close it before judging content.
- **A 25 ms push debounce eliminates 429s:** rejected for slow sequential creates. It groups only synchronous bursts.

## Prioritized action plan

1. Remove context-wide edit/focus broadcasts and repeated icon exceptions; acceptance: the Enter render pin and identical 500-block benchmark improve, selection/editor suites stay green.
2. Stop deliberate-offline sync attempts; acceptance: seeded local workspace, no error callback, no backend-down lock.
3. Render fresh search titles and explain share permissions; acceptance: regression tests and recaptured surfaces.
4. Fix mid-word truncation; acceptance: 390px/200%-text recapture.
5. Synchronize `/search?q=` and rate-limit policy follow-up remain separate behavior changes; they are not smuggled into the render optimization.

## Scope not covered

- Million-envelope production-scale replay, account-password-custody unlock, and real multi-member/key-rotation behavior were not measured. The performance figures describe synthetic keyed workspaces at 80–500 blocks on one page.
- Pivot, Gantt, whiteboard editing, source-resolver network calls, confidential-share decryption, and live shared-space mirror leadership were not exercised.
- The audit does not claim a universal 100× improvement. Only measured operations and sizes are reported.

## Final verification

- **Performance:** `after-focus-thread-500/metrics.json` — Enter p50 **224.5 → 172.7 ms (−23%)**, p95 **424.8 → 300.2 ms (−29%)**, max **513.8 → 390.3 ms**, long tasks **541 → 443 (−18%)**. Palette open **243 → 135 ms**. Common multi-term search remains roughly unchanged at this size; no universal speedup is claimed.
- **Final 500-block repeat:** `final-500/metrics.json` confirms Enter p50 **185.0 ms**, p95 **303.1 ms**, max **369.6 ms**, **478** long tasks, and palette open **140 ms**. Full search is **552 ms** (baseline 607 ms); common multi-term search is **337 ms** (baseline 344 ms). No unnamed controls or horizontal overflow; the run still records relay 429s, matching N3.
- **Small-page render probe:** 100-block Enter p50 **103.8 → 62.5 ms**, long tasks **55 → 6**. The CPU profile drops `resolveIcon` from the hot-function list and roughly halves native program samples.
- **Correctness:** 49 focused editor/render/selection tests, 14 reader-core tests, and focused cache/search/sharing/offline tests pass. The new Enter pin catches the repeated full-tree render; the replica pin catches stale `READ_UNCHANGED` after a forwarded create.
- **Real flows:** create, populated editor, search, export modal, Share modal, delete confirmation, populated Trash, and restore all pass (`flows-after/`).
- **Offline:** block creation and search pass with the outbox parked and no sync error or backend-down lock (`offline-after-verified-4/`).
- **Visual:** final search hits carry real titles; Shares shows the permission explanation; 390px Pages has no drawer/overflow; the 390px/200%-text Comments title and count wrap cleanly (`ux-after-final/`).
- **Gate:** post-rebase full workspace typecheck and tests pass: web **343 files / 4,011 tests**, CLI **25 / 386**, plus protocol/domain/export/store/sync/query/server suites. The four suites that caught the batching/focus regressions pass **48/48** after the drain, undo-label, and standalone-collection refresh fixes. CSS token gate **CLEAN**; production web build passes.
- **Release:** code commit `4ac88ee44` landed on main. The web-only Docker redeploy is healthy; the deployed UI passes `verify-min.mjs` (`VERIFY-PASS`) through account login, encrypted unlock/replay, clean sync status, and a real palette search hit. Publish run `50498958628` succeeds and moves the web nightly tag; the desktop nightly run succeeds too.
