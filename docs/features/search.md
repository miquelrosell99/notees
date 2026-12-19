# Search and the command palette

**Ctrl/Cmd+K** opens the command palette — workspace search, create rows, and the app's action registry in one surface — and **Ctrl/Cmd+Shift+F** opens the full-page search. Ranking, the query modes, and the global chords live here; the `@` mention picker (which opens to your Recently used nodes and narrows with `class:` filters) is [links.md](links.md)'s; full-text via the API is [api.md](../api.md)'s.

## The command palette

The search sections rank **Classes → Properties → Pages → Content** (Content = full-text hits with excerpts, block hits labeled by their page), then Date Pages and **Commands** — the Commands tail holds the action registry (**Toggle theme** light↔dark, **Focus mode** enter/exit, undo/redo, sign out), while the typed **Create page "…"** row for whatever you typed leaves that tail and rides **right after the closest title matches** — titles that start with the query or carry it at a word boundary ("Tar" → "Target") anchor it, content hits (labeled by block text, not titles) never do, and with no title match it tops the list, so creating a page for something that doesn't exist never means scrolling past approximate hits (a bare 4-digit **year outside the 1900..2200 date window** — 1711, 1066 — labels it **Create year "…"** instead). A typed query also arms four **batch verbs** at the tail: **Assign class… to N results**, **Remove class… from N results**, **Add tag… to N results**, and **Move N results to…**, where the subject set IS the filtered results (Pages/Content/Date Pages rows, the deterministic date-chain pages excluded) — chips alone never arm them. A batch row opens a review listing the affected pages before anything writes, and the confirmed gesture lands as **one undo entry** ("Undo assign class" — one undo restores the whole batch). A leading **`?`** instead swaps the results for a live run of the query language's compact text form — `?class:Fiction prop:year:>2010` parses against the workspace and the hits answer as their own section, ranked between Pages and Content; a parse or run error reads as an alert line in place of the list; and the query's set is itself a batch-verb subject set, so `?class:Fiction` plus **Assign class…** writes exactly the query's answer (the query language is [queries.md](queries.md)'s). **Enter opens the active row; Shift+Enter on a node row peeks it in the right sidebar instead** ([pages.md](pages.md)'s rail — pages, classes, date pages, the home sections, and content hits all carry the peek; action and create rows stay Enter-only). An empty query instead shows the home sections: **Recently created** (the five newest pages), **Recently linked** (the five pages a mention most recently pointed at — the pages your current work keeps referencing), and a refreshable **Random** five. Node rows carry their **effective icon** — a page whose class defines an icon shows it even when the page has no icon of its own. The sidebar's search button (and the top bar's, when the sidebar is collapsed) opens the same palette.

Full-text search ranks by priority: pages whose **title literally contains** the query first, then blocks containing it, then pages/blocks carrying all the words in order (not necessarily adjacent), then blocks under a page whose title matches, then partial matches (only some words) — so typing `gmi dental` surfaces **GMI Dental Implantology** ahead of any page that merely mentions both words. Two query modes sharpen it: wrap the whole query in quotes (`"gmi dental"`) for **exact-substring only**, or start it with a caret (`^gmi dental`) for **starts-with only**. Searching an alias surfaces the canonical page too. Diacritics never block a match — `peru` finds "Perú". And when no title or text matches exactly, a fuzzy pass still rescues the query as an ordered letter subsequence (`gmi dntl` finds **GMI Dental Implantology**), ranked below every exact and prefix match. A bare term also substring-matches **authored property values** — any schema, any type: a citekey (`doe2024` answers `2024`), an author element, a boolean — appended below every ranked hit (a node found by both the index and a property value appears once, at its ranked position; such hits carry no excerpt on the full-page search). Pasting a node's **uuid** finds that node directly — an exact-id match (no substring, no prefix), answered case-insensitively and ranked below every text hit. A property row opens the property's inspector (metadata, bound classes, every node carrying a value); it also answers type keywords ("date", "select"). Date pages answer formatted keywords ("feb 14"), the compact `YYYYMMDD` form, and a numeric date in **any of the supported display formats** — a `YYYY/MM/DD` user typing `02/12/2026` reaches December 2 regardless of their own display setting; an ambiguous all-numeric date (both the day-first and the month-first reading valid) offers **every reading** as its own row, your date-format setting ordering them, and a day-first date with no US reading (`13/02/2026`) parses instead of dead-ending. The **`is_daily:`** prefix scopes the whole palette to date pages.

