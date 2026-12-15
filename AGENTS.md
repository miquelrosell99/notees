# AGENTS.md

> **Repo history.** This repo (`miquelrosell99/notees`) is Notees whole:
> wire authority (`packages/protocol`), the TypeScript reference packages,
> the sync relay (`apps/server`), the web client (`apps/web`), and the five
> companion clients (`clients/{cli,gtk,flutter,word,connector}`). Split
> 2026-11-05 into `notees-sync` + `notees-web`, **re-merged 2026-11-12**
> (ADR-001 — the split's audience-scope rationale did not hold for that
> pair), and **reunified 2026-11-17** with the five client repos, their full
> histories merged under `clients/` (ADR-002 — the full monorepo
> reunification; the lockstep boundary is now the workspace itself plus the
> fixture gate). The core packages and the CLI are workspace projects here —
> there is no `vendor/notees` anywhere. The pre-merge repos survive as
> archived mirrors; the ADRs live at the workspace level
> (`<workspace>/.agents/decisions/`), not in this repo.

Notees — a self-hosted, privacy-first, local-first **personal information environment**: one object graph (nodes carry `is_class` + `is_embedded`; "page" and "block" are structural roles, not node kinds; typed properties, typed link marks, assets) whose only authority is an immutable **operation log** (envelope **v3**); every SQLite database (server, browser worker, CLI) is a derived projection of that log. TypeScript everywhere (Node 22, pnpm 9).

## Skills (mandatory)

```
AGENTS.md
    │
    ├── notees-development   (project skill — .agents/skills/notees-development/)
    │      ├── architecture          → references/architecture.md
    │      ├── coding conventions    → references/coding-conventions.md
    │      ├── development workflow  → references/development-workflow.md
    │      ├── Flutter client        → references/flutter-client.md
    │      ├── GTK client            → references/gtk-client.md
    │      └── CLI client            → references/cli-client.md
    │
    └── notees-operations    (project skill — .agents/skills/notees-operations/)
           ├── deployment             → references/deployment.md
           ├── health checks          → references/health-checks.md
           ├── logs                   → references/logs.md
           ├── rollback               → references/rollback.md
           ├── database migrations    → references/database-migrations.md
           ├── backups                → references/backups.md
           ├── monitoring             → references/monitoring.md
           ├── incident response      → references/incident-response.md
           └── maintenance            → references/maintenance.md
```

- **Any code, model, wire, applier, fixture, sync, web-client, or client-facing core change → invoke the `notees-development`
  skill first** and follow its laws (fixture gate + GTK/Flutter/CLI lockstep,
  dev-condition exports, changelog-as-record, docs-part-of-change,
  designed-not-built register). The clients are in-tree under `clients/` — a
  client-facing core change is a lockstep change. Web UI work composes the ui-kit law below.
- **Any operations task — deploy, health check, logs, rollback, database
  migration, backup, monitoring, incident response, maintenance → invoke the
  `notees-operations` skill first.** Deployment and rollback discipline
  additionally follows the **`deployment-runbook`** skill — if it is not
  installed in the current environment, fetch and follow it from GitHub: <https://github.com/majiayu000/claude-skill-registry/blob/main/skills/data/deployment-runbook/SKILL.md>
- **Fleet workflow** (greenfield, features, anything visual): multi-stack or
  open-architecture app work defers to the **`app-development`** orchestrator;
  **all visual decisions defer to `rosellramos-design-system`**; cross-stack
  conventions defer to `rosellramos-coding-standards` (React →
  `react-app-development`, Flutter → `flutter-app-development`). This repo's
  overrides are seeded in `.agents/design-overrides.md`.
- The skills summarize and enforce; their references point at the canonical
  `docs/developers/` runbooks (person-facing, written for people **and**
  agent sessions). Content is referenced, not duplicated — update skill +
  runbook in the same pass; on disagreement the runbook wins until the skill
  is corrected.

## Layout

