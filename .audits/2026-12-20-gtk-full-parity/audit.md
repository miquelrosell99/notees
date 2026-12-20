# GTK full-parity implementation audit

## Scope and method

The GTK client is being advanced against the web UI through live, disposable-workspace walks rather than widget-only claims. The capability register is `clients/gtk/docs/feature-parity.md`; this report records the navigation and rich-editor implementation evidence collected here. Full parity remains an open program while any register row is partial or missing.

The live environment used the isolated relay on port 8577, the web build on port 8580, a disposable E2EE account, and GTK on X display :99. A separate Flutter audit shared that display, so GTK evidence used the `python` AT-SPI application, native window coordinates, and the GTK-derived SQLite mirror rather than the overlapping Flutter window.

## Verified implementation slices

### Navigation and collections

- Today/date-chain opening, Journal, month Calendar, Pages, Classes, Inbox/Today quick capture, Back/Forward, Alt+Left/Right, Ctrl+K, Ctrl+Shift+N, favorites, and recents were exercised live.
- Captures cover Pages, Calendar, two-line capture, favorite state, and history navigation.
- Gate at that slice: 1,967 passed / 4 skipped; ruff and mypy clean.

### Rich structural editor

- Selection-scoped Bold persists as adjacent marked/plain text tokens. Five marks are available, with Ctrl+B/Ctrl+I and shifted highlight/strike shortcuts.
- Ordinary typing autosaves without leaving edit mode and drains the relay outbox.
- Enter split preserves the left rich tokens and creates an anchored right sibling. Undo restores the original rich text and removes the created sibling; redo reapplies both.
- Tab and Shift+Tab change real parent ids. Ctrl+Up/Down changes child-order positions. Backspace joins rich streams and deactivates the removed row. Ctrl+Shift+D soft-deletes the selected row.
- Multiline clipboard paste preserves the prefix/suffix, creates an anchored sibling, and retains original rich suffix tokens. The final Gamma/Delta case produced Gamma in the original row and Delta plus the original suffix in the new row.
- Existing mentions, class links, typed links, math, quotes, assets, queries, embeds, and whiteboard tokens are treated atomically by the rich-token mapper; unit tests cover token round trips, repeated edits, boundary insertions, hard breaks, slicing, and mark toggles.
- Reviewed captures include `captures/editor-live.png`, `captures/editor-before-undo.png`, and `captures/editor-structural-final.png`.
- Final gate: **1,980 passed / 4 skipped**, ruff clean, mypy clean across 91 source files.

## GTK4 issues found and corrected

- Replaced the removed `focus-in-event` connection with `Gtk.EventControllerFocus`.
- Replaced the invalid drag-content constructor with `Gdk.ContentProvider.new_for_value`.
- Handled GTK4 selection bounds as `()` or `(start_iter, end_iter)` through one helper.
- Replaced the GTK3 clipboard path with asynchronous GTK4 clipboard reads through the owning text view.
- Restricted drag initiation to bullet handles so row drag controllers cannot consume text focus.
- Corrected create/delete inverse journal direction, union-snapshot iteration, shifted redo/delete keyvals, and `ISO_Left_Tab` outdent.
- Connected formatting to the same undoable save path as ordinary text edits.

## Metadata and property evidence

- Agent and Task class assignment/removal changed real `class_ids`; `node_property` assignment, Empty, and Unassign retained their separate contracts.
- Location stored a typed string; Event date stored a deterministic day-node reference with `09:30`; Related review stored a Research notes `{nodeId}` reference selected through the searchable native picker.
- Native schema creation produced a boolean `Reviewed` and a Select `Review state` with Todo/Doing/Done options and a Doing default. The boolean stored `true`; Done stored the correct option UUID.
- A fresh Final channels multi-select produced one effective authored row containing both Native and Web option ids. Explicit Add/Remove buttons made the complete flow accessible without switch-coordinate ambiguity.
- Sidebar duplicate-selection suppression keeps long metadata drafts open during background refresh.
- Composite local property row ids remain on positional writes to avoid creating duplicate OR-set elements; native UUID identities keep stable element addressing. Full gate after this slice: **1,987 passed / 4 skipped**, ruff and mypy clean across 93 source files.

