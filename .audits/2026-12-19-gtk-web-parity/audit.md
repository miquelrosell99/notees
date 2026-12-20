# GTK ↔ web UI/UX and feature-parity audit

Date: 2026-12-19. Stack: current `main` (`e96cf3cc8`) web image and Python GTK4/libadwaita client. Method: code inventory plus real account/workspace flows on an isolated relay and web pair, a keyed 21-object corpus, X11/Xvfb GTK input automation, Chromium probes, and compositor screenshots.

## Headline

GTK has strong protocol, E2EE, offline sync, Tasks, Cards, and graph foundations, but its primary product surface is still a single-node viewer plus a destructive whole-node plain-text editor. The audit confirmed 10 Warning-level gaps and 4 Notes in the swept shell/editor/hub paths. The largest gap is not visual styling: embedded children—the actual page body—are absent from both rendering and editing. Full capability parity remains an implementation program; this report does not claim it has been reached.

## Findings

### W1 — Page bodies are not rendered or editable

Evidence: `captures/before/gtk-05-meeting-1440.png` shows only “Weekly product review”; `captures/before/web-02-meeting-1440.png` and the day-page Backlinks capture show the seeded rich children after clean replay. `clients/gtk/src/notees_gtk/ui/window.py:1177` passes only the selected row’s AST, and `editor.py:80` opens only that row’s plaintext.

Fix shape: build an ordered recursive outline from `node_child_order`, render embedded descendants with their own tokens, and make structure and content writable through ordinary envelopes.

### W2 — GTK checkpoints are not valid current web projections

Evidence: restoring a GTK-produced checkpoint in Chromium omitted embedded children and raised `object.create: table node has no column named created_by`. Removing only the disposable checkpoint and replaying the same sealed log produced a complete, error-free web UI. `data/store.py:378` omits `created_by` and `updated_by` from `_SNAPSHOT_EXPORT_COLUMNS`, although create already projects both (`data/store.py:2136`) and current TS nodes require them (`packages/store/src/schema.ts:184`).

Fix shape: include authorship columns in snapshot export/restore and add a contract test that asserts their presence and values.

### W3 — Compact layout is blocked by a desktop minimum width

Evidence: `captures/before/gtk-12-query-390.png`; a requested 390×844 window remained 806×844 (`xdotool getwindowgeometry`). The web compact capture is 390×844. Fixed 220 px requests occur at `window.py:262`, and the navigation split has no compact behavior or sidebar-collapse action.

Fix shape: remove rigid width requests, add an adaptive sidebar/drawer and compact header, then verify 390, 768, and 200% text without clipping.

### W4 — Navigation leaks internal icon identifiers and mixes incompatible populations

Evidence: `captures/before/gtk-01-populated-1440.png` shows `mdiCalendarText`, `mdiCheckboxMarkedCircleOutline`, etc. `tree.py:368` renders `row.icon` as a label. The same ID-sorted tree mixes every system class, journal chain, page, and embedded block, with long titles clipped against a narrow fixed pane.

Fix shape: map MDI names to native symbolic icons with a neutral fallback, separate destination hubs from user pages, use display/order semantics, and keep embedded blocks out of the page navigator.

### W5 — The implemented search field is hidden

Evidence: no search field appears in any main-window capture and the expected header location could not be driven. `window.py:261` sets `show_title=False` on the header whose title widget is the search entry at `window.py:262-266`.

Fix shape: show the search title widget, add the standard Ctrl/Cmd+K search/command surface, and verify keyboard result opening.

### W6 — Rich editing is destructive and structurally incomplete

Evidence: `captures/before/gtk-06-editor-1440.png` contains only the meeting title. `editor.py:96-107` converts the whole buffer through `tokens_from_plaintext`, dropping existing marks, mentions, links, queries, and assets on save. There is no block create/split/join/indent/reorder, autosave, or global undo.

Fix shape: replace whole-node flatten/save with per-block, non-destructive edits and structural envelopes; rich tokens must never be discarded silently.

### W7 — Core metadata and page context are absent

Evidence: the GTK meeting has Tags alone, while the web meeting/day surfaces carry class pills, typed properties, Backlinks, comments, history, local graph, and page actions (`captures/before/gtk-05-meeting-1440.png`, `captures/before/web-02-meeting-1440.png`). `window.py:1177-1190` supplies tags and aliases only. `AGENTS.md:124-128` separately records displayTemplate render consumption as pending.

