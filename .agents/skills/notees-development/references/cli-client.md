# CLI client (`clients/cli`)

The Notees-specific development contract for `@notees/cli` (`clients/cli`),
a root pnpm workspace project consuming `packages/*` directly (`workspace:*`
— there is no `vendor/` submodule). Canonical docs: `clients/cli/README.md`
and the monorepo root's `docs/developers/development.md`.

## Non-negotiable laws

1. **The monorepo workspace is the lockstep boundary — there is no `vendor/`.**
   The core packages live in `packages/*`; a wire/applier/model change lands
   there and the CLI consumes it as a workspace project. A wire/applier/model
   change is not done until the fixture gate converges (TS reference +
   Flutter over byte-identical, sha256-pinned fixtures in
   `packages/protocol/fixtures/`) — and the root `fixture-drift` workflow
   fails any commit that changes the canonical corpus without updating the
   Flutter (`clients/flutter/test/fixtures/wire/`) copy in the same commit.
   Never edit fixture bytes anywhere.
2. **Dev-condition exports.** vitest resolves `src`, `tsc` and spawned bundles
   resolve `dist`. After changing a `packages/*` public API or store schema,
   run `pnpm -r --workspace-concurrency=1 build` before `pnpm typecheck` /
   `pnpm test` — `dist/cli.js` inlines `@notees/store` via tsup and is spawned
   by `test/mcp.test.ts` and `notees mcp serve`, so stale CLI `dist` (even with
   fresh `packages/store/dist`) causes `store schema vX cannot open database
   at user_version Y` against vY stores from `src` tests. An updated worktree
   must refresh dists too (`install && typecheck && test` never builds
   `dist/`). The installed `~/.local/bin/notees` release bundle is separate
   from repo `dist`: update it with `notees update`.
3. **The gate is blocking.** Before declaring anything done:
   `pnpm typecheck && pnpm test` — all green.
   - **Scoped:** `pnpm typecheck` + `pnpm test` on the test files covering the
     change (or `pnpm --filter <area> test -- <files>`).
   - **Full:** `pnpm typecheck && pnpm test` from the repo root at pre-landing,
     after a rebase onto a moved main, and whenever the change touches the
     core packages' public API or the batch/shell write paths.
   - Host memory discipline: one suite at a time — the suite boots a real
     `@notees/server`; two concurrent full gates OOM the dev host.
4. **The changelog is the record.** Skim `clients/cli/CHANGELOG.md` for recent
   related work and check `.plans/` for in-flight proposals; add one entry
   (what shipped, verification) in the same pass. App changes only — never
   personal workspace names/ids/samples. No attribution parentheticals.
5. **Docs are part of the change.** Same-pass updates to `clients/cli/README.md`
   (commands, flags, behavior) and command help text.
6. **No legacy version names.** Live wire/format identifiers (`/api/relay/v2`,
   envelope v4, `notees-json-archive` v1, `v2.0.0-mN` tags) stay exact; no
   narrative v1/v2 qualifiers or M1–M5 milestone labels.
