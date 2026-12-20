# Flutter ↔ web feature parity register

This register tracks current, code-verified parity. It replaces the older
MVP-scoped gap analysis as the implementation checklist. “In progress” means
behavior is still missing or materially narrower than the web contract; it does
not mean a feature is complete.

## Open-node navigation

| Capability | Web reference | Flutter status |
|---|---|---|
| Ordered opened-node stack, recency on reopen | Right-rail cards | Shipped — bottom shelve |
| Open/peek without losing current page | Right-rail cards | Shipped |
| Close, close others, close all | Right-rail cards | Shipped |
| Device-local UI-state persistence and stale-id pruning | `useRailCards` | Shipped |
| Favorites, recents, breadcrumbs, deep links | Sidebar + routing | Shipped |

## Editor and content

| Capability | Web reference | Flutter status |
|---|---|---|
| Local-first diff saves and anchored structure | Block editor + operation log | Shipped |
| Enter split/join, Tab indentation, caret chords | Outliner text core | Shipped — split, Backspace/Delete joins, hard breaks, indentation, one-tap focus |
| Inline marks, links, mentions, class pills | Block editor | Shipped — shared page/block pills, add/remove/reorder, inline-link dedup + dissolution, overflow management, locks, open/edit/shelve |
| List styles (numbered/alpha/roman) | Block context menu | Shipped |
| Multi-line paste | Block editor | Shipped |
| Session undo/redo | Operation-inverse journal | Shipped for text/structure, class/tag membership, and property values; class/schema/admin/asset inverse families in progress |
| Drag/drop with previews and selection stacks | Outliner DnD | Partial — single-block reorder works |
| Prose and condensed layers | View transforms | Shipped — flattened live editing, one-line excerpts with dedicated stretch mark, per-page mode/stretch persistence |
| Query result execution and aggregation | QueryNodeSection | Shipped |
| Query tabs, views, live-preview editing, export | QueryNodeSection | Shipped — hosted tabs, view switcher, export, live draft preview, Revert, close-to-discard, invalid-query states |
| Assets and voice recording | Asset pipeline | Shipped |
| Embeds (live read-only transclusion + cards) | `EmbedView` / `EmbedCardView` | Shipped — lone-block full subtree, small/wide cards, cycle/unavailable guards, offline reads |
| Templates and tables | Page surfaces | Partial — class template bind/open/unbind/apply with variables, ordered subtree cloning, and generatedFrom provenance shipped; Library create-with-template and slash instantiation shipped; table grids open |
| Local graph | `LocalGraphCard` | Shipped — lazy depth 1–3 BFS, alias-terminal anchors, live expanded-only refresh, interactive canvas, node opening, empty/error states |
| Table of content and Activity | `sidebarToc.ts` / `ActivityLogSection` | Shipped — heading-only one-level TOC with scroll jumps, node-scoped Created/Edited stamps, recursive loading, visible heading rendering and Markdown round-trip |
| Comments and version history | `CommentsSection` / `VersionHistorySection` | Shipped — recursive threads, replies/delete/open, body exclusion, lazy local-archive history, snapshot previews and offline restore |
| Full property and class editing | Metadata surfaces | Partial — all nine creation types, canonical cells, assign/realize/settings/scopes/defaults/conversion/empty/remove, full parent-set inheritance editing, direct/inherited class binding management with active/pin/preview flags, direct-edge Extended by navigation, offline value history; remaining advanced editors open |
| displayTemplate and derived-citekey reference titles | `displayTemplateTitle.ts` + sources authority | Shipped — list/card/table/search/picker/breadcrumb chrome, dual-key placeholders, effective properties, refs, deterministic collision handling, content-title/offline fallbacks |

## Workspace surfaces

| Capability | Flutter status |
|---|---|
| Journal, tasks, library, graph, search, cards, shares | Native surfaces shipped; deeper per-surface gaps remain |
| Sources, contacts, assets hubs | In progress |
| Recurrence and advanced collection modes | In progress |
| Workspace administration, import/export | Partial/in progress |
| Public static sealed snapshots | Shipped — local rendering, versioned AES-GCM envelope, expiry/view caps, native share/copy, digest-only history, revoke |
| Live links, confidential shares, shared spaces, presence | In progress |
| Features only designed on the web | Excluded from the shipped-parity claim and tracked separately |

The register is updated with every parity slice. No row may move to “Shipped”
without its behavioral regression coverage and the relevant live flow.