## Class definitions and page-section evidence

- Created `Review class`, saved `{{Review state}}`, assigned Meeting as its direct extends parent, bound Review state, and enabled Pinned. Show-in-node-rows remained off after one missed pointer toggle and is covered by the binding read/write implementation rather than claimed as live evidence.
- Assigning the class to Weekly product review resolved its title to `Done`; moving it up persisted the order Task, Agent, Review class, Meeting.
- Research notes exposed its backlink to that source under the templated title `Done`; Unlinked mentions was correctly empty and Created/Edited activity rendered with timestamps and actors.
- The same resolver now feeds the tree, Pages, cards/tasks, pickers, references, and backlink rows. Sidebar refreshes preserve the current class/page and open drafts.
- Full gate after this slice: **1,989 passed / 4 skipped**, ruff and mypy clean across 96 source files.

## Workspace operations evidence

- General exposed all seven feature toggles; Tasks disabled and re-enabled through real `workspace.feature.set` rows.
- Markdown export wrote `# Inbox`. Nested Markdown import created Imported review with Parent block and Sibling block under the root and Child block under Parent block.
- Imported review archived and unarchived successfully. A trashed block restored, and another was permanently removed. Empty-trash has an explicit confirmation path.
- Sync now completed; verified rebuild replayed 90 nodes with `rebuild_pending = 0` and zero pending outbox. Sync exposes cursor, pending/quarantine counts, outbox records, and rebuild controls.
- Full gate after this slice: **1,991 passed / 4 skipped**, ruff and mypy clean across 98 source files.

## Library and collection evidence

- Sources created Native client research and exported BibTeX with the correct title. Read later exposed the same web source.
- Grace Hopper exported to vCard; importing a channel-bearing vCard created a second person with Given name, Family name, Email, and Phone through normalized schema lookup.
- A sealed text asset uploaded through the accessible path picker, appeared in Assets with Open/Download/Delete, decrypted to the original bytes, and was deleted with its metadata removed.
- The structured builder created a saved query. It returned table rows, switched to cards, and exported CSV. External DOI metadata resolution remains open.
- Full gate after this slice: **1,992 passed / 4 skipped**, ruff and mypy clean across 100 source files.

## Comments, version history, and presence evidence

- Added `GTK live comment` under Research notes and `GTK nested reply` under that comment through the native composers. SQLite confirmed both carried the seeded Comment class, the reply named the top-level comment as parent, and neither appeared in the document outline.
- Deleting the top-level comment trashed the whole test thread. The relay outbox drained to zero pending rows.
- Sealed history loaded off the UI thread. Restoring Research notes appended a distinct `Edited content` operation above `Created`; exact payload-target filtering and HLC ordering are regression-tested.
- A second authenticated realtime socket produced the visible header state `d398cee6 typing · 3`. Disconnect delivered `left: true` and hid the label. Presence never enters the store or outbox; strict frames preserve required nulls when clearing carets and convert Unicode code-point offsets to UTF-16 units.
- The live walk caught and fixed encryption-banner reparenting on login, an unsupported entry accessibility method, and initially expanded comments not loading. Full gate: **2,001 passed / 4 skipped**, ruff and mypy clean across 102 source files.

## Sealed publication evidence