- `packages/protocol` — op wire spec, envelopes, recipient P-256 key wraps and epochs, fixtures (the convergence gate corpus), `SCHEMA.md` (the normative model)
- `packages/domain` — seeds (fixed system-class UUIDs), display-name derivation, content stringify (the text-only flatten for class content and the create/promotion boundaries), pure shared-space mirror conversion
- `packages/store` — derived SQLite schema + appliers; one TS implementation, three backends (better-sqlite3, sql.js, sqlite-wasm — the last with memory and OPFS-VFS modes)
- `packages/sync` — SyncEngine (HLC + server seq, snapshots, compaction, WebSocket) + shared-space bootstrap and the durable mirror runner
- `packages/query` — QueryAST model + SQLite compiler
- `packages/export` — export projections over the object graph: IR + serializers (markdown/html/docx/latex package-side, pdf client-side in the web app, csv + json-archive view-shaped); detail in `docs/developers/architecture.md`
- `apps/server` — zero-knowledge sync relay + sealed CAS assets + coordination state (accounts/recipient wraps and epochs, per-user prefs, plugin-manifest registry, workflow rules + run audit, public/confidential snapshot shares, per-node grants, isolated shared-space metadata and leader leases) (`notees-sync` image); keyed clients author all content and shared-space mirroring
- `apps/web` — the web client: outliner editor + worker (sql.js/OPFS derived store), `src/components/ui/kit/` the component library, feature surfaces under `src/features/`, the undo journal (`src/core/undo-journal.ts`), `test/` the vitest suite (`notees-web` image)
- `src-tauri/` — the Tauri v2 desktop shell (a build target for the web client; `pnpm tauri:dev` / `pnpm tauri:build`)
- `clients/` — the five companion clients, each merged with its full history and keeping its own toolchain, per-client `AGENTS.md`, and per-client project skills under `clients/<name>/.agents/skills/`: `clients/cli` (the `notees` command-line client — a root pnpm workspace project consuming `packages/*` directly), `clients/gtk` (Python/GTK4 desktop, uv), `clients/flutter` (Dart mobile/desktop, Flutter SDK), `clients/word` (Office.js add-in) and `clients/connector` (Firefox extension) — the latter two are standalone pnpm projects fenced off from the root workspace by their own `pnpm-workspace.yaml` (`packages: []`) and lockfiles; each client releases with a component-prefixed tag (`cli-v*` / `gtk-v*` / `flutter-v*` / `word-v*` / `connector-v*`)
- `scripts/` — log-migration scripts, conformance checkers, the migration rehearsal harness · `scripts/screenshots/` — the visual-diagnosis probe suite + `verify-min.mjs` (the post-deploy smoke; method runbook: `docs/developers/ui-debugging.md`) · `scripts/check-css-tokens.mjs` — the CSS token-drift gate (CI job `css-token-drift`)
- `docs/` — **person-facing only**: front door, `getting-started.md`, `cli.md`, `api.md`, `feature-status.md`, `philosophy.md`, one page per feature under `features/`, the convention docs under `workflows/`. **Internal notes never go in `docs/`; user docs never go in dot-folders.** `docs/developers/` — the runbooks (indexed by `docs/developers/README.md`)
- `.plans/` — date-stamped proposal folders (`YYYY-MM-DD-HHMM-<slug>/`), **in-flight proposals only** — delete a proposal's folder once its implementable work has shipped (see Working rules → "Retire shipped plans"). The shipped-work record lives in `CHANGELOG.md`. · `.audits/` — internal audit reports · `.agents/` — internal agent reference: `parked-decisions.md` + `design-overrides.md` + the **project skills** (`skills/notees-development`, `skills/notees-operations` — Kimi Code auto-discovers project skills from `.agents/skills/`, Project scope); the ADRs live at the workspace level (`<workspace>/.agents/decisions/`), not in this repo
- `brand/` — the brand submodule (design tokens/assets; `apps/web/src/ui/variables.css` is seeded from it)

Full file map: `docs/developers/architecture.md` · normative model & wire: `packages/protocol/SCHEMA.md` (and `WIRE.md`).

## Commands

- Install: `pnpm install` · Build: `pnpm -r --workspace-concurrency=1 build` · Test: `pnpm test` (all green = blocking gate) · Typecheck: `pnpm -r typecheck`. Full command table, the fixture gate, and the add-an-op recipe: `docs/developers/development.md`.
- Server dev: `pnpm --filter @notees/server dev` (:8377). Web dev: `pnpm --filter @notees/web dev` (vite; `/api/*` proxies to a sync server on :8377). Web build/test/typecheck: `pnpm --filter @notees/web {build,test,typecheck}`.
- **Dev-condition exports**: vitest reads `src`, `tsc` reads `dist` — after changing a package's public API, rebuild its dist before typechecking dependents.
- Deploy: plain Docker, `docker compose build` + `docker compose up -d` from the repo root. The live `compose.yaml` + `.env` are **gitignored host-local artifacts — never committed**; the repo ships `compose.example.yaml` (+ a dev variant) and `.env.example` only. The compose project name derives from the folder name (no `name:` pin) — keep the repo folder `notees` on production hosts. The live data dir binds `${NOTEES_DATA_DIR:-./config/notees/sync}` — a host keeping its data outside the checkout sets `NOTEES_DATA_DIR` in `.env` to the stack's data dir (a host-local path; borgmatic backup source; `relay.db` never lives in the dev repo). Server-only stacks skip the web service with the compose `web` profile. Then the `verify-min.mjs` smoke (run against the live stack) — **invoke the `notees-operations` skill first** (plus `deployment-runbook` for the deploy/rollback discipline). Full runbook + the ghcr/CI publish path: `docs/developers/deployment.md`; the companion clients live in-tree under `clients/`, each releasing with a component-prefixed tag, and are documented in `docs/developers/README.md`.

