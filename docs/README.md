# Notees documentation

Documentation for people — using the app, and developing or operating it. One page per feature, grouped by area; nothing here tracks implementation progress (the shipped-work record is root [CHANGELOG.md](../CHANGELOG.md)), and [feature-status.md](feature-status.md) labels every feature Today vs Designed.

## Getting started

- **[Getting started](getting-started.md)** — prerequisites, install, running the server, and the account boot.
- **[The Notees CLI](cli.md)** — configure the CLI, one real end-to-end session, and the scripting shell.
- **[Notees philosophy](philosophy.md)** — the ideas under the product, stated plainly.

## Core concepts

- **[Pages and blocks](features/pages.md)** — the two structural roles of one kind of node, view resolution, and page chrome.
- **[Classes](features/classes.md)** — classes are nodes: the class view, creating classes, workspace feature toggles.

## Features

**Content & editing**

- **[Outliner](features/outliner.md)** — the editor contract: gestures, slash commands, collapse, multi-select, drag reorder, the condensed layer.
- **[Links, mentions, and references](features/links.md)** — mention pills, class chips, typed-link marks, embeds, aliases, backlinks and unlinked mentions.
- **[Properties](features/properties.md)** — the Properties panel, value cells and their contracts, inline property buttons.
- **[Assets](features/assets.md)** — files as content-addressed nodes: the attachments row, covers and banners, inline asset tokens, the CLI surface.
- **[Templates](features/templates.md)** — class-bound reusable bodies, the gallery, variables.
- **[Tables](features/tables.md)** — cells are nodes; the grid is a view.
- **[Whiteboards](features/whiteboards.md)** — the spatial canvas; cards are blocks.
- **[Pages](features/pages.md)** — also home to presenting a page, focus mode, promotion/demotion, copying, dividing, and merging.
- **[The Notees Connector](features/connector.md)** — capturing a web page's URL, title, and `<head>` metadata into sources or Read later: the tab relay and web capture path are **Today**; the Firefox extension code is in-tree (unsigned XPI sideload); the direct REST fallback endpoint on the relay is **Designed**. Captures become `web_page` nodes.

**Organization & discovery**

- **[Queries](features/queries.md)** — query blocks, saved views, the structured-filters panel.
- **[Views and collections](features/views.md)** — list/cards/board, the sort button, pagination, custom views as tabs.
- **[Search and the command palette](features/search.md)** — ranking, query modes, in-page find, the global chords.
- **[Classes](features/classes.md)** — the class view and classed-nodes collection.
- **[Contacts](features/contacts.md)** — people and organizations as ordinary pages: the channel properties, the Contacts hub, quick-add.
- **[The graph view](features/graph.md)** — the workspace as a map: families, layouts, colors, time lapse.
- **[Read later](features/read-it-later.md)** — the read-it-later toggle and the "Read later" collection the connector's captures land in.

**Time & tasks**

- **[Calendar and day pages](features/calendar.md)** — the grid calendar and day agenda, day pages, recurrence, quick capture.
- **[Tasks](features/tasks.md)** — the Tasks hub's buckets and the checkbox semantics.
- **[Cards](features/cards.md)** — memorization cards: turn any block or page into a card, the Cards hub's due/fresh/later buckets, and the spaced-repetition review session (SM-2 or FSRS).

**Output**

- **[Sources](features/sources.md)** — the source library: 39 Zotero-faithful type-classes, the resolver-backed add flow, citekeys, .bib/CSL-JSON export, CLI bibliography imports.
- **[The Word add-in](features/word.md)** — live citations and bibliographies in Word through the local `notees word serve` gateway + `notees serve` citation bridge (**Today**; sideload, no store listing).
- **[Exporting](features/exporting.md)** — Markdown/HTML/Word/LaTeX/PDF/JSON archive, table CSV/xlsx and import, workspace zips.
- **[Importing](features/import.md)** — the Import Workspace modal: Notees dumps, Markdown files/workspaces, Logseq folders, and the Logseq DB reconcile.
- **[Sharing](features/sharing.md)** — read-only public links, the Shares hub.
- **Presenting** — the note is the deck: [features/pages.md](features/pages.md#presentation-mode--the-note-is-the-deck).

**Workflows**

- **[The research workflow](workflows/research-workflow.md)** — a disciplined pipeline (project → sources → notes → comparison → synthesis → writing plan) over the shipped machinery; conventions and checks, never enforcement. Distinct from [Workflows](features/workflows.md), the server-side automation feature.

**Power & automation**

- **[Workflows](features/workflows.md)** — when X on nodes matching Y, do Z — server-side automation.
- **[Plugins](features/plugins.md)** — the (honest, inert) plugin registry.
- **MCP server (`notees mcp serve`)** — stdio MCP server built into the CLI for agents: 16 graph tools, `dry_run` on every mutation ([docs/cli.md](cli.md#mcp-server-notees-mcp-serve), **Today**).
- **[Undo and redo](features/undo.md)** — the session journal.
- **[Offline work and sync](features/offline-and-sync.md)** — the backend-down ladder, the sync dot, settings → Sync.
- **[End-to-end encryption](features/e2ee.md)** — mandatory keying, device custody, what the relay sees — and how to verify the seal yourself, down to a standalone decryption that runs no Notees code.

## Reference

- **[Object API quick reference](api.md)** — every endpoint, auth, idempotency, scoped keys.
- **[The Notees CLI](cli.md)** — commands, exit codes, the shell.
- **[Feature status](feature-status.md)** — every feature labeled Today vs Designed.
- **developers runbooks** — the runbooks for people developing or operating a Notees server (architecture, hacking, deployment, migrations, releases) live here under [`docs/developers/`](developers/). Start from its README.
- **[packages/protocol/SCHEMA.md](../packages/protocol/SCHEMA.md)** — the normative model and wire spec the docs summarize.