Fix shape: add a metadata/context panel with effective class and property reads/writes, class pills, backlinks/system sections, and displayTemplate-aware names.

### W8 — Everyday navigation and workspace workflows are missing

Evidence: web exposes Today, Journal, Calendar, Inbox, Pages, Classes, Whiteboards, Tasks, Cards, Sources, Contacts, Assets, Graph, Favorites, Recents, quick add, back/forward, settings, import/export, trash/archive. GTK exposes three hubs and the raw node tree (`tree.py:80-120`). No GTK route exists for the other workflows.

Fix shape: prioritize Inbox/Today/Pages/Classes, command creation, favorites/recents, undo, export/trash; then complete Sources, Contacts, Assets, Calendar, Whiteboards, settings, and workspace administration.

### W9 — First-run brand rendering is illegible

Evidence: `captures/before/gtk-00-login-1440.png` and `gtk-00-login-x11.png` show a tiny mark above the form. `login.py:44-47` targets a 96 px lockup after cropping, but the rendered result remains only a few pixels tall.

Fix shape: size the image widget explicitly and correct the lockup crop/scale path; recapture both color schemes.

### W10 — Advanced collection surfaces lose the information hierarchy

Evidence: `captures/before/gtk-09-graph-1440.png` is dominated by system classes and crossing edges; Cards and Tasks are sparse single-mode lists compared with the web’s grouped/filterable/view-switchable hubs (`captures/before/web-04-tasks-1440.png`, `web-04-cards-1440.png`). Query tabs/custom views/export and most collection modes have no GTK surface.

Fix shape: filter platform classes by default, add useful focus/local-graph modes, and port collection filters, grouping, view switching, and exports incrementally.

### N1 — Hub actions lack consistent native chrome

Evidence: Cards/Tasks rows and scope selectors use ad-hoc boxes with weak grouping and large empty regions (`captures/before/gtk-07-cards-1440.png`, `gtk-08-tasks-1440.png`).

Fix shape: use Adwaita cards/list rows, consistent 36–48 px row rhythm, explicit empty states, and compact-aware toolbars.

### N2 — Content has no reading/status footer

Evidence: web carries word counts and created/updated metadata; GTK has no page status region (`page_view.py:95-117`).

Fix shape: add a quiet native status strip after the core outline exists.

### N3 — Desktop actions are globally visible even when irrelevant

Evidence: Edit, attach, and sharing remain on hub screens (`captures/before/gtk-07-cards-1440.png`), where Edit has no meaningful target.

Fix shape: make actions surface-specific and disable or hide them when no applicable object is selected.

### N4 — Feature documentation overstates and understates shipped behavior

Evidence: `README.md:12` advertises plain-text editing without saying children are absent; `README.md:20` still says P-256 despite the current X25519 custody implementation. `docs/feature-status.md:26` says GTK cards are follow-ups although the hub/review surface exists.

Fix shape: update the durable parity register and user docs with every shipped slice.

## Prioritized implementation plan

1. **Data compatibility and non-destruction:** W2, W6’s flatten/save path. Acceptance: a GTK checkpoint restores into Chromium with children and successful object creation; rich tokens survive editing.
2. **Real outliner and shell access:** W1, W3, W4, W5. Acceptance: nested content renders in order; plain blocks edit/split/create locally and sync; search opens results; 390/768 layouts remain usable.
3. **Metadata and daily workflows:** W7 plus Inbox/Today/Pages/Classes and quick creation. Acceptance: typed values and class membership round-trip in the live workspace.
4. **Collection depth and workspace management:** W8, W10, N1–N3. Acceptance: each added hub has populated/empty/offline states and real create/open/export flows where the web has them.
5. **Advanced surfaces and polish:** remaining whiteboard, sharing, presence, comments/history, sources/contacts/assets, settings, and brand/theme work. Every row in `clients/gtk/docs/feature-parity.md` requires behavior coverage plus a live flow before moving to Shipped.

## Verified good

- Real keyed login, workspace open, sealed sync, and populated local reads work.
- Tasks derives both tasks, project grouping, scheduled/deadline dates, status, and postpone action (`gtk-08-tasks-1440.png`).
- Cards derives due/fresh/later counts and exposes scheduler selection/review (`gtk-07-cards-1440.png`).
- Tags, aliases, query builder, asset attach/download, member/key management have real implementations and tests.
- Web replay after checkpoint removal rendered rich nested content with zero browser errors and zero unnamed interactive elements in the scanned surface; native Tab stops showed visible focus treatment.
- GTK’s core/data trees remain headless-testable and the fixture corpus was not modified.

