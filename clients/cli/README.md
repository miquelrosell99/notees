# Notees CLI

The `notees` command-line client for [Notees](https://github.com/miquelrosell99/notees) — the object/property/search surface over the server's public API. It lives in the Notees monorepo at `clients/cli`, alongside the other first-class clients (`clients/flutter`, `clients/word`, `clients/connector`); releases ship under `cli-v*` tags.

The CLI is **local-first like the other clients**: it syncs a workspace through the relay wire protocol (the `@notees/sync` engine) into a local derived SQLite store (the `@notees/store` package, better-sqlite3 backend, one file per workspace under the state home's `stores/` — `$XDG_DATA_HOME/notees/`, default `~/.local/share/notees/`), and serves every content read — objects, children, backlinks, search/FTS, the query language — from that store. Writes author op envelopes (protocol v3), apply locally through the store appliers, and push through the engine's outbox; a write that can't push stays durable in the local op log and syncs on the next successful `notees sync`. The server retired its content REST API (plan 07), so no content command makes a server round-trip beyond the sync cycle itself. `notees help` prints the full command overview; `notees help <command> [subcommand]` prints the full help for one command — see Command reference below.

Encrypted (keyed) workspaces: the CLI unwraps the workspace key like any other client — with a user credential (from `notees auth login`) plus `NOTEES_EMAIL` and `NOTEES_PASSWORD` set, the master key re-derives via `/auth/unlock` and the stored wrapped key unwraps. The first successful unlock CACHES the master key in the CLI state file (mode 0600 — the web client's persisted-custody parity, with one honest difference: where the web prefers a non-extractable `CryptoKey` handle and falls back to raw bytes only on Firefox, the CLI has no non-extractable primitive and caches the raw 32 key bytes themselves — anyone who can read the state file gets the key until `notees auth lock`, the same exposure class as the session credential the file already carries), so later commands need no password until `notees auth lock` (or `notees auth logout`) clears it; `notees auth unlock` runs the unlock explicitly and doubles as a sync warm-up. A MACHINE key (minted with custody in the app's API-keys settings) needs none of this: the token itself unwraps the master key (`GET /api-keys/self/custody`), so every keyed command rides the key alone — no password, no cache. An operator credential can never read a workspace key (user custody by design), and a keyed workspace is refused loudly when no key is derivable.

## Layout

```
notees/                  # the Notees monorepo (this repo)
├── clients/cli/         # this CLI (a pnpm workspace project)
│   ├── src/             # the CLI (commander; `notees` bin)
│   ├── test/            # vitest suite (boots a real server from @notees/server)
│   ├── scripts/install.sh   # release-bundle installer (curl | bash; `notees update` maintains it)
│   └── word-snapshot/   # committed Word add-in build (see `notees word serve`)
├── packages/            # the @notees/* core packages (protocol/domain/store/sync/query/export)
└── apps/server          # the sync relay — @notees/server, used by the test suite
```

The CLI imports the TypeScript protocol packages (`@notees/protocol`, `@notees/domain`, `@notees/store`, `@notees/sync`, `@notees/query`, `@notees/export`) and uses `@notees/server` in tests to boot a real server. They are consumed as pnpm workspace projects straight from the monorepo — no submodule, no npm publishing involved (the SDK-publish track is archived).

## Getting started

From the monorepo root:

```bash
git clone git@github.com:miquelrosell99/notees.git
cd notees
corepack enable && corepack prepare pnpm@9.0.0 --activate
pnpm install
pnpm --filter "@notees/cli" build        # tsup bundle → clients/cli/dist/cli.js (the `notees` bin)
pnpm --filter "@notees/cli" test         # vitest (309 tests)
pnpm --filter "@notees/cli" dev -- --help    # run from source via tsx
```

(Running `pnpm install`/`build`/`test` from inside `clients/cli` works too — pnpm resolves the root workspace.) The CLI suite is the lockstep consumer of the core packages: `.github/workflows/ci-cli.yml` runs it on every `clients/cli/**` or `packages/**` change.

## Configuration

Resolution order for both the server URL and the workspace is: flag (`--server` / `--workspace`) > environment (`NOTEES_SERVER` / `NOTEES_WORKSPACE`) > the stored per-profile default. The defaults live in the config file (`$XDG_CONFIG_HOME/notees/config.json`, default `~/.config/notees/config.json`) — preferences in the config home, per the state/config split below. Persist the defaults once and bare `notees <cmd>` works without any env plumbing:

```bash
notees config set server https://<host>     # stored default server (per --profile)
notees config set workspace <name|id>       # stored default workspace
notees config set default-workspace <name|id>  # the shared account flag (the web manager's Default pill + launch auto-open) — also stores the profile default; needs a user credential to write the account blob (the operator key's arm is reported skipped)
notees config get server                    # print one stored default
notees config list                          # print both
```

The defaults live in the CLI state file (`~/.notees/state.json`, mode 0600) under a top-level per-profile record — separate from the `servers` map, which is keyed `profile:server`. `notees config` itself needs no server, credential, or env: it only touches the local state file.
## Authentication

Every command takes a credential via `--key` / `NOTEES_API_KEY`, or falls back to the one stored per profile+server in the state file (`$XDG_DATA_HOME/notees/state.json`, default `~/.local/share/notees/state.json`, mode 0600):

- `notees auth login` — email + password; mints a dedicated CLI API key (revocable from the app) and stores it. On a TTY, missing credentials prompt interactively (the password hidden); scripts pass `--email` + `--password-stdin` (a piped stdin reads to EOF, a TTY gets the hidden one-line prompt). `--unlock` finishes the encrypted-workspace setup in the same gesture (the just-minted user credential unwraps the workspace key and caches it — what `auth unlock` does on its own).
- `notees auth store --key <credential>` (or `--key-stdin`) — probe-verify an existing API key against the server, then store it as the standing credential. On a TTY, `--key-stdin` prompts for one hidden line instead of reading silently until Ctrl-D, and a bare `notees auth store` prompts for the key directly. Stored keys are not CLI-minted, so `auth logout` clears them locally only — server-side revocation applies to login-minted keys.
- `notees auth status` / `notees auth logout` — probe / clear the stored credential (logout also clears the cached master key).
- `notees auth unlock` / `notees auth lock` — encrypted workspaces: derive the master key from `NOTEES_EMAIL` + `NOTEES_PASSWORD` once and cache it in the state file (later keyed commands need no password) / drop the cache so the password is required again.
- `notees auth key show` — print the account encryption key's public fingerprint, creating the master-wrapped identity when missing. Login stores the account session needed by the identity routes alongside the machine credential.

Shared workspaces use X25519 account key-distribution keypairs (`notees auth key show`) and per-epoch workspace keys sealed with AES-256-GCM (`ephPub‖iv‖tag‖ct`). The CLI opens every historical epoch it has received and writes new envelopes, snapshots, and assets under the current epoch. Onboarding and owner operations are headless and support `--json`:

```bash
notees workspace members <workspace>
notees workspace invite <workspace> <email> --role editor   # editor (full peer, default) · member (subtree-restricted) · owner
notees workspace revoke <workspace> <email-or-user-id>      # removes the member AND rotates the keyring
notees workspace rotate <workspace>
```

Inviting seals every historical epoch key to the invitee's X25519 public key in one step (the invitee must have signed in once so their account keypair exists). Revoking removes the member, rotates to a fresh epoch wrapped only for the remaining members, and closes their live sockets. Rotation advances the epoch and seals the new key for every current member.

Isolated live shares use a separate target workspace and key. Creation gathers the authored root-first subtree, support definitions, properties, and referenced assets; assets are decrypted under the source key and re-encrypted under the target key with fresh ids. Recipients receive wraps only for the target workspace, never the source. `--mode read` mirrors source→target only; the default `read-write` converges ordinary edits in both directions.

```bash
notees workspace share create <source> <root> --name "Shared subtree" --mode read-write
notees workspace share run <shared-space-id>          # long-running leaseholder; Ctrl-C releases
notees workspace share run <shared-space-id> --once   # recover, flush, release, and exit
```

The runner persists cursors, mappings, converted queues, and rejected inputs atomically under the state home. It acquires and renews the server leader lease while active and releases it on clean shutdown. `--json` results include rejected envelopes and runner state; errors also go to stderr. Invite recipients to the target workspace after creation (`notees workspace invite <target> <email>`).

`notees doctor` exercises the same resolution chain: it resolves server, workspace, and credential flag > env > stored (a stored credential counts, and the `authentication:` probe sends it), reports every check as ok/FAIL — failing checks report FAILs, not a bare usage error — and exits non-zero when any check fails. Three more checks ride along: the **projection ready** advisory (while the server's search index rebuilds — `results may be incomplete`, with the pending count and the rebuild remedy; the same probe makes `notees search` print a stderr warning instead of silently answering incomplete results), the **native store module** probe (a better-sqlite3 built for a different Node ABI fails here, with the rebuild remedy, instead of crashing the first content command with a raw loader stack) and the **keyed-workspace** custody advisory on encrypted workspaces (operator key only? it names `auth login` + `auth unlock` as the way in; key already cached? it says so).

## Command reference

`notees help` prints the full overview — every top-level command with a one-line purpose and key flags. `notees help <command> [subcommand]` prints one command's complete help (the same text as `--help`, which stays the canonical source; this table is only the index). Every command also takes the global flags `--json`, `--verbose`, `--server <url>`, `--key <credential>`, `--workspace <name|id>`, `--profile <name>`, `--offline` (queue writes locally without pushing), `--live` (verify the projection against the live relay head before reading), and `--allow-degraded` (read without the freshness barrier).

**Machine output (`--json` and pipes):** `--json` prints pure JSON on stdout; JSON-dump commands (`object get`, `object get --ids`, `object update`, `object property set`/`delete`, `property get`, `class property set`) also emit pure JSON automatically when stdout is piped (non-TTY). `object get`'s `Classes:`/`Tags:` header goes to stderr on a TTY and never pollutes stdout. Envelopes are stable and additive-only: `{"object": …}` / `{"propertySchema": …}` for single resources, `{"children": […], "total": N}` / `{"objects": […], "missing": […]}` for collections, and `{"error": {"type": "usage|auth|conflict|network|domain|local|internal", "code"?, "message", "exitCode", "details"?}}` on stdout when a `--json` or piped invocation fails (exit codes stay 0 ok, 1 domain/local/internal, 2 usage, 3 auth, 4 conflict, 5 network). `--verbose` prints sync phase progress and benign sync diagnostics on stderr.

**Read-miss truth (`object get` / `object children`):** the CLI is local-first — reads serve from the per-workspace derived store after a bootstrap sync, and there is no server content route to fall back to (the relay is zero-knowledge). A miss therefore runs ONE confirmation sync and re-reads before concluding absence. The 404 that finally lands carries the evidence in `error.details`: `status: 404`, `localNodes`, `cursorSeq` — and `stale: true` + `syncError` when the store could not prove absence (the confirmation sync failed, or `notees serve`'s best-effort offline path is serving the last synced store). A stale 404 says "may be stale", never a bare "does not exist".

**Freshness and write-ack barriers.** The relay log is the only authority; the store is a derived projection the CLI proves caught up before trusting it. One-shot write commands exit 0 only after the relay acknowledges the write — an unacknowledged push exits non-zero (5/4/3/1 by failure class) with `details.acknowledged: false` and the durable outbox ids; `--offline` opts into local queue mode. Content reads run a freshness barrier (synchronize to the observed relay head before querying) and report the additive `verifiedAtSeq` on `--json`; `--live` verifies at session open, `--allow-degraded`/`--offline` answer without the barrier, and an unverifiable head fails the read with structured `error.details` (`projectionHealth`, `cursorSeq`, `latestSeq`) instead of silently truncated results.

**Building many nodes or scripting from an agent (Windows-safe):**
- **Multi-node builds → `notees import tree --file tree.json [--dry-run] [--skip-existing]`.** One nested JSON document (`name`/`contentAst`, `id`, `isEmbedded`, `classIds`, `properties`, `children`) creates the whole subgraph and its properties in ONE atomic local transaction + ONE relay push, instead of dozens of sequential CLI invocations. `import tree` builds nodes and properties; attach CAS assets afterwards with `notees asset attach <assetId> --object <nodeId>`, or bulk-update fields with `object update`.
- **Verifiable `object property set` and `--batch`.** Online default exit 0 requires BOTH local slot read-back equal to the requested normalized value AND relay acknowledgement of the envelope id. `--json` keeps `objectId, schemaId, schemaName, idx, object` and adds `slotValue`, `applied`, `acknowledged`, `verified` (`verified: "local"` in `--offline` mode). Positional `--idx` **overwrites** slot `n` by LWW (it is never an append; strict digits-only integer `0..2^53-1` — `2abc`, `0x10`, `-1`, `1.5` exit 2 before any write; prefer `elementId` addressing for concurrent multi-value edits). LWW drop by a newer row/tombstone into a different value exits 4 (`reason: "lww_ignored"`, `expectedValue`/`actualValue`/`currentSlotHlc`/`envelopeHlc` in `error.details`); setting the already-stored value is idempotent success. Push failure exits non-zero (5 network/5xx/timeout, 4 outbox 4xx quarantine/conflict, 3 auth, 1 other deterministic 4xx) with `details.acknowledged: false` and `details.outbox` (`pending`/`failed`/`quarantined`) — the write stays durable in the separate outbox; `--offline` explicitly selects local queue mode (no push; exit 0 with `acknowledged: false, verified: "local"` when the local slot matches).
- **Verifiable `object property set --batch --stdin` modes.** Entries `{objectId, schema, value, idx?}` (also `elementId`, `metadata`, per-entry `force` or global `--force`) validate up front in pure reads, then valid items enqueue in input causal order and push **once** through the engine's serialized push latch — `--jobs` affects validation/lookup only, never concurrent `push()`. Machine envelope keeps `set`/`objectIds` (locally slot-matched writes) and `failures: [{index, error}]`, and adds `results` (`{index, ok, objectId, schemaId, idx, elementId, envelopeId, value, slotValue, applied, acknowledged, verified, error?, remoteVerified?}`), `verifiedCount` (count of fully `ok` items), `failedCount`, `atomic`, `aborted`, `offline`, `appliedLocally`, `acknowledged`. Exit 0 only when every entry is `ok` (`ok && acknowledged && verified` online; local-verified under `--offline`); any per-item/ack/verify failure exits 1. Exact pre-validation rule: JSON-shape / string-field / strict-`idx` errors always exit 2 with **zero writes in BOTH modes**; semantic pre-validation errors (unknown/ambiguous schema name, missing schema/node, select mismatch, pure value-shape/scope failure) also exit **2 with zero writes** under `--atomic`, while in default mode they are collected into `failures`/`results` and valid items still write (exit 1). `--atomic` applies all valid items in one store transaction (`enqueueMany`) — apply failure rolls back every local and outbox row — and pushes once; if relay push fails, all items stay durable in the outbox and it exits non-zero with `appliedLocally: true, acknowledged: false` (never claiming server state changed). `--stop-on-error` (default mode only, mutually exclusive with `--atomic`) stops at the first failure, marks later items `skipped (--stop-on-error)`, and sets `aborted: true`. `--verify-remote` (not with `--offline`) runs one pull after acks and adds `remoteVerified: true` per item, failing items whose converged slot differed.
- **Exact values without shell quoting → `--value-file <path>` / `--value-stdin` / `--raw-value` on `object property set`, and `--content-file <path>` / `--content-stdin` on `object create` / `object update`.** Files are read as UTF-8 (only a leading BOM is stripped; CRLF, backslashes, quotes, and trailing newlines are preserved byte-for-byte). By default file/stdin values follow the positional rule (parsed as JSON when valid JSON, otherwise kept as a string); `--raw-value` forces the exact string even when it looks like JSON (e.g. `"C:\Users\…"`). Positional `<value>` and `--value-file`/`--value-stdin` are mutually exclusive (exit 2), `--content`/`--content-file`/`--content-stdin` are mutually exclusive with each other and with `--name`, and there is **no implicit `@file` expansion** on string arguments (literal `@handle` / email values are never reinterpreted as filenames).
- **Link rows vs entities:** when a node's entire content is one mention token (e.g. a journal context block pointing at an Organization), object/children/list/search/query rows carry `titleKind: "link"` and `linkTarget: "<target-uuid>"` while `name` still flattens to the target's current title; ordinary content rows carry `titleKind: "content"` and `linkTarget: null`. Human `object children` / `object list` tables mark these `block (link)`. Never parent new content under a `titleKind: "link"` row when you mean the entity.
- **Readable content & grouped properties:** `object get`, `object children`, and `object list` accept `--format plain|markdown` — on an interactive TTY they print rendered text (`[[Title]]` mentions, `[[YYYY]]` / `[[YYYY/MM]]` / `[[YYYY/MM/DD]]` date-chain pills, `[label](href)` links, hard breaks as newlines); with `--json` (or piped `jsonWhenPiped`) they add `rendered` alongside the untouched `contentAst` and `name`. `object get --group-by-schema` groups multi-slot properties by schema (`propertiesBySchema` keyed by schema id in `--json`, schema-name → idx-sorted slots in the TTY summary).
- **Absence & idempotent creation:** before creating from an empty lookup, prefer `object upsert --name <title> --parent <id>` and/or `--class <id>` (scoped find-or-create; refuses ambiguity), and use `search "title:<text>"` for title matching. In the query DSL, bare `name:` and `title:` both filter the flattened node title — **unless** the workspace defines a property schema literally named `name` or `title`, in which case bare `name:` / `title:` address that schema; `prop:name:…` / `prop:title:…` always force the property schema.

**Date-chain ensure (`notees date` / `date ensure` / `today`):** the year → month → day nodes ride deterministic content-addressed ids (`@notees/domain` `chainNodeIds`), so ensure is idempotent and ensure-then-link converges across clients. An existing chain node is HEALED, not skipped — full parity with the web client's `ensureDateChain`: trashed → restored, mis-parented → moved to its deterministic chain parent, mislabeled (the pre-guard ISO-dashed content) → rewritten to the compact label, one op per stray, only while it actually differs. If a level cannot be created or healed, the command fails loud — it never prints `{yearId, monthId, dayId}` for a chain that doesn't exist.

| Command | Purpose | Common flags |
|---|---|---|
| `object` | create / read / update / move / merge / list objects | `create --id <uuid>`, `create --if-absent --ignore-case` (scoped find-or-create), `create --batch`, `create/update --content-file/--content-stdin`, `get --ids`, `get/children/list --format plain\|markdown`, `get --group-by-schema`, `update --batch --stdin`, `upsert`, `merge --dry-run` |
| `object property` | typed property values (online: slot-verified + relay-acknowledged by default) | `set` (`--idx` strict LWW slot overwrite, `--offline`, `--dry-run`, `--value-file`/`--value-stdin`/`--raw-value`, `--force`), `set --batch --stdin` (`--atomic`, `--stop-on-error`, `--verify-remote`, `--jobs`), `delete` |
| `property` | property schemas | `list` / `get` carry the additive `valueShape` discovery hint (`{ type, example, notes }` — the validator's accepted shape), `create`, `rename`, `delete`, `bind`/`unbind`, `audit` |
| `cover` | the one-gesture node cover (image) | `set --asset`, `clear` |
| `property` | property schemas and class bindings | `create --type`, `bind`, `audit [--apply --to]`, `delete --yes` |
| `search` | plain-text (FTS) or query-language search | `title:`/`name:` title predicates (user schemas of the same name win bare `name:`/`title:`; `prop:` forces schema) — full grammar in `search --help` |
| `today` | open today's daily note | `--append` |
| `date` | ensure the deterministic date chain (bare `date [YYYYMMDD]` = ensure, today when omitted) | `ensure <YYYY-MM-DD>` |
| `journal` | list daily notes, newest first | `--limit` |
| `class` | class membership, extends, bulk remap, the parentless render contract | `list --tree`, `remap --dry-run`, `render-as` |
| `tag` | tag membership (a tag is any page) | `assign` (`add`), `unassign` (`remove`) |
| `workflow` | workflow vocabulary — opt-in materialized class families (install state derives from one anchor-page probe, never a ledger) | `list`, `enable <id>`, `disable <id>` |
| `feature` | workspace feature toggles (the core class families + the journal surfaces) | `list`, `enable <feature>`, `disable <feature>` |
| `auth` | sign in / store / probe the credential and account encryption key | `login`, `store --key-stdin`, `status`, `key show` |
| `workspace` | members, X25519 key epochs, and isolated live shares | `members`, `invite --role`, `revoke`, `rotate`, `share create`, `share run [--once]` |
| `config` | per-profile default server / workspace | `set`, `get`, `list` |
| `ops` | the operation catalog (or one op's shape) | `[opType]` |
| `backlinks` | list backlinks to an object | — |
| `asset` | bulk upload / attach / detach / list / download files | `add <path…> --object --jobs`, `attach --object`, `detach --object`, `list --object --limit`, `get --output` |
| `mcp` | MCP server for agents (`serve` — stdio JSON-RPC, private per-process store, dry_run on every mutating tool) | `serve` |
| `mcp` | MCP server for agents (`serve` — stdio JSON-RPC, private per-process store, `dry_run` on every mutating tool) | `serve` |
| `sync` | sync the local store with the relay (push the unpushed backlog, pull catch-up) | (bare), `status` |
| `serve` | the localhost citation bridge for the Word add-in (127.0.0.1 only; search + CSL renders over the local store; apa / ieee / chicago-note-bibliography bundled, `--styles-dir` adds user .csl styles) | `--port`, `--origin`, `--token-file`, `--styles-dir` |
| `doctor` | auth + reachability + version probe | (resolves flag > env > stored) |
| `update` | self-update this install (install.sh layout: newest `cli-v*` release, checksum-verified, atomic swap; no-op when already current unless `--force`/`-f`; `--check` reports, `--to` pins) | `[--check] [--to <tag>] [--force]` |
| `shell` | scripting REPL over the object API | `[script]` |
| `export` | Markdown / JSON archive / BibTeX bundles | `markdown --ids`, `json --class` |
| `import` | `tree --file <tree.json> [--parent <id>] [--dry-run] [--skip-existing]` (validate a nested JSON node tree — `name`/`contentAst`, `id`, `isEmbedded`, `classIds`, `properties`, `children` — and create it + its properties in ONE atomic op transaction; JSONL progress on stderr) / bibtex / csl-json (citekey upsert; fills the shared CSL fields plus the binding-gated venue set — container title, volume, issue, pages, ISSN; BibTeX accent macros decode to Unicode) / zotero-rdf (value-filling upsert over the full aligned Zotero vocabulary, gated by the item class's bound field roster; match citekey → doi → isbn → title → create) / koreader (KOReader docsettings folder — reading state onto the tracker's Estado/fechas properties when present + highlights as idempotent quote blocks under the book sources) / logseq-db sources | `--dry-run` |
| `source` | source-library operations | `fetch-metadata <id> [--dry-run]` (resolve the source's DOI/PMID through the metadata resolver and fill the empty fields — Notees-wins) · `create --doi <doi>` (create a source from a DOI — the web add-source flow's CLI twin: server resolver, generated citekey with collision suffix, idempotent upsert) |

Destructive commands confirm before writing: on an interactive TTY they print the blast-radius preview and ask `Proceed? [y/N]`; non-interactive invocations (pipes, `--json`) never prompt — without `--yes` they print the preview and exit 2. Prompts never fire under `--json` or when stdin/stdout isn't a terminal, so scripts see unchanged behavior. Exit codes: 0 ok, 1 domain, 2 usage, 3 auth, 4 conflict, 5 network.

Workflows and features: `workflow list` derives install state from ONE local-store probe of the workflow's anchor page per workflow (absent = available, present + active = installed, present + archived = disabled — no ledger); `workflow enable|disable <id>` executes `@notees/domain`'s pure `planWorkflowToggle` as ONE outbox batch, skipping steps that already converge (re-runs never overwrite user edits). `feature list` reads `GET /api/features` (a surviving coordination route) and defaults untoggled features to enabled; `feature enable|disable <feature>` writes one `workspace.feature.set` envelope, read-modify-merging an existing settings record forward (a plain toggle never wipes the Sources settings).

`notees source create --doi <doi>` — the add-source flow's CLI twin. The DOI (bare or a doi.org URL, normalized lowercase) resolves through the server's metadata resolver (`GET /api/resolve` — one egress contract, the 24 h cache, the Sources settings pref gate); the node is created under `--parent <id>` (default: the workspace root) with the record's class, the citekey generates from the workspace pattern (default `[auth:lower][year][title:lower:3]`) with the `-a`/`-b`/… collision suffix against every live citekey, and the record's fields fill through the same Notees-wins planner as `fetch-metadata`. Idempotent: a DOI already on a source reports `existing` with that node's id and writes nothing — `--update-existing` fills only the properties the node does not already hold, `--create-anyway` duplicates deliberately, and an interactive TTY asks y/N (`--yes` answers y). Batch: `--doi-list <file>` (one DOI per line, `#` comments skipped) or `--batch` (a JSON array of `{ doi, parent? }` on stdin), `--jobs <n>` (default 8), `--stop-on-error` — the `object create --batch` contract (same-parent entries sequential, results in input order, failures collected with exit 1). A provider failure is exit 5 (network), an unresolvable DOI exit 1 (domain). `--dry-run` prints the full plan and writes nothing.

The state/config split: the state file (credentials, cached master keys, per-server cursors) lives in the **XDG data home** (`$XDG_DATA_HOME/notees/`, default `~/.local/share/notees/`) — never under `~/.config`, which dotfiles tools commonly sync to git remotes. The per-profile **defaults** from `notees config set` are preferences, so they live in the **XDG config home** (`$XDG_CONFIG_HOME/notees/config.json`, default `~/.config/notees/config.json`). A legacy `~/.notees/` home migrates itself on first use (state + stores move to the data home; the defaults split into the config home); `NOTEES_STATE_FILE` / `NOTEES_CONFIG_FILE` relocate each half independently (the former also pins the derived stores beside it).

One-shot commands are **ephemeral**: they open a private per-invocation projection in a fresh temp directory (snapshot shortcut + tail catch-up through the freshness barrier) and never open the persistent store file — the file `notees serve`, `notees shell`, and `--offline` reads own (persistent openers hold a cross-process lock on it: a second live persistent opener exits 4, a dead holder's stale lock is stolen). Unsent write intent always lands in the separate durable outbox first, so nothing a one-shot wrote is lost with its projection. The persistent local store: one derived SQLite file per workspace at `$XDG_DATA_HOME/notees/stores/<workspace-id>.db` (beside the state file), plus a separate durable outbox at `$XDG_DATA_HOME/notees/outbox/<workspace-id>.db` (with `NOTEES_STATE_FILE` overrides both follow `<dirname(state file)>/stores` and `<dirname(state file)>/outbox`). The store is a disposable projection — the relay log is the authority — and unsent writes live in the outbox file outside the projection: deleting the store file, `reset`, snapshot restores, and rebuilds never lose unacknowledged outbox rows, and local echoes are re-applied on reopen. Only deleting or editing the **outbox** file discards unsent intent — never hand-edit it while a CLI process is running. The projection's legacy `local_op_log` table is no longer written on normal writes (pre-existing rows migrate once into the outbox on open and are cleaned up). Snapshot restores stage a sibling temp file, fsync, and atomically rename it over the closed store file; decrypted snapshots must be canonical `storeSchemaVersion: 1` at `PRAGMA user_version === SCHEMA_VERSION`, and a refused checkpoint fails loud before wiping or touching local cursor/store. `sync status` opens the session (running its bootstrap sync cycle) and compares the live engine cursor against the relay's `latestSeq` (`behind = max(0, latestSeq - localCursorSeq)` — never the workspace envelope row count), reporting `latestSeq`, `remoteQuarantined` (remote terminal dispositions in `quarantined_envelope`), `remoteDeferred` (parked unresolved remote dependencies in `pending_dependency`), and `projectionHealth` (`fresh | behind | quarantined | restoring | unavailable`) additively in `--json` — remote materialization counts never mix with outbox counts; a bare `notees sync` runs an independent push+pull cycle (push failure never skips pull) and prints the post-cycle watermarks with `unpushed` (unacknowledged outbox count), `remoteQuarantined`/`remoteDeferred`/`projectionHealth`, and additive `pushWarning` (also warned on stderr when push did not ack everything). `object get`/`children` 404 `error.details` add `projectionHealth`, `remoteDeferred`, `remoteQuarantined`. If the post-bootstrap cursor still lags the observed relay head, the CLI prints a `warn: local projection cursor … lags relay latestSeq …` line on stderr only — stdout stays pure JSON in `--json`/piped mode, and shared `@notees/store`/`@notees/sync` diagnostics never write to stdout.

Display names: a node's `name` is **derived flattened content**, never an independent stored field (title-is-content). It resolves lone mentions to the target's *current* title (live, never stored), which means a journal context block containing only a mention of an Organization flattens to the exact same `name` as the Organization itself — check `titleKind` / `linkTarget` (or the `(link)` table marker) to tell them apart. An unresolvable target reads as `(untitled)`, like the web mention chip. `asset detach <assetId> --object <nodeId>` removes only the `node_asset` link (unlike `asset attach` it needs no `/api/assets/:id/info` lookup, so it still cleans up links after CAS garbage collection; the CAS blob and asset metadata survive until GC).

## `notees serve` — the localhost citation bridge

`notees serve` runs a small HTTP server on `127.0.0.1` so the Notees Word add-in can search your synced store and render citations/bibliographies while you work — the Zotero connector architecture (Word add-in ↔ localhost bridge). The add-in never talks to the network; sync is the bridge's problem, and Word citations keep working with no connectivity.

    notees serve [--port 8474] [--origin <add-in origin> …]
                 [--token-file <path>] [--sync-interval 60] [--styles-dir <dir>]

- **Loopback only.** The bind is `127.0.0.1`; there is no `--host` flag. The post-listen address check refuses to serve if the platform ever resolved anything else.
- **Pairing.** The first connect needs a bearer token: a fresh one is printed at startup (or pin it with `NOTEES_SERVE_TOKEN`, or write it for the add-in with `--token-file`, mode 0600). The compare is constant-time (`crypto.timingSafeEqual`).
- **Origin allowlist, fail-closed.** Browser requests must carry an `Origin` header matching a repeatable `--origin` value. Once one `--origin` exists, a missing or unlisted Origin is a 403 — never a pass.
- **CORS.** The add-in pane is served from the Notees origin (`https://<host>/word/`) but fetches the loopback bridge, so every pane request is a cross-origin fetch: the browser sends an `OPTIONS` preflight before `POST /document` and blocks the response without `Access-Control-Allow-Origin`. The bridge answers the preflight (`204` + `Access-Control-Allow-Origin` / `-Methods` / `-Headers`) and echoes the matched origin on `POST` responses — the exact presented origin, never `*`. **Pairing therefore requires `--origin <add-in origin>`** — the origin `notees word serve` hosts the pane at (`http://localhost:8471` by default); without it the browser blocks the pane before any request reaches the bridge, and an unlisted origin gets a 403 with no ACAO headers at all.
- **No arbitrary filesystem endpoints.** The bridge exposes exactly one endpoint — search and CSL renders over the local store. Nothing reads or writes your files in response to a request except the traversal-guarded `--styles-dir` (list-styles reads its file names per request; a render reads one `.csl` inside it, with the id checked against a strict file-name pattern first) and the workspace's own derived store; the `--token-file` write happens once, after the bridge is listening.
- **Protocol.** `POST /document` with `{cmd: "search" | "render-citation" | "render-bibliography" | "list-styles", …}` — see the Word add-in docs. Every failure answers the `{ok: false, error: {code, message}}` envelope (unknown_cmd / not_found / render_failed / bad_request).
- **One bridge per store.** A second `notees serve` on the same workspace store exits 4 (conflict) — the derived store is single-writer. The lock records the holder pid; a stale lock from a dead process is stolen on the next start.
- **Offline-first.** One `LocalWorkspace` stays open for the server's lifetime with a background sync every `--sync-interval` seconds (≥ 5, default 60). A failed initial sync still serves the last synced store; a store that has never synced fails loudly instead of serving an empty projection. Request handling performs no network I/O.
- **Styles.** APA, IEEE, and Chicago (notes & bibliography) are bundled; drop additional `.csl` files in a `--styles-dir`.

## `notees word serve` — the Word add-in's local gateway

The Notees-for-Word task pane is no longer served by the Notees sync server; `notees word serve` is its local gateway on the machine running Word — statics, sideload manifest, and the pane's only path to the sync server:

    notees word serve [--port 8471] [--restart]

- **Statics: dist → embedded fallback.** It serves the `notees-word` localhost flavor read-only at the root of `http://localhost:<port>`, bound to `127.0.0.1` only (post-listen address check, like the bridge). `GET /` is the pane, `GET /manifest.xml` is the sideload manifest re-rendered for the actual port. The statics come from, in order: `NOTEES_WORD_DIST` (explicit override), a `clients/word/dist` found walking up from the CLI (a built in-tree add-in checkout), the committed `clients/cli/word-snapshot/dist`, or — the release bundle's case — the copy **embedded in `cli.mjs` itself** at build time (`scripts/gen-word-embedded.mjs` generates `src/word/embedded.generated.ts` from whichever source won, including the raw manifest template; the build/typecheck/test/dev scripts regenerate it, and it is gitignored so a bundle can never embed a stale snapshot). The embedded fallback needs no on-disk files at all.
- **Same-origin API gateway.** Every `/api/*` request (any method) relays to the configured sync server — the same `--server` / `NOTEES_SERVER` / `notees config set server` resolution every command uses (`NOTEES_WORD_UPSTREAM` overrides the base URL). The credential comes only from the CLI config (`--key` / `NOTEES_API_KEY` / stored credential) and is injected server-side as `x-api-key`; the configured workspace becomes a default `x-workspace-id` when the pane does not send one. Client-supplied auth headers (`x-api-key`, `authorization`, `cookie`) are dropped, never forwarded — the pane holds nothing and cannot retarget the proxy: one fixed origin, `/api/*` paths only. The relay WebSocket (`/api/relay/v2/ws/:workspaceId`) is tunneled at the upgrade layer with the same injection. No CORS headers anywhere: the pane is same-origin.
- **Streaming, not buffering.** Request and response bodies relay chunk-for-chunk (relay snapshots, any future SSE-style feed); long-lived responses get no client-side cutoff.
- **Sideload manifest.** The manifest is written to the per-user cache dir — `~/.cache/notees/word/manifest.xml` on Linux/macOS (`$XDG_CACHE_HOME` respected), `%LOCALAPPDATA%\notees\word\manifest.xml` on Windows. Point Word's shared-folder catalog at that folder (Windows trusted-catalog registry value; Word for Mac copies it into the wef folder).
- **One serve per cache dir.** A second `notees word serve` exits 4 (conflict) with a `--restart` hint; `--restart` SIGTERMs the live holder and waits it out. The lock records the holder pid; a stale lock from a dead process is stolen.
- **Port.** `--port` > `NOTEES_WORD_PORT` > 8471.
- **Server + credential required.** Unlike the statics-only early shape, the gateway resolves the sync server and credential at startup (the standard global options) — without them there is nothing to proxy to. For citation pairing, run `notees serve --origin http://localhost:<port>` so the pane's cross-origin bridge fetches are allowed.
- **Release bundles.** The single-file `cli.mjs` is fully self-contained: the word statics ride inside it (embedded fallback above), so `word serve` works from an installed bundle with nothing beside the binary. To refresh what future bundles embed, build the add-in (`cd clients/word && pnpm build:localhost`) or refresh the committed `word-snapshot/` from that build, then rebuild.

## Installing

Every `cli-v*` tag carries a prebuilt bundle (`cli.mjs`, ESM with a `node` shebang, sha256 sidecar) on its GitHub Release, built by `.github/workflows/release-cli.yml`. The install script resolves the newest `cli-v*` release, fetches it, verifies the checksum, and links `notees` into `~/.local/bin` (override with `NOTEES_INSTALL_DIR`):

```bash
curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash
curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash -s -- 4.6.0   # pin a version
```

Requirements: bash, curl, node ≥ 22. The bundle is standalone — no pnpm toolchain, no monorepo checkout. Building from source (above) is the other supported path; there is no npm or docker distribution.

**On Windows:** the installer also writes a `notees.cmd` shim next to the installed files, so cmd/PowerShell can run `notees` directly (Git Bash/MSYS executes the extensionless `notees` via its shebang either way), and adds the install directory to the **user PATH** via PowerShell (idempotent, case-insensitive; open a new terminal for it to take effect). Pass `--no-add-to-path` to skip the PATH update, or `--add-to-path` to request the PATH check explicitly on any platform.

**Updating:** `notees update` self-updates an installed copy in place — it resolves the newest `cli-v*` release (or an exact one with `--to cli-vX.Y.Z`), and when the running version already matches it does nothing unless `--force` / `-f` asks for a reinstall (to repair a tampered or damaged bundle). Otherwise it downloads the bundle + its published sha256, verifies the checksum, smoke-runs the staged bundle, and swaps it atomically in place (no backup copy), printing each step to stderr in human mode (`--json` stays silent). `notees update --check` reports current → latest and writes nothing. The command operates on the install.sh layout only: a pacman-managed path (or a non-writable directory) is refused with an honest message. (install.sh + `notees update` is the single distribution; every release's `cli.mjs.sha256` is the integrity anchor both verify.)

## The core packages

The CLI consumes the monorepo's `@notees/*` workspace projects directly — the submodule pin and its vendor-bump automation are retired (ADR-002). Wire/applier/model changes land in `packages/*` and the CLI's `ci-cli` gate runs on every `packages/**` change, so lockstep breakage surfaces the moment it exists; there is no pin to bump and no separate sync step.

### Refreshing the committed Word add-in snapshot (`word-snapshot/`)

`clients/cli/word-snapshot/` is a built snapshot of the `clients/word` add-in's `pnpm build:localhost` output (statics + the raw manifest template + `PROVENANCE.json` recording the source commit). It exists so fresh checkouts, CI, and the embed gate always have statics without building the add-in. Refresh it from a built in-tree add-in when the add-in ships — never edit it by hand:

```bash
cd clients/word && pnpm build:localhost
rm -rf ../cli/word-snapshot/dist && cp -r dist ../cli/word-snapshot/dist
cp manifest.xml ../cli/word-snapshot/manifest.xml   # the raw ${HOST}/${BASE_PATH} template
# update PROVENANCE.json (source commit + build command)
```

Unlike the retired core-pin there is no lockstep law — the snapshot moves when the add-in ships.

## Versioning

`CLI_VERSION` (in `src/cli.ts`) rides the server's release train — the `doctor` command warns when the server is ahead of the CLI. There is no separate npm/docker distribution; install from a release bundle or from source (see "Installing").