## Invariants (design law — canonical detail: `packages/protocol/SCHEMA.md` + `docs/developers/architecture.md`; read them before changing the model, wire, or appliers)

- The operation log is the only authority; semantic state only — device state is never an op (`docs/developers/architecture.md`). Sole exception: imported/cloned workspaces are checkpoint-based — the installed snapshot joins the log as a rebuild source for the imported content (WIRE.md `PUT /snapshot/data?mode=import`).
- **E2EE recipient custody is epoch-aware**: account P-256 private identities stay wrapped under the account master key; workspace keys are wrapped per recipient and independent epoch. Invitations install only the named target membership plus `wraps[]` covering every retained epoch exactly once; incomplete pending invitations require a fresh handoff. Rotation covers every retained member, and removal is forward-only—historical ciphertext and downloaded plaintext are not rewritten or recovered. Keyed workspaces refuse plaintext envelopes and non-`encrypted=1` asset uploads. Snapshot uploads require a producer-covered `upToSeq`, multipart binds workspace/principal/watermark, and stale checkpoints cannot displace newer ones.
- **Live sharing is an isolated shared space**: the source subtree mirrors into a separately keyed target workspace/log whose recipients receive no source membership, source key, or source-log access. Link creation requires ownership of both workspaces; either owner can manage or revoke the link, while only the source owner can hold its mirror lease. A keyed single-leader client performs bootstrap and bidirectional conversion with fresh envelope ids, durable mappings and queues, authoritative `sourceNodeIds`, reference remapping, independently re-encrypted assets with destination-keyed hash/size metadata, and source-authoritative deletion/restoration. The runner persists its initial mode and asset metadata; mode-less legacy state is read-only. Static public/confidential publications remain distinct read-only client-sealed snapshots.
- Conflict semantics: **LWW by HLC** (scalars, property values) · **OR-Set add-wins** (class/collection membership) · tag membership mirrors the OR-Set with a strictly-greater add tiebreak (deliberate asymmetry — cheat sheet in `docs/developers/development.md`).
- **Title-is-content**: no `name` field on the wire — a node's title IS its text content; a page's own content MAY carry inline rich tokens (mentions, external links — the header title is a full block row), class content stays text-only, and display-name derivation still flattens to text (`SCHEMA.md`).
- **Embedding model** (Revision 12): nodes have no page/block kind — only `is_class` (what the node represents), `parent_id`, and `is_embedded` (whether its content belongs to the parent's body). A node in the **Page role** renders with document chrome: `is_class = 1`, OR no parent — **unless a member class effectively carries `parentlessRole "block"`** (extends-aware; a flagged class's parentless members are full Block-role citizens, excluded from the Pages hub, page pickers, the graph, and the `pages` query scope) — OR `is_embedded = 0` on a parented non-class node **whose parent also renders with document chrome** (a class or embedded-block parent makes the standalone claim inert). A node in the **Block role** is any other non-class node — inline in the parent's body, no title/chrome. An **entity** (a classified thing — meeting, quote, city) is independent of the role: `rendersWithDocumentChrome` / `rendersAsInlineBlock` in `packages/domain/src/node.ts` are the two branches. Write-time enforced (fail-loud `MoveGuardError` — the guard's page predicate is parentlessRole-aware). Wire is envelope **v3**; retired keys are rejected outright — **no backward compatibility** (`SCHEMA.md` "Node structure"; `migrations.md`).
- **Node fields vs properties**: platform-fixed, cardinality-1 node fundamentals that core chrome or navigation reads or writes (`coverAssetId`, `bannerAssetId`, `aliasedNodeId` — the icon/color precedent) are **wire node fields**, with derived columns as their direct projections. The property system is for user-extensible typed attributes (class-bound, multi-value, defaulted, qualified, query-filtered) — never for platform fundamentals, and property drift is never answered with reserved-schema machinery.
- **Property scope is the sole locality authority**: a schema's `scopeClassIds` (absent/null = global; non-empty list = local to those classes + their extends-ancestors) says who MAY carry a property; `class_property` bindings carry per-class config only (`active`, the soft-unbind flag; `pinned`, the tier flag; `showInNodeRows`, the node-row preview flag). Class property lists render in two PIN TIERS — pinned bindings first, then unpinned, alphabetical by property name within each tier (read-time derivation, never a stored or configurable ORDER; pickers/add-property/quick-create stay pure alphabetical). The seed rosters live in the `packages/domain` seeds: pinned = the `source` base family, the meeting family's `location`, the task family's taskStatus/taskScheduled/taskDeadline/taskPriority, and the agent-base `email`/`phone`; node-row preview = taskStatus/taskDeadline, eventDate (meeting/trip inherit through extends), meeting's `location`, birthday's eventDate extra row, source authors/publicationDate, and agent `email`/`phone` — everything else seeds unpinned and previews nothing. Eligibility is extends-aware, enforced fail-loud at write time (`property.set`, `class.property.set`, `property.assign`); the retired `scope` enum is rejected outright. The effective read tags ineligible authored rows `eligible: false`, synthesizes an empty row for assigned-but-valueless node properties (node-level **assignment** — `property.assign`/`unassign`/`empty` — is first-class LWW log state with zero availability semantics: assignment never gates writes, `unassign` never touches authored values, `empty` clears values but keeps the declaration), and synthesizes the **bound-but-empty** row (`source: "bound"`, `boundBy` naming the class) for virtual class properties until realized or valued.
- **Impossible states are write-time impossible**: structural invariants (extends DAG, alias-chain acyclicity, class-parenting) are validated at the operation level — loud failure, never applied — and render assumes them; there is no UI for impossible states.
- **System-class extends is frozen**: a system class's extends mapping is seeded platform structure (the feature-toggle cascade + binding inheritance derive from it) — `class.setExtends` on a system class applies only when the payload equals the seeded parent set (the seed/ensure re-issue path); every deviation fails loud (`SystemExtendsLockError`). User classes stay freely extensible onto system bases; enforcement is never retroactive (SCHEMA.md "Class properties").
- **Date-chain nodes are parent-locked, class-locked, and embedding-locked**: a date node's parent IS its deterministic chain parent (year → root, month → year, day → month) and its class set IS its precision's system class (year/month/day, never declared a class itself) — `object.create`/`object.move`/`class.assign`-carrier/`object.update {isEmbedded}` breaches fail loud (`MoveGuardError`; canonical fixture `is-embedded-date-chain.json`), and the web breadcrumbs + classes row hide their edit affordances on date nodes while the "Move to content" entry stays off the menu (SCHEMA.md "Datetime").
- **The seeded Inbox page is delete-locked and archive-locked**: `object.delete` on `SYSTEM_PAGE_UUIDS.inbox` fails loud (`MoveGuardError`, both arms — soft trash and permanent purge; canonical fixture `object-delete-inbox-lock.json`) and `object.update {active: false}` on it fails loud the same way (canonical fixture `object-update-inbox-archive-lock.json`; unarchiving stays legal). It is the platform's canonical capture destination (Quick Add, quick capture, the mobile widgets), and the web Inbox hub IS the inbox page's content — one Inbox concept fleet-wide, not a derived view; clear its content, never the page. The seed authors its title as "Inbox" (`SYSTEM_PAGE_DISPLAY_NAMES`); live workspaces carrying the old lowercase literal converge by `scripts/migrate-inbox-title.mts` (Path A, dry-run first).
- New op types are additive and require protocol fixtures exercising every client applier (TS reference; GTK/Flutter/CLI lockstep) before implementation counts as complete (`docs/developers/development.md`).
- Identity is UUIDv7 everywhere; titles/paths/citekeys are attributes, never identity.
- Sync server (`relay.db`, SQLite) is a zero-knowledge relay + coordination store, never the object database: sealed envelopes/snapshots/assets and opaque wraps only, no plaintext workspace keys or shared-space mirror mappings.

