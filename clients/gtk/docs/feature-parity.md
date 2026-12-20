# GTK ↔ web feature parity register

Current, code-verified capability inventory. **Partial** means some useful behavior ships but the web task contract is materially incomplete. **Missing** means no GTK product surface was found. **Shipped** requires behavioral regression coverage and a live flow; core-only support does not count as a shipped UI.

Evidence and live-audit boundary: `.audits/2026-12-19-gtk-web-parity/audit.md` and `.audits/2026-12-20-gtk-full-parity/audit.md`.

## Shell and navigation

| Capability | GTK status | Next acceptance step |
|---|---|---|
| Workspace sign-in, E2EE unlock, workspace switching | Shipped | Keep auth failure/TOTP recovery coverage current |
| Ordered page tree | Shipped | Document-chrome filtering excludes classes, embedded blocks, parentless block roles, and inert standalone children; authored child positions and native icons drive navigation |
| Global search and query-language results | Shipped | Keep keyboard result opening and parser errors current |
| Today, Journal, Calendar, Inbox | Shipped | Real date-chain opening, month navigation, and Inbox capture |
| Pages and Classes hubs | Shipped | Populated/empty/filter/create/open flows verified live |
| Favorites and recents | Shipped | Device cache + server prefs merge and favorite toggle |
| Back/forward, open-node stack, deep links | Shipped | Back/forward, validated `notees://` opening, and unique non-modal floating editors verified live |
| Command palette and quick add | Shipped | Ctrl/Cmd+K searches commands and nodes across navigation, creation, editing, sharing, and sync |
| Back/forward mouse/keyboard navigation | Shipped | Alt+Left/Right and native history verified live |
| Settings, workspace management, feature toggles | Shipped | General/Trash/Sync pages and all seven feature toggles verified live |
| Import, export, Trash, Archived | Shipped | Markdown/HTML/DOCX/LaTeX/PDF/CSV/JSON export, Markdown/HTML/DOCX/LaTeX/JSON import, archive/unarchive, restore/permanent delete, and empty-trash controls verified |
| Adaptive compact shell and 200% text | Shipped | Exact 390/768/1440 widths, compact/restored chrome, 200% native scaling, and keyboard-only creation verified live |

## Editor and content

| Capability | GTK status | Next acceptance step |
|---|---|---|
| Selected-node token rendering | Shipped | Preserve existing marks/mentions/math/assets |
| Recursive embedded-block rendering | Shipped | Ordered descendants render with query/asset contexts |
| Plain-text editing | Shipped | Per-block writes, Enter split, Shift+Enter hard break, Add block, sync/readback |
| Rich-text editing without token loss | Shipped | Successive edits, selection marks, splits, joins, and multiline paste preserve atomic tokens |
| Create, split, join, indent/outdent, delete | Shipped | Live anchored writes and SQLite readback cover every gesture |
| Drag reorder, selection stack, multi-line paste | Shipped | Ordered multi-block selection, same-parent moves, atomic subtree deletion, multiline paste, keyboard reorder, and pointer drag verified |
| Autosave and navigation flush | Shipped | Debounced read-your-writes, navigation flush, restart readback, and drained outbox verified |
| Inline marks, mentions, tags, class capture | Shipped | Five marks plus typed/toolbar mention, tag-assignment, class-assignment, and class-link capture verified live |
| Prose, condensed, cards/table view transforms | Shipped | Per-page Outline/Prose/Cards/Table plus independent Condensed and row expansion persist on device |
| Global undo/redo | Shipped | One bounded journal spans editor, creation, metadata, queries, tags, collections, tasks, cards, and operations with property, sibling-anchor, node-field, and active-state inverses |
| Concurrent text merge | Shipped | Ordinary typing emits minimal RGA merge edits; independent edits converge without duplicated text; class rows keep structural updates |
| Comments, version history, activity | Shipped | Threaded comments/replies/delete, full sealed per-node history, snapshot restore, and activity verified live |
| Voice recording | Shipped | Pause/resume, background takes, editable flag markers, durable workspace-scoped offline queue, sealed upload, asset node, and embedded audio block verified end to end |
| Assets attach/image/download | Shipped | Keep epoch-aware download and lightbox coverage |
| Embeds and whiteboards | Shipped | Live Full/Card/Wide transclusion, navigation, recursion guards, all eleven canvas tools, geometry edits, and sealed readback verified |