## Retracted

- **“Web cannot render imported children” — retracted.** The same log rendered correctly after removing the GTK-produced checkpoint; W2 is the confirmed defect.
- **“An empty-condition query is inherently broken” — retracted as a fixture bug.** The corpus initially put the query token alongside page-title content. The reference shape is a query-classed child block; the fixture was corrected before using query behavior as evidence.
- **“GTK search does not exist” — corrected.** Search and result activation are implemented; its title widget is hidden by chrome configuration (W5).

## Scope not covered live in this round

Auth failure/recovery and TOTP, sharing dialogs, file download/lightbox, review grading, task capture/write confirmation, whiteboard editing, import/export, settings, workspace administration, comments/history, and actual 200%-text GTK rendering were not all driven to completion. Their feature status above is code-inventory-based where no capture is named. Compact web capture also caught the drawer open; GTK’s measured 806 px minimum is independent direct evidence and does not depend on that web comparison. These surfaces remain in the durable parity register and must be swept as their slices land.

## Implementation round 1 — verified

- **W1 / W6:** recursive embedded children now render in child-position order with rich tokens and per-block query/asset contexts. Plaintext blocks edit independently; Enter splits, Shift+Enter inserts a hard break, and Add block authors an embedded child. Rich-token blocks refuse lossy plain-text saves. `captures/after/gtk-04-meeting-1440.png`, `gtk-10-new-block-saved.png`; independent CLI readback confirmed the created block and actor.
- **W2:** snapshot export now carries the complete semantic projection with authorship and auxiliary state, while multi-workspace stores refuse unsafe checkpoint replacement and use log replay. A GTK-produced checkpoint restored into Chromium with all children and four meeting properties and zero browser errors (`captures/after/web-02-meeting-1440.png`). Focused export/restore tests also preserve pending outbox and legacy child order.
- **W3:** allocation-driven responsive layout plus non-homogeneous content stacks produces wrapped 390/768/desktop states (`captures/after/gtk-42-meeting-390-final.png`, `gtk-43-meeting-768-final.png`, `gtk-47-meeting-1440-final.png`). Properties are on demand to preserve reading width.
- **W4 / W5:** the sidebar contains page destinations only, uses native icons, defaults to Inbox, and exposes working search (`captures/after/gtk-02-search-1440.png`, `gtk-04-meeting-1440.png`).
- **W7:** class pills and effective properties render in an on-demand native panel. Text/finite number/boolean/select writes ride `property.set`; object/date references open targets. `captures/after/gtk-50-properties-on-demand-open.png`; independent CLI readback confirmed Location changed to `Studio GTK verified`.
- **Lockstep:** `class_property.pinned` and `property.assign`/`unassign`/`empty` now converge over canonical fixtures, including pinned tiers, assigned/bound-empty rows, tombstones, and text-carrier cleanup. Store schema v36.
- **N3:** Edit/Attach/Properties actions are surface-aware, and view refreshes preserve edit mode/focus.
- **Verification:** full GTK gate 1,962 passed / 4 skipped; ruff and mypy clean across 84 source files.

### Open after round 1

W8 remains the broad workflow program: hubs, favorites/recents, quick add, back/forward, settings, import/export, trash/archive, advanced collections, whiteboards, sources/contacts/assets, and administration. W9’s login lockup still needs correction. Rich-text native editing, join/indent/delete/reorder, autosave, undo, comments/history/presence, full metadata editing, and advanced query views remain open. The 200%-text live pass is still outstanding. These are not described as full alignment.

### Verification corrections during implementation

- The first property Enter attempt produced no envelope; an explicit Apply button plus native Entry activation fixed it and the CLI readback passed.
- The first structural edit lost focus because sidebar refreshes forced read mode; refreshes now preserve the active editor.
- Compact debugging produced several intermediate invalid captures caused by hidden hub width, `Adw.Clamp` centering, and split minimums. The final accepted compact evidence is `gtk-42-meeting-390-final.png` / `gtk-48-meeting-390-final.png`; intermediate clips are diagnostic only.
- Duplicate corpus titles initially made the web probe open an empty meeting. Deterministic deep links now target the populated fixture id.
