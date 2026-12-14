# Notees — Live Data Migrations (developer runbook)

How to change data the live relay log already carries. Read this before writing
or running any `scripts/migrate-*.mts`. Companion docs: `architecture.md` (the log/derived split),
`development.md` (the fixture gate + the client lockstep law).

## Running migrations

`scripts/migrate-pending.mts` is the **default entry point** for the
stored-log rewrite class (kind B below). It reads the `schema_meta`
idempotency markers, reports what is pending, and in `--apply` mode runs
every pending entry's own `--apply` in ONE maintenance window — the stack
stops once, the batch pays one backup/epoch/restart cycle, and every client
full re-syncs a single time (the rehydration is the cost, not the rewrite):

```
docker compose stop notees-sync        # apply refuses while it runs — repo law
pnpm --filter @notees/server exec tsx ../../scripts/migrate-pending.mts \
  --db ../../config/notees/sync/relay.db --apply
docker compose up -d                   # one rehydration for the whole batch
```

The orchestrator is read-only until `--apply`, and `--apply` never edits
`relay.db` itself: it aborts while `docker compose ps notees-sync` reports
the container running (unless `--assume-stopped`, after verifying by hand)
and delegates every actual rewrite to the entry script's own
backup + quick_check + epoch bump. Per-script invocation
(`pnpm --filter @notees/server exec tsx ../../scripts/<name>.mts --db …`)
stays the path for targeted re-runs and for the scripts the orchestrator does
not track (see the registry contract).

**Registry contract**: any new `scripts/migrate-*.mts` that rewrites the
stored log adds a `{ script, markerKey, kind }` entry to
`MIGRATION_REGISTRY` in `migrate-pending.mts` — `markerKey` is the script's
own `schema_meta` key. Kind classification: **"rewrite"** when the script
rewrites envelopes (replay divergence — needs the stopped stack + the epoch
bump); **"marker-only"** when it only backfills/marks with no replay
divergence (safe with the stack up). Scripts without a marker row cannot be
classified pending vs applied, so the orchestrator cannot track them — keep
the per-script invocation for those.

## 0. The law that creates migrations

**No backward compatibility**: strict payload
schemas reject retired keys outright — there is no wire compat of any kind.
When the model changes, the stored log is rewritten **in place, once**, and
every derived store re-syncs from the migrated log. Seeds and additive JSON
ride a different (cheaper) path — decide which you have first:

| Change shape | Path | Replay cost |
|---|---|---|
| Additive **inside options/metadata JSON** (option `icon`, option `color`) | No op-shape change; old parsers STRIP unknown keys (the option record is non-strict) — syncs through old clients | None |
| Additive **optional field on a strict payload** (`display`, number formats, PC4 `active`) | New payload key; pre-batch clients **reject** envelopes carrying it → lockstep first, then append | None |
| **Retired key / moved field** (`nodeType`, `var(--color-preset-*)`, the binding flags) | In-place log rewrite + compensation + epoch bump (below) | One rewrite |
| **Seed content change** (names, option styles, family shape) | Append-only for live workspaces (self-heal or one-time script); seeds themselves only shape new workspaces | None |

The asymmetry that trips people: **option-record keys strip, payload keys
reject.** Icon-carrying options sync through an old client; a `display` on
`class.property.set` breaks it. Pick the migration moment accordingly.

**A purely additive store column rides no log migration at all.** When the
derived schema alone gains a column with a convergent default, the change ships
as a `SCHEMA_VERSION` bump + a guarded ALTER in `packages/store/src/schema.ts`
— no script, no backup, no epoch bump, no snapshot patch: existing rows
converge by the default and the new wire key rides future envelopes (the
strict-payload additive row of the table above — the §2 lockstep gate still
applies to pre-batch clients). Store v34's `class_property.pinned` (2026-10-27,
default 0) is the shape — the v5 `active` precedent; store v37's
`class_property.show_in_node_rows` (2026-11-08, default 0 — the node-row
preview flag) rides the exact same shape.

### The seeding reconcile loop (2026-12-10 — the architecture, after the live incident)

Seed entities (classes, pages, property schemas, bindings, extends) ride the
log — the log stays the whole authority, so a fresh device rebuilds from log +
key alone. The failure class was never "seeds in the log"; it was that nobody
**reconciled** every workspace against the growing manifest automatically and
to completion. The architecture that closes it:

- **One pure planner** — `planSeedSweep` (`packages/domain/src/seed-sweep.ts`)
  diffs the manifest against a caller-supplied state snapshot, missing-only;
  every backend (server, clients, migration scratch stores) lowers onto it, so
  all arms author byte-identical envelopes.
- **Reconcile on every open, never "seed once"** — after bootstrap, the actor
  that opened the workspace authors the missing-only diff through the normal
  write path, chosen by **capability, not platform**:
  - *every workspace* → **the client that opened it** — the server's seed
    shim retired with the E2EE-only removal (`seed.ts` deleted: the server
    must never write plaintext seeds into a sealed log), and the opening
    client always holds the key, so the client is the sealer (the
    `workspace_key` row is the historical gate). The
    client-side sweep must cover the FULL manifest (classes + pages + schemas
    + bindings + extends) — a classes/pages-only sweep leaves schema/binding
    gaps (the live incident: 6 schemas + 6 bindings missing on a keyed
    production workspace; classes present, so the partial sweep no-opped and
    the projection stayed `diverged` forever).
- **Migration scripts are the surgical arm, not the primary loop** — the
  `migrate-seed-*.mts` Path A idiom (dry-run default, keyed CLI session,
  `submitEnvelope` through the one write path) exists for headless/mass repair,
  but day-to-day convergence must not depend on a human running a script.
- **Checked and observable** — the seed-parity audit (hydration + incremental
  sweep audit, latches `diverged` loud) is the alarm; the sweep/rebuild also
  log what they did (authored counts, seq progress) and the readiness payload
  (`GET /stats` → `projectionReady`/`projectionPending`/`projectionDiverged`
  plus the live rebuild progress `projectionPhase`/`projectionAppliedSeq`/
  `projectionTargetSeq`/`projectionStartedAt`, polled at a 2 s cadence by the
  web client while a rebuild runs) is the operator signal. A boolean flag
  with no progress line is not enough — the audit failing with "run the seed
  sweep" while nothing shows the sweep running is exactly the confusion to
  avoid.

Symptom → remedy cheat sheet: `projectionReady=false` + "search index is
rebuilding" = a rebuild/replay still converging (big logs take minutes; watch
`projectionPending`) OR a latched `diverged` after an audit failure. A
seed-parity audit failure naming missing schemas/bindings on a **keyed**
workspace = open the workspace in any client holding the key (the reconcile
loop heals it on open) or run the keyed `migrate-seed-*` script. An UNKEYED
workspace predates E2EE — run `scripts/migrate-e2ee.mts` first (the
mandatory remediation), after which every heal is the client reconcile.

## 1. The two migration kinds

### A. Append-only convergence (no log edit)

The immutable log gains envelopes; every replica applies them in order.

- **Client self-heal** (`ensureTaskFamily`, `ensureCoverProperty`,
  `meetingFamily.ts`): authors missing rows idempotently on surface open.
  Use for fresh-workspace gaps and idempotent additive seeding. Existing
  workspaces converge when the restyle helper is label-matched with **stored
  ids preserved** (`styleTaskStatusOptions` — authored values reference the
  option ids; a wholesale options replace must keep them).
- **One-time script** (`migrate-system-names.mts`, `migrate-task-status-styles.mts`):
  plan from a **scratch derived store** (snapshot + tail — the sync-server
  hydration shape, never a possibly-stale replica), protocol-validate every
  envelope BEFORE inserting, `--apply` through `RelayStorage.ingest`, then
  verify by read-back + a fresh scratch replay. Idempotent: a second run
  plans nothing.

