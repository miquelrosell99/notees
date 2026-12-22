# The Notees Connector

The **Notees Connector** is a Firefox extension that saves the page you are looking at into your Notees workspace — into your [sources library](sources.md) as a `web_page` source, or into [Read later](read-it-later.md). It captures **the URL, the title, and `<head>` metadata only — never the page body**. There is no readability extraction and no full-page snapshot: reading stays in the browser, Notees keeps the pointer.

Where it stands, up front:

- **The tab relay** an open Notees tab answers is **Today** — it ships in the web client and is the only path into an encrypted workspace.
- **The Firefox extension itself** (`clients/connector/`) is **built in-tree** and released as unsigned `connector-v*` zip artifacts (e.g. [`connector-v0.1.2`](https://github.com/miquelrosell99/notees/releases/tag/connector-v0.1.2)) or from `pnpm build` — it is installable by sideloading on Firefox Developer Edition / Nightly / ESR (or temporarily on any Firefox), with the unsigned-extension caveats below.
- **Direct REST fallback** (`POST /api/capture/web-page`) is **Designed on the server**: the extension implements the fallback HTTP client and the server reserves the `capture.write` key-scope name, but the route is **not registered on the sync server today** (it answers 404). Keep a Notees tab open to capture reliably today.

## The tab relay

With a Notees tab open, captures relay **through that tab** — and the tab is the preferred path, for one reason: the extension needs **zero credentials** on this path. The extension passes a `notees-capture-request` `postMessage` bridge into the tab; the tab stamps the capture through its own sync engine and answers with the created node's id. Because the tab does the writing:

- **Encrypted workspaces stay end-to-end encrypted.** The relay is the only capture path into an E2EE workspace today: the master key never leaves the tab, and no plaintext channel into the store exists. A locked workspace refuses — unlock Notees in the tab and retry.
- **The tab answers only its own server.** Requests are honored only from the workspace's configured server origin (exact match); anything else gets silence. Logged out entirely, the tab answers `not_authenticated` to a well-formed request, so the caller can tell "no workspace here" from "no answer".
- **Three failure codes, no guessing.** `not_authenticated` (no session in the tab), `feature_disabled` (the matching workspace feature is off — Read later in Settings → Features, or the Sources family for library captures), `failed` (the write itself, e.g. the workspace is locked).
- **Definitive answers are final in the extension.** If the tab answers `not_authenticated` or `feature_disabled`, the extension shows a notification telling you what to fix and does **not** silently fall back to another transport.

What a relayed capture writes: a **`web_page` node** titled from the page, carrying the `url` and an `accessDate` (day precision) stamped through the same classed-create pipeline as any source — citation self-heal, one undo batch, the normal outbox push. Captures are **idempotent by URL**: re-capturing a known address returns the existing node instead of duplicating it. An optional note becomes the node's first child block (on creation only — a re-capture never rewrites your notes). A Read-later capture also adds the node to the workspace's **Read later** collection. A toast in the tab confirms each capture.

## Direct capture (the fallback transport — Designed on server)

When no Notees tab is open, the extension is written to fall back to `POST /api/capture/web-page` on your server, authenticated by `X-API-Key` (a per-user key carrying the `capture.write` scope, or session token). On this path the server-side metadata resolver fills DOI/ISBN bibliographic fields; the API key travels only in that one request's header, only to your configured origin. Two specified refusals belong to that contract: `403 feature_disabled` when the matching feature is off, and `409 e2ee_required` — because a server holding no workspace keys cannot write plaintext into an encrypted log, which is the extension's cue to tell you to open Notees and capture through the tab.

**Server status today:** the `capture.write` scope string is present in the scope vocabulary, but `apps/server` does not register a `/api/capture/web-page` route handler. Until it does, a fallback REST attempt fails at the server rather than landing. Live capture works today through an open, signed-in Notees tab.

## The extension (in-tree under `clients/connector/`)

- **Privacy surface:** Manifest V2, built with Vite. It reads only URL, title, and `<head>` metadata (`citation_doi`, `dc.identifier`, `citation_isbn`) — never page body text, never form values, and it never runs on a site unless you grant that origin explicitly. Per-feature toggles cover bibliography capture and Read later, and one settings screen holds your server URL plus API key (validated by a probe).
- **Gestures:** toolbar button save, context-menu entries for bibliography-source vs Read-later destinations, and a keyboard shortcut for the default destination. Each capture picks tab relay first (when a matching Notees tab is open), direct REST otherwise (once the server route exists).
- **Build from source:** in `clients/connector/` run `pnpm install` and `pnpm build` (standalone pnpm project fenced off from the root workspace) — output lands in `dist/`; `pnpm start` runs a `web-ext` session for development.

### Installing an unsigned extension — honest constraints

Firefox **release** builds refuse to install unsigned extensions permanently. Pick one of these documented options (details in [`clients/connector/README.md`](../../clients/connector/README.md)):

1. **Temporary install on any Firefox (including release):** `about:debugging` → **This Firefox** → **Load Temporary Add-on…** → select `dist/manifest.json`. Uninstalls itself when Firefox restarts.
2. **Persistent unsigned install — Firefox Developer Edition, Nightly, or ESR only:** set `xpinstall.signatures.required` to `false` in `about:config`, restart Firefox, and open the built XPI (from `pnpm package`/`web-ext` or the release zip). **Trade-off:** this disables signature checks for **all** extensions on that profile, so do it only on a profile dedicated to self-hosted or development extensions.
3. **AMO signing:** Mozilla Add-ons signing (`web-ext sign` self-distribution) is a planned follow-up, **not** shipped today — there is no Mozilla-hosted store listing to link to.

## Related pages

- [Read later](read-it-later.md) — the Read later feature toggle and collection.
- [Sources](sources.md) — the `source` family a `web_page` capture joins.
- [Sharing](sharing.md) and [E2EE](e2ee.md) — why E2EE capture rides a keyed open tab rather than a server-side plaintext endpoint.