- Published Research notes as a static snapshot. Chromium decrypted its sandboxed iframe and rendered the page title and nested body with no error surface. Reseal minted a new fragment URL, returned 404 for the predecessor, and rendered the replacement.
- Published a subtree-keyed live link and verified its connected bootstrap viewer. The outbox now resolves the deepest device-held edit capability for every write, including create destinations, so GTK edits carry the live `keyId` and write capability.
- Published and received a confidential share using an out-of-band password. Native recipient decryption rendered the content locally; the relay carried only ciphertext and KDF metadata. Created and revoked a read grant with its unified lifecycle row.
- Browser diagnosis found the shared live viewer could not repaint because its sandbox made `contentDocument` null. Replaced document writes with `srcdoc` painting, asserted the path in `apps/server/test/live-shares.test.ts`, and verified on an isolated relay: a restored GTK session published a subtree-keyed edit and the open viewer changed from `Viewer live page` to `Viewer live page Repainted update` with `Live · updated` badge.
- Verification: full GTK gate **2,006 passed / 4 skipped**, ruff/mypy clean across 103 source files; focused live-share server tests **2 passed**, dependency builds and server typecheck clean; browser static/live/reseal/update evidence reviewed. Isolated shared-space mirroring remains open.

## Isolated shared-space evidence

- An asset-bearing source page bootstrapped into a separately keyed target with different raw workspace keys. The target retained the rich asset token, decrypted copied bytes under its own key, and preserved the authored property value. Source-to-target and target-to-source edits both converged; resume produced no duplicates, lease-expiry recovery reacquired leadership, and revocation succeeded.
- Rich page content needs a lossless update after create-as-main flattening. The projection now emits it, with regression coverage. Pre-bootstrap content operations register read-only mappings so later RGA splices resolve without replaying old content.
- The real workspace exposed migrated property-schema column order and a missing additive column. Schema reads now use column names instead of positions; a `display = bullet` regression test proves correct fresh/migrated payloads.
- Native dialog verification created a reader link, showed Leader after refresh, opened the independently keyed target and its mirrored page, refreshed workspace metadata, and revoked the link. Full GTK gate and mirror/lease acceptance evidence cover 2,017 tests plus ruff/mypy across 106 source files.

## Embed and whiteboard evidence

- Full embed rendering shows the live source and nested body; Card and Wide persist their token modes, source navigation works, and a back-reference renders a bounded `recursive embed` warning. Nested listeners are disposed with their parents, mixed embed tokens retain their positions, and the compact selector matches native chrome.
- The Whiteboards hub creates class-filtered boards. Live pointer walks covered card/sticky creation, rectangle, ellipse, line, arrow, pen, highlighter, eraser, text, connector snapping, object movement, marquee selection, Center X alignment, green/blue appearance, width 12, zoom, and card deletion. The final board has two cards, six shapes, and one pen stroke; every deleted test card is inactive and absent from layout geometry.
- Reviewed captures include `captures/embed-full-final.png`, `captures/embed-card-verified.png`, `captures/embed-wide-verified.png`, `captures/embed-recursion-verified.png`, `captures/whiteboard-preserved-state.png`, and `captures/whiteboard-card-delete-verified.png`.
- The live walk found and fixed recursive workspace-list reopening (which spawned thousands of engines and exhausted the relay throttle), skipped same-workspace engine construction after login, transient key-service errors being misreported as encryption lock, an unavailable `Adw.Frame`, drag offsets treated as absolute coordinates, viewport/selection resets on each canvas write, inert automatic tool resets, and stale card geometry restored by a second commit.
- The in-session unlock dialog now presents and successfully re-derives the workspace key. Valid workspace writes drain to zero; a fresh in-memory projection independently replayed the sealed relay and returned the same board, Full embed token, and zero active deleted cards.
- Full GTK gate: **2,024 passed**, ruff and mypy clean across 109 source files.

## Inline capture, pointer reorder, and editor-history evidence

