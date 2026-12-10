# Seed-convergence hardening — greenfield proposal

Date: 2026-12-10
Status: approved-in-principle by the owner ("fix, and make sure in the code that it
NEVER happens again — harden or do greenfield implementation of whatever is needed").

## The incident

The Notas workspace lost its seeded system-class **nodes** from every restore
baseline: a wipe-rebuilt projection (CLI rehydrate against the live relay,
verified twice) is missing **73 of 77** `SEEDED_SYSTEM_CLASSES` nodes
(`packages/domain/src/seeds.ts`) and all but one system page. Membership
(4,491 person rows), extends edges, 200 property schemas, binding rows — all
intact in the log. The user-visible symptom: no Person class anywhere a fresh
client looks, hence "no person nodes" (the members were classed all along).

The server's live projection still carries at least the six renamed classes
(the owner's Spanish title renames this morning — `persona`, `agente`,
`organización`, `fuente`, `informe`, `normativa` — were accepted into the log,
and the write path validates `object.update` with `requireNode`,
`apps/server/src/workspace-store.ts` `applyNow`), so the web client's
long-lived OPFS store keeps working day to day. Any new device, browser
profile, or wiped store restores the poisoned baseline and sees a gutted
workspace.

## Root cause (mechanism, not blame)

The op log is the authority; every projection is a wipe-rebuildable cache.
Three platform paths can drop or replace log head content, and **no seed-parity
check exists at any of them** (verified by code audit, 2026-12-10):

1. **Prune/compact** (`POST /compact?prune`, `relay-storage.ts:513-596`) drops
   log envelopes below the snapshot watermark with **no seed-manifest
   exemption**. Once the `class.create`/`object.create` head envelopes are
   pruned, the retained snapshot is the only source for them.
2. **Snapshot upload** (`PUT /snapshot/data`, `routes-relay.ts:293-476`) gates
   on exactly one check: the body parses as a derived store with ≥1 node row
   (`countSnapshotNodes`). A snapshot faithfully projecting a seed-less
   baseline passes; sealed uploads skip even that gate. It then **deletes the
   previous checkpoint** (`relay-storage.ts:420-433`), so a poisoned upload
   destroys the last good baseline. The client's upload-side quarantine guard
   (`packages/sync/src/sync-engine.ts:928-943`) is recent; older lineage
   predates it (the workspace sits at `restoreEpoch` 26).
3. **The hydration audit is one-directional** (`workspace-store.ts:121-140`,
   `AUDITED_CREATE_OPS`): every creation envelope *the log contains* must have
   its entity in the store. The inverse — *the log/store must contain what the
   seed manifest guarantees* — is never checked anywhere: not at upload, not
   at prune, not at `installImage`/clone (`workspace-store.ts:687-750`, SQLite
   magic + node-count only), not at hydration. `ensureSeeded`
   (`context.ts:237-273`) fires only for completely empty workspaces and skips
   keyed ones entirely.

Asymmetric write path (aggravator): membership adds ride a re-issued
`object.create` that bare-INSERTs into `class_member_set` with no class-node
existence check (`appliers.ts:556-566`), while `object.update` on the phantom
class 422s live but silently "pending-skips" on replay
(`workspace-store.ts:359-366`). So thousands of membership rows accumulate on
classes whose nodes exist only in some projections, with every convergence
signal green.

## The invariant (the greenfield piece)

**Seed parity is a first-class, checked platform invariant:**

> Every workspace's log (equivalently: its restore baseline) must contain the
> platform-fixed seed sequence for every entry of the current seed manifest —
> `SEEDED_SYSTEM_CLASSES`, `SYSTEM_PAGE_UUIDS`, their extends edges, property
> schemas, and binding rows. A projection that cannot derive a seeded entity
> from the log is *broken*, no matter how internally consistent it looks.

Consequences, by pillar:

### Pillar 1 — Gates: the loss can never propagate again (server)

1. **Snapshot-upload gate**: extend the sanity gate with a seed-parity probe —
   the uploaded image's `node` table must contain every seeded class id and
   system page id. Applies to sealed uploads too (today they skip the gate
   entirely). Failure → 422 naming the missing ids.
2. **Prune gate**: refuse to prune below a watermark whose retained snapshot
   fails seed parity (same probe).
3. **installImage/clone gate**: same probe on the source image before a
   clone/import becomes a workspace.
4. **Hydration audit, inverse arm**: post-hydration + incremental sweep check
   the store for every seeded id; violations latch `diverged` exactly like the
   existing canary.

### Pillar 2 — Convergence sweep: broken workspaces heal themselves

A deterministic sweep — *the seed sequence filtered to what is actually
missing*, authored through the normal write path:

- **Server-side (keyless workspaces)**: `ensureSeeded` grows a parity sweep:
  on workspace open, compute missing seed entries against the store and author
  the filtered seed envelopes platform-side (the `buildSystemSeedEnvelopes`
  stamp path already exists).
- **Client-side (keyed workspaces, web first)**: after sync bootstrap
  (caught-up only, never on an empty offline store), existence-check every
  seeded class/page and run the per-class deploy (`deploySystemClass` idiom —
  the machinery already exists in `apps/web/src/features/classview/systemClassDeploy.ts`)
  for the missing ones, plus the system pages.
- **Title/state adoption**: `class.create`'s applier preserves stored fields on
  conflict when the payload omits them (`appliers.ts:1682-1703` — absent
  `contentAst` never wipes a title). So the sweep authors a *title-less*
  declaration when the node exists somewhere in the fleet (adopt-current-state)
  and a *full seeded payload* only for genuinely absent nodes. The active bit
  is normalized to seed semantics per class (`SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES`
  stays archived; everything else un-archived) — one `object.update` where
  needed.
- Converged workspaces write **zero** envelopes (existence-checked per step),
  so the sweep is safe to run at every bootstrap and on every client.

### Pillar 3 — Repair of record: Notas (Path A migration)

`scripts/migrate-seed-class-creates.mts` (Path A conventions: dry-run default,
exact envelope plan printed, idempotent re-run): for the target workspace,
read the server's live class state per missing seed id, author the creates
(title-less where the node exists server-side — preserving the owner's
Spanish titles; seeded title where it does not), extends edges where missing,
the active-bit normalization, and the system pages. Submit through the normal
write path (keyed: encrypted with the cached workspace key). Verify by wiping
a local projection and rehydrating from the relay: 0 missing seed classes.

Known scar tissue, accepted and documented: the 10 pre-repair rename
`object.update` envelopes sort before the repair creates and quarantine on
fresh replay (their net effect is carried by the creates). **Deferred-apply**
(a sync-engine pass that retries NotFound ops after later envelopes create
their target, draining cross-batch) is the designed follow-up that would
retire this class of scar tissue fleet-wide; it is intentionally out of this
slice.

## Phases

1. This proposal (design record).
2. Pillar 1 gates + audit arm (server; no wire change — no fixture gate).
3. Pillar 2 sweep (domain filtered-seed builder; server keyless arm; web
   keyed arm; law-10 sibling-manifest check recorded).
4. Pillar 3 migration script + Notas repair (dry-run → apply → rehydrate
   verification).
5. Full gate, docs (SCHEMA.md seed-parity note, `docs/developers/migrations.md`
   row, runbook notes), changelog, redeploy (server + web images), publish
   follow-through.

## Out of scope

- Deferred-apply / cross-batch NotFound retry (follow-up slice).
- Rewriting the 10 scar-tissue envelopes (history is append-only).
- GTK/Flutter sweep ports: unnecessary for convergence (any single sweeping
  client heals the log for the whole fleet); recorded as a law-10 check.
