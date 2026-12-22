# Architecture (development view)

Canonical: `docs/developers/architecture.md` — read it for anything beyond this
digest. The normative model/wire spec is `packages/protocol/SCHEMA.md` (+ `WIRE.md`).

## The model in one paragraph

Append-only op log = sole authority. Envelopes are versioned, zod-strict,
camelCase JSON (`protocolVersion: 4`, mandatory). On the wire only the stub is
clear: `{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?, payload: { $e } }`;
`actorId`, `deviceId`, optional `client`, `hlc`, `timestamp`, `opType`,
`affectedNodeIds`, and `payload` seal inside `$e` (AAD `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ""}`).
`seq` deliberately does NOT exist in envelopes — the server's `relay.db`
`envelope` table assigns it (`INTEGER PRIMARY KEY AUTOINCREMENT`, the only
ordering authority, `INSERT OR IGNORE` ingest). HLC lives in
`packages/protocol/src/hlc.ts`; `compareHlc` orders `(physical, logical)`.

16 op types in `packages/protocol/src/op-types.ts`
(`object.*`, `class.*`, `propertySchema.*`, `property.*`, `asset.*`,
`collection.member.*`) — there is **no `relation.*`** (deleted 2026-09-25).
`payloadSchemaFor(opType)` is the single payload lookup; the relay
(`apps/server/src/validate.ts`) rejects unknown/invalid envelopes with 422.

## Derived store

`packages/store` — one TS implementation, three backends (better-sqlite3
server/CLI, sql.js browser WASM — every store test runs against **both**).
Schema in `packages/store/src/schema.ts` (derived schema **v15**); appliers in
`packages/store/src/appliers.ts`; `Store.apply`/`applyMany` = one txn per
batch. Two load-bearing guarantees: idempotency via `applied_envelope`, and
determinism — edge ids are sha256 over `(source, type, target, verb, metadata,
occurrence)`, so **wipe → replay → identical**. FTS: canonical FTS5; the
sql.js backend uses `ftsModule: "fts4"` + `schemaSql("fts4")`.

## Axes: the embedding model (SCHEMA.md "Node structure", Revision 12)