**`/` opens the filters.** A slash as the first character swaps the results for
a **Filters** option list — Daily pages, Pages, Blocks, Classes, With class…, and
(in the palette only) **Commands** — narrowed by whatever follows the slash, and
classes the slash text names surface directly (`/fic` offers "Class: Fiction";
the bare "With class…" row browses the whole class list). Picking an option turns
it into a removable **chip** under the search field that scopes the results:
Commands shows only the action registry, Classes only the class section, Daily
pages only the Date Pages section, Pages and Blocks restrict the page and
content hits to document-chrome nodes and inline blocks respectively, and a
With-class chip restricts every node section to that class's members (under it
the palette's typed **Create page "…"** row stays hidden — the palette's create
has no class path). Chips compose (AND), stack with the `is_daily:` prefix, and
ride until removed — **Backspace on an empty query pops the last chip**, and
each chip carries its own ×. The node pickers answer the same slash (see
[links.md](links.md)): the same kinds minus Commands, and a With-class chip
there behaves exactly like a `class:` refine — down to the created node landing
inside the class.

A non-empty query also offers a **Search all for "…"** row opening the full-page search (same as **Ctrl/Cmd+Shift+F**): the ranked results with snippets, scope tabs (All/Main/Blocks), and a class filter, paginated until exhausted ("Load more results" — the pagination convention is [views.md](views.md#long-lists--one-pagination-convention)).

The answered query lives in the `/search?q=` URL. Editing it replaces the current history slot, so refresh and shared links restore the same search and Back/Forward does not walk through every keystroke. Navigating away and returning restores both the field and its results; scope and class filters stay display-side state.

## In-page find

**Cmd/Ctrl+F** on a page searches the whole block tree (collapsed blocks included, the data is the haystack) with a match counter, next/previous cycling, case and whole-word toggles, and replace inside text blocks.

## Global chords

Every global chord yields to text fields (while a text field or the outliner editor owns the focus, the keystroke stays text-scoped):

- **Ctrl/Cmd+N** — new page (created and opened)
- **Ctrl/Cmd+,** — the full settings page (deep-linkable at `/settings/<section>`, opening at Appearance — the quick-tweaks modal retired)
- **Ctrl/Cmd+\\** — toggle the sidebar
- **Alt+←/→** — Back/Forward through the pages you opened
- **Ctrl/Cmd+Shift+T** — today's page ([calendar.md](calendar.md))
- **Ctrl/Cmd+Shift+N** — quick add ([calendar.md](calendar.md#quick-capture))
- **Ctrl/Cmd+Alt+N** — new task ([tasks.md](tasks.md): the template picker when the task class binds templates, a direct unscheduled create otherwise)
- **Ctrl/Cmd+Alt+Enter** — present the open page ([pages.md](pages.md#presentation-mode--the-note-is-the-deck))
- **Ctrl/Cmd+Alt+F** — focus mode ([pages.md](pages.md#focus-mode))
- **Ctrl/Cmd+K** — this palette · **Ctrl/Cmd+Shift+F** — full-page search · **Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z (or Ctrl+Y)** — undo/redo ([undo.md](undo.md)) · **Ctrl/Cmd+Shift+H** — the history menu ([undo.md](undo.md))

Over a text selection, **Ctrl/Cmd+L** opens the `@` picker with the selection prefilled as the search query (the pick replaces the selection — the "@ with a selection" gesture, under a "Replacing selection with link" banner), and **Ctrl/Cmd+Shift+L** opens it with an empty query that keeps the selection as the inserted link's custom label ('Link with custom label "…"' banner) — the picker contracts are [links.md](links.md)'s and the gestures ride the outliner's selection rules ([outliner.md](outliner.md)).
