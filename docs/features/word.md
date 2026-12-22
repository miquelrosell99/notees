# The Word add-in

**Today (self-hosted sideload).** The Notees **Word add-in** puts your [sources library](sources.md) inside Microsoft Word: search your sources from an Office.js task pane, insert live citations as Word field codes, and refresh citations and a bibliography in place. It is **local-first and holds no credentials**: the pane talks only to two loopback services run by the Notees CLI, and makes no network calls of its own to a server or the internet.

The canonical build, manifest-resolution, and sideload reference is [`clients/word/README.md`](../../clients/word/README.md) — this page is the user-facing map and links to it for the full command detail.

## What it does

- **Search and cite:** a task-pane search box over your Notees sources; results insert citations as **Word field codes carrying an embedded citation payload**, so documents stay portable and refreshable in any Word that can open them.
- **Styles and bibliography:** a CSL style picker (bundled styles plus user-supplied `.csl` files) and bibliography generation. Rendering rides the shipped export/citation machinery on the bridge, not a network service.
- **Refresh:** re-renders the citations and bibliography the document already carries when your library changes.
- **Offline-first:** the bridge renders over a keyed local SQLite store kept current by the sync engine, so reading and citing keep working with no connectivity (sync resumes on reconnect).
- **Host capability caveat (stated honestly by the pane):** on hosts without the WordApi 1.5 field APIs, the pane degrades to **reading fields only** — citation counts and refresh status work, but inserting, refreshing, and restyling fields require desktop Word. The pane says so explicitly instead of failing silently.

## The two local processes (loopback only)

Both processes bind to `127.0.0.1` and run until Ctrl-C. Run both on the machine running Word.

| Process | Default address | What it does | Key options |
|---|---|---|---|
| **`notees word serve`** (pane gateway) | `http://localhost:8471` | Serves the add-in's statics read-only, writes the rendered sideload `manifest.xml` into your per-user cache directory, and proxies the pane's same-origin `/api/*` calls (plus the relay WebSocket) to your configured Notees sync server with the CLI's credential injected server-side. The pane itself stores no server URL and no API key | `--port <n>` (or env `NOTEES_WORD_PORT`; `0` = OS-assigned port), `--restart` (stop a running instance on the same cache dir and start anew) |
| **`notees serve`** (citation bridge) | `http://localhost:8474` | Runs the search + CSL render JSON bridge over the CLI's local store, syncing in the background. Security is a one-time **pairing token** printed on startup plus strict `Origin` checking — not accounts or server credentials in the pane | `--port <n>` (default `8474`), `--origin <url>` (repeatable allowlist of pane origins — pass `--origin http://localhost:8471` for the default gateway), `--token-file <path>` (write token to a `0600` file), `--sync-interval <seconds>` (default `60`), `--styles-dir <dir>` (user `.csl` folder) |

```bash
# Terminal 1 — pane gateway on :8471 (must stay running while you use the pane)
notees word serve

# Terminal 2 — citation bridge on :8474, allowlisting the pane's origin
notees serve --origin http://localhost:8471
```

`notees word serve` resolves its statics most-specific first: `NOTEES_WORD_DIST` → a built `clients/word/dist` (`pnpm build:localhost` in `clients/word/`) → the committed `clients/cli/word-snapshot/dist` in the repo → the copy embedded in the CLI bundle. So an installed `notees` CLI works with **no add-in build step at all** — a fresh release install embeds a Word build. Prebuilt release zips also attach to `word-v*` tags (e.g. [`word-v0.1.2`](https://github.com/miquelrosell99/notees/releases/tag/word-v0.1.2)).

**Where the manifest lands:** `notees word serve` writes it to `%LOCALAPPDATA%\notees\word\manifest.xml` on Windows and `$XDG_CACHE_HOME/notees/word/manifest.xml` (default `~/.cache/notees/word/manifest.xml`) on Linux/macOS. It serves `GET /` (`index.html`), `GET /manifest.xml` re-rendered for the actual port, and the add-in's icons.

## Pairing the pane with your workspace

1. Start both processes above (make sure `notees` is authenticated and pointed at your workspace — run `notees auth login` and `notees doctor` first if unsure).
2. Start Word with the sideloaded add-in and open the **Notees** task pane.
3. Open the pane's **Settings**, enter the bridge **port** (default `8474`) and the **pairing token** printed by `notees serve`, then click **Connect**. The token is stored in the pane's local storage, so pairing survives Word restarts.

## Sideloading (the whole install story)

The add-in uses the classic XML manifest (not the unified Microsoft 365 manifest) because the desktop shared-folder catalog requires it. Sideload only — there is no Office Store listing and no native installer.

| Word host | Install path (summary) |
|---|---|
| **Windows desktop Word — shared-folder catalog** | Run `notees word serve`; add a string value (name and data = the rendered manifest's cache **folder** path) under registry key `HKEY_CURRENT_USER\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs` (per-user, no admin needed). Restart Word → **Insert → My Add-ins → SHARED FOLDER** tab (not Office Store) → **Notees**. |
| **Word for Mac** | Copy the rendered `manifest.xml` into `~/Library/Containers/com.Microsoft/Data/documents/wef`, then restart Word and open the add-in from the task-pane picker. |
| **Word for the web** | Requires Microsoft 365 admin-center deployment: **Settings → Integrated apps → Upload custom apps** with the rendered `manifest.xml`, then assign users. The admin center must be able to reach the manifest URLs — for a purely localhost `notees word serve` host, that suits an admin session on the same machine only if Microsoft's service can fetch it, or host the default-flavor dist under a reachable URL. Treat admin-center upload as the supported path for Word on the web (see the caveats in `clients/word/README.md`). |

Full step-by-step registry/menu details and the optional `NOTEES_WORD_ADDIN_DIR` static-hosting route (the server can serve a default-flavor build under `/word/*` — explicit file `/word/index.html`, no directory index, with `NOTEES_WORD_BASE_PATH` matching the prefix — see [getting-started](../getting-started.md) env table) are in [`clients/word/README.md`](../../clients/word/README.md).

## What is not in v1

No native (COM/VSTO) plugin. No Office Store distribution — the sideloading steps above are the entire install story, which is the honest cost of a self-hosted integration with a proprietary suite. Release builds are unsigned zip artifacts from tags rather than a signed installer.