**The shared scratch build + the keyed-workspace guard (2026-11-06, the
mandatory-keying slice).** Every migration script rides ONE copy of the
scratch builder — `scripts/lib/scratch-store.ts`'s `buildScratchStore` (the
sealed-snapshot gate: a sealed latest snapshot never restores, encrypted
payloads skip the apply, StoreError skips count as pending and are reported
through the caller's `onSkip` house line — a keyed workspace's sealed content
is invisible to a server-side plan BY DESIGN). Each script also declares its
`CONTENT_CLASS` (`"content"` — plans against the object graph — or
`"scaffolding"` — the schema/binding rows every replica derives identically)
and calls `refuseIfContentOnKeyed(dataDir, workspaceId, CONTENT_CLASS,
name)` in its per-workspace loop BEFORE planning: a `"content"`-class run
refuses server-side against a keyed workspace (the sealed prefix would be
missing from the plan) with the run-it-through-a-keyed-client remedy, while
`"scaffolding"` runs and unkeyed workspaces pass silent. (PARKED: the plan's
"unkeyed pass silent arm dies" line is blocked by the planner-harness
reality — the seven migrate-*/repair-log e2e suites pin their planners over
plaintext scratch fixtures, and a keyed fixture fires the keyed refusal, so
no fixture shape can satisfy both arms; retiring the arm needs those
harnesses refactored onto direct planner imports — a follow-up slice.)

**The E2EE ruling (2026-12-11 — the durable shape).** E2EE is the ONLY
supported mode: every tool works through the sealed boundary or refuses
NAMING the keyed route — nothing keyless ships. Server-side tooling is
metadata-level only by design (envelope ids, HLCs, cursor/epoch state — the
`auditDanglingRefs` walk and the keyless seed shim WERE the legacy shape,
keyless-only by construction since sealed payloads are opaque to the relay;
both retired with the E2EE-only removal, the surviving convergence judgment
is the create-presence audit);
content-level judgments ride a keyed client holding the workspace key. The
reference pattern is the keyed reconcile (the client-side seed sweep the
opening client runs, the quarantine table every synced projection carries —
the engine decrypts before applying, so `quarantined_envelope.payload` is
plaintext) and the keyed sweep arm below.

The operational half — which route an operation class takes:

| Operation class | Route |
|---|---|
| Metadata only (seq/cursor/epoch, readiness, create-presence) | server-side |
| Reads or rewrites content (Path A appends, Path B log rewrites, sweeps, repairs, seed reconciles, quarantine work) | the CLI keyed client — never a keyless server path |