- Typed `@` replaced its sigil with a real Embed source mention and unique link id. Typed `#` assigned Embed source as a tag without inserting a fake inline token. Typed `+` assigned the native Audit class, and Insert class link produced both membership and a `class_link` token while preserving the existing tag.
- Native pointer gestures moved Gamma before Beta and then after Beta, proving both target halves with ordinary anchored writes and zero pending outbox. Root rows are excluded from sibling targets, and all moved nodes remain embedded.
- Class-link undo restored the sigil state and removed membership; Redo restored both token and membership. Snapshot inverses now cover class/tag ids and `isEmbedded` as well as content and parent ids. History buttons update sensitivity after the destination stack is appended, so alternating Undo/Redo works.
- Reviewed captures include `captures/editor-mention-dialog.png`, `captures/editor-tag-dialog.png`, `captures/editor-class-dialog-ready.png`, and `captures/editor-capture-drag-final.png`.
- Full GTK gate: **2,032 passed**, ruff and mypy clean across 111 source files.

## Editor view-transform evidence

- Outline, Prose, Cards, and Table all render and edit the same Alpha/Beta/Gamma nodes. Prose removes the bullet gutter, Cards uses real frames, and Table shows a Content/Details grid with resolved Audit class and Block roles.
- Condensed shows the long Gamma excerpt with an accessible expand control; expanding changes it to Collapse without changing the stored paragraph. Cards and Condensed both survived an application restart.
- Reviewed captures include `captures/editor-view-prose-fixed.png`, `captures/editor-view-cards-final.png`, `captures/editor-view-table-fixed.png`, `captures/editor-view-condensed-final.png`, and `captures/editor-view-condensed-expanded.png`.
- Full GTK gate: **2,033 passed**, ruff and mypy clean across 111 source files.

## Command palette, deep links, and floating-window evidence

- Ctrl+K ranks commands and nodes. The palette opened Editor capture in a unique non-modal floating window; typing there appended a text token to Alpha while preserving its mention, and Open in main returned to the shared page.
- Copy current node deep link produced a workspace-scoped native URI. Navigating to Embed source and opening that URI returned to Editor capture. A separate process-level `notees://node/...` call then opened Embed source through the running application, after fixing argument-vector forwarding to `NoteesApp.run(sys.argv)`.
- Reviewed captures include `captures/command-palette.png`, `captures/floating-editor.png`, `captures/deep-link-main-verified.png`, and `captures/deep-link-process-open.png`.
- Full GTK gate: **2,036 passed**, ruff and mypy clean across 114 source files.

## Account and security evidence

- Profile save returns the server-canonical name. Native password change/revert both authenticate and unwrap the same master key, and the current session remains valid. The old password no longer authenticates after a change.
- Fresh-account reproduction exposed a cross-client defect: change-password replaced only the KDF wrap, not the password hash. The server now requires `newPassword` and updates hash + wrap atomically; the web payload carries the same field, and recovery redemption follows the same contract. A real same-master regression proves new-password login, master continuity, and old-password rejection.
- Eight recovery codes render once locally and eight opaque rows install on the relay. A user API key shows its token once, installs local custody, and revokes; the active view filters revoked rows.
- Reviewed captures include `captures/account-profile.png`, `captures/account-security.png`, `captures/account-recovery-verified.png`, and `captures/account-api-key-created.png`.
- Full server gate **383 tests**, full GTK gate **2,039 passed**, ruff/mypy clean across 116 source files, and server/web typechecks.

## Graph focus and incremental merge evidence

- Workspace, Focus 1/2/3, and Focus current page rebuild and reframe a deterministic undirected BFS neighborhood. Pure tests pin depth bounds, reverse edges, deterministic ordering, missing roots, and isolated roots.
- A disposable connected fixture shows Graph root and Graph neighbor with one tag edge in both workspace and two-hop focus scopes. The isolated Graph root remains visible with zero edges. Node labels now follow the GTK foreground and are readable in the dark theme; counts use correct singular/plural forms.
- Ordinary editor typing emits `object.text.merge` from the live SQL RGA projection. The native block materialized `Concurrent native text` at merge lamport 1. Independent A/B edits converge in both delivery orders with exactly one copy of each addition; replacement, no-op, missing-node, and class fallback cases are covered.
- Reviewed captures include `captures/graph-focus-isolated.png`, `captures/graph-connected-workspace.png`, `captures/graph-connected-focus.png`, and `captures/graph-merge-typed.png`.
- Full GTK suite: **2,045 passed**. Changed source/tests pass ruff and mypy covers 117 source files. The repository-wide ruff command remains blocked by the pre-existing import-order finding in `tests/test_whiteboard_model.py`, which this slice does not modify.