## UI primitives (binding law for any apps/web change)

All chrome MUST compose from `apps/web/src/components/ui/kit/` — one element per file, co-located CSS, barrel-exported, token-only CSS (`src/ui/variables.css`). **ALWAYS the system components** unless the UI is genuinely one-of-a-kind; then create it as an INDEPENDENT COMPONENT under the system components, never ad-hoc styled markup in feature code. Values that track type metrics or layout take the adaptive form (`1lh`/`em`/`ch`/`%`, `clamp()`, spacing/radius/motion tokens), not fixed px numbers — hard-coded px only where the dimension is genuinely constant (hairlines, tap-target floors). **Catalog, the popup-dismissal seam, the drift classes, chrome-row layout contracts, and the adaptive-values law: `docs/developers/ui-primitives.md`.** Visual decisions defer to the `rosellramos-design-system` skill; this repo's deviations live in `.agents/design-overrides.md` (audits treat a documented deviation as a decision, an undocumented one as drift).

Core-side rule: **fixtures, protocol docs, and SCHEMA/WIRE are the shared law across every client** — a client-visible behavior change is a fixture-gated, lockstep change (TS reference here, GTK/Flutter/CLI over byte-identical fixtures), never a per-client deviation.

## Working rules

- **Docs are part of the change**: any change to behavior, the model, the wire, or the UX updates the relevant documentation in the same pass — user-facing `docs/`, `packages/protocol/SCHEMA.md`, `AGENTS.md` / `.agents/` when they describe changed reality, and the `docs/developers/` runbooks.
- **The changelog is the record**: what shipped and why lives in `CHANGELOG.md` — one entry per shipped slice, newest first, covering **app changes only** (never operations on a personal workspace or its specifics: workspace names/ids, data sizes, personal node samples — data work is reported to the owner, not committed). `AGENTS.md` itself is static guidance: never append history, dates, or work-record entries; edit it only when the guidance changes. Before implementing, skim `CHANGELOG.md` for recent related work and check `.plans/` for an in-flight proposal. A change without its changelog + doc updates is not done.
- **Retire shipped plans**: `.plans/` holds **in-flight proposals only**. When a proposal's implementable work has landed — every shipped slice recorded in `CHANGELOG.md` and `docs/`, and any deferred leftovers either dropped or moved to `.agents/parked-decisions.md` — **delete the proposal folder (`git rm -r .plans/<folder>`) in the same pass**. Never leave completed plans in the tree or stamp them `Status: SHIPPED`; git history keeps the proposal text, `CHANGELOG.md` keeps the shipped record. Before deleting a folder you did not create, confirm with the owner that the proposal is fully shipped (or land its last open item first).
- **Fleet-agnostic artifacts**: never hardcode machine names (Tailscale device names), IPs, or tailnet names in code, templates, docs, or notes — write `<host>`, `<tailnet>`, `<lan-ip>`, `<tailscale-ip>`, or "the host". Concrete values live only in gitignored host-local files (`.env`) and per-host operator config; template examples must be clearly generic (e.g. `192.168.1.10`).
- **Worktrees live in `.worktrees/`**: `git worktree add .worktrees/<slug> -b <slug> main` — never a random sibling folder. The worktree default is decided at session start (with the `git status` / `git worktree list` / `docker compose ps` probe): use a worktree — own branch, install, gate; distinct dev ports, worktrees don't isolate those — whenever the slice touches code, tests, fixtures, or the wire OR any other live session is detected; a solo session on a trivial docs-only slice may stay in the main checkout. Never build or deploy from a worktree. Slices land one at a time in the main checkout (fetch, rebase onto the freshest main, fast-forward merge, push — if main moved or `.git/index.lock` is present, another landing is in flight: wait and redo the rebase), then clean up (`git worktree remove .worktrees/<slug>` + `git branch -d <slug>`). **Landing is not done until the host's main CHECKOUT itself sits at `origin/main`** (`git pull --ff-only` once the tree is clean — coordinate with the session holding uncommitted work): on hosts where the live stack builds from the checkout, a checkout left behind `origin/main` makes every later `docker compose build` silently ship stale code.
- **Shared record files**: `CHANGELOG.md`, `README.md`, `docs/`, and `AGENTS.md` are touched by nearly every slice and conflict at merge time by construction — keep edits minimal and anchored (changelog entries prepend under the current date heading, never reorder existing entries) and resolve conflicts by keeping both blocks, never dropping another slice's entry.
- **No transient-internal-doc pointers in the tree**: code, tests, docs, and CHANGELOG entries never reference `.plans/` proposal folders, design docs, or any internal transient documentation — the durable text stands alone. Internal cross-references live inside the internal docs themselves; the tree carries zero pointers to them.
- **No plan or date annotations in code**: comments, docstrings, test names, and code strings state rules and facts directly — never cite plan numbers (`plan-07`, `plan 05`), proposal/spec section numbers, or narrative calendar dates (`2026-10-09`). History and dates live in `CHANGELOG.md` and git blame. Calendar date literals in tests/fixtures and live version identifiers (envelope v3, `/api/relay/v2`, DB schema versions) are data/wire facts, not annotations.
- **Parallel sessions**: other agent or human sessions may be working in this repo — and against the same dev environment — at the same time. Detect before writing and before any shared-state action: `git status --porcelain` + `git log --oneline -5` at session start (unfamiliar changes belong to someone else's in-flight task), `git worktree list` (a stale entry from a crashed session gets pruned once confirmed dead — never a live sibling), a present `.git/index.lock`, `docker compose ps`. Never revert, delete, reformat, or commit files outside your task (per-file staging only — never `git add -A` / `git commit -a`); red tests or lint errors in files you didn't touch are another session's in-flight work — report them, don't fix them; avoid stack-wide commands (`compose down`, image rebuilds, DB resets under `config/notees/`, killing processes) without checking who else is using the environment — prefer scoped commands; snapshot-commit your own verified stable states — uncommitted work is one rebase away from gone. Detail: `docs/developers/development.md` + the `agent-repo-workflow` skill.
- **Commit and push when done**: a finished slice — gate green, `CHANGELOG.md` entry in — is committed (per-file staging only, Conventional Commits) and pushed to the current branch before the session ends. Pushing is standing authorization in this repo; the `agent-repo-workflow` skill's per-push confirmation rule does not apply here. If the remote moved, integrate (`git pull --rebase`), never force.
- **Redeploy what you ship**: the running stack carries the local build, not the repo — a code change is not live until the changed services' images are rebuilt and the stack recreated: `docker compose build <services> && docker compose up -d`, then the `verify-min.mjs` smoke (expect `VERIFY-PASS`). Build/up from the LIVE STACK FOLDER on hosts with the source/stack split (the Checkout `config/` is not the live data), never from a worktree; invoke the `notees-operations` skill first; prefer scoped builds (only the changed services) over stack-wide rebuilds per the parallel-session rule. Docs-only or repo-only slices (no runtime behavior) need no redeploy.
- **Publish what you ship (ghcr hosts)**: publishing is per-push and paths-filtered — `publish-docker.yml` gates on a thin tier (typecheck + fast package suites) and moves the `:nightly` tag for the changed image(s) only; docs-only pushes publish nothing. `nightly-YYYYMMDD` dated snapshots (the nightly cron's fully-gated builds) are the immutable, roll-back-able pins (`NOTEES_*_IMAGE`); `:latest` is the stable-release channel; the weekly `ghcr-retention` sweep keeps storage flat. **Follow the push run to completion** (`gh run watch <id> --exit-status`) and report the outcome before the session ends — green moves the tags, red is a failed publish (diagnose from the logs, never re-run blindly over red). Fleet hosts update with `scripts/deploy-prod.sh` (pull + recreate + verify-min, one command) or `docker compose pull && docker compose up -d` by hand.

## Records index (scan, don't embed)

| Record | Home |
|--------|------|
| Shipped work | `CHANGELOG.md` (newest first, one entry per slice) |
| In-flight proposals | `.plans/YYYY-MM-DD-HHMM-<slug>/` (deleted once shipped) |
| Parked decisions | `.agents/parked-decisions.md` |
| Architecture decisions | workspace-level `<workspace>/.agents/decisions/` (ADR-000 the split law, ADR-001 the sync+web re-merge, ADR-002 the full monorepo reunification) — the ADRs are not files in this repo |
| Design overrides (deviations from the RosellRamos design system) | `.agents/design-overrides.md` |
| Audit reports | `.audits/` |

## Parked decisions

See **`.agents/parked-decisions.md`** — SDK publish archived (2026-10-03) · releases/lockstep runbook pointer · repo split SHIPPED 2026-11-05, **RE-MERGED 2026-11-12 (ADR-001)**: `notees` is core + server + web again · the five client repos (CLI/GTK/Flutter/Word/connector) **re-merged in-tree 2026-11-17 (ADR-002)** under `clients/` — the vendor pins retired with them; each client releases with a component-prefixed tag.
