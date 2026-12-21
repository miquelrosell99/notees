# notees-gtk

First-class GTK4/libadwaita desktop client for [Notees](https://github.com/miquelrosell99/notees-sync), a self-hosted, privacy-first note-taking application with an operation-log sync protocol.

<!-- Screenshot: add an app window capture here once the UI stabilizes. -->

## Features

- **Offline-first sync** — edits go to a local SQLite outbox and are pushed when the server is reachable; catch-up pulls and validated sealed snapshots restore the local mirror. Unknown op types and strict payload-schema errors halt remote pull fail-loud before advancing the cursor; decrypted snapshots failing SQLite magic or `PRAGMA user_version = 0` preflight refuse loudly without wiping or advancing state; `restore_epoch` changes validate the new checkpoint before any wipe, and rebuild/epoch wipes preserve every outbox row including quarantined ones. Publishing checkpoints back to the relay is opt-in (`SyncEngine(snapshot_upload_enabled=True)`, default off) while normal push/pull/realtime sync and manual rebuild-from-relay always work.
- **2FA support** — TOTP second factor prompted at login when the account requires it.
- **Workspaces** — switch between server workspaces from the sidebar.
- **Libraries and collections** — Sources resolve DOI, ISBN, arXiv, PMID, ADS, and PDF URL inputs through the sync server's provider boundary, preview metadata, heal missing schemas/bindings, and warn about duplicate identifiers before creation; citekeys and BibTeX export run from the local mirror. Contacts provide typed channels and vCard, Assets upload/download/delete, Read later, and saved-query collections provide table/card views and CSV export.
- **Embeds and whiteboards** — live Full/Card/Wide embeds navigate their targets and stop recursive chains cleanly. The Whiteboards hub creates native canvases with cards, sticky notes, shapes, strokes, connectors, text, marquee selection, alignment, appearance controls, zoom/pan, a minimap, and operation-log persistence that preserves the active viewport during edits.
- **Workspace operations** — General, Trash, and Sync pages cover feature toggles, document transfer, archive/unarchive, restore/permanent delete, empty trash, outbox diagnostics, sync now, and verified rebuild from the relay. Export supports Markdown, HTML, Unicode PDF through Pango/Cairo, DOCX, LaTeX, CSV, and the version-2 Notees JSON archive; import supports Markdown, HTML, DOCX, LaTeX, and JSON archives with fresh identities, ordered children, remapped references, and per-schema property slots.
- **Class definitions and page context** — class chrome, extends, binding flags, schema edits, and class-pill reorder use real writes. Templated titles flow through navigation, collections, pickers, references, and backlinks. Hosted Comments, History, Backlinks, Unlinked mentions, Activity, and Contents tabs sit below the page; graph and relay sections load lazily, and Contents focuses the real editor heading. Heading tokens render inline with title styling.
- **Discussion, history, and presence** — threaded comments and replies live in page context and stay out of the document outline. Sealed relay history shows every operation targeting the current node, previews content snapshots, and restores them with author-observed text splices. Ephemeral UTF-16 caret/typing frames render peer state in the header and clear on blur or disconnect without entering the operation log.
- **Native metadata studio** — add/remove classes and assign, empty, unset, or unassign effective properties. Text/email, finite number, boolean, select/multi-select, object/asset references, and datetime point/range editors use stable positional or native-UUID writes. An accessible schema editor covers all nine creation types, defaults, cardinality, scope/target classes, and date precision, with automatic binding in class context.
- **Recursive rich outliner** — embedded children render and edit in child-position order without flattening marks, mentions, math, assets, queries, or other atomic tokens. Enter splits, Shift+Enter inserts a hard break, Backspace/Delete joins, Tab/Shift+Tab indents/outdents, Ctrl+Up/Down or before/after pointer drag reorders, and Ctrl+Shift+D deletes. Typed `@`/`#`/`+` and toolbar captures insert mentions, assign tags/classes, or insert class links. Selection marks, ordered multi-block selection with same-parent moves and atomic deletion, multiline paste, and debounced autosave write through the ordinary outbox. One bounded cross-surface journal restores content, typed properties, memberships, aliases, visual fields, active state, and sibling anchors across editor, metadata, query, collection, task, card, and workspace operations. Ordinary typing emits minimal `object.text.merge` edits so independent rich-text changes converge without overwriting one another; class rows and structural gestures retain their structural operations.
- **Class and property context** — an on-demand panel lists class pills and effective properties, including derived defaults and bound/assigned empty rows. Text, finite number, boolean, and select values edit through ordinary operation-log writes; object/date references open their targets.
- **Adaptive native shell** — visible search, native icons, role-filtered page navigation in authored child-position order, and wrapped content at exact desktop, tablet, and phone widths. Compact widths use icon-only primary controls, a section drop-down, and Close-only title chrome; desktop controls and tabs restore on expansion. Native 200% scaling and keyboard-only navigation/creation are supported. Per-page Outline, Prose, Cards, and Table modes compose with an independent Condensed layer and row expansion; view choices persist on the device without entering the operation log.
- **Command and window navigation** — Ctrl/Cmd+K opens a unified command/node palette across creation, navigation, editing, sharing, and sync. Validated `notees://workspace/<id>/node/<id>` and `notees://node/<id>` links open through the application, while unique non-modal floating editors support side-by-side editing and Open in main.
- **Voice recording** — the header microphone and command palette start a native PipeWire take with pause/resume, labeled flags, and background recording while the dialog is closed. Takes persist in a workspace-scoped on-device queue until sealed upload succeeds, then create an asset node, an embedded audio block, and editable bookmark blocks through ordinary operations.
- **Node aliases** — an aliased page lists its aliases (Open jumps to the alias itself); an alias names its main and can be re-pointed or cleared from its own view.
- **Tags** — assign any page as a tag to pages and blocks: the Tags row under the title shows the assigned tags as color pills (alphabetical, the tag's effective color), with an add picker over pages and a per-pill remove.
- **Global search** — a search entry in the sidebar runs a content-substring query (the query-AST v2 engine) over the local mirror; results pop over the entry and open the picked node in place. Query-language input (`class:Name`, `prop:name<op>val`, `AND`/`OR`/`NOT`, quoted phrases — the `packages/query` text DSL) is detected and parsed with names resolved against the mirror; anything else stays plain substring search.
- **Live query sections** — a `query` content token in a page renders as a live section running the token's query AST over the local mirror (the hosting page anchors `self` conditions); store changes re-run the query coalesced, so deletions and renames converge without a refresh. Aggregation ASTs render the grouped grid; result rows open on activate (an embedded block resolves to its containing page). The structured builder previews plain and aggregate results live, reverts to the saved draft, and preserves text-entry focus during edits.
- **Memorization cards** — a pinned "Memorization cards" hub in the sidebar: Due / Fresh / Later buckets over the cards' schedule, an sm2/fsrs scheduler selector (persisted per user, cached offline), and a review session (modal dialog; front → reveal → back, the Again/Hard/Good/Easy grades on keys 1–4) driven by the SM-2 / FSRS-5 scheduler — every grade writes the card's schedule properties and a `card.review` history record. Search, bucket/title grouping, list/card views, row opening, and shared undo round out the hub.
- **Tasks hub** — a pinned "Tasks" hub in the sidebar: the Overdue / Today / Upcoming / Unscheduled sweeps plus the Review queue (open, non-recurring, driving day past) and a Projects group, all derived live from the local mirror — the same fixture-pinned semantics as the web hub. Rows carry the done checkbox and a direct Status dropdown (both ride the one shared close/reopen command that stamps or clears the Closed datetime in the same write batch), the Scheduled/Deadline dates, and a Push-to-tomorrow action on eligible rows. **New task** opens the capture dialog: a title, an optional explicit target search over pages and projects (a project target writes the Project property, a page target nests the task under it — no inferred targeting), and a confirmation preview that names the destination before anything writes; no match or a stale pick falls back to a standalone task, honestly labeled. Search, open/closed filters, due/project/status grouping, list/card views, and shared undo ship alongside a full RR5 editor with count/until bounds, excluded dates, and completion preservation.
- **Graph view** — a pinned "Graph" hub in the sidebar: the workspace's pages and classes as a force-directed graph (deterministic layout — same state, same picture), typed edges (mention / property / tag / parent / class) from the derived edge index, drag to pan, scroll to zoom, click a node to open it. Color groups (query-AST driven, the web graph's model) recolor nodes live: first matching group wins, groups persist per workspace in the local device cache. Workspace scope switches to a deterministic one-to-three-hop neighborhood around the current page, preserves isolated roots, and reports live node/edge counts.
- **End-to-end encryption and sharing** — X25519 account identities with public fingerprint display and explicit verification, recipient invitations with complete-keyring handoffs, per-epoch workspace-key custody, and current-epoch writes with mixed-history envelope/snapshot/asset reads. Publish fresh-key static HTML or subtree-keyed live links with expiry/access policies, reseal/revoke/purge controls, and copyable one-time fragment URLs. Confidential shares use scrypt password custody and local recipient decryption. Per-node read/edit grants reuse subtree wraps; outgoing edits select the deepest device-held subtree key so live viewers update and restricted members can write. Isolated shared spaces create independently keyed targets with durable bidirectional conversion, asset re-encryption, source-history RGA mappings, single-leader leases, restart recovery, rejected-input retry, and target opening/revocation. Rotation preserves history for members invited later; removed members cannot write with an old key. When checkpoint publishing is enabled (`snapshot_upload_enabled=True`), sealed checkpoint uploads bind the producer's local log cursor across single and multipart transfers.
- **Account and security** — native profile editing, password changes with same-master KDF continuity, one-time recovery-code display, and user API-key creation/revocation. Recovery and machine custody are generated locally; plaintext secrets never reach the relay, and revoked keys leave the active list.
- **Local session** — credentials and sync state stay on your machine under `~/.config/notees-gtk/` and `~/.local/share/notees-gtk/`.

## Requirements

- Python 3.12 or later.
- For the desktop UI: GTK 4 and libadwaita system libraries, plus PyGObject — installed automatically with the `ui` extra (`pip install 'notees-gtk[ui]'`). On Arch these are `gtk4` and `libadwaita`; on Fedora `gtk4` and `libadwaita`; on Debian/Ubuntu `gir1.2-gtk-4.0` and `gir1.2-adw-1`. Voice recording additionally requires PipeWire's `pw-record` command and an available microphone.
- For production use, serve Notees over TLS or a private overlay network such as Tailscale (per the relay SPEC): the sync protocol encrypts nothing in transit by itself, and the client's default `http://localhost:8001` is for local development only.

Headless machines can run the test suite and linters without the `ui` extra; the GTK widgets are only importable where PyGObject is installed.

## Install

### Arch Linux

**Prebuilt package (recommended).** GitHub CI builds an Arch package on every `v*` tag (and on manual dispatch). Download the `archpkg` artifact from the latest green run and install it:

```sh
gh run list --workflow release.yml --repo miquelrosell99/notees-gtk --limit 5
gh run download <run-id> --repo miquelrosell99/notees-gtk --name archpkg
sudo pacman -U notees-gtk-*.pkg.tar.zst
```

**Build from source.** Clone the repository and use `makepkg` (CI-independent):

```sh
git clone https://github.com/miquelrosell99/notees-gtk.git
cd notees-gtk
makepkg -si
```

### Other distributions

Install with pipx (recommended) or into a virtual environment; both pull the `ui` extra:

```sh
pipx install 'git+https://github.com/miquelrosell99/notees-gtk.git#egg=notees-gtk[ui]'
```

```sh
python -m venv .venv && . .venv/bin/activate
pip install 'git+https://github.com/miquelrosell99/notees-gtk.git#egg=notees-gtk[ui]'
notees-gtk
```

On first launch you are asked for the server URL (default `http://localhost:8001`), email, and password; TOTP is prompted when the account has 2FA enabled.

Not yet on Flathub — distribution as a Flatpak is planned once the client reaches its first stable tag.

## Development

Dev setup (uses [uv](https://docs.astral.sh/uv/)):

```sh
uv python install 3.12
uv sync
```

Run a Notees dev server from the [notees-sync](https://github.com/miquelrosell99/notees-sync) checkout and point the client at it:

```sh
docker compose -f compose.dev.yaml up
uv run notees-gtk
```

Checks:

```sh
uv run pytest
uv run ruff check
uv run mypy src
```

## Building

- Python sdist/wheel and the Arch package are built by GitHub Actions — see the [Actions page](https://github.com/miquelrosell99/notees-gtk/actions). `v*` tags and manual dispatch runs produce downloadable artifacts; tags additionally publish a GitHub Release with both attached.
- To build the Arch package locally, run `makepkg -si` from a clone (see [Install](#arch-linux)).

## License

[AGPL-3.0-only](LICENSE) — GNU Affero General Public License v3.0.
