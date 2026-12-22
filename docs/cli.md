# The Notees CLI

The `notees` command-line client: configuration, the scripting shell, one real end-to-end session, and the use cases the CLI is built for. The CLI lives in-tree at [`clients/cli/`](../clients/cli/), invoked as `notees` once built — see its README. For the HTTP surface underneath it, see the [Object API quick reference](api.md); the web-app counterparts of these gestures live in the feature pages under `features/`.

## Configuring the CLI

The CLI talks to the server over HTTP. It needs the server URL and a credential, by flag or environment:

```bash
export NOTEES_SERVER=http://localhost:8377
export NOTEES_API_KEY=$(cat data/api_key.txt)   # operator key, user API key, or session token
# or per invocation: notees --server http://localhost:8377 --key nk_… <command>
```

The credential is sent verbatim — the server resolves operator keys, user API keys, and account session tokens (there is no client-side shape check; an invalid credential is the server's 401 → exit 3). When you authenticate as a user, `--workspace <name|id>` (env `NOTEES_WORKSPACE`) addresses the object API at that workspace instead of the server default: a uuid passes through with any credential; a name resolves through the account's workspace listing (cached per profile) and therefore needs an account credential.

Every command accepts `--json` (stable machine-readable output — the human output shown below is allowed to change; without it, listings render as compact fixed-width tables). **Machine-output contract:**

- **Pure JSON when piped:** commands whose human output is a JSON dump (`object get`, `object get --ids`, `object update`, `object property set`/`delete`, `property get`, `class property set`) emit **pure JSON on stdout automatically whenever stdout is not a TTY** — `json.loads(subprocess.check_output(["notees", "object", "get", id]))` always parses, with no `--json` flag needed. `object get`'s `Classes:`/`Tags:` summary goes to **stderr** on an interactive TTY and is omitted when piped, so stdout is never prefixed with prose. Scalar commands (`object create`, `date ensure`, `--count`) still print bare ids/counts when piped, and raw exporters (`export json --stdout`, `export markdown --stdout`, `export bibtex`) keep emitting their raw document unless `--json` is passed.
- **Stable envelope convention (additive-only):** single-resource reads wrap the resource under its name (`{"object": {…}}`, `{"propertySchema": {…}}`); collections use a plural resource key plus pagination metadata (`{"children": […], "total": N}`, `{"objects": […], "missing": […]}`); failures in `--json` or non-TTY mode write a JSON error envelope on stdout before exiting non-zero:
  ```json
  { "error": { "type": "domain", "message": "object … does not exist", "exitCode": 1 } }
  ```
  `type` is one of `usage` (2), `auth` (3), `conflict` (4), `network` (5 — DNS/refused/TLS/timeout), `domain` (1 — business/validation/not-found), `local` (1 — local filesystem/SQLite/Node-ABI failure), or `internal` (1 — an unexpected bug in the CLI/sync engine, never misreported as a network outage). A not-found from `object get` / `object children` is never a blind 404: the miss runs one confirmation sync and re-reads, and the error carries the evidence — `details.status: 404` plus `localNodes`/`cursorSeq`, and `stale: true` (with `syncError`) when the store could not prove absence (a failed confirmation sync, or a best-effort offline store served by `notees serve`):
  ```json
  { "error": { "type": "domain", "message": "object … does not exist (local store: 412 nodes, cursor seq 12841)", "exitCode": 1,
               "details": { "status": 404, "localNodes": 412, "cursorSeq": 12841 } } }
  ```
- **`--verbose`:** prints sync phase progress and benign sync diagnostics on stderr (e.g. the once-per-store notice that a verified rebuild was skipped because the server log was pruned — expected after compaction, no action needed).

**Freshness and write-ack barriers.** The relay log is the only authority; the per-workspace SQLite store is a derived projection the CLI proves caught up before trusting it:

- **Writes are relay-acknowledged by default.** A one-shot write command exits 0 only after the relay acknowledges its envelope(s); an unacknowledged push exits non-zero (5 network/5xx/timeout, 4 outbox quarantine/409 conflict, 3 auth, 1 other 4xx) with `error.details.acknowledged: false` and the durable outbox state (`acknowledgedIds`/`pendingIds`/`quarantinedIds`) — the write stays durable and syncs on the next successful `notees sync`. `--offline` opts into explicit local queue mode (no push, exit 0 when locally applied). `notees shell` and `notees serve` sessions opt out per-write (their interactive/realtime loops surface push state instead).
- **Reads verify freshness before answering.** Content reads (`object get`/`children`/`list`/`search`, import planning) run a freshness barrier — the projection is synchronized to the observed relay head (epoch-stable, dependencies drained) before the query, and `--json` answers carry the additive `verifiedAtSeq` (the exact head the read was verified at). `--live` verifies at session open against the live relay head; `--allow-degraded` answers from the local projection without the barrier (and reports no `verifiedAtSeq`); `--offline` implies degraded. When the barrier cannot verify (network failure, unresolvable head, unhealthy projection), the read fails non-zero with structured `error.details` (`projectionHealth`, `cursorSeq`, `latestSeq`, `restoreEpoch`) instead of returning silently truncated results.
- `notees sync` runs one independent push+pull cycle and prints the post-cycle watermarks (`unpushed`, `remoteQuarantined`/`remoteDeferred`, `projectionHealth`, additive `pushWarning`); push failure never skips pull.
- **One-shot sessions are ephemeral.** Every one-shot command opens a private per-invocation projection in a fresh temp directory (snapshot shortcut + tail catch-up through the freshness barrier) and never opens `<state-dir>/stores/<workspace-id>.db` — the file `notees serve`, `notees shell`, and `--offline` reads own. A one-shot's unsent write intent still lands in the separate durable outbox before anything else, so nothing is lost with the projection. Persistent openers hold a cross-process lock on the store file (a second live `notees serve`/persistent opener exits 4 naming the holder pid; a stale lock from a dead process is stolen), so two engines can never rewrite one projection concurrently. Cold-start cost is measured by `clients/cli/scripts/bench-cold-start.mjs` (snapshot GET / catch-up pages / one-shot wall times); a daemon proposal is only revisited if those numbers justify it.

## MCP server (`notees mcp serve`)

An agent-facing surface over the same keyed session and envelope seam: MCP over stdio (Content-Length framed JSON-RPC — stdout carries 100% MCP frames, logs on stderr), one workspace session per process with a private per-process store under `<state-dir>/mcp-stores/<workspace-id>/` (never the `serve`/one-shot store), `startRealtime` push acceleration, and reads verified at the live relay head by default (`verifiedAtSeq` reported; `live: false` opts out). Mutating tools run the same freshness barrier before local schema/target lookup and planning — a write never plans against an unseen parent, property schema, or target node (and a write barrier failure refuses with zero local writes). Sixteen tools: `object.get`/`object.children`/`search` (bounded pages, compact rows, `include_content` opt-in), `object.create`/`object.find_or_create` (scoped, never picks silently on ambiguity), `object.update`/`object.move`/`object.delete` (default soft-trash; permanent requires `confirm: true`), `property.set` (verified write, exact value shapes in the tool description), `tag.assign`/`tag.unassign`, `asset.attach`/`asset.detach`, `import.tree` (atomic), `merge` (dry-run by default; apply requires the preview fingerprint), `date.ensure`. Every mutating tool accepts `dry_run` (full validation, zero writes); mutating calls serialize through one in-process write mutex per session. Native JSON arguments end the shell-quoting bug class — Windows paths, quotes, CRLF round-trip byte-identical.

Exit codes: `0` ok · `1` domain error · `2` usage · `3` auth · `4` conflict · `5` network.

**Standing sign-in.** `notees auth login --email you@example --password-stdin` verifies the password, mints a dedicated CLI API key (listed under your account's API keys, revocable from the app), and stores it per profile — later commands on this server skip `--key` entirely. `notees auth status` reports whether the stored credential still authenticates; `notees auth logout` revokes it server-side and clears it. A key may revoke itself; managing *other* keys still requires an account session.

**Destructive commands require `--yes`.** Without it, they fetch the object, print a blast-radius preview, and exit 2 — they never drop into an interactive prompt when `--json` is set or stdout is not a TTY. Scripts stay safe by construction.

## Word add-in bridges (`notees word serve` and `notees serve`)

The Word add-in ([features/word.md](features/word.md)) talks only to two local processes on `127.0.0.1` — both run until Ctrl-C:

- **`notees word serve`** — the add-in's local gateway on `http://localhost:8471` (`--port <n>` or env `NOTEES_WORD_PORT`; `0` = OS-assigned port). Serves the add-in statics read-only (resolved from `NOTEES_WORD_DIST`, a built `clients/word/dist`, the committed `clients/cli/word-snapshot/dist`, or the bundle's embedded copy), writes the rendered sideload `manifest.xml` to your per-user cache dir (`$XDG_CACHE_HOME/notees/word/manifest.xml` or `~/.cache/notees/word/manifest.xml`), and proxies same-origin `/api/*` calls and the relay WebSocket to the configured sync server with your CLI credential injected server-side — the pane holds no server URL or key. `--restart` stops a running instance on the same cache dir and starts anew.
- **`notees serve`** — the localhost citation bridge on port `8474` (`--port <n>`, `0` = OS-assigned). Runs search and CSL renders over the CLI's local store (kept current by background sync, `--sync-interval <seconds>` default `60`, user `.csl` files via `--styles-dir <dir>`). `--origin <url>` allowlists the pane's web origin (repeatable; pass `--origin http://localhost:8471` for the default gateway), and `--token-file <path>` also writes the startup pairing token to a `0600` file.

In the pane's Settings enter the bridge port and the pairing token printed by `notees serve`, then click **Connect** — the token persists in the pane's local storage. Full sideload steps live in [clients/word/README.md](../clients/word/README.md).

## The shell

`notees shell` drops you into a Node REPL with the object API preloaded — the Odoo-shell equivalent: arbitrary graph scripting against the live server, top-level `await` included:

```bash
notees shell
# > const p = await create({ name: "Reading list" })
# > await search("Kuhn")
# > await effective(p.id)        # authored + derived class defaults
# > await exportMd([p.id])       # markdown bundle (alias of helpers.export)
# > .help                        # the full helper list
```

Helpers: `api` (raw client), `get`, `list`, `search`, `classes`, `classInfo`, `backlinks`, `props`, `effective`, `create`, `update`, `del`, `setProperty`, `unsetProperty`, `propertySchemas`, `propertySchema`, `createPropertySchema`, `updatePropertySchema`, `deletePropertySchema`, `setClassProperty`, `unsetClassProperty`, `upload(filePath)`, `exportMd`, plus op submission for graph maintenance: `makeOp(opType, payload, affected?)` builds an envelope-v4 op (HLC-stamped, workspace from `--workspace`, sealed at push), `submitOp` / `submitOps` push ops through the session outbox and return `{ savedCount, savedIds }` computed from **real relay acknowledgements only** (`savedIds` lists only server-acked envelope ids — unacknowledged writes remain in the durable outbox and are never counted as saved). Piped stdin runs as a script and exits (`echo 'console.log((await search("Kuhn")).length)' | notees shell`) — exit 0 ok, 1 script error, 3 auth, 5 unreachable.

## A real session

The transcript below is one actual run against a fresh server (docs build, 2026-09-26). IDs are UUIDv7 — yours will differ.

**0. Check the setup** — `notees doctor` probes configuration, reachability, and auth in one pass:

```console
$ notees doctor
ok  server configured: http://localhost:8477
ok  credential configured: present
ok  server reachable: notees-server 2.0.0-m1 (protocol v3)
ok  authentication: credential accepted
ok  native store module: better-sqlite3 loads under node v22.11.0
```

On an **encrypted workspace** doctor adds a key-custody advisory: with only the operator key configured it reads `encrypted — this credential is the operator key: content reads need "notees auth login", then "notees auth unlock"` (the two commands are one gesture now: `notees auth login --email … --password-stdin --unlock`); once the workspace key is cached the line reads `encrypted — the workspace key is cached on this machine (unlocked)`. The native-module check catches a better-sqlite3 built for a different Node before the first content command crashes with a raw ABI stack.

**1. Create a page.** Non-JSON output prints just the new id, so it scripts cleanly:

```console
$ notees object create --name "Paris trip"
01a0dd78-cd48-73d5-87d6-8f650e8d7487
```

**2. Add a block with content.** Blocks are children (`--parent`); content is the token stream from the [SCHEMA.md content grammar](../packages/protocol/SCHEMA.md) — here one text run plus a mention of the page itself, passed as a JSON body on stdin:

```console
$ echo '{"contentAst":[{"type":"text","text":"Visited the Louvre with "},
        {"type":"mention","targetNodeId":"01a0dd78-cd48-73d5-87d6-8f650e8d7487","text":"Paris trip"}]}' \
    | notees object create --parent 01a0dd78-cd48-73d5-87d6-8f650e8d7487 --stdin
01a0dd78-ce72-769e-a424-e4d372a3ff62
```

**Seeing the children.** `notees object children <id>` lists a node's direct children in child-position order — both render zones at once, main children first-class citizens alongside inline blocks:

```console
$ notees object children 01a0dd78-cd48-73d5-87d6-8f650e8d7487
NAME                                        KIND   ID
Visited the Louvre with Paris trip          block  01a0dd78-ce72-769e-a424-e4d372a3ff62
```

(The `page` rows in that listing are standalone (`--no-isEmbedded`) children — the parent's main-children zone; `block` rows are the inline body.)

**3. Search.** Unified FTS over active nodes:

```console
$ notees search "Louvre"
{ "results": [ { "id": "01a0dd78-ce72-…", "name": "Visited the Louvre with Paris trip",
                 "isClass": false, "isEmbedded": true,
                 "parentId": "01a0dd78-cd48-…", "updatedAt": "2026-09-26T11:27:57.042Z" } ] }
```

**4. Backlinks.** The mention from step 2 is already an edge in the derived index — one row per link, with type and provenance:

```console
$ notees backlinks 01a0dd78-cd48-73d5-87d6-8f650e8d7487
{ "backlinks": [ { "source_id": "01a0dd78-ce72-…", "target_id": "01a0dd78-cd48-…",
                   "type": "mention", "verb": null, "created_at": "2026-09-26T11:27:57.042Z" } ] }
```

**5. Inspect the class catalog.** Seeded classes with their inheritance edges (`extendsClassId`) and live member counts:

```console
$ notees class list
{ "classes": [ …, { "name": "paper", "memberCount": 0, "parentClassIds": ["00000000-0000-0000-0001-000000000023"] },
               { "name": "source", "memberCount": 181, "parentClassIds": [] }, … ] }        # trimmed
```

Membership changes are first-class commands — the class argument accepts a uuid or a title (case-insensitive, must be unambiguous); both ops are idempotent:

```console
$ notees class assign 01a0dd78-… book        # add the book class to an object
$ notees class unassign 01a0dd78-… book      # drop the membership (authored values survive)
```

Whole classes migrate in one shot — every member moves to the target class and `extends` edges pointing at the old class are remapped (the emptied class stays; deletion remains a separate, deliberate step). Preview-first, like the destructive commands:

```console
$ notees class remap fuente source --dry-run   # what would move, writes nothing
$ notees class remap fuente source --yes       # do it
```

Membership also moves in bulk without a target class — disband a class while keeping its members, or clear the members themselves (same preview rail as remap):

```console
$ notees class empty pokemon                      # unassign every member; the nodes stay
$ notees class delete-members pokemon --dry-run   # what would be trashed, writes nothing
$ notees class delete-members pokemon --yes       # trash every member (recoverable)
```

**Typed properties.** Class members carry structured values beside their content — `object property set` writes one (the schema argument is a uuid or a name; the value parses as JSON when it can — `42`, `true`, `{"nodeId": "…"}` — and stays a string otherwise), `object property delete` unsets a slot. The write path is shape-checked per schema type: a datetime or object-typed property takes a node reference (a date is a node — see [features/properties.md](features/properties.md)), a text property takes a plain string or a block reference, and a mismatched shape is rejected with an error rather than stored. One **Datetime** property type covers every date need: a value is a point `{"nodeId": "…"}` or a range `{"start": …, "end": …}` on the year/month/day node chain, **Full-day** by default (the absence of a time) — set a wall-clock time by switching the picker's **All-day** off (24h `HH:MM`, day precision only), span a period with the per-value **Range** toggle, jump via the picker's **Suggestions** column (Yesterday / Today / Tomorrow / In 1 week / In 2 weeks), or clear with **Remove**. Deleting a text property whose value references a carrier block moves that block to the trash (recoverable with `object restore`); plain-string values simply clear:

```console
$ notees object property set 01a0dd78-… publicationDate 1962
$ notees object property set 01a0dd78-… authors "García Márquez, Gabriel" --idx 1
$ notees object property delete 01a0dd78-… publicationDate
```

**Covers.** A page's cover image is one wire node field — `coverAssetId` on `object.update`, a reference to an **asset-classed** node (never a property; the retired image-typed `cover` property is superseded — see [features/pages.md](features/pages.md#page-chrome--what-sticks-and-where)) — `notees cover set` is the one gesture that composes the whole invariant (asset node → upload + attach → the field + asset class), mirroring the app's header-card flow:

```console
$ notees cover set 01a0dd78-… ./photo.jpg          # upload + set (replaces by default)
$ notees cover set 01a0dd78-… --asset 01a1…        # re-point at an existing asset node
$ notees cover set 01a0dd78-… ./photo.jpg --skip-existing   # re-runnable scripts: no-op when covered
$ notees cover get 01a0dd78-…                      # the cover's asset node id
$ notees cover clear 01a0dd78-…                    # unset; the asset node survives
```

Replacing keeps the old asset node in the graph (it stays an ordinary asset); `--skip-existing` prints the current asset id and writes nothing. Counting covered nodes rides the query language's `coverAsset:` field predicate (bare = the exists arm — `notees search "class:Pokemon coverAsset:"` once the CLI's vendor pin carries the grammar). In the app the cover renders as the page header's right-side card — never a property row — and the asset wears a derived **Cover** badge in card views while any cover points at it (a cover is a plain asset; there is no separate cover class).

**Property schemas.** The schema layer is manageable from the CLI too — `notees property` lists, shows, creates, renames, and deletes schemas, and binds/unbinds them to classes (the class argument is a uuid or a title, the schema argument a uuid or a name). Number schemas take display-only formatting: `notees property create "Dex number" --type number --pad 4` zero-pads the integer part (`0001`), and `--decimals 1 --rounding floor` cuts the fraction with the chosen approach — values stay exact in the log, the format shapes render only. `delete` is a soft-delete (authored values survive; the same UUID can be recreated later — in the app, the settings modal's **Convert…** runs the blessed delete+recreate flow for type changes: it creates the new schema, copies the values that map, lists the ones that don't (dropped only with explicit confirmation), re-points the class bindings, and deletes the old schema); `bind` patches one binding — a binding carries ONLY the active soft-unbind flag (`--required`, `--default` and `--sequence` retired from the binding — the property's default is a SCHEMA-level field now, one global default per property; class panels render alphabetically by property name, so there is no panel order to set; the CLI's `--sequence` flag retires with it — a pending lockstep follow-up in the notees-cli repo):

```console
$ notees property list
$ notees property create Genre --type select --option Fiction --option Mystery
$ notees property rename Genre Style
$ notees property bind book Style
$ notees property unbind book Style
$ notees property audit Style                      # drift sweep: every authored value vs the schema's contract
$ notees property audit Style --apply --to Fiction # repair select drift to one option (dry-run by default)
$ notees property delete Style --yes
```

**Verifiable `property set` and `--batch` (multi-slot honesty).** Positional `object property set <node> <schema> <value> --idx N` **overwrites slot N by LWW** — it never appends, and `--idx` accepts only digits-only non-negative safe integers (`2abc`, `0x10`, `-1`, `1.5` exit 2 before any write). Because positional LWW can silently drop a write that loses to a newer row or tombstone, and a failed push used to warn on stderr while exiting 0, `object property set` now verifies three things before reporting online success: local apply did not drop into a mismatched value, a direct read of that exact slot equals the normalized value, and the relay acknowledged the envelope id. `--json` keeps its existing keys and adds `slotValue`, `applied`, `acknowledged`, `verified`. Failures are explicit non-zero exits (never a bare warning with exit 0): LWW drop into a different value exits `4` with `error.details.reason = "lww_ignored"` and `expectedValue` / `actualValue` / `currentSlotHlc` / `envelopeHlc` (setting the exact already-stored value is idempotent success); a push failure exits `5` (network/5xx/timeout), `4` (deterministic 4xx quarantined in the outbox or 409 conflict), `3` (401/403 auth), or `1` (other 4xx) with `details.acknowledged: false` and `details.outbox` reporting the durable outbox state. Passing `--offline` explicitly chooses local queue mode: it skips the push and exits `0` when the local slot verified, reporting `acknowledged: false, verified: "local"`.

**Value-shape discovery without trial-and-error.** `property get <schema>` and `property list` carry an additive `valueShape: { type, example, notes }` hint derived from the store validator's accepted shapes (a `datetime` example shows the `{"nodeId": "<day-node-uuid>"}` point form with the range form in `notes`; a node-typed example carries a `{"nodeId": "…"}` placeholder to substitute). `object property set … --dry-run` runs the exact real validation — schema resolution, select label→id resolution (`--force` honored), value shape and scope — and prints `{ valid: true, objectId, schemaId, idx, value }` with **zero writes** (no enqueue, no push, no table mutation); an invalid value fails with the identical error the real write would throw.

For batch writes, `notees object property set --batch --stdin` reads `[{"objectId", "schema", "value", "idx"?}]` (plus optional `elementId`, `metadata`, per-entry `force`), validates every entry in pure reads first, enqueues valid items in input causal order, and runs **one** serialized push (`--jobs` controls validation/lookup parallelism only, never concurrent pushes). It returns `failures: [{index, error}]` plus additive `results` (per-item `{index, ok, objectId, schemaId, idx, elementId, envelopeId, value, slotValue, applied, acknowledged, verified, error?, remoteVerified?}`), `verifiedCount` (items with `ok: true`), `failedCount`, `atomic`, `aborted`, `offline`, `appliedLocally`, and `acknowledged` (`set` / `objectIds` keep their local-slot-applied meaning). Exit is `0` only when every item is `ok` (`ok && acknowledged && verified` online; local-verified in `--offline`); any failed item exits `1`.

Exact batch pre-validation & mode contract:

- **Structural / strict-`idx` pre-validation** (non-array, empty array, non-object entry, non-string `objectId`/`schema`, invalid `idx`): always **exit 2 before ANY write in BOTH modes** with zero writes (under `--json`/pipes the standard `{"error": …}` envelope is on stdout, with details in `error.details`).
- **Semantic pre-validation** (unknown or ambiguous schema name, missing schema/node, select option mismatch, value-shape/scope error):
  - Default per-item mode writes the valid items and collects the invalid ones into `failures`/`results`, exiting `1` (stdout carries the batch machine envelope directly so `failures`/`results` parse at top level).
  - `--atomic` refuses the whole batch before any write and exits **2 with zero store or outbox writes** (`{"error": {"details": { atomic: true, set: 0, failures, results, failedCount, … } }}`).
- `--atomic` applies all valid items in one local store transaction (any apply-time failure rolls back store and outbox to zero new writes) and pushes once. If that push is not fully acknowledged, all items remain durable in the outbox and the command exits non-zero with `appliedLocally: true, acknowledged: false` — it never claims the server changed.
- `--stop-on-error` (default mode only, mutually exclusive with `--atomic`) stops at the first failing item, reports every later item as `skipped (--stop-on-error)`, and sets `aborted: true`.
- `--verify-remote` (mutually exclusive with `--offline`) pulls once after relay acks and re-reads each slot from the converged store, adding `remoteVerified: true` per item and failing any item whose converged value differed.
- `--offline` queues the whole batch locally without pushing and reports `acknowledged: false, verified: "local"` per item.

Unacknowledged local writes (including outbox-quarantined 4xx rows) live in a separate durable outbox SQLite file beside `stores/` (`<state-dir>/outbox/<workspace-id>.db`), so deleting or rebuilding the projection store never loses them.

**Select honesty + drift repair.** A select value on the wire is an **option id** — and the CLI enforces it at write time: `object property set <node> Status Pending` takes the id or the **label** (labels resolve to their option id, reported as `resolvedFrom` on `--json`), and a value matching no stored option **fails loud**, naming the options — unless `--force` stores it verbatim (warned). The same rules run per entry of `object property set --batch --stdin`. Stranded values from older writers — dead option ids, or labels stored as values — read as dead pills in the app; `notees property audit <schema>` sweeps every authored row of the schema (unknown option ids, wrong shapes — dry-run, exit 0 either way), and `--apply --to <label|id>` repairs select/multi_select drift with an honest re-read that reports what is still drifted.

The same surface is scriptable: `notees shell` gains `unsetProperty`, `propertySchemas`, `propertySchema`, `createPropertySchema`, `updatePropertySchema`, `deletePropertySchema`, `setClassProperty`, and `unsetClassProperty` (`.help` in the REPL lists them).

**6. Attach an asset.** The CLI seals the file client-side under the current workspace epoch (declaring `encrypted=1`, its mime type, IV, and `keyEpoch`) before uploading to CAS; the id prints, and `--object` authors a sealed `asset.attach` op linking it to a node. Downloads select the asset's declared epoch, so files remain readable after rotation:

```console
$ notees asset add ./kuhn.pdf --object 01a0dd78-cd48-73d5-87d6-8f650e8d7487

Uploads never refuse on file type: magic bytes are sniffed for the known formats (jpeg/png/webp/wav/pdf/epub/mpeg/ogg/flac/mp4), a broad extension map covers the common office/archive/text types, and anything unknown rides `application/octet-stream` (the server trusts the declared mime on sealed uploads and uses it only for the document/media size cap). `notees asset add --mime <type/subtype>` declares the type explicitly when you want a specific one.
01a0dd79-76a0-7733-a630-7a7b9a4b96c4

$ notees asset get 01a0dd79-76a0-7733-a630-7a7b9a4b96c4 --output ./kuhn-back.pdf
```

**7. The `--yes` rail.** Deletion refuses without it, by design:

```console
$ notees object delete 01a0dd78-cd48-73d5-87d6-8f650e8d7487
Refusing to move to trash "Paris trip" (page) without confirmation.
Re-run with --yes to proceed. Deleted object id: 01a0dd78-cd48-73d5-87d6-8f650e8d7487
$ echo $?
2

$ notees object delete 01a0dd78-cd48-73d5-87d6-8f650e8d7487 --yes
deleted 01a0dd78-cd48-73d5-87d6-8f650e8d7487
```

Delete is a **trash, not a purge**: the node and its subtree go inactive (`isActive: false`, still retrievable via `object get`) until you restore it or purge it. `--permanent --yes` hard-deletes and says "unrecoverable" in the preview.

**Restore.** The trash is recoverable — `object list --trashed` shows it, `object restore <id>…` brings nodes back:

```console
$ notees object list --trashed
NAME            KIND   ID
Paris trip      page   01a0dd78-cd48-73d5-87d6-8f650e8d7487

$ notees object restore 01a0dd78-cd48-73d5-87d6-8f650e8d7487
01a0dd78-cd48-73d5-87d6-8f650e8d7487
```

Restore is **whole-tree**: children trashed with the node come back (tree placement intact); a child trashed on its own earlier stays trashed until you restore it. A permanently deleted node is gone — restore fails loud (exit 1). Ids are trimmed, so a batch file with CRLF line endings works verbatim. `object list` also filters `--parent <id>` for direct-children scans.

**Empty the trash.** `notees trash empty` permanently deletes EVERY trashed subtree — the web Trash hub's "Empty trash" gesture as a command (the `trash.empty` op). It previews the trashed count and refuses without `--yes` (or a TTY y/N), exactly like `object delete --permanent`:

```console
$ notees trash empty --yes
trash emptied — 2 objects permanently deleted
```

A hard delete leaves nothing behind — no tombstone, no retention row; the op log carries the deletion.

**8. Watch the log grow.** The relay is the authority; the CLI keeps a local cursor per profile:

```console
$ notees sync status
server http://localhost:8477: 54 envelopes, head seq 54 (restoreEpoch 0)
local cursor: seq 54 — 0 behind, 0 unpushed
```

`notees sync status` opens the local session (running its bootstrap sync) and compares the live engine cursor against the relay's `latestSeq` (`behind = max(0, latestSeq - localCursorSeq)`; `--json` also carries `latestSeq`, `remoteQuarantined` (terminal remote materialization dispositions), `remoteDeferred` (currently parked unresolved remote dependencies), and `projectionHealth` (`fresh | behind | quarantined | restoring | unavailable`) — all remote materialization fields, never mixed with local outbox `unpushed`). A bare `notees sync` runs an explicit push-then-pull cycle and reports post-cycle watermarks including `projectionHealth`/`remoteDeferred`. `object get` and `object children` 404 `--json` `error.details` also include `projectionHealth`, `remoteDeferred`, and `remoteQuarantined` alongside `cursorSeq` and `localNodes`. If the cursor still lags the observed relay head after bootstrap, a `warn:` line goes to stderr only — stdout stays pure JSON.

Useful supporting commands: `notees object list --isEmbedded --q <text> --limit 20 --cursor <id>` (add `--all` to follow the cursor to exhaustion; `--parent <id>` and `--trashed` filter direct children and the trash), `notees object get <id>` (`--ids <uuid…>` fetches many, in order; `--format plain|markdown` renders content; `--group-by-schema` groups multi-slot properties and adds `propertiesBySchema` in `--json`), `notees object create --id <uuid>` (create with an exact UUID — deterministic date-chain or idempotent import ids; exit 4 if it already exists) and `notees object create --if-absent --name <title> --parent <id> and/or --class <id>` (scoped find-or-create: exactly one live in-scope match returns it with `created: false` and zero ops; zero matches creates and reports `created: true`; more matches exit 4 with `details.candidates` — it never picks one silently; matching is exact case-sensitive unless `--ignore-case`; pair with `--id <uuid>` for cross-process deterministic creation), `notees object children <id>`, `notees object restore <id>…`, `notees trash empty` (permanently delete every trashed subtree — preview-first), `notees object duplicates` (the exact-twin audit — clusters of identical content + class set under one parent; read-only, collapse with `object merge`), `notees object property set|delete <id> <schema> <value> [--idx N]` (`--idx` is a strict non-negative integer; `set` verifies slot read-back and relay ack by default with `--value-file <path>` / `--value-stdin` / `--raw-value` / `--offline` / `--dry-run`, and `set --batch --stdin` adds verifiable `results`/`verifiedCount`/`failedCount` with `--atomic` / `--stop-on-error` / `--verify-remote`; `property get`/`property list` carry the additive `valueShape` discovery hint), `notees object update <id> --name … --content-file <path>|--content-stdin --isEmbedded|--no-isEmbedded --icon … --color …` (`--color` takes a preset token — `red orange yellow green teal sky blue purple pink gray` — or a custom `#RRGGBB` hex; `--color none` clears; this is also promotion/demotion — flipping the embedding flag in place, identity and links intact; see [features/pages.md](features/pages.md#promotion-and-demotion)), and `notees object update --batch --stdin` (a JSON array of `{ id | objectId, name?, content?, contentAst?, isEmbedded?, icon?, color? }` — every entry pre-validates before ANY write (exit 2 on malformed input), valid entries apply in input order and push once, per-item `failures` exit 1 unless `--stop-on-error`, `--jobs` is validation-only; all-or-nothing subtree builds stay `notees import tree`), `notees asset detach <assetId> --object <nodeId>` (removes only the `node_asset` link — the CAS blob and asset metadata survive until GC, and no asset-info lookup is required so GC'd links still detach), `notees tag assign|unassign` (aliases `tag add` / `tag remove`), and `notees ops [opType]` — the operation catalog (one-line description, example payload, affected-node shape per op) that backs the shell's `submitOp`.

**Agent & multi-node build notes:**
- For building a whole subgraph (nodes + properties + children) in one shot, use `notees import tree --file tree.json [--dry-run] [--skip-existing]` — one atomic local transaction and one relay push instead of many sequential CLI calls. Attach CAS assets afterwards with `notees asset attach <assetId> --object <nodeId>`.
- `--value-file` / `--value-stdin` and `--content-file` / `--content-stdin` read exact UTF-8 bytes (leading BOM stripped; CRLF, backslashes, quotes, and trailing newlines preserved) so Windows `cmd`/batch quoting never corrupts values. File/stdin values parse as JSON when valid JSON unless `--raw-value` forces the exact string; positional `<value>` and `--value-file`/`--value-stdin` are mutually exclusive, as are `--content`/`--content-file`/`--content-stdin` with each other and `--name`. There is no implicit `@file` expansion on string arguments.
- Rows whose whole content is a single mention (e.g. a journal context block pointing at an Organization) carry `titleKind: "link"` and `linkTarget: "<target-uuid>"` (human tables mark `block (link)`) even though their flattened `name` equals the target's title; ordinary rows carry `titleKind: "content"` and `linkTarget: null`. `name` is always derived flattened content, never an independent stored field.
- `--format plain|markdown` on `object get` / `object children` / `object list` renders `[[Title]]` mentions, `[[YYYY]]` / `[[YYYY/MM]]` / `[[YYYY/MM/DD]]` date-chain pills, `[label](href)` links, and newline hard breaks on a TTY; with `--json` (or piped `jsonWhenPiped`) it adds `rendered` alongside `contentAst`.
- In `notees search`, `title:<text>` filters flattened node titles. Bare `name:` and `title:` both mean the title unless the workspace defines a property schema literally named `name` or `title`, in which case bare `name:` / `title:` address that schema (`prop:name:…` / `prop:title:…` always force the property schema). Before creating from an empty result, prefer scoped `notees object upsert --name <title> --parent <id>` / `--class <id>`.

## Bibliography imports (`notees import bibtex|csl-json|zotero-rdf`)

Import reference files into a keyed workspace (`--workspace <name|id>`). All three run on the keyed local session and share `--dry-run` (plan only — prints per-entry actions and planned fills/schemas, writes nothing) and `--no-create` (match-only: update and adopt existing nodes, never create new ones); default is to apply after planning:

- `notees import bibtex <file.bib>` — BibTeX entries; creators land on text `Authors`/`Editors` properties ("Family, Given"), never auto-created person nodes. Upserts by citekey and adopts `@citekey`-titled nodes.
- `notees import csl-json <file.json>` — CSL-JSON array (or `{ items: [...] }`); same citekey upsert and adoption semantics.
- `notees import zotero-rdf <file.rdf>` — Zotero RDF export with citationKey tiered matching (`citekey → DOI → ISBN → @citekey title → create`), Notees-wins fills (only empty properties on matched sources are filled, gated by the item class's bound field roster), and per-item extra Zotero field fills. `dc:subject` tags and attachments are counted and reported, never mapped; unkeyed items are skipped and listed.

Example: `notees import zotero-rdf export.rdf --dry-run` first, then `notees import zotero-rdf export.rdf` to apply. Contract details: [features/sources.md](features/sources.md).

## Reading tracker + KOReader

With the Sources settings "Reading tracker" on, sources carry `Estado` (Pendiente / Leyendo / Consumido / Abandonado) and first/last-read dates:

```bash
notees source mark-read <id>                 # Consumido + both read dates (primera fill-once, última overwrite)
notees source abandon <id> --reason "…"      # Abandonado + the date; the reason lands as a note block
notees source resume <id>                    # Leyendo; clears the abandon date, the read dates survive
notees source fetch-metadata <id>            # resolve the DOI/PMID and fill the empty fields (Notees-wins)
```

KOReader feeds it through a docsettings folder synced via the keyed CLI (the server-side `/api/kosync` endpoint is retired):

```bash
notees import koreader /path/to/koreader-docsettings   # reading state + highlights (idempotent)
```

## Use cases

**Seeding a class from a dataset** — build a JSON array of create bodies and import it in one process with `object create --batch` (the 1,025-species Pokédex imports in about a minute). Each entry is exactly one object-create body — `name`/`contentAst`, `parentId`, `isEmbedded`, `classIds`:

```console
$ notees object create --isClass --name Pokemon
01a101c6-89e7-7bee-89c8-d1b87ea7af15
$ node build-dex.mjs        # writes dex.json: [{"name":"Bulbasaur"},{"name":"Ivysaur"}, …]
$ notees object create --batch --json < dex.json
{ "created": 1025, "ids": [ "01a1…", … ], "failures": [] }
```

Batch semantics: entries are grouped by parent and groups run concurrently (`--jobs <n>`, default 8) — entries under one parent always apply sequentially, because child position follows apply order and bulk blocks under a single parent keep their array order. Failures are collected and reported with exit 1 (add `--stop-on-error` to abort the rest); `--batch` and `--stdin` are mutually exclusive.

**Atomic tree import (`notees import tree`)** — for nested captures (an outline, a meeting's themes + tasks, a date chain), `notees import tree --file tree.json [--parent <id>]` validates the whole document first and creates every node **and its `properties` in ONE SQLite op transaction** (plus one push) — if any node or property is invalid, nothing is written. Each node accepts `name` **or** `contentAst` (never both), optional `id` (UUID), `isEmbedded`, `classIds`, `properties` (schema id or name → value; select labels resolve to option ids), and `children`. Progress streams as JSONL on stderr (one `{"event":"created","index":…,"id":…,"path":…}` line per node); stdout carries the summary `{ "created", "existing", "rootIds", "ids", "nodes" }`. `--dry-run` validates without writing; `--skip-existing` reuses explicit ids that already exist so deterministic imports are safe to re-run:

```console
$ notees import tree --file capture.json --parent 01a0dd78-… --json
{ "dryRun": false, "parentId": "01a0dd78-…", "created": 3, "existing": 0, "rootIds": [ "01a2…" ], "ids": [ "01a2…", … ], "nodes": [ … ] }
```

**A re-runnable import script** — `object upsert` finds-or-creates by exact title (case-insensitive) inside `--class`/`--parent` scopes, so a script can run daily without duplicating nodes:

```console
$ notees object upsert --name "Bulbasaur" --class 01a101c6-…
01a1…            # first run: created
$ notees object upsert --name "bulbasaur" --class 01a101c6-…
01a1…            # second run: the same id, no write (zero matches → create, one → reuse)
```

More than one node matches the title in scope and upsert refuses (exit 2, names the ambiguity) — narrow it with `--class` or `--parent` rather than guessing.

**Structuring each imported node** — combine the two: upsert the node, then batch its info blocks as children. Blocks are children with the embedding flag set (the default), so they render inline in the body's zone; `--no-isEmbedded` children land in the main-children (Pages) zone instead:

```console
$ POKEMON=$(notees object upsert --name "Venusaur" --class 01a101c6-…)
$ notees object create --batch <<EOF
[ {"name":"#0003","parentId":"$POKEMON"},
  {"name":"Type: Grass / Poison","parentId":"$POKEMON"},
  {"name":"Height: 2.0 m","parentId":"$POKEMON"} ]
EOF
```

(Real imports generate this array in a script — one entry per fact, thousands of blocks per run is fine; `object children` above is how you check the result.)

**Disbanding an experiment** — a seeded class you no longer want takes one command to drain and one to delete outright; both follow the preview/`--yes` rail (see the class section above):

```console
$ notees class empty pokemon          # membership gone, nodes kept
$ notees class delete-members pokemon --yes     # nodes to the trash (recoverable)
```