## Voice recording evidence

- Native header/palette recording supports pause/resume, labeled flags, cancel/save, and closing/reopening the dialog without stopping the take. Status text uses a stable two-line register and the header microphone icon restores after save.
- Takes persist as workspace-scoped local audio plus metadata. Failed uploads retain the bytes and error; drains never process another workspace's take. Successful saves create an Asset-classed asset node, attach sealed CAS bytes, create an embedded `asset_ref` block under the destination, and create editable `⚑ m:ss label` bookmark blocks.
- The headless host had no capturable PipeWire target. The real GTK dialog and complete save path were therefore exercised with constructor-injected GStreamer `audiotestsrc`; production capture uses `pw-record` and reports the actual recorder error when no microphone is available.
- Live acceptance covered pause/resume, a background take, `Decision` flag, save, sealed upload, and restart. SQLite contains the embedded audio reference and `⚑ 1:06 Decision`, with zero pending or quarantined operations. Independent relay download/decryption returned a valid 48,185,388-byte RIFF/WAVE file.
- Reviewed captures include `captures/voice-tone-recording.png`, `captures/voice-paused.png`, `captures/voice-flag-confirmed.png`, `captures/voice-save-final.png`, and `captures/voice-restart-verified.png`.
- Full GTK suite: **2,049 passed**; changed source/tests pass ruff and mypy covers 119 source files.

## Source metadata resolver evidence

- The shared classifier passes all 23 canonical vectors. Resolver calls route DOI/ISBN/arXiv/PMID/ADS through `GET /api/resolve` and URLs through `POST /api/resolve/pdf?url=`; the dialog fetches off the UI thread and invalidates stale previews on edits.
- Real `10.1038/nature12373` resolution previewed Nanometre-scale thermometry in a living cell with journal-article type, eight authors, 2013, DOI, and an open-access PDF link. Create persisted ten bibliographic properties, including authors, journal fields, publisher, URL, and a deterministic 2013 year-node reference, with zero pending or quarantined operations.
- The first live pass exposed a fresh-workspace schema gap. Creation now self-heals missing property schemas and class bindings before values; regression coverage proves no metadata is dropped and publication dates stay typed.
- Duplicate lookup covers property-bearing subclassed nodes independently of hierarchy seed rows. A repeated fetch shows the library warning plus Open existing and Create anyway; Open existing navigates to the persisted source.
- Reviewed captures include `captures/source-dialog-resolved.png`, `captures/source-created-complete.png`, `captures/source-duplicate-verified.png`, and `captures/source-open-existing-verified.png`.
- Full GTK suite: **2,075 passed**; changed source/tests pass ruff and mypy covers 122 source files.

## Rich document transfer evidence

- General now opens format pickers for import and export. Export covers Markdown, HTML, Unicode Pango/Cairo PDF, DOCX with rich runs, LaTeX, CSV, and version-2 Notees JSON; import covers Markdown, HTML, DOCX, LaTeX, and JSON.
- Unit coverage checks HTML formatting, valid OOXML, LaTeX, CSV, native PDF bytes, import round trips, fresh JSON identities, reference remapping, forward-reference ordering, per-schema indices, and typed property replay.
- Live export of the resolved source produced a version-2 archive with all ten properties, a DOCX containing its title, and a PDF whose `pdftotext` output contains the same title. Live JSON re-import created a fresh source and replayed all ten properties with zero pending or quarantined operations.
- The live walk caught and fixed global property indices: archive slots now increment per schema per node. A regression with two single-value schemas prevents recurrence.
- Reviewed captures include `captures/transfer-export-picker.png`, `captures/transfer-json-import-complete.png`, plus reviewed DOCX/PDF/JSON artifacts under `runtime/`.
- Full GTK suite: **2,079 passed**; changed source/tests pass ruff and mypy covers 125 source files.