## Metadata and queries

| Capability | GTK status | Next acceptance step |
|---|---|---|
| Tags and aliases | Shipped | Keep picker/repoint regression coverage |
| Class pills and membership editing | Shipped | Add/remove/reorder and target opening verified live |
| Typed property display and editing | Shipped | All nine creation types, multi values, references, date ranges, assignment, empty, and unset use real writes |
| Pinned bindings and property assignment ops | Shipped | Canonical pinned/assign/unassign/empty fixtures converge; assigned/bound-empty rows render |
| Class definitions, bindings, defaults, templates | Shipped | Class chrome, extends, binding flags, schema edits, and displayTemplate use real writes |
| displayTemplate-aware names | Shipped | Tree, Pages, cards/tasks, pickers, references, and backlinks consume one cycle-safe resolver |
| Live query execution and aggregation | Shipped | Preserve self-anchor and live re-run behavior |
| Structured query editing | Shipped | Full condition register, coalesced live plain/aggregate preview, original-state revert, and focus-preserving value edits verified |
| Query tabs/custom views/view switching/export | Shipped | Saved query create/run/edit, table/cards switching, and CSV export verified live |
| Backlinks/unlinked/system sections | Shipped | Hosted Comments/History/Backlinks/Unlinked/Activity/Contents tabs, lazy loads, heading projection, and Go to heading verified live |

## Hubs and collections

| Capability | GTK status | Next acceptance step |
|---|---|---|
| Tasks dates/projects/status/postpone/capture | Shipped | Search, open/closed filters, due/project/status grouping, list/cards views, shared undo, and full RR5 editor with count/until/exdates/completion preservation |
| Cards buckets/scheduler/review | Shipped | Search, bucket/title grouping, list/cards views, shared undo, and row opening verified |
| Graph layout/colors/open | Shipped | Workspace and deterministic 1–3-hop focus modes, current-page anchoring, readable labels, and live counts verified with isolated and connected pages |
| Sources library and metadata resolution | Shipped | DOI/ISBN/arXiv/PMID/ADS/URL resolution, preview, schema/binding self-heal, typed year dates, duplicate choices, citekeys, and BibTeX export verified live |
| Contacts and channel editing/vCard | Shipped | Search/create/open, typed channels, and vCard round-trip verified live |
| Assets hub | Shipped | Search/filter/open/download/delete and accessible path-based upload verified live |
| Whiteboards hub/editor | Shipped | Class-filtered creation plus cards, sticky notes, shapes, strokes, connectors, text, selection, alignment, appearance, zoom/pan, and deletion |
| Read later | Shipped | Web-page collection destination and Read later hub verified live |

## Sharing, sync, and administration

| Capability | GTK status | Next acceptance step |
|---|---|---|
| Offline outbox, snapshots, realtime sync | Shipped | Keep full lockstep gate green |
| Cross-client checkpoint compatibility | Shipped | Complete semantic images restore into web with children/properties and zero errors; multi-workspace stores explicitly fall back to replay |
| Member invites, rotation, remove-and-rotate | Shipped | Verify dialog flows live |
| Static/confidential/live shares and shared spaces | Shipped | Sealed publications, recipients, live updates, isolated target key custody, durable bidirectional mirroring, leases, resume, and revocation verified live |
| Presence | Shipped | Strict memory-only caret/typing frames, UTF-16 offsets, visible peer state, blur/disconnect clearing verified live |
| Sync queue/history/diagnostics | Shipped | Cursor, pending/quarantine details, outbox records, sync now, and verified rebuild verified live |
| Account/security/session administration | Shipped | Profile, atomic password/KDF change, local recovery codes, and active user API keys verified live |

Features merely designed on the web are excluded from the shipped-parity target. The register is updated with every parity slice; unfinished rows remain open rather than being presented as full alignment.