Nodes carry two booleans + one CHECK: `is_class`, `is_embedded`,
`CHECK (is_class = 0 OR parent_id IS NULL)`. "Page"/"block" are the two
structural roles of one node kind, not stored kinds. **Page role vs Block
role**: a node in the Page role renders
with document chrome — `is_class = 1`, OR `parent_id IS NULL` (no parent,
standalone by definition), OR `is_embedded = 0` (the standalone claim) on a
parented non-class node **whose parent also renders with document chrome**;
a node in the Block role is any other parented non-class node — `is_embedded
= 1` (the DEFAULT for parented nodes), or the claim inert under a class/block
parent — inline in the parent's body, no title/chrome. The condition is
write-time enforced (`MoveGuardError` on create/promotion/move of a
standalone node under a non-page parent; demotion of a parented page with
standalone children) and pre-embedding logs were
normalized by one-time keyed migrations (retired after fleet convergence);
new violating writes fail loud via `MoveGuardError`. `rendersWithDocumentChrome` /
`rendersAsInlineBlock`
(`packages/domain/src/node.ts`) are the two branches every surface speaks
("child pages" = main-zone children, "child blocks" = the inline zone).
**Title-is-content** (2026-10-01): no `name` on the wire — a
node's title IS its text content; pages/classes carry text-only content
(`stringifyContentAst`, `deriveDisplayName`). **Date formatting is gated**
(2026-10-08): only date-classed nodes format — a deterministic
year/month/day id formats from the id, a compact date-label content only with
a year/month/day class; 8-digit titles on ordinary nodes stay literal
(`fullTitleOf`, `formatDateNodeName`; the web's `dateDisplay` applies the
user's `dateFormat` setting on top).

## Node fields vs properties (boundary rule)

Platform-fixed, cardinality-1 node fundamentals that core chrome or navigation
reads or writes are **wire node fields** (`object.update`, the icon/color
precedent — `coverAssetId`/`bannerAssetId`/`aliasedNodeId` are the first
three); the derived store projects them as plain per-field columns. The
**property system is for user-extensible typed attributes** (class-bound,
multi-value, defaulted, qualified, query-filtered) — never for platform
fundamentals. Corollary: structural invariants (extends DAG, alias-chain
acyclicity) are validated at the operation level — loud failure, never
applied; render assumes them (`SCHEMA.md` "Node structure").

## Server: one write path

Fastify 5 zero-knowledge relay. Every write funnels through
`ServerContext.ingestBatch` (`apps/server/src/context.ts`): validate the sealed
v4 stub + writer membership/epoch + restricted-write capability → persist to
`relay.db` (idempotent by envelope id) → broadcast `ops` to WS subscribers and
filtered live-share SSE listeners. The server holds no derived workspace DB;
semantic validation, seeding, workflow evaluation, and projections run on keyed
clients. Ephemeral WS `presence` frames fan out from memory only.

**Agent-first write safety** (`src/idempotency.ts`, pinned by
`src/errors.ts`): `Idempotency-Key` header replays the first 2xx (24 h
window, 409 `idempotency_replay`); `PATCH /objects/:id` honors `baseRevision`
(409 `conflict` when stale); scoped API keys enforced per route from OpenAPI
`requiredScope` (403 `scope_denied`); `GET /operations` is a paginated
relay-log read = the agent audit feed; `GET /openapi.json` self-describes
(CI `openapi-coverage` fails on route drift).

Auth: operator key / session token / API key as `X-API-Key` or `Authorization: Bearer`, constant-time compare; credentials never ride a URL (`?token=` retired 2026-10-22 — browsers mint single-use WS tickets at `POST /api/relay/v2/tickets`, WIRE.md §2); only `GET /healthz` and `GET /api/version` are public. No TLS in the server —
terminate in a reverse proxy. Limits: relay batch ≤1000 envelopes / ≤1 MB;
≤30 k envelopes/min/workspace; 10 k req/min/IP; body 128 MB.

## Sync

`packages/sync`: durable outbox in a SEPARATE store (`OutboxPersistence` /
`SqliteOutboxPersistence` — survives projection reset/restore/deletion), `pending →
in_flight (lease, reset on open) → acknowledged (deleted)` / `failed` / `quarantined`
(ONLY deterministic non-auth/non-429 4xx after recursive bisection); transient classes
retry forever on ladder `5 s/15 s/1 m/5 m/30 m` (last rung cap, jitter) and 429 honors
`Retry-After`; contiguous `keyId` chunks of 100 in causal order, stop-on-transient +
lease release, `inFlightPush` serialization latch; `sync`/`syncOnce` run push and pull
independently and resolve `SyncResult { pull, push }` (rejecting with `.syncResult` on
pull failure); push chunks 100; catch-up pages
default 1000 (server clamps [1,10000]); `restoreEpoch` + full client resync
implemented; WS `/ws/{workspaceId}` framing v2 (`hello` + `ops`,
acceleration-only; newer framing fails loud, close 1002).

**Conflict semantics** (cheat sheet in `docs/developers/development.md`):
scalars + property values LWW by HLC · class/collection membership OR-Set
add-wins (per-pair `(hlc, actor)`) · tag membership mirrors the OR-Set but the
add tiebreak is strictly greater (deliberate asymmetry — first-in-log-wins on
exact ties) · deletion tombstone-wins, subtree trashes · conflicts are
detected (`detectConflicts`: `move_move`, `node_deleted`, `class_conflict`,
`property_conflict`), reported, never blocking.

## Clients

- **Web** (`apps/web`): data path `src/core/workspace-client.ts` (sql.js over
  OPFS via Web Worker); writes funnel through `enqueueLocal` → session-local
  **undo journal** (`src/core/undo-journal.ts` — in-memory per tab, inverses
  compose existing ops, never on the wire).
- **CLI**: in-tree at `clients/cli` (root pnpm workspace consuming
  `packages/*` directly); the **lockstep law** applies to any wire change.
- **Flutter**: in-tree at `clients/flutter`; the **lockstep law** applies to
  any wire change (see `references/development-workflow.md`).

## Content + edges

`contentAst: ContentToken[]` (text, class_link, mention, typed_link,
asset_ref, embed_ref, quote, query, whiteboard, math,
hard_break — external links are markdown spans inside `text` tokens, the
`external_link` token retired 2026-10-21) — normative in SCHEMA.md, executable
`packages/protocol/src/content-mark.ts`. Edge index via `rebuildEdges`
(`packages/store/src/edges.ts`); `backlinksWithRollup(id)` is query-time
(direct + containment). Structural writes carry whole-array `contentAst` on
`object.create/update`; concurrent inline edits ride `object.text.merge` (the
per-node RGA in `packages/domain/src/text-crdt.ts`, projected into `node.content`
+ `node_text_crdt` at store v41 — no `contentDeltaB64`/Yjs carrier). Ephemeral
caret presence rides WS `presence` frames (memory-only, never persisted).

## File map + status discipline

Full file map: the runbook's file-map section. Mark features "implemented"
vs "designed, not shipped" — code wins over design docs (the runbook
lists known discrepancies).