The keyed-client pattern: custody via `resolveKeyedCrypto`
(`clients/cli/src/local-workspace.ts` — cached master key → machine-key
custody → password unlock, the CLI's own order), riding the CLI's
local-first session whose derived store carries plaintext. The reference
implementations: `scripts/repair-quarantined-node-refs.mts` (Path A — the
repair append, reading the synced quarantine table) and
`scripts/sweep-reference-ghosts-keyed.mts` (Path B — the keyed ghost sweep,
the live relay.db never touched, the swap a stopped-container file copy).
The server's own applyNow stays fail-loud by design: a live client write
with a dangling ref rejects to the author — quarantine + drain is the
poison contract, not a silent fix.

**The node-free planning core (2026-11-06, the client-side executor
pattern).** A `"content"`-class migration's remedy is a keyed client running
the migration itself, so the planning logic must load in a browser: each
content-class migration's pure core lives at
`scripts/lib/migrations/<name>.ts` — NODE-DEP-FREE by contract (imports only
`packages/protocol/src` + `packages/domain/src` + a type-only `Store`), exporting
`isPending(store)`, the planner, a wire-neutral op-triple builder (the shape a
client stamps with its session constants through the normal write path — the
sync engine seals and pushes it on a keyed workspace, no new crypto, no wire
change), and the CLI envelope builder. The script keeps its CLI shape by
delegating; its rehearsal suite is the pin (the core's output byte-identical
to the pre-extraction script's). Extracted so far (2026-11-06): meeting-date
retirement (the proving pattern the web client's migrations runner consumes
through the vendor pin), authors-to-text, pmid-property, zotero-full-
alignment, url-source-binding, cover-banner-alias, attachments-asset-type.
NOT extractable to this pattern — by architecture, not by neglect: the §B
in-place rewrites (migrate-url-type-to-text, migrate-retire-external-link,
migrate-mention-custom-label, migrate-unified-datetime, migrate-color-tokens)
edit the STORED LOG's envelopes directly and explicitly forbid compensation
envelopes, so no client write path can ever run them (they are also pre-
keying-era history a keyed workspace never carries); migrate-cover-to-asset
converges through the server's object REST API, not envelope planning; and
migrate-date-pages-main is a non-import-safe top-level script with no
rehearsal suite (extraction would be a redesign, which the ruling forbids).

### B. In-place rewrite (retired keys / moved fields)

`migrate-node-type.mts` set the precedent; `migrate-color-tokens.mts` and
`migrate-binding-flags-to-schema.mts` refined it. The full sequence:

1. **Plan from authority.** Read the converged state from a scratch store or
   the server's derived DB (`config/notees/sync/derived/<workspace>.db`,
   read-only WAL). Never plan from a client's replica.
2. **Backup.** Copy `relay.db` (and the snapshot bytes being patched) to
   `/tmp/…bak-<timestamp>` before anything.
3. **Rewrite the affected envelopes in place** — one transaction on the relay
   `envelope` table. Strip the retired/moved keys (surviving keys untouched;
   seq/id/HLC unchanged). Every rewritten envelope must re-validate through
   `payloadSchemaFor(opType)` afterwards — that assertion is the point.
4. **Append compensation** for anything whose value now lives elsewhere
   (`propertySchema.update` carrying the moved flags): one envelope per
   affected entity with the converged values, HLC now. Full replays must
   converge from the log ALONE — the snapshot is an optimization, never a
   requirement.
5. **Snapshots.** A snapshot embeds the derivation of its `up_to_seq`. If it
   post-dates the first rewritten envelope it is STALE: either patch its
   bytes with the same move (open, apply, `Store.open` to run the schema
   migration, verify rows, replace) or delete it — deletion forces the
   ~35-minute full replay the SCHEMA.md owed-work register documents, so
   patching is preferred when the move is mechanical. Backups first either way.
6. **Bump `restore_epoch`** (`relay.bumpRestoreEpoch`). WITHOUT this,
   `applied_envelope` id-skips the rewritten/compensation envelopes on every
   replica that already saw the old versions — clients silently keep the old
   derivation. The bump makes every client wipe + resync clean.
7. **Restart the sync server.** `RelayStorage.ingest` writes the log but does
   NOT apply to the server's running derived store — the container needs one
   restart to rehydrate snapshot+tail (learned 2026-10-05: the live API served
   pre-migration state until the restart).
8. **Verify, in order:** rewritten envelopes re-validate → fresh scratch
   replay of the FULL log with zero StoreError throws and the moved values on
   the new rows → live API serves the new state → (sqlite peek at the server
   derived DB when the API shape doesn't expose the field).

## 2. Client lockstep ordering (strict-payload changes)

1. Ship the TS reference (schemas, store, appliers, fixtures, tests).
2. Port GTK + Flutter, run their suites, tag both (the clients + their
   release mechanics: `docs/developers/README.md`).
3. Only then run the live migration / flip settings — a pre-batch client
   rejects the new envelopes and its sync stalls until updated.
4. Option-record additions (strip-safe) may migrate BEFORE the clients — they
   sync through.

## 3. Fixtures are part of the contract

- The shared corpus (`packages/protocol/fixtures/`, vendored verbatim into the
  GTK/Flutter repos) is the convergence gate: a small additive field batch
  may ride an existing fixture (the file changes in place); a batch that
  needs its own set/clear lifecycle or semantic pin gets a dedicated file +
  the exact-list gate entry (21→24 across the 2026-10-07 batches — the wire
  node fields, the class conversion, the asset property type). Either way
  the gate list is the contract — never silently drop or rename a fixture.
- Cross-applier replay (both TS store backends; GTK/Flutter CI) must pass on
  the updated fixture BEFORE the client ports count as done.

## 4. Script catalog (what each did — copy the closest)

| Script | Kind | Moved |
|---|---|---|
| `migrate-e2ee.mts` | B | the E2EE history migration (plan 06): every plaintext envelope payload becomes the reserved `{"$e": {iv, ct}}` slot and every plaintext CAS asset is sealed (plan-05 layout: `tag ‖ ct` blob, per-asset 12-byte IV in the asset row) — ids/HLCs/timestamps and ALL metadata preserved, ONLY the payload changes. Per member workspace a `workspace_key` row is created (wrapped under the account master key from the kdf record; the password rides `MIGRATE_E2EE_PASSWORD` or a non-echoing prompt; verifier fail-fast). Idempotent (already-`$e` / already-`iv` rows skipped and counted); `--dry-run` is read-only; `--verify` is the only green signal (read-only decrypt + strict-schema validation of every sealed envelope, reopen of every sealed asset). Snapshots dropped + server derived DBs removed + `restore_epoch` bumped per workspace. OPERATOR SEQUENCE: pause clients → dry-run → migrate → verify → restart clients (the `NOTEES_E2EE=on` flip the sequence once ended with retired with the flag — keying is unconditional now). e2e at `apps/server/test/migrate-e2ee.test.ts` |
| `migrate-node-type.mts` | B | `nodeType` → `is_class`/`present_as_main`, envelope v3; snapshots deleted + epoch bumped |
| `migrate-title-is-content.mts` | B | `name` retired; titles became content |
| `migrate-color-tokens.mts` | B | `var(--color-preset-*)` → preset tokens/\#hex (SCHEMA.md "Data color grammar") |
| `migrate-text-carriers.mts` | A/B | text-property carrier normalization |
| `migrate-cover-to-asset.mts` | A | covers became plain assets |
| `migrate-system-names.mts` | A | display-wording renames via appended `class.update`/`propertySchema.update` |
| `migrate-task-status-styles.mts` | A | task-status option icons/colors + `display: "bullet"` on the Status **schema** |
| `migrate-binding-flags-to-schema.mts` | B | `hideWhenEmpty`/`readonly`/`display` off `class.property.set` onto the property schema |
| `migrate-cover-banner-alias.mts` | A | the retired cover/banner/aliasOf property assertions → the `coverAssetId`/`bannerAssetId`/`aliasedNodeId` wire fields (appended `object.update` + `property.unset`; resolves v1 `{hash}` cover data through the CAS table). STRICT-PAYLOAD ADDITIVE: run only after the GTK/Flutter ports accept the new keys |
| `migrate-retire-class-class.mts` | A | the retired `class` meta class — members convert to real classes via the `class.create`-on-existing-node capability + binding drops; has-template relocates to global scope (binding unset + `propertySchema.create` re-scope upsert); the emptied class-class rides to the trash. CLASS-IDENTITY SEMANTIC: run only after the GTK/Flutter ports implement the conversion |
| `migrate-attachments-asset-type.mts` | A | the attachments schema (…0011) retypes object → asset via the `propertySchema.create` upsert (the only wire path that changes a type); the explicit targetClassFilter retires (implicit in the type), values ride untouched. STRICT-ENUM ADDITIVE: run only after the GTK/Flutter ports accept the asset type |
| `migrate-unified-datetime.mts` | B | the retired `date`/`date_range` property types → `datetime` (envelope payload rewrite; values ride untouched — every legacy shape is a legal member of the new union, so no compensation envelopes) |
| `migrate-class-chip-rename.mts` | B | the retired `class_chip` content token → `class_link` (owner renaming ruling: the token is a node link, class variant; envelope payload rewrite of the `contentAst` tokens + the same byte-patch across snapshot/derived `node.content` rows; no compensation envelopes — a pure rename). Ships only after the GTK/Flutter lockstep ports; the owner-facing snapshot corpus was pruned to latest-per-workspace in the same stopped-server window |
| `migrate-main-parent-page.mts` | B | the parent-page condition: `presentAsMain: true` claimed under a non-page parent (legal under the old model) converges to `false` — TAIL envelopes rewritten in place (detected by walking the post-snapshot tail through the new applier; the walk applies each rewrite mutated so as-of state stays true), SNAPSHOT-BAKED violations (born below the compaction horizon, no surviving op) cleared by direct derived-state surgery with the patched bytes replacing the snapshot blob. Historical move/demote-class breaches are NOT rewritten (they replay-quarantine like the date-chain locks). Affected workspaces: `restore_epoch` bumped + server derived DBs removed (the snapshot is PATCHED, not dropped — the pruned era lives only there). WINDOW CLOSED 2026-10-16: superseded by the Revision-12 rename below — the script stays as the historical artifact (its test retired), the same treatment `migrate-node-type.mts` got at the v3 bump |
| `migrate-is-embedded.mts` | B | the Revision-12 embedding model: `presentAsMain` → `isEmbedded` with polarity inversion (`is_embedded = 1 - present_as_main`) on `object.create`/`object.update` payloads, PLUS the embedded query ASTs (saved views / query blocks): conditions `{type:"presentAsMain"}` (value inverted), sort fields, aggregation dimensions — the AST walk recurses through group/not/nested-query shapes. Snapshots dropped + server derived DBs removed (the v21 derived-schema ladder renames/inverts the column on rebuild) + `restore_epoch` bumped. NO MIXED WINDOW: the old server rejects `isEmbedded` and the new one rejects `presentAsMain` — stack down → new images → migration → restart. LOCKSTEP GATE: run only after the GTK/Flutter ports ship the rename (the `is-embedded-parent-page.json` fixture) |
| `migrate-property-scope.mts` | B | the retired property-schema `scope` enum: `propertySchema.create/update` payloads rewrite `scope` → `scopeClassIds` in place (`"global"` → the key stripped; `"class"` → the one-element class list, resolved from the domain seed spec then a live binding row; `"object"`/unresolvable → global + the owner report). The derived `property_schema.scope` column retires at store v24 (table rebuild — rows arrive with NULL `scope_class_ids`, the epoch bump makes every replica wipe + resync); stale snapshots are byte-patched with the same move. LOCKSTEP GATE: run only after the GTK/Flutter ports accept `scopeClassIds` and the new fixtures (`property-schema-scope.json`, `property-schema-update-fields.json`) |
| `migrate-seed-scope-flips.mts` | A | the seed-scope audit: b8548e0e's mechanical `scope:"class"` mapping over-scoped the reusable seeds — the six task-family schemas + weblink's `url` flip to GLOBAL scope by appended `propertySchema.update {scopeClassIds: null}` (bindings untouched — per-class config); family-identity seeds (citekey, the source bibliographic family, the meeting trio, eventDate, birthdayPerson, the person split, asset/highlight fields) stay local. `--workspace`/`--all`; the same LOCKSTEP GATE as `migrate-property-scope.mts` (the same `scopeClassIds` key + fixtures) |
| `migrate-drop-binding-required.mts` | B |`required` retires outright and `defaultValue` MOVES from `class.property.set` to the property schema (one global default per property, the Logseq shape). Envelopes carrying either key are stripped in place; one `propertySchema.update {defaultValue}` per affected schema is appended (the per-schema value read from the converged binding rows — max causality across classes; a stored JSON null is "no default", no compensation). The derived `class_property.required`/`default_value` columns retire at store v25 (table rebuild); stale snapshots are byte-patched with the same move (schema column + values, then the v24→v25 migration rebuilds the binding table) + `restore_epoch` bumped. LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired keys' rejection + schema-level `defaultValue` (the updated `class-property-defaults.json` / `class-property-active.json` / `class-unassign.json` fixtures) |
| `migrate-retire-external-link.mts` | B | the retired `external_link` content token: links live as markdown `[label](href)` spans inside `text` tokens, parsed at render time (SCHEMA.md render grammar). `object.create`/`object.update`/`class.create`/`class.update` payloads rewrite each retired token → a `text` token — `[text](href)` when the pair satisfies the render grammar (http/https/mailto href without whitespace/parens; label without `]`/newline/backslash), else `text (href)` (URL stays visible, never a broken link) — quote/heading children walked; a `contentDeltaB64` carrier aborts the run (designed-not-implemented, there must be none). Snapshots + server derived DBs byte-patched the same way + `restore_epoch` bumped. LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired token's rejection + the markdown-link render parse |
| `migrate-drop-binding-sequence.mts` | B |`sequence` retires from `class.property.set` — class properties render as a PURE ALPHABETICAL list everywhere (by property name, read-time derivation), so panel order no longer exists to configure; the binding keeps only `active`. Envelopes carrying the key are stripped in place (no compensation — pure order metadata, discarded). The derived `class_property.sequence` column retires at store v26 (table rebuild on open — NO snapshot byte patch: no data to backfill, every hydration path opens through `Store.open`/migrate) + `restore_epoch` bumped. LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired key's rejection (the updated `class-property-defaults.json` / `class-property-active.json` / `class-unassign.json` / `property-schema-scope.json` fixtures) |
| `migrate-drop-schema-readonly.mts` | B | the `readonly` render contract retires from `propertySchema.create/update` — it was never user configuration (ZERO seeds ever carried the flag), so clients DERIVE readonly-ness from the system property list (`isReadonlyProperty`, packages/domain — the platform-provenance schemas `generatedFrom` + `alias`) instead of storing it. Envelopes carrying the key are stripped in place (no compensation — derived, not stored). The `property_schema.readonly` column retires at store v27 (table rebuild on open — NO snapshot byte patch: nothing to backfill) + `restore_epoch` bumped. LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired key's rejection |
| `repair-log-conformance.mts` | B | envelopes the relay ACCEPTED but the strict appliers can never apply, diagnosed by a FULL scratch replay per workspace (snapshot+tail hides below-horizon poison — the dry run must replay from seq 0). Four repairs, each dry-run by default: V1 rewrite drops not-yet-existing parents from `class.setExtends` payloads; V2 rewrite converges a system class's parent set to the seeded set (the lock forces it anyway); V3 DELETES dead envelopes — `object.delete` ops naming a node with no `create` anywhere in the workspace's log (the graph-loadtest probe dropped 50k foreign cleanup deletes into the test workspace), and guard-failing `object.create`s with zero later payload references; V4 DELETES reference-ghost envelopes — the 2026-11-02 prune class (creates pruned below an unchecked watermark left ops referencing never-created nodes). V4 detection is STRUCTURAL, one full-log pass mirroring the sync server's `auditDanglingRefs` key set (`scripts/lib/log-refs.ts`, the parity-pinned extractor): an envelope addressing an id no create anywhere authors — `object.update`/`object.delete`/`class.unassign`/`collection.member.add\|remove` object keys, every `class.*` classId, `property.set` value `nodeId`s (recursive, ranges included), `external_ref.set` nodeId — is a ghost. The judgment is the COMPLETE created set: refs to later-created nodes (the repair-append case) and to trashed/purged targets are legitimate. Ghost applies that throw are absorbed into the drop; ghosts that apply without throwing (`collection.member.*`/`external_ref.set` carry no existence check) are planned from the structural scan alone. Rewritten payloads re-validate through the strict schema; `restore_epoch` bumped + snapshots/derived dropped for affected workspaces; verify = fresh full replay with zero throws. Envelope DELETION is the novel step (no payload to neuter) — justified only because the ops carry no recoverable intent for the workspace they landed in. e2e at `apps/server/test/repair-log-conformance.test.ts` |
| `sweep-reference-ghosts-keyed.mts` | B | the KEYED arm of the V4 reference-ghost deletion (the 2026-11-02 prune class) — `repair-log-conformance.mts`'s content-class refusal against a keyed workspace is law (sealed payloads hide the node ids the structural judgment reads), so the sweep rides the CLI's keyed session: the workspace key resolves through `resolveKeyedCrypto` (cache → machine custody → password, the CLI's order), the local store's quarantine table cross-checks the plan (plaintext payloads — the engine decrypts before applying), and the OFFLINE replica's full log is scanned with every sealed envelope opened in-memory via `decryptEnvelope` (plaintext passes through). The judgment is V4's byte for byte — `scripts/lib/log-refs.ts`, the complete created set, legitimacy arms (later-created, trashed) unflagged. `--apply` rewrites the replica ONLY (the live relay.db never rides this script — the swap is a stopped-container copy): one transaction deleting the ghost rows, `restore_epoch` bump, snapshot/derived drops, survivor envelopes byte-compared (encryption-agnostic deletion — survivors must be byte-untouched), verify = a fresh keyed re-scan finding zero ghosts. Both-direction guards: a quarantined envelope absent from the offline copy aborts (stale replica — refresh the backup) and quarantined missing-refs outside the parity-pinned extractor are UNKNOWN (reported, aborting, never guessed). Requires `--data-dir` (no env default — a bare run can never land on a live stack) + `--server`/`--workspace`/a USER credential. e2e at `apps/server/test/sweep-reference-ghosts-keyed.test.ts` |
| `migrate-class-delete.mts` | B | the classes-gallery batch: the retired `class.delete` op (family bases → `workspace.feature.set {enabled:false}`, other system classes → `object.update {active:false}`, user classes → `object.delete`, locked/orphan deletes dropped) + stored `object.delete` envelopes addressed at class nodes re-routed the same way. The old op tombstoned `class_member_set`; the rewritten ops deliberately do NOT — a rebuilt store keeps memberships the old world stripped (membership rides). `--db` points at the relay (dry-run default); snapshots dropped + server derived DBs removed + `restore_epoch` bumped. NO MIXED WINDOW: the new server rejects `class.delete` outright — stack down → new images → migration → restart. LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired op's rejection + the new fixtures (`object-update-active.json`, `object-delete-class-routing.json`) |
| `migrate-url-source-binding.mts` | A | the url seed change: the `url` binding row moves from weblink-only to the `source` family base — one appended `class.property.set {classId: <source>, propertySchemaId: <url>}` per workspace whose converged rows carry the url schema without a source binding (the weblink row stays — own-first resolution). A stored schema whose scope still drifts from the global seed (a pre-`migrate-seed-scope-flips` row) clears scope FIRST in the same ingest (`propertySchema.update {scopeClassIds: null}`), else the R5 dead-config check rejects the binding. No lockstep gate — ordinary config ops every port already applies; flows to devices through ordinary catch-up (no restart/epoch) |
| `migrate-class-parentless-role.mts` | A | the class-level parentlessRole render contract: one appended `class.update {classId, parentlessRole: "block"}` per seed-flagged class (`SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK`, 14 classes) whose converged row does not carry the flag. `meeting`/`birthday` are deliberately absent — they inherit through `event` via the extends closure (the effective flag derives). **LOCKSTEP GATE: run only after the GTK (schema v22) + Flutter (schema v38) ports ship the payload acceptance** — a pre-batch server's ingest rejects the unknown key; the slice's redeploy doubles as the restart that rehydrates the server's derived store. Flows to devices through ordinary catch-up (no epoch bump — Path A append) |
| `migrate-source-library-roster.mts` | A | the source-library roster: live workspaces converge to the task-3/4/5/6 seed state in one pass — nodes classed `paper` (…0025, withdrawn) get `class.unassign {paper}` + the re-issued `object.create` add carrier `classIds: [journal_article]`; the renamed classes' titles rewrite by `class.update` content, GATED ON THE EXACT OLD TITLE ("Article"→"Journal article" …0026, "Web link"→"Web page" …0034, "Movie"→"Film" — any other title is a user rename: reported as a skip, never clobbered; UUIDs unchanged, saved query ASTs survive); drifted workspaces get the task-6 materialization, data-driven from the manifests and existence-checked per row (missing seeded class nodes + extends, the pool property schemas + spec `bindTo` rows — the `bind: false` pool fields excluded per: scoped to source, no base binding row, `SYSTEM_SOURCE_CLASS_BINDINGS` only, `SYSTEM_EXTRA_CLASS_BINDINGS`, `SYSTEM_SOURCE_CLASS_BINDINGS`, the `SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES` flips after the rows exist). Missing seeded EXTENDS edges of the source family (web_page→source was the live case) heal via `class.setExtends` with exactly the seeded parent set — the deploySystemClass ensure shape, before the binding rows; planned bindings are R5 pre-checked at plan time (a runParents override carries the post-heal closure); the built envelopes are additionally TEST-APPLIED IN ORDER against the scratch store BEFORE ingest — a poison envelope (e.g. `class.unassign`'s inline-content lock) aborts with zero writes. `--all` supported; verify = fresh scratch replay (zero StoreError) + read-back assertions incl. the pre-rename saved query view still matching migrated nodes (review focus #5). No lockstep gate — ordinary config ops; the scratch companion is `scripts/migrated-verify/seed-source-roster-scratch.mts` (hard-refuses any `--data-dir` outside /tmp) |
| `migrate-authors-to-text.mts` | A | the authors retype: the `authors` schema (…0012) flips object-multi → text-multi and its object {nodeId} values rewrite to "Family, Given" strings (familyName …0022 + givenName …0021, title-content fallback, element metadata verbatim), each SAME ref copied to `linkedAuthors` (…0006-…0001) so the people-graph backlinks survive. ONE ORDERED INGEST per workspace, flip-FIRST: (1) linkedAuthors adds (object values under the untouched object linkedAuthors schema), (2) the schema flip — a `propertySchema.create` UPSERT, the ONLY wire path that changes a schema's type (`propertySchema.update` carries no type; every other stored column — scope, options, filter, render flags — rides verbatim), (3) the value rewrites (strings validate against the now-text schema; each reuses its PG5 element id — an in-place LWW swap — or its positional idx). The planned values-before-flip order is IMPOSSIBLE: one-shape-per-type validation rejects a string under an object schema, so a replay would throw — flip-first is the sanctioned fallback and preserves the invariant (no replay ever validates an object value against the text schema; validation runs on incoming writes only, and a text schema still ACCEPTS a {nodeId} shape, so kept broken refs — deleted targets — converge without blocking). Broken/title-less refs KEEP their value, reported line by line; saved views carrying a property condition on …0012 are enumerated (they keep matching by UUID but read name-strings — meaning-flip report, no writes). Dry-run default; the built envelopes are TEST-APPLIED IN ORDER before ingest (dry run included); verify = fresh [pre-migration snapshot + migrated tail] replay from a clean store (zero StoreError) + read-back assertions. Idempotent — a second run plans nothing. No lockstep gate — text is an original wire type and the ops are ordinary `property.set`/`propertySchema.create`; the scratch companion is `scripts/migrated-verify/seed-authors-scratch.mts` (hard-refuses any `--data-dir` outside /tmp); the review-focus-#1 replay test lives at `apps/server/test/migrate-authors-to-text.test.ts` |
| `migrate-mention-custom-label.mts` | B | the no-stored-link-text ruling (the breadcrumb "Untitled" bug generalized): the mention token's captured `text` + `displayText` override retire; ONE optional `customLabel` is the only stored text (the visible text computes: customLabel ?? the target's current display name). `object.create`/`object.update`/`class.create`/`class.update` payloads rewrite in place (displayText → customLabel; text stripped; quote/heading children recursed); every rewritten payload re-validates through the strict schema; the newest snapshot's `node.content` bytes get the same token rewrite + `reindexAllSearch` rebuilds the FTS rows (a bare mention now indexes its target's resolved name) + `restore_epoch` bumped. Self-detecting idempotency (a clean log plans nothing) — no schema_meta marker, a per-script invocation behind the lockstep gate (not in migrate-pending's registry). **LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired keys' rejection + `customLabel` acceptance (the `mention-custom-label.json` fixture)** — a pre-batch client rejects the rewritten envelopes and its sync stalls. Defaults to EVERY workspace in the relay; `--workspace` restricts |
| `migrate-repair-parent-order.mts` | B | the out-of-order `object.create` audit: a bulk-import session's racing batches left child creates whose `parentId`'s first create appears LATER in the log — the tolerant hydration (skip-on-StoreError) self-healed via the import's idempotent re-create cascade, but STRICT log-order replay fails ("object.create: parent … does not exist"), blocking every Path A migration's pre-ingest replay gate. Repair: the offending create payloads rewrite IN PLACE (`parentId` stripped — a parentless create is always legal, the date-chain lock's self-heal shape), then ONE appended `object.move {objectId, parentId}` per child at the tail (deterministic UUIDv5 envelope ids — insert-idempotent re-runs; tail HLC wins the parent LWW). Move targets come from the CONVERGED tree (the server derived DB), never blindly from the payload; a child the converged projection holds parentless gets NO move. **MOVE-GUARD PREFLIGHT: a bare move cannot restore an edge under a class/embedded-block parent** — the owner-2026-10-26 treat-as-main-on-first-parenting law makes the move acquire the standalone claim (rejected under non-page parents), so the scan classifies every planned move through `rendersWithDocumentChrome` and `--apply` refuses to write when any move is dirty (live case: 60 of 61 offenders parent embedded blocks — the script shipped as the diagnosis harness; the log repair for those needs a different shape, e.g. parent-first resequencing). A snapshot lacking a move-referenced node is backed up + DELETED (strict snapshot+tail replay would throw against it) — full replay is the slow correct path. `--apply` enforces the stopped server (/:8377 health probe + a relay write-lock probe; the port probe skips `--data-dir` under the OS temp dir). Backup `relay.db.bak-YYYYMMDD-HHMMSS` in the data dir; `restore_epoch` bumped; verify = the strict scratch-replay gate (zero StoreError) + parent read-back + a zero-offender re-scan. Also scans `--all` workspaces: the test workspace carries 113 date-chain offenders (parentless `isEmbedded:false` day/month creates) whose moves replay clean — repairable today, deferred with the live decision. Dry-run default; e2e at `apps/server/test/migrate-repair-parent-order.test.ts`. **2026-10-26 follow-up (the resequence ruling, option 1):** the strip+move preflight refusal above is LAW — an embedded block can only receive a block parent AT BIRTH, so `migrate-resequence-parent-order.mts` repairs ORDER instead of payloads: the minimal window covering every offender + its ancestor chain up to the entry roots, a stable topological sort inside it (Kahn, min-heap on original seq), and a seq PERMUTATION strictly inside the window range (outside seqs untouched — below-window snapshot split points stay exact). Offenders whose CONVERGED parent is parentless get a strip-only rewrite (no ordering constraint); converged-parent mismatches block. **Rehearsal-discovery: the conformance quarantine** — the tolerant hydration masked 29 more never-applicable envelopes (move/update write-time guard breaches the converged tree already superseded, `property.set` invalid-uuid/dead-ref payloads, `class.setExtends` lock breaches); the quarantine diagnoses the post-reseq tail (tolerant replay, every failure collected) and DELETES them (repair-log-conformance V3's precedent, generalized — a thrown envelope is atomic and the derived authority proves it applied nowhere). Verify = strict scratch-replay (ZERO StoreError throws — the pre-ingest gate) + zero-offender re-scan + a parent/embedding authority gate over every offender child and every quarantine-touched node, cross-checked against the frozen derived DB (strip-only children gate parent only — their derived embedding is a tolerated-skip artifact). Snapshots with up_to_seq inside/after the window backed up + dropped; `restore_epoch` bumped for every workspace with an envelope in the window (a seq permutation invalidates in-window cursors). Live run 2026-10-26: window [1021730..1034454], 12725 envelopes, 60 candidates + 1 strip-only, 29 quarantined, gate green |
| `migrate-resequence-parent-order.mts` | B | see the `migrate-repair-parent-order.mts` follow-up above — the resequencing migration proper: stable topological reseq of the racing window, conformance quarantine, authority-gated verify. e2e at `apps/server/test/migrate-resequence-parent-order.test.ts` |
| `migrate-seed-pins.mts` | A | the seed pin sets declaration (2026-10-27, amended 2026-10-30 and 2026-11-02): the domain manifests pin the source base family (authors/citekey/doi/linkedAuthors/publicationDate/url — pmid/pmcid join 2026-11-02, the resolver's PubMed support + the full Zotero alignment; live rows converge by migrate-pmid-property.mts / migrate-zotero-full-alignment.mts, whose pin patches this script's manifest-derived plan also derives; an already-pinned row is never re-planned), the meeting family's location (meetingDate's pin retired with the property — the meetingDate retirement slice), and the task family's taskStatus/taskScheduled/taskDeadline — everything else seeds unpinned. Live workspaces whose binding rows predate the declaration converge by APPENDED `class.property.set {pinned: true}` envelopes (Path A — fresh ids/HLC at the log tail, NO epoch bump; a snapshot built before the append embeds pin-less rows but every hydration path catches up the tail on top of it, and the next server snapshot rebuild derives the pins). The target set is DERIVED from the same manifests the seeds consume (no second list); an existing row already pinned is never re-planned, a MISSING row is skipped (reported — the applier ensure / web self-heal authors it with the pin; e.g. the task family in a tasks-feature-off workspace). Idempotent (a second run plans nothing); dry-run default; backup + `RelayStorage.ingest` + read-back/scratch-replay verify. e2e at `apps/server/test/migrate-seed-pins.test.ts`. **LOCKSTEP GATE: run only after the GTK/Flutter ports accept the `pinned` key and the CLI bumps its vendor pin** (checked 2026-10-27: the GTK `ClassPropertySetPayload` is extra="forbid" without the field, Flutter's payload builder carries `active` only, the CLI's vendored notees predates the machinery — a pre-batch client rejects the appended envelopes and stalls). Not in migrate-pending's registry (per-script invocation behind the gate, the migrate-mention-custom-label precedent) |
| `migrate-meeting-date-retirement.mts` | A | the `meetingDate` property retirement (2026-10-30): the class-local date duplicate (…0003-000000000007, "Meeting date") withdraws from the seed manifest — a meeting IS-A event and already carries the inherited `eventDate` (…0003-…0010) through the extends-aware binding resolution. Live workspaces converge by APPENDED envelopes riding ONLY the three-client op intersection (`property.assign`/`unassign`/`empty` are TS-only today — the ports skip them with a warning): (1) `property.set` copies each meetingDate value VERBATIM onto the empty eventDate slot (a valued eventDate wins — the meetingDate value STAYS and the node is reported, never silently dropped; multi-element nodes likewise report), (2) `property.unset` (positional, by idx — the deterministic positional element id is not a UUID) removes each surviving meetingDate value, (3) `property.unassign` drops the node-level declaration where one exists (TS-only state; ports no-op it), (4) `class.property.unset` removes the (meeting, meetingDate) binding row, (5) `propertySchema.delete` soft-deletes the schema (active = 0 — out of every list/picker surface; the row stays so history validates, the no-active-filter rule). The built envelopes are TEST-APPLIED IN ORDER on a throwaway scratch store BEFORE ingest — an eventDate-copy rejection (a node whose class closure misses the event scope) drops the copy AND its removal (nothing is lost), reported as a KEEP line. Idempotent (a second run plans nothing; conflicts re-report deterministically); dry-run default; backup + `RelayStorage.ingest` + read-back/scratch-replay verify (no live meetingDate value outside the reported conflicts, no declaration, no binding, the schema row present at active = 0). e2e at `apps/server/test/migrate-meeting-date-retirement.test.ts`. **LOCKSTEP GATE: confirm the RELEASED GTK/Flutter versions parse `propertySchema.delete`** (checked 2026-10-30 against the sibling checkouts — all three appliers implement the op and it ships the `property-schema-delete.json` fixture; the assignment family stays TS-only but no port ever stored assignment rows, so the unassign envelopes are harmless no-ops there). Not in migrate-pending's registry (per-script invocation behind the gate, the migrate-seed-pins precedent) |
| `migrate-display-template.mts` | A | the displayTemplate seed declaration (2026-10-29, the citekey-centric slice): the domain manifest (`SYSTEM_CLASS_DISPLAY_TEMPLATES`) declares `source`'s `"@{{citekey}}"` header template + the seven media-type opt-outs (`""` — film, tv_broadcast, audio_recording, radio_broadcast, podcast, video_recording, book). Live workspaces whose class rows predate the declaration (a NULL `class.display_template` column) converge by APPENDED `class.update {classId, displayTemplate}` envelopes (Path A — fresh ids/HLC at the log tail, NO epoch bump; a pre-append snapshot embeds template-less rows but every hydration path catches up the tail on top). The target set is DERIVED from the same manifest the seeds consume (no second list). STRICTLY NULL-ONLY: a target plans an append ONLY when the converged column IS NULL — the manifest value is written INCLUDING the "" opt-outs, and a non-NULL column (a user-set template OR a user-set "" opt-out) is NEVER overwritten (the plan compares against NULL, never against the manifest value); a class-less target is skipped (reported — the applier ensure / web self-heal authors it). Idempotent (a second run plans nothing); dry-run default; backup + `RelayStorage.ingest` + read-back/scratch-replay verify (every planned row equals its manifest value). e2e at `apps/server/test/migrate-display-template.test.ts`. **LOCKSTEP SHIPPED 2026-10-29** (TS reference + GTK schema v24 + Flutter schema v40 — SCHEMA.md carries the shipped marker; every port accepts the `displayTemplate` key). Not in migrate-pending's registry (per-script invocation behind the gate, the migrate-seed-pins precedent) |
| `migrate-url-type-to-text.mts` | B | the `url` property-type retirement (2026-10-28): the dedicated `url` type retires into `text` — the seeded `url` property (…0000-000000000024, source family, pinned) SURVIVES by name/uuid as a `text` schema; the strict enum rejects `url` outright, so stored `propertySchema.create` payloads carrying it rewrite IN PLACE (seq/id/HLC untouched; every other payload key untouched). NO compensation envelopes: legacy url values are plain strings — legal text values — so no value rewrite (clients mint carrier blocks on first edit instead); stale snapshots byte-patched the same way + `restore_epoch` bumped. Self-detecting idempotency (a clean log plans nothing) — no schema_meta marker, a per-script invocation behind the lockstep gate (the migrate-unified-datetime precedent); excluded from migrate-pending's registry like migrate-mention-custom-label. **LOCKSTEP GATE: run only after the GTK/Flutter ports ship the retired enum value's rejection + the seeded url property as `text`** — a pre-batch client rejects the rewritten envelopes AND re-issues the seed schema with the retired type, so its sync stalls until updated. Dry-run default; `--data-dir`/`--workspace`/`--apply`; verify = rewritten envelopes re-validate through the strict payload schema + fresh full-log scratch replay (zero StoreError) + no `property_schema` row carries `url` (the seeded url row is `text`) + before/after per-schema authored value counts |
| `migrate-project-property-seed.mts` | A | the `project` property seed (2026-10-28): the task→project membership relation joins the seed manifest (…0003-000000000012 — object/multi/filter `["project"]`/global/hideWhenEmpty, the class-local binding row on `task`) — one appended `propertySchema.create` + `class.property.set` per workspace whose converged rows carry neither (the binding alone when the schema already exists). A stored schema whose scope drifted from the global seed clears scope FIRST in the same ingest (`propertySchema.update {scopeClassIds: null}`), else the R5 dead-config check rejects the binding (the migrate-url-source-binding precedent); attribute drift on an existing schema is reported, never touched; a workspace without the task class node is skipped (the web ensure self-heals the whole family). No lockstep gate — ordinary config ops every port already applies; flows to devices through ordinary catch-up (no restart/epoch). e2e at `apps/server/test/migrate-project-property-seed.test.ts` |
| `migrate-pmid-property.mts` | A | the `pmid` property seed (2026-11-02, the resolver's PMID support): the PubMed identifier joins the source base family (…0006-000000000056 — text, scoped `[source]`, PINNED per the 2026-10-27 roster amendment) — one appended `propertySchema.create` + `class.property.set {pinned: true}` per workspace whose converged rows carry neither (the binding alone — with the pin — when the schema or the pinned row already exists). A stored class-local scope that excludes source converges to `[source]` FIRST in the same ingest (`propertySchema.update`), else the R5 dead-config check rejects the binding; a stored GLOBAL scope is wider than the seed but legal — reported, never touched; attribute drift on an existing schema is reported, never touched; a workspace without the source class node is skipped (ensureCitationFamily self-heals the family). No lockstep gate — the schema/binding/pin ops every port already applies (the pinned key shipped with the 2026-10-27 pins slice); flows to devices through ordinary catch-up. e2e at `apps/server/test/migrate-pmid-property.test.ts` |
| `migrate-zotero-full-alignment.mts` | A | the full Zotero field alignment (2026-11-02): the 31 source pool properties (…0006-…000000000057–…075 — `pmcid` pinned onto the base family alongside `pmid`, mirroring migrate-pmid-property exactly; the other 30 text pool fields scoped `[source]`) AND the emptied skip list — every type-class's COMPLETE Zotero field set binds via `SYSTEM_SOURCE_CLASS_BINDINGS` (the full-alignment manifest slice added `videoRecordingFormat` to tv_broadcast/tv_series and kept `libraryCatalog` off bill — no such Zotero field, never invented; the full-schema spot check guards the manifest). Live workspaces converge by APPENDED envelopes: one `propertySchema.create` (seed shape at the reserved id) + one `class.property.set` per missing binding row, schema-first per property, all in the same ingest; a stored class-local scope excluding source clears FIRST (`propertySchema.update`, the pmid precedent); an existing UNPINNED pmcid source binding converges with the pin patch; attribute drift is reported, never touched; the `source` class node absent → base rows skipped (ensureCitationFamily self-heals), pool schemas + per-class bindings still converge; a binding row is NEVER authored for a class whose extends closure can't reach the schema's scope (R5 dead-config) — an undeployed class node is reported + skipped. The batch table is DERIVED from the domain manifests at module load (never hand-copied — manifest drift fails loudly); the plan reads a SCRATCH derived store (snapshot + tail, the server-hydration shape); every envelope validates through the protocol zod schemas before insert. Idempotent (a second run plans nothing); dry-run default; `--apply` via `RelayStorage.ingest` OR the live-stack path `--apply --server http://localhost:8377` (`POST /api/admin/append`, operator key — the server's own stores converge before the response); verify = read-back + fresh scratch replay of the tail (zero StoreError, rows present). No lockstep gate — `propertySchema.create` / `class.property.set` (+ the `pinned` key) are ops every port already applies; the GTK/Flutter check ran same-slice: neither client carries the bibliographic pool slice (class UUIDs + extends only), so the rows converge through the log. e2e at `apps/server/test/migrate-zotero-full-alignment.test.ts` |
| `migrate-task-status-default.mts` | A | the task Status default (2026-11-02): the Status schema (…0003-000000000001) seeds `defaultValue` = the Pending option id (…0004-000000000009) — the task class supplies "Pending" as a DERIVED read (never materialized), so removing the class drops an unchanged status automatically and the clients stopped authoring it (the web cycle's assign arm; the calendar reopen path keeps its write — it must shadow an authored Done row). Live workspaces converge by APPENDED envelopes planned from a scratch derived store: (1) `propertySchema.update {defaultValue}` per workspace whose Status schema lacks the stored default (a workspace whose Pending option was deleted still gets it — the read-side option-membership rule simply never derives it), (2) `property.unset {idx: 0}` per authored Status row whose value equals the Pending option id (display-identical to the new derived default; any other value is never touched). No lockstep gate — `defaultValue` on `propertySchema.update` and `property.unset` are existing keys every port already applies; flows to devices through ordinary catch-up (no restart/epoch). Dry-run default; backup + `RelayStorage.ingest` + read-back/scratch-replay verify; idempotent (a second run plans nothing). e2e at `apps/server/test/migrate-task-status-default.test.ts` |
| `migrate-query-ast-v2.mts` | B | the query-AST v1 → v2 grammar bump (2026-11-03): the 64-variant flat condition union folds into the 6 parameterized types (member family × op × target-mode axes, content/name/property/date/nodeField — comparator and target mode orthogonal on the wire). `version: 1` is rejected outright by the strict schema, so every stored v1 AST rewrites IN PLACE through the pure mapping (`scripts/lib/map-query-ast-v1-v2.ts`): `object.create`/`object.update` `contentAst` query tokens (a token already v2 passes through; foreign loose-union shapes are reported — and fail loud under `--apply` — naming the envelope + path) PLUS the server coordination rows in the same relay.db (`node_view.query_ast`, `workflow_rule.criteria`), each re-validated (strict schema parse + a store-free trial `compile()`) before the write. Every rewritten envelope re-validates against the strict v3 envelope + payload schemas BEFORE the write; backup first (`relay.db.bak-<ts>`, quick_check), stale snapshots + server derived DBs dropped, `restore_epoch` bumped per workspace, `schema_meta` marker `query_ast_v2_migration_v1`. NO MIXED WINDOW (the migrate-is-embedded class): the old server/web reject v2 and the new ones reject v1 — stack down → new images → migration → restart. Device mirrors: the web color-group ASTs migrate at load; the section-views localStorage mirror drops v1 rows (re-hydrates from the migrated server). LOCKSTEP GATE: run only after the GTK/Flutter ports bump their fixture lists (the `query-ast-v2.json` fixture — both carry `queryAst` opaquely today, so the lockstep arm is the fixture-list + a parse-through check). e2e at `apps/server/test/migrate-query-ast-v2.test.ts` |
| `migrate-contact-properties.mts` | A | the contacts family property seed (2026-12-02, contacts-management slice 1): the six contact-channel schemas at the new …0005- property block — multi text `email`/`phone`/`address` + single text `website` bound to the `agent` base (person/organization inherit through extends), `jobTitle` + the multi object `worksAt` relation (`targetClassFilter: [organization]`) on `person`; email/phone PINNED + node-row-previewed per the amended rosters. Live workspaces converge by APPENDED envelopes: one `propertySchema.create` (seed shape at the reserved id, scoped to the bound class) + one `class.property.set` carrying the seed's flags per missing row, schema-first per property, all in the same ingest; a stored class-local scope excluding the bound class converges to `[bindClass]` FIRST (`propertySchema.update`, the pmid precedent); an existing binding row missing a seed-declared flag converges by the one-directional patch (seed-true flags only — a user-set flag the seed does not declare is never cleared); attribute drift on an existing schema is reported, never touched; a bound-class node absent (`agent`/`person`) skips that class's rows (the web `ensureContactFamily` self-heals on contacts-hub entry). The batch table is DERIVED from the domain manifests at module load (the …0005- block scan — manifest drift fails loudly); the plan reads a SCRATCH derived store (snapshot + tail, the server-hydration shape); every envelope validates through the protocol zod schemas before insert. Idempotent (a second run plans nothing); dry-run default; `--apply` via `RelayStorage.ingest` OR the live-stack path `--apply --server http://localhost:8377` (`POST /api/admin/append`, operator key); verify = read-back + fresh scratch replay of the tail (zero StoreError, schemas + flagged binding rows present). No lockstep gate — `propertySchema.create` / `class.property.set` (+ the `pinned`/`showInNodeRows` keys) are ops every port already applies; the GTK/Flutter/CLI seed-manifest check ran same-slice: no sibling manifest carries the contacts slice (the family ensures they materialize locally are task/card/source-creator only), so the rows converge through the log. e2e at `apps/server/test/migrate-contact-properties.test.ts` |
| `migrate-seed-class-creates.mts` | A | the seed-convergence repair (2026-12-10, the seed-parity hardening): re-authors the seed `class.create` / system-page `object.create` envelopes a workspace's log LOST — a prune below an unchecked watermark, a poisoned restore lineage (the live incident: the seeded class NODES absent from every restore baseline while membership/schemas/extends survived in the log). The plan is the domain's `planSeedSweep` over the seed manifest — exactly the missing pieces, in the platform seed's own sequence (the everything-missing plan is byte-identical to `buildSystemSeedEnvelopes`, pinned in the domain suite). Title adoption: the quarantined rename history (the last `object.update` contentAst per class id) rides the create's `contentAst` — a re-seeded class KEEPS its renamed title (the applier's conflict arm would otherwise clobber it); a class whose node exists elsewhere is declared title-less/icon-less (`declareOnly` — nothing clobbered); archived-by-default classes archive only on a genuinely fresh create. **A "content"-class migration run through a keyed client** (the CLI's `openLocalWorkspace` — the scratch builders are blind to sealed content by design): `submitEnvelope` per envelope through the one write path, sealed, so the server projection converges before the response; the local wipe → re-sync is the verification (the plan must report converged). Idempotent (a second run plans nothing); dry-run default. No lockstep gate — no new op; the sweep is the seed sequence filtered. e2e: the Notas repair (770 envelopes; fresh-replay converged, renamed titles preserved) |
| `migrate-citekey-derive.mts` | A | the derived-citekey cutover (2026-12-02, SCHEMA.md "Citations — citekey authority"): flips a workspace from the LEGACY citekey authority (stored values authoritative; the watcher mends drift) to the DERIVED authority (`citekeyAuthority: "derived"` in the sources settings — an unpinned citekey computes on read; a pinned citekey is the authored override riding the reserved per-value `pinned: true` metadata). DRY RUN = the legacy inventory (the domain's `buildLegacyCitekeyInventory` — the same classification the golden corpus pins): every source-family member reads pinned / unpinned-match (stored == derivation — a cache candidate, ignored) / conflict (stored != derivation — the owner decides per row) / unkeyed / no-derivation, the conflict table printed with both values. `--apply` writes one value-preserving `property.set` per PIN decision (the stored value rewritten with `metadata: {pinned: true}`) then ONE `workspace.feature.set` carrying the read-modify-merged settings with the flag; RESET decisions write nothing — **no property value is ever deleted** (the stored rows are the rollback), and `--apply` REFUSES while any conflict lacks a `--decisions <file>` entry (`{ "<nodeId>": "pin" \| "reset" }`, unknown ids fail loud). `--rollback` writes the settings WITHOUT the flag (the legacy authority resumes over the retained rows). A "content"-class migration (it reads titles/authors/dates to derive) — a keyed workspace refuses and routes through a keyed client. No lockstep gate — `property.set` (with `metadata`) and `workspace.feature.set` are ops every port already applies; the DERIVED READ itself is client-side (the web engine shipped this slice; the GTK/Flutter derived reads replicated the citekey-derive.json vectors 2026-12-02 — `clients/gtk/src/notees_gtk/core/citekey{,_derive,_library}.py` and `clients/flutter/lib/domain/services/citekey{,_derive}.dart`, both suites consuming the same golden files in place — so the flip is unblocked for their users too). Backup + `RelayStorage.ingest` + read-back/scratch-replay verify (the flag reads back; every stored row retained). Planner e2e at `scripts/migrate-citekey-derive.test.mts`. Not in migrate-pending's registry (per-script invocation, the migrate-seed-pins precedent) |
| `migrate-attachments-global.mts` | A | the attachments scope flip (2026-12-02, the file-drop attach slice — amends the 2026-10-20 seed-scope audit's local ruling): dropping a file on ANY node attaches it through the seeded `attachments` property, so the schema (…0000-000000000011) seeds GLOBAL (absent `scopeClassIds`; the source binding row stays — bindings are per-class config). Live workspaces converge by one appended `propertySchema.update {scopeClassIds: null}` per workspace whose converged row is still local. The plan reads a SCRATCH derived store (snapshot + tail, the server-hydration shape); the envelope validates through the protocol zod schemas before insert. Idempotent (a second run plans nothing); dry-run default; `--apply` via `RelayStorage.ingest` (restart the sync server after, the appended-log rehydrate). No lockstep gate — `propertySchema.update` + the nullable `scopeClassIds` key (fixtures property-schema-update-fields.json / property-schema-scope.json) are accepted by every port since the property-scope batch; the GTK/Flutter/CLI seed-manifest check ran same-slice: no sibling manifest carries the attachments schema (Flutter's local seed is the source-creator slice only, GTK authors no base seed envelopes), so the flip converges through the log. The migrate-seed-scope-flips shape, single schema |

All scripts: **dry-run by default**, `--apply` to write, `--data-dir` +
`--workspace` flags (the owner workspace id is the default). Run via
`pnpm --filter @notees/server exec tsx ../../scripts/<name>.mts` from the repo
root.

**The live-stack apply path (recommended since 2026-11-02):**
`--apply --server http://localhost:8377` posts the batch to the sync
server's `POST /api/admin/append` (operator key from `api_key.txt` beside
`--data-dir`) — the ONE write path (relay ingest + derived apply), so the
server's own stores converge before the response: no restart, no
derived-cache wipe, no side-channel `relay.db` writes under a running
server. `migrate-pmid-property.mts` carries the reference implementation
(`appendViaServer`); new migrations copy the shape. The direct
`RelayStorage.ingest` mode stays for stopped/offline servers.

**Post-apply verification — `scripts/verify-migration.mts`**: reads the
migration's envelopes from the log (read-only; `--device <DEVICE>` names the
batch) and asks the RUNNING SERVER via `GET /api/admin/convergence` whether
those exact ids are applied — never probe `derived/*.db` with raw sqlite: a
live store may be served from a snapshot-restore temp file with a stub at
the derived path, WAL makes side reads racy, and a mistyped UUID literal
returns honest-looking nulls (all three burned the 2026-11-02 pmid
post-check while every layer had actually converged). The endpoint caps
`envelopeIds` at 100 ids per request (a protective bound) — the script pages
the check, ≤100 ids per request with the per-page `envelopes` maps merged
before the accounting, so a big batch neither drops its tail (false
"unapplied" FAILs) nor outgrows the URL (HTTP 431 on a 7k-id import). The
server's
`WorkspaceManager` self-heal sweep (20 s interval + `sweepNow`) converges
open derived handles after a DIRECT external append, so even the legacy
apply mode needs at most a restart nudge, never a cache wipe.

## 5. Coordination-state migrations: the share-envelope consolidation

Share/grant/confidential rows are relay COORDINATION state (never op-log
state), so their consolidation rides no log migration, no epoch bump, no
snapshot patch — the shape is the additive-table one:

1. **Additive schema first.** The unified `share_envelope` table (one row per
   share, all three kinds, CHECK constraints making invalid
   kind/subject/capability/artifact combinations unrepresentable, tokens
   digest-only) and the `share_audit` table are created alongside the legacy
   `share_tokens` / `node_grant` / `confidential_share` tables, which stay
   intact.
2. **Dual-write.** Every legacy write path (the old routes' storages) also
   writes the envelope in the same call — the sink is constructor-injected
   into `ShareStorage` / `AuthStorage`, so no route can forget it.
3. **Idempotent boot backfill.** Server start carries any legacy row the
   envelope lacks (correlation rides a unique `(legacy_source, legacy_id)`
   index + `INSERT OR IGNORE`): a re-run inserts nothing and records NO
   duplicate audit events. Per-kind invariant violations are reported in the
   backfill report, never inserted. `dryRun` reports counts without writing
   (the rehearsal the test suite runs).
4. **Read-compare.** `ShareEnvelopeStorage.compareWithLegacy` diffs the two
   stores field-by-field (placement, revocation, expiry, artifact presence);
   empty mismatch list = the old and new APIs read the same state. The
   consolidation suites assert it after mixed operations and across a reboot.
5. **Rollback = keep reading the old tables.** The legacy tables are never
   written destructively during the transition (dual-write is additive on
   both sides), so rolling back the read path restores the pre-consolidation
   behavior with zero data movement. The legacy tables retire only in a
   separate, reversible migration slice after a complete verification window
   — never as a side effect of the consolidation.
6. **Legacy plaintext links retire by revocation, never silent deletion.**
   The sealed-only migration reseals them client-side into replacement
   artifacts (mint replacement + revoke the predecessor, audit-chained via
   `replaces_id`); rows past the announced cutoff are revoked and listed to
   the owner. The server never reseals content itself — for keyed workspaces
   it cannot.
7. **The old-path retirement gate.** The legacy tables (`share_tokens`,
   `node_grant`, `confidential_share`) and the legacy alias routes retire
   ONLY in a separate, reversible migration slice, and only after ALL of:
   (a) a complete verification window — the boot backfill plus
   `compareWithLegacy` empty across reboots for the window's whole span,
   with dual-write active throughout; (b) every client reads the unified
   API (no shipped client calls the legacy list/inbox routes); (c) the
   legacy-plaintext register is empty of `pending-reseal` rows (resealed or
   cutoff-revoked); (d) a fresh backup of relay.db immediately before the
   drop (the reversibility story — restore the backup to roll back). The
   retirement slice drops the legacy tables and the alias routes together
   and removes the dual-write sinks; until it ships, the legacy paths stay
   live and byte-compatible.

The security contract the schema enforces (digest-only tokens, the audit
privacy column set, the honest write-guard boundary) lives in
[sharing-threat-model.md](sharing-threat-model.md).