7. **`--json` is the stable machine surface.** The JSON output shape is
   additive-only; human-readable text may change freely. JSON-dump commands
   (`object get`, `object get --ids`, `object update`, `object property
   set/delete`, `property get`, `class property set`) also emit pure JSON on
   non-TTY stdout (`emit(..., { jsonWhenPiped: true })`); prose decoration
   goes to stderr on a TTY, never stdout. Envelopes stay resource-keyed
   (`{"object": …}`, `{"children": […], "total": N}`, `{"objects": […],
   "missing": […]}`), and failures in `--json`/non-TTY mode emit
   `{"error": {"type", "code"?, "message", "exitCode", "details"?}}` with `type` in
   `usage | auth | conflict | network | domain | local | internal` (only a
   typed `TransportError` `network_error` maps to exit 5 — never a bare
   `TypeError`). An `object get`/`object children` miss runs one confirmation
   sync before its 404; the error `details` carry `status: 404`, `localNodes`,
   `cursorSeq`, and `stale`/`syncError` when the store could not prove absence.
   Sync reporting & stdout purity: `LocalWorkspace.localCursor()` and miss 404
   `cursorSeq` read live `SyncEngine` watermarks; `sync status` bootstrap-syncs
   and computes `behind = max(0, latestSeq - localCursorSeq)` (never
   `envelopeCount`), and post-bootstrap lag warnings go to stderr via
   `onWarning` only. Shared `@notees/store`/`@notees/sync` code must never
   write to stdout (`console.warn`/`console.error` to stderr only). Unsent write
   one-shot commands open private ephemeral projections (fresh temp-dir
   store, full bootstrap per invocation, never `<state-dir>/stores/<ws>.db`);
   persistent openers (serve/shell/sync/`--offline`) hold the cross-process
   store lock (`store-lock.ts`, exclusive for serve, stale-pid steal). Write
   intent lives in `LocalWorkspace`'s separate durable outbox file
   `<state-dir>/outbox/<ws>.db` (`SqliteOutboxPersistence` passed as
   `SyncEngineOptions.outboxPersistence`) outside projection lifetime — owned
   by `SyncEngine` (persist-before-echo, ack-commit delete, lease reset,
   constructor `migrateLegacyLocalOpLog` + echo rehydrate) — host callbacks must
   not write `store.recordLocalEnvelope` or loop `unpushedEnvelopes()` manually,
   and `durableFileBackend.restore` stages temp + fsync + atomic rename (never
   unlink-then-write the main DB file). Outbox transient classes (network/timeout/
   5xx/429/auth/custody) NEVER quarantine; only bisected deterministic 4xx
   singletons do. One-shot online writes are relay-acknowledged by default
   (`LocalWorkspace.submit`/`submitEnvelope`/`push` throw `pushAckError` on an
   unacknowledged push; `runPushForAck` force-drains retry backoffs) — `--offline`,
   shell, and serve opt out per-write. Content reads ride the `ensureFresh`
   barrier with additive `verifiedAtSeq`; global `--live` / `--allow-degraded` /
   `--offline` select the read policy. Verifiable `object property set`
   (default online ack + slot read-back, `--offline` opt-out, exit 4
   `lww_ignored`, `--dry-run` zero-write validation) and `--batch`
   (`--atomic` pre-validation exit 2 zero writes, `--verify-remote`,
   `--stop-on-error`) ride `clients/cli/src/property-write.ts` + pure
   `validatePropertySetInput`/`readPropertySlotForVerification` in `@notees/store`
   — never bypass that seam with bare `setProperty`+`pushWarning`. `property
   get`/`property list` carry the additive `valueShape` discovery hint;
   `object create --if-absent [--ignore-case]` is scoped find-or-create
   (exit 4 `details.candidates` on ambiguity); `object update --batch --stdin`
   pre-validates all entries before any write. `notees mcp serve` (M1) is
   the agent surface: stdio JSON-RPC (stdout 100% MCP frames only), a
   private per-process store under `<state-dir>/mcp-stores/<ws>/proc-<pid>`
   (never the serve/one-shot store), `startRealtime` acceleration,
   `ensureFresh` on reads (verifiedAtSeq), one in-process write mutex, and
   `dry_run` on every mutating tool (zero-write validation). Shell
   `submitOps`/`submitOp` return relay-acked `savedIds`/`savedCount` only.
   Object/children/list/search/query rows carry additive `linkTarget` +
   `titleKind` (`"link"` when content is a sole mention); `object get`/`children`/
   `list --format plain|markdown` add `rendered` in JSON, `object get
   --group-by-schema` adds `propertiesBySchema`, and shell-quoting-sensitive
   inputs ride `--value-file`/`--value-stdin`/`--raw-value` and
   `--content-file`/`--content-stdin` (never implicit `@file` expansion).
   Exit codes follow `src/exit-codes.ts` (0 ok, 1 domain, 2
   usage, 3 auth, 4 conflict, 5 network) — a changed exit code is a breaking
   change.

## Commands

```sh
corepack enable && corepack prepare pnpm@9.0.0 --activate
pnpm install                                # from the monorepo root (CI uses --frozen-lockfile)
pnpm -r --filter "@notees/*" build          # rebuild the core packages' dists (after changing a packages/* public API)
pnpm build                                  # tsup bundle → dist/cli.js (the `notees` bin)
pnpm typecheck                              # tsc --noEmit
pnpm test                                   # vitest run — the blocking gate
pnpm dev -- --help                          # run the CLI from source via tsx
```

**better-sqlite3 on node 26:** the core packages declare `better-sqlite3`
^11, whose native build fails on node 26's V8. The CLI carries its own
`^12.11.1` pin (node 20–26) in `package.json`. Do not widen it to v13
without checking the store/server adapter API.

## Test-suite shape

- One file, `test/cli.test.ts`; `vitest.config.ts` includes only
  `test/**/*.test.ts` so the core packages' own suites never leak into this run.
- The suite boots a **real** server (`buildServer` from `@notees/server`) on
  an ephemeral port with a temp workspace — no mocks of the object API. One
  server per file (per-test boots accumulated handles and flaked).
- Tests drive the CLI through `run()` with a captured `CliIo` (stdout/stderr
  captured, exit code asserted) — plus direct `ApiClient` calls where the
  CLI has no write path.
- Test data ids/names are arbitrary strings (`t1-cli-page-v2`, `expm-fp-a`);
  they are data, not version labels — do not "scrub" them.

## Coding conventions

- TypeScript ESM (`"type": "module"`, `.js` import specifiers), strict tsconfig.
- Commander program built in `buildProgram()` (`src/cli.ts`); every command
  action resolves its `CommandContext` via `ctxOf(command)`.
- Output goes through `emit(ctx, humanText, machine)` — `--json` prints the
  machine object; human text is free to change.
- Errors: throw `CliError` with an `EXIT` code (`src/exit-codes.ts`). Fetch-level
  failures are exit 5; wire errors map via `exitCodeForWireError`.
- No client-side credential-shape checks — the credential is sent verbatim;
  only the server's 401 maps to exit 3.
- System ids (class/property UUIDs, date-chain ids) come from `@notees/domain`
  (`SYSTEM_CLASS_UUIDS`, `SYSTEM_PROPERTY_UUIDS`) — never re-hardcode a copy.
- Dates are local-midnight (`todayIsoLocal`), never UTC.
