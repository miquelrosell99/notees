# Flutter ↔ web feature parity register

This register tracks current, code-verified parity. It replaces the older
MVP-scoped gap analysis as the implementation checklist. “In progress” means
behavior is still missing or materially narrower than the web contract; it does
not mean a feature is complete.

## Open-node navigation

| Capability | Web reference | Flutter status |
|---|---|---|
| Live read-only peek card stack, recency on peek | Right-rail cards | Shipped — right rail on wide layouts and bottom sheet on phones, alias-terminal resolution |
| Open/peek without losing current page | Right-rail cards | Shipped |
| Close, close others, close all | Right-rail cards | Shipped |
| Device-local UI-state persistence and stale-id pruning | `useRailCards` | Shipped |
| Favorites, recents, breadcrumbs, deep links | Sidebar + routing | Shipped |

## Editor and content

| Capability | Web reference | Flutter status |
|---|---|---|
| Local-first diff saves and anchored structure | Block editor + operation log | Shipped |
| Enter split/join, Tab indentation, caret chords | Outliner text core | Shipped — split, Backspace/Delete joins, hard breaks, indentation, one-tap focus |
| Inline marks, links, mentions, class pills | Block editor | Shipped — shared page/block pills, add/remove/reorder, inline-link dedup + dissolution, overflow management, locks, open/edit/peek |
| List styles (numbered/alpha/roman) | Block context menu | Shipped |
| Multi-line paste | Block editor | Shipped |
| Session undo/redo | Operation-inverse journal | Shipped for text/structure and RGA merges, class/tag membership, class creation/updates, class ordering/inheritance, class property bindings, workspace features, collections, external references, property schemas, property values, property declarations, and asset attachments |
| Drag/drop with previews and selection stacks | Outliner DnD | Shipped — ordered multi-block sessions, nested-selection dedupe, N-block feedback, before/after/child targets, cycle guards, stable drag lifecycle, and save/reopen persistence |
| Prose and condensed layers | View transforms | Shipped — flattened live editing, one-line excerpts with dedicated stretch mark, per-page mode/stretch persistence |
| Query result execution and aggregation | QueryNodeSection | Shipped |
| Query tabs, views, live-preview editing, export | QueryNodeSection | Shipped — hosted tabs, view switcher, export, live draft preview, Revert, close-to-discard, invalid-query states |
| Assets and voice recording | Asset pipeline | Shipped |
| Embeds (live read-only transclusion + cards) | `EmbedView` / `EmbedCardView` | Shipped — lone-block full subtree, small/wide cards, cycle/unavailable guards, offline reads |
| Templates | Page surfaces | Shipped — class template bind/open/unbind/apply with variables, ordered subtree cloning, generatedFrom provenance, Library create-with-template, and slash instantiation |
| Table blocks | `tableGrid.ts` / `tableFamily.ts` | Shipped — native 1–20 column scaffold, ordinary row/cell nodes, inline cell editing with standard autosave and keyboard behavior, responsive ragged-row grid, and confirmed row/column structure controls |
| Local graph | `LocalGraphCard` | Shipped — lazy depth 1–3 BFS, alias-terminal anchors, live expanded-only refresh, interactive canvas, node opening, empty/error states |
| Backlinks and unlinked mentions | SystemSections | Shipped — direct/containment/alias reads, lazy Unlinked expansion, name and text-alias search, Promote through ordinary content writes, and device-local Ignore |
| Table of content and Activity | `sidebarToc.ts` / `ActivityLogSection` | Shipped — heading-only one-level TOC with scroll jumps, node-scoped Created/Edited stamps, recursive loading, visible heading rendering and Markdown round-trip |
| Comments and version history | `CommentsSection` / `VersionHistorySection` | Shipped — recursive threads, replies/delete/open, body exclusion, lazy local-archive history, snapshot previews and offline restore |
| Full property and class editing | Metadata surfaces | Partial — all nine creation types, canonical cells, assign/realize/settings/scopes/defaults/conversion/empty/remove, full parent-set inheritance editing, direct/inherited class binding management with active/pin/preview flags, direct-edge Extended by navigation, offline value history; remaining advanced editors open |
| displayTemplate and derived-citekey reference titles | `displayTemplateTitle.ts` + sources authority | Shipped — list/card/table/search/picker/breadcrumb chrome, dual-key placeholders, effective properties, refs, deterministic collision handling, content-title/offline fallbacks |

## Workspace surfaces