## Ordered navigation evidence

- Navigation now filters through `rendersWithDocumentChrome`: classes, embedded blocks, parentless block-role members, and inert standalone children stay out. Sibling groups consume the store's `node_child_order` positions with readable fallback ordering; native icons remain intact.
- Regressions cover parentless block classes, embedded and inert standalone blocks, legitimate child pages, and position ordering. The live unlocked sidebar shows journal/source pages in authored order with block-role assets excluded.
- Full GTK suite: **2,081 passed**; changed source/tests pass ruff and mypy covers 126 source files.

## Selection and cross-surface history evidence

- Ordered multi-block checkboxes expose Move up/down, Delete, and Clear. Same-parent moves and multi-subtree deletes land as one journal entry; one bounded journal now spans editor, creation, metadata, queries, aliases, tags, collections, tasks, cards, and workspace operations.
- Snapshots include raw property values/metadata, class/tag membership, aliases and visual fields, sibling anchors, and active state. Live verification covered Beta/Alpha movement and inverse order, two-block delete/restore, and DOI undo/redo through the shared palette, with zero pending or quarantined operations.
- The live walk exposed and fixed two inverse gaps: same-parent moves lacked sibling anchors, and soft-deleted rows lacked active-state inverses. Focused regressions cover both plus property and alias restoration.
- Reviewed captures include `captures/selection-real-move.png`, `captures/selection-undo-final-verified.png`, `captures/selection-active-deleted.png`, `captures/selection-active-restored.png`, and `captures/history-redo-verified.png`.
- Full GTK suite: **2,084 passed**; changed source/tests pass ruff and mypy covers 128 source files.

## Structured query preview and revert evidence

- QueryBuilderDialog shares one AST builder for preview and Apply. Draft and aggregation changes coalesce a real store compile/run at 250 ms, reporting aggregate groups or matching nodes with example titles. Revert restores the original root, scope, and aggregation without writing.
- Live `Nature` content filtering narrowed 16 nodes to the two source pages; Revert restored all 16. The full condition register remains available, including groups and NOT.
- The walk exposed focus loss after one character because value edits rebuilt the body. Value edits now preserve row focus while structural changes still rebuild correctly.
- Reviewed captures include `captures/query-preview-nature-complete.png` and `captures/query-revert-complete.png`.
- Full GTK suite: **2,086 passed**; changed source/tests pass ruff and mypy covers 129 source files.

## Hosted page sections and Contents evidence

- Comments, History, Backlinks, Unlinked mentions, Activity, and Contents now share a hosted tab stack below the page. Existing lazy loaders feed the same tabs; metadata context no longer parents the section widget.
- A keyed heading/backlink fixture shows Backlinks and Contents. Go to heading opens the editor and focuses Project overview. Heading tokens render real inline content with title styling instead of `[unsupported]`.
- Reviewed captures include `captures/page-hosted-tabs.png`, `captures/page-backlinks-tab.png`, `captures/page-contents-tab.png`, and `captures/page-contents-navigation-verified.png`.
- Full GTK suite: **2,088 passed**; changed source/tests pass ruff and mypy covers 130 source files.

## Task and card collection controls evidence

- Tasks adds search, open/closed filtering, due/project/status grouping, list/card views, and shared Undo. Memorization cards adds search, bucket/title grouping, list/card views, shared Undo, and row opening.
- The RR5 editor covers daily/weekly/monthly/yearly, intervals, BYDAY, BYMONTHDAY, count, until, and excluded dates while preserving completion state. Weekly sync persisted `RRULE:FREQ=WEEKLY;BYDAY=MO,FR;COUNT=4` with `exdates: ["2026-12-24"]` and zero pending or quarantined operations.
- A keyed memorization card appears in Fresh and opens through its native row action. Reviewed captures include `captures/tasks-controls.png`, `captures/recurrence-editor-open.png`, `captures/recurrence-applied.png`, `captures/cards-populated-controls.png`, and `captures/cards-open-verified.png`.
- Full GTK suite: **2,090 passed**; changed source/tests pass ruff and mypy covers 132 source files.

## Final acceptance evidence

- `GDK_SCALE=2` produced real doubled native text and controls. Keyboard-only Tab/Shift+Tab navigation, credential entry, palette use, and page creation showed visible focus rings and created one page. Reviewed captures include `captures/acceptance-keyboard-login-ready-2.png`, `captures/acceptance-keyboard-create-focus.png`, `captures/acceptance-keyboard-single-create-fixed.png`, and `captures/acceptance-final-200-offline-restart.png`.
- The walk exposed and fixed two navigation defects: initial compact sidebar selection was discarded by the refresh guard, and hosted sections removed `Adw.ViewStackPage` wrappers instead of their widgets. Repeated Voice notes/Selection page navigation now succeeds, and single-submit creation closes the dialog without duplicate writes.
- Exact geometry checks pass at **390×844**, **768×900**, and **1440×960**. Compact chrome uses icon-only Edit/Properties, hides secondary actions available through the palette, uses Close-only title chrome and a section drop-down; desktop controls and tabs restore on expansion. Reviewed captures include `captures/acceptance-final-390-complete.png`, `captures/acceptance-final-768-restored.png`, and `captures/acceptance-final-1440-restored.png`.
- Offline authoring rendered immediately with one pending operation. Reconnect drained it with zero quarantine, and a fresh 200% login reopened the offline page. The accidental duplicate from the pre-fix dialog was soft-deleted through the ordinary `object.delete` envelope path.
- Independent replay with snapshots ignored applied 100 operations to a fresh projection, reaching cursor 212 and 26 nodes with zero pending/quarantined outbox rows. Assertions passed for the keyboard/offline pages, the intended active and duplicate soft-deleted pages, ten real-DOI source properties, the recording asset and bookmark, weekly recurrence plus excluded date, and the memorization card. Sealed asset metadata is 48,185,404 bytes; independent decrypted WAV readback remains 48,185,388 bytes.
- Replay also rejected one malformed historical single-value `property.set` with `idx = 1` loudly and excluded it from the projection. This is test-fixture history, not a pending/outbox failure; the exact envelope and validation error are recorded in `runtime/final-replay-evidence.json`.
- Full GTK gate: **2,100 passed**; repository-wide ruff clean; mypy clean across 132 source files. The pre-existing whiteboard test import-order finding was corrected without behavior changes.
- Web gate: typecheck clean, **4,017 passed across 344 test files**, and the production build/PWA generation completed.
- Post-rebase monorepo gate: frozen install, typecheck, and serial workspace build green; protocol 1,067, domain 360, export 334, store 1,235 + 2 skips, sync 99, query 538, server 383, web 4,017, and CLI 386 tests all passed.
- Every row in `clients/gtk/docs/feature-parity.md` is now Shipped, and the implementation proposal is retired. Landing, CI, publish, and deployment are the remaining release checks.

## Headless CI correction

- The landed `ci-gtk` run exposed that the PDF export test imported Cairo even without the `ui` extra. The PDF case now uses `pytest.importorskip("cairo")`; HTML, DOCX, LaTeX, and CSV coverage is unchanged, and real PDF generation still runs wherever Cairo is installed.
- Verification: full GTK suite **2,100 passed**, repository-wide ruff and mypy clean across 132 source files, plus a simulated no-Cairo run that skipped only the PDF case. Docker nightly publication for the main feature slice completed successfully before this test-only correction.