| Capability | Flutter status |
|---|---|
| Journal, tasks, library, graph, search, cards, shares | Native surfaces shipped; deeper per-surface gaps remain |
| Sources hub | Shipped — deep-linked extends-aware library, type facets/counts, title/author/citekey search, linkable filter/sort state, responsive cards/table, attachment counts, hidden-type enablement, filtered BibTeX/CSL-JSON export, dry-run BibTeX/CSL-JSON import with citekey reconciliation and adoption, shared identifier/PDF-link/PDF-file creation with DOI/ISBN/PMID dedupe, saved-pattern citekeys, and sealed source attachments, duplicate clustering, binding merge previews, full reference consolidation, trash, and one-batch undo; Literature Matrix with deep-linked rows/fields, CSV export, full Research materialization, and classed comparison embeds; detail title/property editing, DOI/PMID metadata fills, confirmed trash, citekey/resolver/source-type settings, and full reading-tracker workflows |
| Contacts hub and channel editing | Shipped — agent/person/organization browsing, search/kind filters, native creation, channel metadata editing, and offline vCard 4.0 export |
| Dry-run identity-preserving vCard import | Shipped — vCard 3.x/4.0 parsing, UID/fingerprint reconciliation, conflicts/source-wins, duplicates/vanished/losses, one-batch apply, and second-import no-op |
| Assets hub | Shipped — deep-linked responsive gallery/list, search/type filters/sort, arbitrary multi-file upload through the sealed/local queue, local previews, native file sharing, and trash/restore |
| Multi-level sorting and generic group-by | Shipped — native sort/group sheets with ordered levels, directions, priority editing, remove/reset, searchable structural and non-text property fields, date zoom, multi-membership, no-value groups, and sorted collapsible list/card/table sections |
| Ranked board order, card moves, and column chrome | Shipped — ordinary Board rank schema with device-local binding, deterministic ordering, midpoint/rebalance, drag and Alt-arrow moves, multi-select merges, None clearing, one-entry undo, effective/default select membership, persistent collapsed columns, synced select-column reorder, and non-blocking WIP limits |
| Recurrence | Shipped — seeded event/task Repeat property, strict RR5 parsing/formatting and summaries, native interval/weekday/month-day/end editor, metadata-preserving writes, occurrence-based task reminders, and day-context occurrence moves/deletes with detached/continuation nodes, EXDATE/previous-occurrence UNTIL/whole-series scopes, and undo |
| Advanced collection modes and day-context occurrence controls | Shipped — two-axis effective-property Pivot grids, start/end Gantt timelines with Unscheduled and node opening, native day/week/month/year occurrence calendar, 14-day Agenda, and occurrence move/delete scopes; hourly time-grid creation and occurrence drag interactions remain |
| Workflow administration | Shipped — native Settings → Workflows with Available/Installed/Disabled anchor state, Research enable/re-enable/disable, and instance-count confirmation that preserves user class memberships |
| Automation rules | Shipped — native Settings → Automation with QueryAST v2/action validation, create/edit, pause/resume, newest-run outcomes, audit refresh, and confirmed deletion; on-device post-apply evaluation writes durable `rules-engine` actions with acknowledged-id audit, loop/depth guards, and workspace-safe serialized batches |
| Plugin registry | Shipped — admin-only native Settings with strict manifest validation, capability summaries, install/idempotent feedback, enable toggles, and confirmed uninstall over the inert server registry |
| Workspace security | Shipped — X25519 member invitations, live keyring adoption and outbox rotation markers, confirmed remove-and-rotate, retryable failure states, pull-safe workspace switching, owner workspace deletion with confirmation and custody cleanup, persistent per-device envelope-padding controls, and sync-first old-key retirement with active-epoch checkpoint gating, confirmed zero-retention pruning, and stale/missing-checkpoint refusal |
| Workspace administration, import/export | Current-workspace Markdown file import with frontmatter identity/classes/tags, typed properties, rich body, and one undo batch; rich Markdown/HTML/PDF/DOCX/LaTeX, Markdown ZIP bundle, versioned JSON archive, and visible-column CSV/XLSX export plus dry-run typed CSV/XLSX import shipped with live text/raster preview where applicable, native sharing, full subtree/property/outline projection, relative page links/manifests/assets, themed PDF/images, structured OOXML, complete LaTeX layouts/bibliography, raw graph fields, typed edges, and one-batch table create/update; broader workspace imports remain |
| Public static sealed snapshots | Shipped — local rendering, versioned AES-GCM envelope, expiry/view caps, native share/copy, digest-only history, revoke |
| Live public links | Shipped — reused/registered X25519-wrapped subtree keys, sealed `workspace.capability.set`, deterministic encrypted live bundles, one-time fragment-key URLs, native share/copy/revoke, and shared lifecycle controls |
| Shared spaces | Shipped — Reader/Editor creation in independently keyed targets, complete authored bootstrap and re-encrypted assets, durable leader/resume, bidirectional/read-only flows, rejected-input status, Open target, and Revoke with target retention |
| Shares hub and activity | Shipped — all three outgoing kinds, local titles/lifecycle metadata, Open, confirmed Delete copy/Revoke, aggregated incoming grants/confidential inbox, and on-demand privacy-safe audit |
| Confidential shares | Shipped — scrypt/AES-256-GCM password-sealed publishing with generated passphrases, expiry/view limits, recipient inbox, wrong-password/tamper rejection, inert native HTML opening, and owner revocation |
| Ephemeral collaborator presence | Shipped — debounced block caret/selection frames, inline peer chips and app-bar count, self-filtering, stale-peer expiry, and immediate blur/background/dispose cleanup over the existing memory-only WebSocket channel |
| Mobile-native capture and OS integration | Shipped — Android text/URL and multi-image share intake with authentication/onboarding custody and offline saves, immediate local image rendering, native outbound URL/file sharing, an opt-in draggable overlay, Quick Settings tiles and app shortcuts, plus Quick capture, today's tasks, favorites, and Inbox home-screen widgets; Android 15 emulator run 51691462802 verifies exact overlay/Inbox capture, all four launcher bindings, two-way sharing with a drawn outbound chooser, TalkBack, 1.3× text, dark mode, and system Back |
| Features only designed on the web | Excluded from the shipped-parity claim and tracked separately |

The register is updated with every parity slice. No row may move to “Shipped”
without its behavioral regression coverage and the relevant live flow.
