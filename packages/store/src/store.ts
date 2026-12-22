/**
 * Store: thin SQLite wrapper owning the derived-state database.
 *
 * Driver-agnostic: operates on any SqliteDB connection (see `./db.ts`)
 * injected as a StoreBackend — better-sqlite3 for server/CLI
 * (`Store.openFile`), sql.js for browser/WASM (`Store.open(sqljsBackend(...))`
 * from `./adapters/sqljs.js`). The backend re-opens connections on
 * restore/reset, which is adapter-specific (temp file vs exported bytes).
 *
 *  - apply / applyMany: validate -> idempotency check (applied_envelope) ->
 *    dispatch -> record; applyMany wraps everything in one transaction;
 *  - query helpers: getNode, children, backlinks, backlinksWithRollup,
 *    referencesWithRollup, resolveAlias / aliasNodesOf (the node-alias
 *    reads over the `aliased_node_id` column), search (FTS prefix-AND);
 *  - snapshot / restore: full-database bytes; the bytes carry their own
 *    user_version, so restore only re-applies connection-level setup;
 *  - reset: drop and recreate the schema at the same storage location.
 *
 * All write timestamps derive from envelope timestamps, never the wall
 * clock, so replayed logs converge to byte-identical databases.
 */

import type { ContentAst, Envelope, OpPayload, TextEdit, TextSplice, WorkspaceFeature } from "@notees/protocol";
import { isFamilyFeature, managedClassIds, SYSTEM_CLASS_UUIDS } from "@notees/domain";

import { applyEnvelope, scrubTrashTombstones, validateEnvelope, type ChangeSummary } from "./appliers/index.js";
import {
  CanonicalSnapshotError,
  canonicalSnapshotManifest,
  inspectCanonicalSnapshotDb,
  populateCanonicalImage,
  type CanonicalSnapshotManifest,
} from "./canonical-snapshot.js";
import { buildStoredTextMergeEdits, buildStoredTextSplice } from "./text-crdt-store.js";
import { inListChunks, type SnapshotStreamSource, type SqliteDB, type StoreBackend } from "./db.js";
import { betterSqlite3Backend } from "./adapters/better-sqlite3.js";
import { ALIAS_CHAIN_DEPTH_CAP } from "./edges.js";
import { getEffectiveProperties, getPropertyRowShells, type EffectiveProperty } from "./effective.js";
import type { PropertyRowShell } from "./property-shells.js";
import { visiblePropertyValueRows } from "./property-values.js";
import {
  dropSearchIndex,
  isSearchIndexQueryable,
  reindexAllSearch,
  searchNodes,
  searchNodesPage,
  searchSnippet,
  setSearchIndexDeferral,
  type SearchSnippet,
} from "./search.js";
import { rebuildAllNodeStats, setNodeStatsDeferral } from "./stats.js";
import { MoveGuardError, NotFoundError, StoreError } from "./errors.js";
import {
  NOT_FOUND_UNRESOLVED_DISPOSITION,
  dispositionErrorClass,
  extractMissingTargetId,
  isRemoteHaltError,
} from "./dispositions.js";
import {
  ALIAS_SOURCE_INDEX_DDL,
  CHILD_ORDER_CHILD_INDEX_DDL,
  LIST_READS_INDEX_DDL,
  migrate,
  RESOLVED_TARGET_INDEX_DDL,
  schemaSql,
} from "./schema.js";

/**
 * The app_meta key marking an UNCLOSED bulk replay window on disk. Written
 * and committed by beginBulk before any bulk work; cleared by the endBulk
 * tail (same transaction as the rebuild) or by the open-time heal. A
 * process that dies inside a window leaves the marker behind, and the next
 * Store.open runs the total tail before serving reads.
 */
const BULK_WINDOW_META_KEY = "notees:bulk_window_open";

/**
 * Primary-target NotFound miss: these appliers run requireNode(objectId) or
 * getNodeRow(cardId) as their first database read and have no subtree-scope
 * check when `keyId` is undefined. While that exact `node.id` is absent from
 * `node`, re-running applyEnvelope is guaranteed to throw the identical
 * NotFoundError before any other branch — so the drain may skip the retry
 * without changing apply order, dispositions, or pending_dependency columns.
 */
interface ParkedDrainEntry {
  envelopeId: string;
  envelope: Envelope;
  seq: number;
  lastError: string | null;
  missingTargetId: string | null;
  targetNodeId: string | null;
  skippedNow: boolean;
  removed: boolean;
}

/**
 * In-memory mirror of `pending_dependency` valid for ONE open transaction.
 * Never escapes the transaction that created it: within a transaction every
 * `pending_dependency` write goes through Store's park/drain statements, so
 * the mirror is exact and avoids re-SELECTing and JSON.parsing every parked
 * row after every cleanly applied envelope.
 */
interface DrainContext {
  initialized: boolean;
  entries: ParkedDrainEntry[];
  byId: Map<string, ParkedDrainEntry>;
  byTarget: Map<string, Set<ParkedDrainEntry>>;
  absentTargetIds: Set<string>;
  skippedCount: number;
  needsCompact: boolean;
  insertedCandidates: Set<string>;
}

function createDrainContext(): DrainContext {
  return {
    initialized: false,
    entries: [],
    byId: new Map(),
    byTarget: new Map(),
    absentTargetIds: new Set(),
    skippedCount: 0,
    needsCompact: false,
    insertedCandidates: new Set(),
  };
}

/**
 * Every path that can INSERT a row into `node` (`object.create`'s objectId,
 * `upsertClassNode`'s classId from class.create/class.update, and
 * `ensureTaskFamilyRows`'s task class id from workspace.feature.set). Only
 * present-turn changes of absent targets matter; deletes never invalidate
 * an absence. Over-listing candidates is harmless — verification always
 * re-reads `node` before unmarking an absent target.
 */
function noteNodeInsertCandidate(ctx: DrainContext, env: Envelope): void {
  const p = env.payload as Record<string, unknown>;
  if (env.opType === "object.create" && typeof p.objectId === "string") {
    ctx.insertedCandidates.add(p.objectId);
  } else if ((env.opType === "class.create" || env.opType === "class.update") && typeof p.classId === "string") {
    ctx.insertedCandidates.add(p.classId);
  } else if (env.opType === "workspace.feature.set") {
    ctx.insertedCandidates.add(SYSTEM_CLASS_UUIDS.task);
  }
}

function primaryTargetNodeIdOf(env: Envelope, missingTargetId: string | null): string | null {
  if (env.keyId !== undefined || missingTargetId === null) return null;
  const p = env.payload as Record<string, unknown>;
  if (
    env.opType === "object.update" ||
    env.opType === "object.text.merge" ||
    env.opType === "object.move"
  ) {
    return typeof p.objectId === "string" && p.objectId === missingTargetId ? p.objectId : null;
  }
  if (env.opType === "card.review") {
    return typeof p.cardId === "string" && p.cardId === missingTargetId ? p.cardId : null;
  }
  return null;
}

export interface NodeRow {
  id: string;
  workspace_id: string;
  /** Class identity bit (Revision 11): 1 = class node (always a root). */
  is_class: number;
  /** Embedding flag (Revision 12) for parented non-class nodes: 1 (the
   * default) = the node's content belongs to the parent's body — the Block
   * role, inline + block chrome; 0 = a standalone structural element — the
   * Page role, the main-children zone + document chrome when zoomed. Unread
   * for parentless nodes and classes. */
  is_embedded: number;
  parent_id: string | null;
  class_ids: string;
  tag_ids: string;
  name: string | null;
  content: string;
  icon: string | null;
  color: string | null;
  /** Wire node fields (the icon/color precedent): the asset node behind
   * the page cover/banner chrome and the main page a node alias points at
   * (many-to-one FROM the alias). NULL = unset. Mapped by object.update
   * (store schema v16). */
  cover_asset_id: string | null;
  banner_asset_id: string | null;
  aliased_node_id: string | null;
  /** The page subtitle in the core chrome (wire node field, store schema
   * v18) — uncapped plain text, NULL = unset. */
  description: string | null;
  /** Per-block list style (wire node field, store schema v23): "numbered" |
   * "alpha" | "roman", NULL = bullet (the default). Mapped by
   * object.create/update. */
  list_style: string | null;
  /** Class-level parentlessRole (store schema v32): "block" = parentless
   * members render in the Block role; NULL = "page" (the default). Mapped by
   * class.create/update on class rows (render contract, PC1 — no write-path
   * enforcement). */
  parentless_role: string | null;
  is_active: number;
  created_at: string | null;
  updated_at: string | null;
  created_by: string | null;
  updated_by: string | null;
  hlc_physical: number;
  hlc_logical: number;
  actor_id: string | null;
}

export interface RemoteDispositionRecord {
  envelope: Envelope;
  errorClass: string;
  dispositionKind: string;
  message: string;
}

export interface RemoteApplyItemResult {
  envelope: Envelope;
  summary: ChangeSummary;
  status: "applied" | "duplicate" | "parked" | "dispositioned";
}

export interface RemoteApplyOutcome {
  /** 1:1 positional with input envelopes (summaries carry parked/disposition markers). */
  results: RemoteApplyItemResult[];
  /** Every envelope cleanly applied during this call (direct + drain, in exact apply order). */
  applied: Array<{ envelope: Envelope; summary: ChangeSummary; fromDrain: boolean }>;
  /** Every disposition recorded during this call (immediate non-NotFound + drain-time). */
  dispositions: RemoteDispositionRecord[];
}

export interface RemoteFinalizeOutcome {
  applied: Array<{ envelope: Envelope; summary: ChangeSummary; fromDrain: boolean }>;
  dispositions: RemoteDispositionRecord[];
  drainedCount: number;
  terminalizedCount: number;
}

export interface PendingDependencyRow {
  envelopeId: string;
  workspaceId: string;
  envelope: Envelope;
  seq: number;
  missingTargetId: string | null;
  lastError: string | null;
  parkedGeneration: number;
}

export interface QuarantinedDispositionRow {
  id: string;
  workspaceId: string;
  opType: string;
  relaySeq: number | null;
  errorClass: string | null;
  dispositionKind: string | null;
  errorMessage: string | null;
  envelopeJson: string | null;
  legacyPartial: number;
  quarantinedAt: string;
  createdAt: number | null;
}

export interface SearchHit {
  nodeId: string;
  /**
   * The hit's ranking tier (0–3 direct · 4 first-parent-name · 5 alias ·
   * 6 fuzzy rescue · 7 property fan-out) — the machine signal that tells a
   * direct FTS hit from a degraded rescue arm. Roster: `RankedSearchHit` in
   * search.ts.
   */
  tier: number;
}

/** One memorization-card review history row (SCHEMA.md "Memorization
 * cards"): the derived projection of a `card.review` envelope. The state
 * snapshots parse back to `cardSrsStateSchema`. */
export interface CardReview {
  sessionId: string;
  grade: OpPayload<"card.review">["grade"];
  algorithm: OpPayload<"card.review">["algorithm"];
  stateBefore: OpPayload<"card.review">["stateBefore"];
  stateAfter: OpPayload<"card.review">["stateAfter"];
  reviewedAt: string;
}

/**
 * The class's own display template (store schema v36, SCHEMA.md — the
 * class.create/update displayTemplate payload): the raw registry column
 * read. NULL = absent (inherit), '' = the explicit opt-out, a non-empty
 * string = the template. The registry column is the ONLY projection —
 * unlike `parentless_role` the node row is not a carrier.
 */
export function getClassDisplayTemplate(db: SqliteDB, classId: string): string | null {
  const row = db.prepare("SELECT display_template FROM class WHERE id = ?").get(classId) as
    | { display_template: string | null }
    | undefined;
  return row?.display_template ?? null;
}

/**
 * The EFFECTIVE display template (extends-aware, the parentlessRole /
 * effectiveClassColor chain precedent): a class's own non-empty template
 * wins; its own '' is an explicit opt-out and STOPS (null, never inherits);
 * absent (NULL) walks the extends-ancestors NEAREST-FIRST (BFS over
 * class_extends, ties by class id) and the first non-NULL ancestor value
 * decides — a non-empty string inherits, an ancestor '' stops the walk
 * with null. No ancestor value at all = null.
 */
export function resolveEffectiveDisplayTemplate(db: SqliteDB, classId: string): string | null {
  const own = getClassDisplayTemplate(db, classId);
  if (own !== null) return own === "" ? null : own;
  const extendsStmt = db.prepare("SELECT parent_class_id FROM class_extends WHERE class_id = ?");
  const visited = new Set<string>([classId]);
  let frontier: string[] = [classId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const row of extendsStmt.all(id) as Array<{ parent_class_id: string }>) {
        if (!visited.has(row.parent_class_id)) {
          visited.add(row.parent_class_id);
          next.push(row.parent_class_id);
        }
      }
    }
    // Nearest level first; within a level the smallest id decides ties so
    // the read is deterministic on every replica (pure read, no clocks).
    next.sort();
    for (const ancestorId of next) {
      const value = getClassDisplayTemplate(db, ancestorId);
      if (value !== null) return value === "" ? null : value;
    }
    frontier = next;
  }
  return null;
}

export class Store {
  private db: SqliteDB;
  private readonly backend: StoreBackend;
  /**
   * The bulk replay window (beginBulk/endBulk): entered explicitly around a
   * full wipe-rebuild replay. While open, the appliers DEFER the two
   * derived-only maintenance families — node_stats (rebuildNodeStats only
   * records ids) and the search index (reindexNode/removeSearchIndexEntry
   * skip) — and endBulk rebuilds both from the final state in one pass.
   * Nothing in the appliers reads either table, so per-op apply semantics
   * (node rows, child order, edges, summaries) are untouched. The rebuilt
   * tables are the fixed point over the final state (the tail can differ
   * from the incremental path where that path left stale rows — documented
   * at stats.ts / search.ts — and heals them). Nesting is depth-counted;
   * endBulk always runs the maintenance tail (even after a mid-window
   * failure) so a torn window leaves the store with converged stats/search
   * for the applied prefix — never stale.
   */
  private bulkDepth = 0;
  /** True once an envelope was actually applied while the window was open —
   *  an empty window (a restart with zero new envelopes) skips the total
   *  tail entirely instead of rebuilding stats+search for nothing. */
  private bulkDidApply = false;
  /** The connection's synchronous level before the window (restored after). */
  private bulkPrevSynchronous: number | null = null;
  /** The connection's rollback-journal mode before the window (restored after). */
  private bulkPrevJournalMode: string | null = null;
  /**
   * Cached MAX(applied_envelope.seq) for recordEnvelope — see there. Null =
   * lazily read from the connection on the next record; invalidated on
   * connection swap (adopt/reset) since the new connection carries a
   * different table.
   */
  private appliedSeqCache: number | null = null;
  private cachedCanonicalManifest: CanonicalSnapshotManifest | null = null;
  private savepointCounter = 0;
  private closedFlag = false;

  /**
   * Low-level opening: wrap a backend's connections. A bare path string is
   * accepted for back-compat (legacy `new Store(path)` shorthand for the
   * better-sqlite3 file backend); prefer the `openFile`/`open` factories.
   */
  constructor(backend: StoreBackend);
  constructor(path?: string);
  constructor(backendOrPath: StoreBackend | string = ":memory:") {
    this.backend =
      typeof backendOrPath === "string"
        ? betterSqlite3Backend(backendOrPath)
        : backendOrPath;
    this.db = this.backend.open();
    migrate(this.db, this.backend.ftsModule);
    // Legacy `is_permanent = 1` trash rows (pre-retirement builds) are
    // derived-state garbage the log already superseded — sweep them at every
    // open (idempotent no-op on a healthy store).
    scrubTrashTombstones(this.db);
    this.healInterruptedBulkWindow();
  }

  /** Open a store over an explicit backend (e.g. the sql.js adapter). */
  static open(backend: StoreBackend): Store {
    return new Store(backend);
  }

  /** Open (or create) a file-backed store via better-sqlite3 (server/CLI). */
  static openFile(path = ":memory:"): Store {
    return new Store(betterSqlite3Backend(path));
  }

  /** Raw adapter handle (tests, migrations, debugging). */
  get database(): SqliteDB {
    return this.db;
  }

  /** True when the envelope id was already applied (idempotency). */
  hasApplied(envelopeId: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM applied_envelope WHERE id = ?").get(envelopeId) !== undefined
    );
  }

  // --- legacy local op log (migration / downgrade bridge) -----------------------
  //
  // Retained in schema for pre-separate-outbox migration and legacy downgrade
  // export. The engine's durable outbox lives in a separate SQLite store
  // (`SqliteOutboxPersistence`) outside projection lifetime and does NOT write
  // this table on normal enqueue. These methods serve `migrateLegacyLocalOpLog`,
  // `exportOutboxToLocalOpLog`, and rollback scripts.

  recordLocalEnvelope(envelope: { id: string } & Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO local_op_log (id, envelope, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(envelope.id, JSON.stringify(envelope), Date.now());
  }

  markLocalEnvelopesPushed(ids: string[]): void {
    if (ids.length === 0) return;
    const mark = this.db.prepare("UPDATE local_op_log SET pushed_at = ? WHERE id = ?");
    const now = Date.now();
    const run = this.db.transaction(() => {
      for (const id of ids) mark.run(now, id);
    });
    run();
  }

  /**
   * Open the bulk replay window. Callers wrap a FULL derived-store rebuild
   * (wipe + replay the log) in beginBulk/endBulk — the server hydrate path
   * and the sync engine's cold or epoch-change replay. Inside the window:
   *  - node_stats and search-index maintenance defer to endBulk's one-pass
   *    rebuild (the per-op cost that dominates a large replay);
   *  - synchronous drops to OFF and rollback journals move to MEMORY for the
   *    bulk window (the derived DB is disposable — wipe-rebuildable by design;
   *    a power-loss corruption is healed by deleting the file and replaying).
   *    OPFS otherwise pays a second file write for every journal page.
   *
   * TORN-WINDOW SAFETY: beginBulk writes the BULK_WINDOW_META_KEY marker to
   * app_meta and commits it BEFORE the durability settings change — so a process death
   * at any point inside the window leaves the marker on disk, and the next
   * Store.open runs the total tail (stats + search + marker clear) before
   * the store serves a single read. endBulk's tail also runs after a
   * mid-window APPLY failure, so within a process the tables never sit
   * deferral-stale either; the original error still propagates.
   *
   * Online (non-bulk) apply semantics are unchanged — the window must be
   * entered explicitly. Pair with endBulk in a finally; nesting is a no-op
   * except for the first begin/last end.
   */
  beginBulk(): void {
    if (this.bulkDepth > 0) {
      this.bulkDepth += 1;
      return;
    }
    this.bulkDepth = 1;
    this.bulkDidApply = false;
    // The marker commits at the CURRENT durability settings — before OFF and
    // the in-memory journal — so it survives whatever the window does next.
    this.db
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, '1')")
      .run(BULK_WINDOW_META_KEY);
    try {
      const prev = this.db.pragma("synchronous", { simple: true });
      // Guard the type: a backend whose pragma read returns undefined (or
      // anything non-numeric) must not emit `synchronous = undefined`.
      if (typeof prev === "number") {
        this.bulkPrevSynchronous = prev;
        this.db.pragma("synchronous = OFF");
      } else {
        this.bulkPrevSynchronous = null;
      }
    } catch {
      // A backend without pragma support still gets the deferral win.
      this.bulkPrevSynchronous = null;
    }
    try {
      const prev = this.db.pragma("journal_mode", { simple: true });
      if (typeof prev === "string") {
        this.bulkPrevJournalMode = prev;
        this.db.pragma("journal_mode = MEMORY");
      } else {
        this.bulkPrevJournalMode = null;
      }
    } catch {
      this.bulkPrevJournalMode = null;
    }
    setNodeStatsDeferral(this.db, true);
    setSearchIndexDeferral(this.db, true);
  }

  /**
   * Close the bulk window: restore pragmas and rebuild the deferred
   * node_stats + search index from the final state in one transaction (the
   * marker clears in the same transaction, so a crash mid-tail rolls the
   * marker back to SET and the next open re-heals). A window that applied
   * NOTHING — a restart over an already-converged store — skips the tail
   * entirely and just consumes the marker: no full-table rebuild for zero
   * new envelopes. Runs the maintenance whenever anything was applied, even
   * when the window's applies failed partway, so the store never sits with
   * deferral-stale derived tables; the original error still propagates.
   */
  endBulk(): void {
    if (this.bulkDepth === 0) return;
    this.bulkDepth -= 1;
    if (this.bulkDepth > 0) return;
    let maintenanceError: unknown = null;
    try {
      // Clear the deferral FIRST so the maintenance writes land.
      setNodeStatsDeferral(this.db, false);
      setSearchIndexDeferral(this.db, false);
      if (this.bulkDidApply) {
        // The replay's small commits can use RAM journals, but the final
        // whole-index transaction cannot: restore the durable journal first
        // so its rollback pages do not accumulate in the WASM heap.
        if (this.bulkPrevJournalMode !== null) {
          try {
            this.db.pragma(`journal_mode = ${this.bulkPrevJournalMode}`);
          } catch {
            // Best-effort restore — the next open() re-asserts the defaults.
          }
          this.bulkPrevJournalMode = null;
        }
        const run = this.db.transaction(() => {
          rebuildAllNodeStats(this.db);
          reindexAllSearch(this.db);
          this.clearBulkWindowMarker(this.db);
        });
        run();
      } else {
        this.clearBulkWindowMarker(this.db);
      }
    } catch (error) {
      maintenanceError = error;
    } finally {
      if (this.bulkPrevJournalMode !== null) {
        try {
          this.db.pragma(`journal_mode = ${this.bulkPrevJournalMode}`);
        } catch {
          // Best-effort restore — the next open() re-asserts the defaults.
        }
        this.bulkPrevJournalMode = null;
      }
      if (typeof this.bulkPrevSynchronous === "number") {
        try {
          this.db.pragma(`synchronous = ${this.bulkPrevSynchronous}`);
        } catch {
          // Best-effort restore — the next open() re-asserts the defaults.
        }
        this.bulkPrevSynchronous = null;
      }
      this.bulkDidApply = false;
    }
    if (maintenanceError !== null) throw maintenanceError;
  }

  /** True while a bulk replay window is open. */
  get inBulk(): boolean {
    return this.bulkDepth > 0;
  }

  private clearBulkWindowMarker(db: SqliteDB): void {
    db.prepare("DELETE FROM app_meta WHERE key = ?").run(BULK_WINDOW_META_KEY);
  }

  /**
   * Open-time torn-window heal: a marker on disk means a process died
   * inside a bulk window (or a window was abandoned without endBulk), so
   * node_stats/search were left deferral-stale. Run the total tail before
   * the store serves a single read, then clear the marker in the same
   * transaction. No marker → no work: a clean restart never pays a rebuild.
   */
  private healInterruptedBulkWindow(): void {
    const marked =
      this.db.prepare("SELECT 1 AS x FROM app_meta WHERE key = ?").get(BULK_WINDOW_META_KEY) !==
      undefined;
    if (!marked) return;
    const run = this.db.transaction(() => {
      rebuildAllNodeStats(this.db);
      reindexAllSearch(this.db);
      this.clearBulkWindowMarker(this.db);
    });
    run();
  }

  /** Locally-authored envelopes not yet acknowledged by the server. */
  unpushedEnvelopes(): unknown[] {
    const rows = this.db
      .prepare(
        "SELECT envelope FROM local_op_log WHERE pushed_at IS NULL ORDER BY created_at ASC",
      )
      .all() as { envelope: string }[];
    return rows.map((row) => JSON.parse(row.envelope) as unknown);
  }

  /** Count of locally-authored envelopes not yet acknowledged by the server. */
  unpushedEnvelopeCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM local_op_log WHERE pushed_at IS NULL")
      .get() as { n: number };
    return row.n;
  }

  /** Count of remote envelopes currently held in the quarantine table. */
  quarantinedEnvelopeCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM quarantined_envelope")
      .get() as { n: number };
    return row.n;
  }

  /** Retention: drop acknowledged rows (called after catch-up converges). */
  prunePushedLocalEnvelopes(): void {
    this.db.prepare("DELETE FROM local_op_log WHERE pushed_at IS NOT NULL").run();
  }

  /**
   * Apply one envelope — the LOCAL authoring path. Fails loud (never
   * quarantines): a guard violation throws, per the fail-loud law.
   */
  apply(input: unknown): ChangeSummary {
    return this.applyMany([input])[0]!;
  }

  /**
   * Apply envelopes in one transaction; already-applied ids are skipped.
   * Returns ChangeSummary entries positionally aligned 1:1 with `inputs`
   * even when deferred NotFound ops park and retry after the main pass.
   * With `quarantinePoisonOps` (legacy/direct batch replay callers; `SyncEngine`
   * remote pull uses `applyRemoteDeterministic` instead) a historical poison op is quarantined — recorded in
   * `quarantined_envelope`, marked processed so the cursor advances — so one
   * poison op in the log history never bricks every fresh replay. Poison
   * covers two classes: ops failing the move guard from an older model era
   * (e.g. the pre-Revision-11 class-parenting move) and ops whose target node
   * is missing from the applying store (NotFoundError — e.g. a merge batch
   * authored against a snapshot-skipped history). The default
   * (local authoring, tests) stays fail-loud; data-quality failures
   * (PropertyValueShapeError et al.) always throw.
   *
   * `prevalidated` skips the per-envelope schema validation: ONLY for
   * envelopes the caller has already validated — the read replica's
   * forwarded stream (the writer validated them before applying; the
   * replica is a projection of the writer's apply decisions, and
   * re-validating buys nothing). Never for a trust boundary (the relay
   * catch-up, imports, external injection) — the snapshot image and the
   * relay stream keep full validation.
   */
  applyMany(
    inputs: unknown[],
    options: {
      quarantinePoisonOps?: boolean;
      prevalidated?: boolean;
      /**
       * Deferred-apply (the reindex-observability follow-up): within ONE
       * batch, an op whose target node does not exist yet (NotFoundError)
       * is PARKED (full envelope in memory) instead of quarantined; after
       * the main pass, parked ops retry in original order — a create later
       * in the SAME batch heals them (the repaired-history shape: pre-repair
       * renames precede the repair creates in the log). Ops whose target
       * never appears still quarantine, exactly as before. Cross-BATCH gaps
       * (the create in a later page) remain quarantined — durable history,
       * bounded. Remote replay only; local authoring stays fail-loud.
       */
      deferNotFoundOps?: boolean;
    } = {},
  ): ChangeSummary[] {
    const quarantine = options.quarantinePoisonOps === true;
    const deferNotFound = options.deferNotFoundOps === true;
    const envelopes = options.prevalidated === true
      ? (inputs as Envelope[])
      : inputs.map((input) => validateEnvelope(input));
    const run = this.db.transaction(() => {
      const summaries: Array<ChangeSummary | undefined> = new Array(envelopes.length);
      // The per-batch cursor watermark: one sync_state upsert per workspace
      // after the loop (it ran per envelope before — a second write per
      // envelope for zero observable difference, since the whole batch is
      // one transaction).
      const cursorMax = new Map<string, number>();
      const parked: Array<{ index: number; env: Envelope; apply: () => ChangeSummary }> = [];
      for (let index = 0; index < envelopes.length; index += 1) {
        const env = envelopes[index]!;
        if (this.hasApplied(env.id)) {
          summaries[index] = { opType: env.opType, affectedNodeIds: [], ignored: true };
          continue;
        }
        try {
          const summary = applyEnvelope(this.db, env);
          const seq = this.recordEnvelope(env.id, env.timestamp);
          cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, seq));
          summaries[index] = summary;
          if (this.bulkDepth > 0) this.bulkDidApply = true;
        } catch (err) {
          // Quarantine is for HISTORICAL POISON only — ops the log carries
          // that no derived store can faithfully apply: pre-Revision-11
          // class-parenting moves and ops referencing a node the store never
          // received. Data-quality failures (PropertyValueShapeError et al.)
          // still throw: they must stay loud.
          const notFound = err instanceof NotFoundError;
          const poison = err instanceof MoveGuardError || notFound;
          if (!quarantine || !poison) throw err;
          if (deferNotFound && notFound) {
            // Park: the batch may still create the target (deferred apply).
            parked.push({ index, env, apply: () => applyEnvelope(this.db, env) });
            continue;
          }
          const message = err instanceof Error ? err.message : String(err);
          this.quarantineEnvelope(env, message);
          const seq = this.recordEnvelope(env.id, env.timestamp);
          cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, seq));
          summaries[index] = {
            opType: env.opType,
            affectedNodeIds: [],
            ignored: false,
            quarantined: true,
            error: message,
          };
          if (this.bulkDepth > 0) this.bulkDidApply = true;
        }
      }
      // Deferred-apply drain: retry the parked ops in ORIGINAL order now that
      // the whole batch has applied — successes record normally; still-
      // failing ops take the ordinary quarantine arm (bounded scar tissue).
      // Every summary lands back in its input slot: callers pair summaries[i]
      // with inputs[i].
      for (const { index, env, apply } of parked) {
        if (this.hasApplied(env.id)) {
          summaries[index] = { opType: env.opType, affectedNodeIds: [], ignored: true };
          continue;
        }
        try {
          const summary = apply();
          const seq = this.recordEnvelope(env.id, env.timestamp);
          cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, seq));
          summaries[index] = summary;
          if (this.bulkDepth > 0) this.bulkDidApply = true;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.quarantineEnvelope(env, message);
          const seq = this.recordEnvelope(env.id, env.timestamp);
          cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, seq));
          summaries[index] = {
            opType: env.opType,
            affectedNodeIds: [],
            ignored: false,
            quarantined: true,
            error: message,
          };
          if (this.bulkDepth > 0) this.bulkDidApply = true;
        }
      }
      for (const [workspaceId, seq] of cursorMax) {
        this.advanceCursor(workspaceId, seq);
      }
      return summaries.map((s) => s!);
    });
    return run();
  }

  /** Quarantined remote envelopes (one poison op must never brick replay). */
  quarantinedEnvelopes(): Array<{
    id: string;
    workspaceId: string;
    opType: string;
    error: string;
    payload: string;
    quarantinedAt: string;
    /** The envelope's LWW stamps — null on pre-v39 rows. */
    hlcPhysical: number | null;
    hlcLogical: number | null;
    actorId: string | null;
  }> {
    return this.db
      .prepare(
        `SELECT id, workspace_id AS workspaceId, op_type AS opType, error,
                payload, quarantined_at AS quarantinedAt,
                hlc_physical AS hlcPhysical, hlc_logical AS hlcLogical,
                actor_id AS actorId
         FROM quarantined_envelope ORDER BY quarantined_at, id`,
      )
      .all() as Array<{
      id: string;
      workspaceId: string;
      opType: string;
      error: string;
      payload: string;
      quarantinedAt: string;
      hlcPhysical: number | null;
      hlcLogical: number | null;
      actorId: string | null;
    }>;
  }

  private quarantineEnvelope(env: Envelope, error: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO quarantined_envelope
           (id, workspace_id, op_type, error, payload, quarantined_at,
            hlc_physical, hlc_logical, actor_id,
            envelope_json, relay_seq, error_class, disposition_kind,
            error_message, created_at, legacy_partial)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0)`,
      )
      .run(
        env.id,
        env.workspaceId,
        env.opType,
        error,
        JSON.stringify(env.payload),
        env.timestamp,
        env.hlc.physical,
        env.hlc.logical,
        env.actorId,
        JSON.stringify(env),
        "legacy_quarantined",
        error,
        Date.parse(env.timestamp),
      );
  }

  /**
   * Quarantine drain (the deferred-apply cross-batch follow-up): retry every
   * quarantined remote envelope through the normal apply path. A cross-batch
   * gap — the op needing a node arrived in an EARLIER catch-up page than the
   * envelope creating it — heals the moment the target exists: the op applies
   * and LEAVES the table; still-failing ops keep their row untouched and are
   * retried on a later drain. The envelopes were recorded applied when
   * quarantined (the cursor advances past them), so a successful retry only
   * clears the row — no re-record. The LWW stamps ride the row (schema v39),
   * so a drained op re-applies with its ORIGINAL winner identity; pre-v39
   * legacy rows fall back to the timestamp-derived physical, logical 0, and
   * an empty actor — best-effort for the historical scar class (whose net
   * effect rides later repair envelopes), never silently claimed exact.
   * Attempts at most `maxAttempts` rows per drain so a large permanent-poison
   * backlog cannot monopolize a sync pull. Returns the recovered count.
   */
  retryQuarantinedEnvelopes(maxAttempts = 1_000): number {
    const rows = this.quarantinedEnvelopes();
    if (rows.length === 0) return 0;
    const drop = this.db.prepare("DELETE FROM quarantined_envelope WHERE id = ?");
    let recovered = 0;
    for (const row of rows.slice(0, maxAttempts)) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue; // Unparseable row — the log copy is the authority; leave it.
      }
      const fullRow = this.db
        .prepare("SELECT envelope_json FROM quarantined_envelope WHERE id = ?")
        .get(row.id) as { envelope_json: string | null } | undefined;
      const parsedAt = Date.parse(row.quarantinedAt);
      const physical = row.hlcPhysical ?? (Number.isNaN(parsedAt) ? 0 : parsedAt);
      const env: Envelope = fullRow?.envelope_json
        ? (JSON.parse(fullRow.envelope_json) as Envelope)
        : ({
            id: row.id,
            workspaceId: row.workspaceId,
            opType: row.opType,
            payload,
            timestamp: row.quarantinedAt,
            hlc: { physical, logical: row.hlcLogical ?? 0 },
            actorId: row.actorId ?? "",
          } as Envelope);
      try {
        applyEnvelope(this.db, env);
        drop.run(row.id);
        recovered += 1;
        if (this.bulkDepth > 0) this.bulkDidApply = true;
      } catch {
        // Still poison — the row stays for a later drain.
      }
    }
    return recovered;
  }

  private recordEnvelope(envelopeId: string, appliedAt: string): number {
    // Cached MAX(seq): the INSERT's COALESCE((SELECT MAX(seq)…), 0) + 1
    // scanned the whole growing table per envelope — O(n^2) over a replay.
    // The store is the only writer and applies are serialized, so a
    // lazily-read, incremented cache is exactly MAX + 1. Invalidated on
    // connection swap (adopt/reset).
    if (this.appliedSeqCache === null) {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM applied_envelope")
        .get() as { seq: number };
      this.appliedSeqCache = row.seq;
    }
    this.appliedSeqCache += 1;
    const seq = this.appliedSeqCache;
    this.db
      .prepare("INSERT INTO applied_envelope (id, seq, applied_at) VALUES (?, ?, ?)")
      .run(envelopeId, seq, appliedAt);
    return seq;
  }

  /**
   * The local apply watermark (MAX applied_envelope seq): the replication
   * feed's lag baseline — the writer stamps it on every forwarded batch and
   * the replica acks its own, so an unacked gap names the replica's backlog
   * in envelopes. Same lazy cache as recordEnvelope (the store is the only
   * writer; applies are serialized).
   */
  appliedWatermark(): number {
    if (this.appliedSeqCache === null) {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM applied_envelope")
        .get() as { seq: number };
      this.appliedSeqCache = row.seq;
    }
    return this.appliedSeqCache;
  }

  private advanceCursor(workspaceId: string, seq: number): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (workspace_id, cursor_seq, restore_epoch)
         VALUES (?, ?, 0)
         ON CONFLICT(workspace_id) DO UPDATE SET
           cursor_seq = MAX(cursor_seq, excluded.cursor_seq)`,
      )
      .run(workspaceId, seq);
  }

  // --- queries ---------------------------------------------------------------

  getNode(nodeId: string): NodeRow | undefined {
    return this.db.prepare("SELECT * FROM node WHERE id = ?").get(nodeId) as
      | NodeRow
      | undefined;
  }

  /** Minimal `object.text.merge` edit script transforming `nodeId`'s live text to `nextAst` (pure read). */
  getTextMergeEdits(nodeId: string, nextAst: ContentAst): { lamport: number; edits: TextEdit[] } | null {
    const row = this.getNode(nodeId);
    if (row === undefined || row.is_class === 1) return null;
    return buildStoredTextMergeEdits(this.db, nodeId, JSON.parse(row.content) as ContentAst, nextAst);
  }

  /** Author-observed RGA splice from `nodeId`'s live text to `nextAst` (`object.update.textSplice`; pure read). */
  getTextSplice(nodeId: string, nextAst: ContentAst): TextSplice | null {
    const row = this.getNode(nodeId);
    if (row === undefined || row.is_class === 1) return null;
    return buildStoredTextSplice(this.db, nodeId, JSON.parse(row.content) as ContentAst, nextAst);
  }

  /** Direct children in child-order position order — ACTIVE rows only (the
   * filtering law: archived and trashed children stay out of every default
   * read; the Trash hub and the Archived surface read through their own
   * seams). */
  children(parentId: string): NodeRow[] {
    return this.db
      .prepare(
        `SELECT n.* FROM node n
         JOIN node_child_order o ON o.child_id = n.id
         WHERE o.parent_id = ? AND n.is_active = 1 ORDER BY o.position`,
      )
      .all(parentId) as NodeRow[];
  }

  /**
   * Workspace root pages: active non-class nodes with no parent, in display
   * order (same ORDER BY as the clients' page lists). Classes are excluded
   * even though they are always roots — they are listed separately; parented
   * nodes (inline blocks, main children) are excluded regardless of the
   * render bit. This is the workspace-zip enumerator (top-level pages, then
   * walk descendants) and the shell's top-level page lists.
   */
  roots(workspaceId: string): NodeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM node
         WHERE workspace_id = ? AND is_class = 0 AND parent_id IS NULL AND is_active = 1
         ORDER BY COALESCE(name, id), id`,
      )
      .all(workspaceId) as NodeRow[];
  }

  /** Direct class_extends parents of a class, deterministic order. */
  classParentIds(classId: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT parent_class_id FROM class_extends WHERE class_id = ? ORDER BY parent_class_id",
        )
        .all(classId) as { parent_class_id: string }[]
    ).map((row) => row.parent_class_id);
  }

  /** Classes DIRECTLY extending classId (one extends edge), deterministic
   * order — the Class View's "Extended by" rows (transitive extenders show
   * only under their own direct parent). */
  directClassChildIds(classId: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT class_id FROM class_extends WHERE parent_class_id = ? ORDER BY class_id",
        )
        .all(classId) as { class_id: string }[]
    ).map((row) => row.class_id);
  }

  /** Classes whose extends closure contains classId (direct + indirect
   * subclasses), deterministic order — the Class View's "Extended by" read. */
  classChildIds(classId: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT class_id FROM class_hierarchy WHERE ancestor_id = ? AND class_id != ? ORDER BY class_id",
        )
        .all(classId, classId) as { class_id: string }[]
    ).map((row) => row.class_id);
  }

  /**
   * Active nodes whose OR-set class membership includes the class OR any of
   * its transitive extends-children (the class_hierarchy closure — the
   * family class set), in display order. The Class View's members read: a
   * class page shows its own members plus every subclass's (a `source` page
   * lists its whole family; a subclass member is never double-counted).
   */
  classMembers(classId: string): NodeRow[] {
    return this.db
      .prepare(
        `SELECT DISTINCT n.* FROM node n
         JOIN class_member_set m ON m.node_id = n.id
         WHERE (m.class_id = ? OR m.class_id IN (
             SELECT class_id FROM class_hierarchy WHERE ancestor_id = ?
           ))
           AND m.present = 1 AND n.is_active = 1
         ORDER BY COALESCE((SELECT name FROM class WHERE id = n.id), n.id), n.id`,
      )
      .all(classId, classId) as NodeRow[];
  }

  /**
   * The members count for section badges — the same family-membership
   * projection as classMembers as a COUNT (indexed; the badge renders
   * eagerly like the child-pages/backlinks counts).
   */
  classMembersCount(classId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM (
           SELECT n.id FROM node n
           JOIN class_member_set m ON m.node_id = n.id
           WHERE (m.class_id = ? OR m.class_id IN (
               SELECT class_id FROM class_hierarchy WHERE ancestor_id = ?
             ))
             AND m.present = 1 AND n.is_active = 1
           GROUP BY n.id
         )`,
      )
      .get(classId, classId) as { count: number };
    return row.count;
  }

  /** Edges pointing at the node (backlinks), ordered deterministically.
   *  RAW target match, deliberately: the alias page's own view and the
   *  unlinked-references exclusion read this — the alias roll-up into the
   *  main page rides `backlinksWithRollup`'s materialized alias family
   *  instead. */
  backlinks(nodeId: string) {
    return this.db
      .prepare(
        "SELECT * FROM edge WHERE target_id = ? ORDER BY source_id, type, verb, id",
      )
      .all(nodeId);
  }

  /**
   * Backlinks with source-side containment roll-up (traversal at
   * query time — the fan-out-vs-traversal decision resolved). For target T the list is:
   *
   *  1. **direct** — edges `target_id = T` (any source);
   *  2. **alias** — edges whose target is a LIVE PAGE alias of T (the edge's
   *     raw target rides the chain to T — the applier-materialized
   *     `resolved_target_id` column makes the roll-up a plain index read; the
   *     carrier filter is the SCHEMA.md page restriction — non-page carriers
   *     don't act as aliases);
   *  3. **containment** — edges whose SOURCE is strictly inside T's subtree
   *     (recursive `parent_id` walk, distance = depth below T) and whose
   *     RESOLVED target is outside it — an outward link: a block inside
   *     France linking Paris references France by containment. Intra-subtree
   *     links (resolved target also inside T's subtree, T included) are
   *     excluded to avoid self-noise.
   *
   * One row per (source_id, kind) — duplicate mention instances from one
   * source collapse. Each row carries `kind: "direct" | "alias" | "containment"`
   * and `distance` (0 for direct and alias). Ordered direct+containment
   * first (by distance), alias rows last — the precedence the client's
   * single-row-per-source rule relies on.
   *
   * Performance: the subtree CTE walks `idx_node_parent (parent_id)` one
   * probe per level (child sets are small); direct edges probe
   * `idx_edge_target (target_id, type)`, alias edges probe
   * `idx_edge_resolved_target (resolved_target_id)`, containment edges probe
   * `idx_edge_source (source_id, type)` per subtree id, with the
   * outside-subtree test as a NOT IN over the small subtree set; the dedupe
   * is a window over that set.
   *
   * NOTE — badge vs list divergence: `backlinks()` and the materialized
   * `node_stats.backlink_count` (the gutter badge) stay RAW-DIRECT (edges
   * targeting T only), so a containment- or alias-heavy page legitimately
   * shows a longer linked-references LIST than its badge number. The
   * `backlinks()` read stays raw for the alias page's own view (it lists
   * only edges targeting the alias itself — SCHEMA.md "Node aliases").
   */
  backlinksWithRollup(nodeId: string) {
    return this.db
      .prepare(
        `WITH RECURSIVE subtree(id, distance) AS (
           SELECT id, 0 FROM node WHERE id = ?
           UNION ALL
           SELECT n.id, s.distance + 1
           FROM subtree s JOIN node n ON n.parent_id = s.id
         ),
         ranked AS (
           SELECT e.id, e.workspace_id, e.source_id, e.target_id, e.type, e.verb,
                  e.metadata, e.created_at,
                  CASE
                    WHEN e.target_id = ? THEN 'direct'
                    WHEN e.resolved_target_id = ? THEN 'alias'
                    ELSE 'containment'
                  END AS kind,
                  CASE
                    WHEN e.target_id = ? OR e.resolved_target_id = ? THEN 0
                    ELSE s.distance
                  END AS distance,
                  ROW_NUMBER() OVER (
                    PARTITION BY e.source_id,
                    CASE
                      WHEN e.target_id = ? THEN 'direct'
                      WHEN e.resolved_target_id = ? THEN 'alias'
                      ELSE 'containment'
                    END
                    ORDER BY e.id
                  ) AS rn
           FROM edge e
           LEFT JOIN subtree s ON s.id = e.source_id
           LEFT JOIN node rt ON rt.id = e.target_id
           WHERE e.target_id = ?
              OR (e.resolved_target_id = ?
                  AND rt.is_active = 1 AND rt.is_class = 0
                  AND (rt.parent_id IS NULL OR rt.is_embedded = 0))
              OR (s.distance > 0
                  AND e.resolved_target_id NOT IN (SELECT id FROM subtree))
         )
         SELECT id, workspace_id, source_id, target_id, type, verb, metadata,
                created_at, kind, distance
         FROM ranked
         WHERE rn = 1
         ORDER BY CASE WHEN kind = 'alias' THEN 1 ELSE 0 END, distance, source_id, kind, id`,
      )
      .all(nodeId, nodeId, nodeId, nodeId, nodeId, nodeId, nodeId, nodeId, nodeId);
  }

  /**
   * Recently linked targets: every distinct mention- or tag-edge target
   * ordered by the most recent incoming link (MAX(created_at) desc, the
   * edge's op-derived timestamp; pre-timestamp edges — NULL — sort last). The
   * palette home's "Recently linked" section reads this: which pages the
   * current work keeps pointing at. Tags joined the index under the
   *"tags are links" ruling, so recently TAGGED targets ride
   * here too — a tag is a link, indistinguishable from a mention at this
   * read. Alias-resolved (resolved_target_id), so a link to an alias page
   * counts for its terminal. Liveness/chrome are the CALLER's filters (the
   * read returns ids only).
   */
  recentLinkTargets(limit: number): Array<{ id: string; linked_at: string | null }> {
    return this.db
      .prepare(
        `SELECT resolved_target_id AS id, MAX(created_at) AS linked_at
         FROM edge
         WHERE resolved_target_id IS NOT NULL AND type IN ('mention', 'tag')
         GROUP BY resolved_target_id
         ORDER BY linked_at DESC, id
         LIMIT ?`,
      )
      .all(limit) as Array<{ id: string; linked_at: string | null }>;
  }

  /** Edges derived from the node (outgoing references). */
  references(nodeId: string) {
    return this.db
      .prepare("SELECT * FROM edge WHERE source_id = ? ORDER BY type, verb, id")
      .all(nodeId);
  }

  /**
   * Every node whose alias-terminal is `nodeId` (the reverse read of
   * resolveAlias): the recursive reverse-walk over `aliased_node_id` —
   * nodeId itself excluded, LIVE rows only, id order. Drives the aliases
   * listing (the title-row "Aliases · N" UI) and the unlinked-references
   * exclusion. The linked-references roll-up no longer needs this read —
   * it rides the materialized `edge.resolved_target_id` column (the v17
   * optimization); this stays for the listing and any consumer that needs
   * the alias ids themselves.
   */
  aliasNodesOf(nodeId: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE alias_set(id) AS (
           SELECT ?
           UNION
           SELECT n.id FROM node n JOIN alias_set a ON n.aliased_node_id = a.id
           WHERE n.is_active = 1
         )
         SELECT id FROM alias_set WHERE id != ? ORDER BY id`,
      )
      .all(nodeId, nodeId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * The terminal of a node-alias chain: follow `aliased_node_id` links to
   * the final main node — the navigation resolution behind the universal
   * redirect (the App open funnels) and the server `/resolve` answer.
   * Cycle-safe by construction: a revisit yields the STARTING id unchanged
   * (the SCHEMA.md navigation ruling — a cyclic alias is no alias), and a
   * generous depth cap bounds pathological chains to the furthest node
   * reached. Unset/unstored rows are their own terminal.
   */
  resolveAlias(nodeId: string): string {
    const visited = new Set<string>();
    let current = nodeId;
    const stmt = this.db.prepare("SELECT aliased_node_id FROM node WHERE id = ?");
    for (let depth = 0; depth < ALIAS_CHAIN_DEPTH_CAP; depth += 1) {
      if (visited.has(current)) return nodeId; // cycle — the id unchanged
      visited.add(current);
      const row = stmt.get(current) as { aliased_node_id: string | null } | undefined;
      if (row === undefined || row.aliased_node_id === null) return current;
      current = row.aliased_node_id;
    }
    return current; // depth cap — best-effort terminal
  }

  /**
   * References with source-side containment roll-up — the OUTGOING mirror of
   * backlinksWithRollup: for source S the distinct document-chrome pages S's
   * subtree points at (the page References-tab population).
   *
   *  1. **direct** — edges `source_id = S` (mention + node-typed property
   *     values; typed_link rows are targetless by design and never match);
   *  2. **containment** — edges whose SOURCE is strictly inside S's subtree
   *     (recursive `parent_id` walk, distance = depth below S): a mention
   *     authored in a block under S references S's target by containment —
   *     the source-side roll-up backlinksWithRollup does on the target side.
   *
   * Target filter: the target must RENDER WITH DOCUMENT CHROME — never a
   * class, and parentless or a standalone (is_embedded = 0) child page OF S. References
   * to pages nested under other pages, to inline blocks, or to trashed
   * nodes stay out (t.is_active = 1 — the same liveness getNode applies).
   *
   * One row per TARGET — duplicate edges from many sources collapse to the
   * most direct, shallowest occurrence (direct beats containment, then
   * smallest distance, then edge id). Each row carries
   * `kind: "direct" | "containment"` and `distance` (0 for direct), the
   * winning edge's type/verb (property rows carry verb = propertySchemaId).
   * Ordered direct first, then containment by distance.
   *
   * Trashed sources roll off with their subtree (the recursive member skips
   * inactive rows — trash keeps parent_id, so the walk alone would still
   * reach them); trashed targets drop on the target filter. This mirrors
   * getLinkedReferences' live-source filter on the incoming side.
   */
  referencesWithRollup(nodeId: string) {
    return this.db
      .prepare(
        `WITH RECURSIVE subtree(id, distance) AS (
           SELECT id, 0 FROM node WHERE id = ?
           UNION ALL
           SELECT n.id, s.distance + 1
           FROM subtree s JOIN node n ON n.parent_id = s.id
           WHERE n.is_active = 1
         ),
         ranked AS (
           SELECT e.id, e.workspace_id, e.source_id, e.target_id, e.type, e.verb,
                  e.metadata, e.created_at,
                  CASE WHEN e.source_id = ? THEN 'direct' ELSE 'containment' END AS kind,
                  CASE WHEN e.source_id = ? THEN 0 ELSE s.distance END AS distance,
                  ROW_NUMBER() OVER (
                    PARTITION BY e.target_id
                    ORDER BY CASE WHEN e.source_id = ? THEN 0 ELSE 1 END,
                             s.distance, e.id
                  ) AS rn
           FROM edge e
           JOIN subtree s ON s.id = e.source_id
           JOIN node t ON t.id = e.target_id
           WHERE e.type IN ('mention', 'property')
             AND e.target_id IS NOT NULL
             AND t.is_active = 1
             AND t.is_class = 0
             AND (t.parent_id IS NULL OR (t.parent_id = ? AND t.is_embedded = 0))
         )
         SELECT id, workspace_id, source_id, target_id, type, verb, metadata,
                created_at, kind, distance
         FROM ranked
         WHERE rn = 1
         ORDER BY distance, target_id, kind, id`,
      )
      .all(nodeId, nodeId, nodeId, nodeId, nodeId);
  }

  /**
   * Effective properties of a node (SCHEMA.md "Class properties"): authored
   * property values plus derived class-binding defaults, aggregated across
   * ALL the node's classes with first-class-applied-wins conflict
   * resolution. Pure read — see effective.ts for the merge algorithm.
   */
  getEffectiveProperties(nodeId: string): EffectiveProperty[] {
    return getEffectiveProperties(this.db, nodeId);
  }

  /**
   * The shell variant of the effective read (property-shells.ts): same rows,
   * but HEAVY-typed values are deferred (`value: null`, `valueCount` carries
   * the cardinality, `deferred: true`) — the cheap read behind bulk
   * surfaces that enumerate many nodes. Pure read — same merge algorithm as
   * getEffectiveProperties, one shared row builder.
   */
  getPropertyRowShells(nodeId: string): PropertyRowShell[] {
    return getPropertyRowShells(this.db, nodeId);
  }

  /**
   * Review history of a memorization card (SCHEMA.md "Memorization cards"):
   * every `card.review` row for the node in HLC order. The table is
   * append-only history — no LWW collapse — so a card reviewed n times lists
   * n rows, and the card's current SRS state is the LATEST row's stateAfter.
   * Empty for a card never reviewed (or an unknown id).
   */
  listCardReviews(cardId: string): CardReview[] {
    const rows = this.db
      .prepare(
        `SELECT session_id, grade, algorithm, state_before, state_after, reviewed_at
         FROM card_review WHERE card_id = ?
         ORDER BY hlc_physical, hlc_logical`,
      )
      .all(cardId) as Array<{
      session_id: string;
      grade: string;
      algorithm: string;
      state_before: string;
      state_after: string;
      reviewed_at: string;
    }>;
    return rows.map((row) => ({
      sessionId: row.session_id,
      grade: row.grade as CardReview["grade"],
      algorithm: row.algorithm as CardReview["algorithm"],
      stateBefore: JSON.parse(row.state_before) as CardReview["stateBefore"],
      stateAfter: JSON.parse(row.state_after) as CardReview["stateAfter"],
      reviewedAt: row.reviewed_at,
    }));
  }

  /**
   * Nodes carrying an authored value for the property schema (PG12 —
   * the PropertyReferencesSection population): every ACTIVE node with at
   * least one property_value row for the schema, each row's slots alongside.
   * Ordered by the same display key as classMembers (COALESCE(name, id), id)
   * so the listing is deterministic. Authored rows only — derived defaults
   * never materialize (SCHEMA.md), so an unvalued binding never lists.
   */
  propertyValueCarriers(
    schemaId: string,
  ): Array<{
    node: NodeRow;
    slots: Array<{ idx: number; value: unknown; metadata: Record<string, unknown> | null }>;
  }> {
    // PG5: the population read rides the same visible-set derivation as the
    // effective model — a tombstoned element never lists.
    type CarrierRow = {
      node: NodeRow;
      pv_idx: number;
      pv_value: string;
      pv_metadata: string | null;
    };
    const rows: CarrierRow[] = visiblePropertyValueRows(this.db)
      .filter((row) => row.property_schema_id === schemaId)
      .map((row) => {
        const node = this.db
          .prepare("SELECT * FROM node WHERE id = ?")
          .get(row.node_id) as NodeRow | undefined;
        return node === undefined || node.is_active !== 1
          ? null
          : { node, pv_idx: row.idx, pv_value: row.value, pv_metadata: row.metadata };
      })
      .filter((row): row is CarrierRow => row !== null);
    const displayKeyOf = (node: NodeRow): string => {
      const className = (
        this.db.prepare("SELECT name FROM class WHERE id = ?").get(node.id) as
          | { name: string }
          | undefined
      )?.name;
      return className ?? node.id;
    };
    rows.sort(
      (a, b) =>
        displayKeyOf(a.node).localeCompare(displayKeyOf(b.node)) ||
        a.node.id.localeCompare(b.node.id) ||
        a.pv_idx - b.pv_idx,
    );
    const byNode = new Map<string, { node: NodeRow; slots: Array<{ idx: number; value: unknown; metadata: Record<string, unknown> | null }> }>();
    for (const row of rows) {
      const { pv_idx, pv_value, pv_metadata, node } = row;
      let entry = byNode.get(node.id);
      if (entry === undefined) {
        entry = { node, slots: [] };
        byNode.set(node.id, entry);
      }
      entry.slots.push({
        idx: pv_idx,
        value: JSON.parse(pv_value) as unknown,
        metadata: pv_metadata !== null ? (JSON.parse(pv_metadata) as Record<string, unknown>) : null,
      });
    }
    return [...byNode.values()];
  }

  /**
   * Scalar (plain-string) values of one schema on one node, slot order —
   * the alias read (PG10): alias values are name-equivalents in
   * search resolution, and this is the cheap per-node read those paths
   * use. Carrier references ({nodeId} — node-backed rich text) are not
   * names and stay out; null/non-string slots are skipped.
   */
  scalarPropertyValues(nodeId: string, schemaId: string): string[] {
    const values: string[] = [];
    for (const row of visiblePropertyValueRows(this.db, nodeId)) {
      if (row.property_schema_id !== schemaId) continue;
      try {
        const parsed: unknown = JSON.parse(row.value);
        if (typeof parsed === "string" && parsed.length > 0) values.push(parsed);
      } catch {
        // Unparseable rows are not names — skip (derived state is trusted).
      }
    }
    return values;
  }

  /**
   * Priority-ranked search over active nodes: the FTS match generates
   * candidates (multi-term OR, so partial matches enter the set), the tier
   * scorer orders them — literal main-title > literal block > ordered terms
   * > first-parent title > partial — with the FTS score, recency, and node
   * id inside a tier. A fully quoted query (`"gmi dental"`) is exact mode
   * (exact substring only); a leading caret (`^gmi`) is starts-with mode.
   * Matching alias pages also contribute their terminal node. Below every
   * ranked hit, the property fan-out appends nodes whose AUTHORED property
   * values substring-match the term (any schema, any type), deduped by node
   * id. Both FTS modules produce the same tier order (one shared JS scorer).
   */
  search(query: string, limit = 50): SearchHit[] {
    return searchNodes(this.db, query, limit);
  }

  /**
   * Cursor-paginated ranked search: same deterministic order as
   * `search`, one page at a time. `cursor` is the opaque value the previous
   * page returned (`null`/absent for the first page); `nextCursor` is null
   * when the match set is exhausted. A garbage cursor throws (fail loud).
   */
  searchPage(
    query: string,
    opts?: { limit?: number | undefined; cursor?: string | null | undefined },
  ): { hits: SearchHit[]; nextCursor: string | null } {
    return searchNodesPage(this.db, query, opts?.limit ?? 50, opts?.cursor ?? null);
  }

  /**
   * Snippet around the densest query-term cluster in one node's indexed
   * plaintext — null when the node is unknown or unmatched.
   */
  getSearchSnippet(
    nodeId: string,
    query: string,
    opts?: { maxTokens?: number; ellipsis?: string },
  ): SearchSnippet | null {
    return searchSnippet(this.db, nodeId, query, opts);
  }

  // --- external refs (importer/sync plugin mappings) -----------------------

  /**
   * Resolve an external-id mapping to its node id — null when the ref was
   * never mapped or its winning op is a delete (the tombstoned state; only
   * the LIVE table is consulted). The mapping names a node, it does not
   * guarantee one: the row carries no referential integrity, and a
   * hard-deleted node's rows are purged, so the caller validates the target.
   */
  resolveExternalRef(workspaceId: string, ref: string): string | null {
    const row = this.db
      .prepare("SELECT node_id FROM external_ref WHERE workspace_id = ? AND ref = ?")
      .get(workspaceId, ref) as { node_id: string } | undefined;
    return row?.node_id ?? null;
  }

  /** Every LIVE ref mapped to the node, sorted — a node may carry many refs. */
  externalRefsOf(workspaceId: string, nodeId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT ref FROM external_ref WHERE workspace_id = ? AND node_id = ? ORDER BY ref",
      )
      .all(workspaceId, nodeId) as Array<{ ref: string }>;
    return rows.map((row) => row.ref);
  }

  /**
   * Every LIVE ref under a caller namespace prefix (`vcard:contact:` …),
   * sorted — the importer's ledger scan (a vCard re-import lists the refs it
   * wrote before to report the entries that VANISHED from the source file;
   * vanished never deletes). Plain prefix compare, never LIKE — a ref may
   * carry LIKE metacharacters.
   */
  externalRefsByPrefix(
    workspaceId: string,
    prefix: string,
  ): Array<{ ref: string; nodeId: string }> {
    const rows = this.db
      .prepare(
        `SELECT ref, node_id FROM external_ref
         WHERE workspace_id = ? AND substr(ref, 1, length(?)) = ?
         ORDER BY ref`,
      )
      .all(workspaceId, prefix, prefix) as Array<{ ref: string; node_id: string }>;
    return rows.map((row) => ({ ref: row.ref, nodeId: row.node_id }));
  }

  // --- workspace features -------------------------------------------

  /**
   * The winning feature-toggle row, or null when the workspace never
   * toggled it. Callers read through `isFeatureEnabled` for the F2 default
   * (absent row = enabled). `settings` is the winning payload's optional
   * configuration record — undefined when the winning payload carried no
   * settings (the stored NULL; distinct from `{}`).
   */
  getFeatureRow(
    workspaceId: string,
    feature: string,
  ): { feature: string; enabled: boolean; settings?: Record<string, unknown> | undefined } | undefined {
    const row = this.db
      .prepare(
        "SELECT feature, enabled, settings FROM workspace_feature WHERE workspace_id = ? AND feature = ?",
      )
      .get(workspaceId, feature) as
      | { feature: string; enabled: number; settings: string | null }
      | undefined;
    return row === undefined
      ? undefined
      : {
          feature: row.feature,
          enabled: row.enabled === 1,
          settings: row.settings === null ? undefined : (JSON.parse(row.settings) as Record<string, unknown>),
        };
  }

  /** F2 default semantics: an absent row means ENABLED (the empty table is all-ON). */
  isFeatureEnabled(workspaceId: string, feature: string): boolean {
    return this.getFeatureRow(workspaceId, feature)?.enabled ?? true;
  }

  /** All toggle rows the workspace has (untoggled features are absent, not listed). */
  listFeatureRows(
    workspaceId: string,
  ): Array<{ feature: string; enabled: boolean; settings?: Record<string, unknown> | undefined }> {
    const rows = this.db
      .prepare(
        "SELECT feature, enabled, settings FROM workspace_feature WHERE workspace_id = ? ORDER BY feature",
      )
      .all(workspaceId) as Array<{ feature: string; enabled: number; settings: string | null }>;
    return rows.map((row) => ({
      feature: row.feature,
      enabled: row.enabled === 1,
      settings: row.settings === null ? undefined : (JSON.parse(row.settings) as Record<string, unknown>),
    }));
  }

  /**
   * Active instance count across a feature's managed classes (F3 disable
   * confirmation — "N existing objects keep their data"): distinct ACTIVE
   * non-class nodes with a present membership row in any managed class.
   * Archived instances are hidden, so they stay uncounted (the filtering
   * law). The `journal` toggle manages no class family — it counts nothing.
   */
  featureInstanceCount(workspaceId: string, feature: WorkspaceFeature): number {
    if (!isFamilyFeature(feature)) return 0;
    const ids = managedClassIds(feature);
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT m.node_id) AS n
         FROM class_member_set m
         JOIN node node ON node.id = m.node_id
         WHERE m.class_id IN (${placeholders}) AND m.present = 1
           AND node.workspace_id = ? AND node.is_active = 1 AND node.is_class = 0`,
      )
      .get(...ids, workspaceId) as { n: number };
    return row.n;
  }

  // --- snapshot / restore / reset ----------------------------------------------

  /** Serialize the whole database to bytes. */
  snapshot(): Uint8Array {
    if (this.db.serialize === undefined) {
      throw new Error("store: this backend does not support serialize()");
    }
    return this.db.serialize();
  }

  /** The canonical checkpoint table/column/DDL manifest for this build (lazy). */
  canonicalManifest(): CanonicalSnapshotManifest {
    this.cachedCanonicalManifest ??= canonicalSnapshotManifest(this.backend);
    return this.cachedCanonicalManifest;
  }

  /**
   * Export a canonical checkpoint image (`storeSchemaVersion = 1`): semantic
   * tables only at `PRAGMA user_version = SCHEMA_VERSION`, `app_meta` reduced
   * to `workspace:<id>:activeKeyEpoch`, zero `local_op_log`/`sync_state`/FTS/
   * `node_stats` bytes, and zero `quarantined_envelope` rows.
   */
  canonicalSnapshot(): Uint8Array {
    if (this.db.serialize === undefined) {
      throw new Error("store: this backend does not support serialize()");
    }
    const target = this.backend.openScratch();
    try {
      populateCanonicalImage(this.db, target, this.canonicalManifest());
      const serialize = target.serialize;
      if (serialize === undefined) {
        throw new Error("store: this backend does not support serialize()");
      }
      return serialize.call(target);
    } finally {
      target.close?.();
    }
  }

  /**
   * Reclaim free pages in place (VACUUM) so a serialized image carries only
   * live content — replay- and delete-derived free pages otherwise ride into
   * snapshot uploads (a live 500 MiB image can project past the relay's body
   * cap mostly as free pages). Safe mid-session on every backend (VACUUM
   * rewrites the file/image in place). Callers gate on size — compacting a
   * small database is wasted work.
   */
  compact(): void {
    this.db.exec("VACUUM");
  }

  /**
   * Streaming snapshot source — null when the backend can only export bytes
   * (sql.js / better-sqlite3), a lazy image stream for file-backed backends
   * (the sqlite-wasm OPFS VFS). Uploaders prefer this to avoid holding the
   * whole image in memory.
   */
  snapshotStream(): Promise<SnapshotStreamSource | null> {
    return this.backend.snapshotStream?.() ?? Promise.resolve(null);
  }

  /** Raw image size for upload preflight, or null for memory-only backends. */
  snapshotSize(): Promise<number | null> {
    return this.backend.snapshotSize?.() ?? Promise.resolve(null);
  }

  /**
   * Replace the database with a previously snapshotted byte stream.
   *
   * Cross-backend snapshots: a server-side snapshot's search_index is FTS5,
   * which an FTS4-only build (stock sql.js) can neither query nor maintain.
   * The index is derived state, so when the probe query fails (missing
   * module, or a missing/corrupt table), the table is dropped module-free,
   * the connection is re-opened from freshly exported bytes (sqlite_master
   * surgery leaves the schema cache stale), and the schema is re-applied with
   * the LOCAL fts module before reindexing from node name + content.
   * Deterministic: wipe + replay converges to the same index regardless of
   * which backend produced the snapshot.
   */
  restore(bytes: Uint8Array): void {
    this.restoreInternal(bytes, false);
  }

  /**
   * Restore a canonical relay checkpoint (`storeSchemaVersion = 1`). Verifies
   * the exact canonical table/column manifest, `user_version`, `app_meta`
   * allowlist, and empty quarantine on the candidate connection BEFORE any
   * migration or swap; any mismatch rolls back to the prior store untouched.
   */
  restoreCanonical(bytes: Uint8Array): void {
    this.restoreInternal(bytes, true);
  }

  async restoreCanonicalAsync(bytes: Uint8Array): Promise<void> {
    await this.restoreAsyncInternal(bytes, true);
  }

  private restoreInternal(bytes: Uint8Array, canonical: boolean): void {
    // Close the current connection BEFORE the backend swaps the storage:
    // file-backed backends (the CLI's durable store) replace the database
    // file in place, and an OS that refuses to unlink an open file (Windows
    // EBUSY) otherwise fails the restore with the old connection still held.
    // A failed swap rolls back to the pre-swap image so the store and its
    // durable local_op_log never stay closed or half-adopted.
    const previous = this.db.serialize?.();
    this.db.close?.();
    let candidate: SqliteDB | undefined;
    try {
      candidate = this.backend.restore(bytes);
      this.adopt(candidate, canonical);
    } catch (error) {
      try {
        candidate?.close?.();
      } catch {
        // Candidate already closed or never opened cleanly.
      }
      this.recoverAfterFailedSwap(previous);
      throw error;
    }
  }

  /**
   * Async restore: awaits the backend's staged restore when it has one (the
   * sqlite-wasm OPFS backend — the bytes land in OPFS, the connection opens
   * by name), else falls back to the synchronous restore. Both paths then
   * take the identical adopt tail and roll back to the pre-restore image on
   * failure.
   */
  async restoreAsync(bytes: Uint8Array): Promise<void> {
    await this.restoreAsyncInternal(bytes, false);
  }

  private async restoreAsyncInternal(bytes: Uint8Array, canonical: boolean): Promise<void> {
    // Same close-first contract as restore() — see there.
    const previous = this.db.serialize?.();
    this.db.close?.();
    let candidate: SqliteDB | undefined;
    try {
      candidate =
        this.backend.restoreAsync !== undefined
          ? await this.backend.restoreAsync(bytes)
          : this.backend.restore(bytes);
      this.adopt(candidate, canonical);
    } catch (error) {
      try {
        candidate?.close?.();
      } catch {
        // Candidate already closed or never opened cleanly.
      }
      await this.recoverAfterFailedSwapAsync(previous);
      throw error;
    }
  }

  private recoverAfterFailedSwap(previous: Uint8Array | undefined): void {
    try {
      this.db.close?.();
    } catch {
      // Outgoing connection already closed.
    }
    if (previous !== undefined) {
      try {
        this.adopt(this.backend.restore(previous));
        return;
      } catch {
        // Fall through to a fresh backend open below.
      }
    }
    this.adopt(this.backend.open());
  }

  private async recoverAfterFailedSwapAsync(previous: Uint8Array | undefined): Promise<void> {
    try {
      this.db.close?.();
    } catch {
      // Outgoing connection already closed.
    }
    if (previous !== undefined) {
      try {
        const next =
          this.backend.restoreAsync !== undefined
            ? await this.backend.restoreAsync(previous)
            : this.backend.restore(previous);
        this.adopt(next);
        return;
      } catch {
        // Fall through to a fresh backend open below.
      }
    }
    this.adopt(this.backend.open());
  }

  /** Drop an in-flight bulk window without maintenance (connection swaps,
   *  close). The maintenance tail cannot run against the swapped/closed
   *  connection. The deferral itself is keyed by the connection (WeakSet),
   *  so a dying connection's entry cannot leak into another Store — nothing
   *  to clear here but the depth and the pragma restore bookkeeping. */
  private abandonBulk(): void {
    if (this.bulkDepth === 0) return;
    this.bulkDepth = 0;
    this.bulkPrevSynchronous = null;
    this.bulkPrevJournalMode = null;
    this.bulkDidApply = false;
  }

  /** The shared restore tail: schema ladder, FTS repair arm, connection swap. */
  private adopt(next: SqliteDB, canonical = false): void {
    this.abandonBulk();
    this.appliedSeqCache = null;
    if (canonical) {
      const inspection = inspectCanonicalSnapshotDb(next, this.canonicalManifest());
      if (!inspection.ok) throw new CanonicalSnapshotError(inspection.code, inspection.reason);
    }
    // The snapshot may carry an OLDER schema than this build (restore swaps
    // the whole database; nothing migrates it afterwards). Bump to the
    // current version — migrate() is version-gated and idempotent, and no-ops
    // when the bytes are already current.
    // Probe BEFORE re-asserting DDL: a canonical image has no search_index,
    // and creating the empty table first would mask the rebuild need.
    const searchMissing = !isSearchIndexQueryable(next);
    migrate(next, this.backend.ftsModule);
    // A restored snapshot is another replica's bytes; its legacy permanent
    // tombstones get the same open-time sweep (idempotent no-op when clean).
    scrubTrashTombstones(next);
    if (searchMissing) {
      dropSearchIndex(next);
      if (next.serialize === undefined) {
        next.close?.();
        throw new Error("store: search_index rebuild requires a serializable backend");
      }
      const repaired = next.serialize();
      next.close?.();
      next = this.backend.restore(repaired);
      // Idempotent DDL (not migrate(): the carried user_version already
      // matches, but the rebuilt connection is missing the index tables —
      // and a canonical image also omits node_stats/local_op_log/sync_state).
      next.exec(schemaSql(this.backend.ftsModule));
      // The same caveat for the v15 list-reads index — it lives outside the
      // canonical DDL (pre-v8 tables can't parse it), so the repair path
      // re-asserts it explicitly.
      next.exec(LIST_READS_INDEX_DDL);
      // …and the v17 resolved-target index (same ladder-gated reason).
      next.exec(RESOLVED_TARGET_INDEX_DDL);
      // …and the v20 bulk-replay indexes (same reason — the alias-closure
      // walk and the child-order-by-child cleanup read them by column).
      next.exec(ALIAS_SOURCE_INDEX_DDL);
      next.exec(CHILD_ORDER_CHILD_INDEX_DDL);
      reindexAllSearch(next);
    } else if (canonical) {
      // Queryable FTS was carried, but other excluded tables may be absent.
      next.exec(schemaSql(this.backend.ftsModule));
    }
    // Canonical images omit node_stats (an order-sensitive derived read
    // cache) — rebuild it exactly on canonical adopt; legacy whole-DB images
    // carry their own node_stats and ride through as imaged.
    if (canonical) rebuildAllNodeStats(next);
    this.db.close?.();
    this.db = next;
    this.closedFlag = false;
    // The restored image is a converged snapshot by contract — its carried
    // window marker (if any) is stale metadata, not a wound to heal: drop
    // it without running the tail.
    this.clearBulkWindowMarker(this.db);
    this.db
      .prepare("UPDATE sync_state SET restore_epoch = restore_epoch + 1")
      .run();
  }

  /** Drop all derived state (schema is recreated empty). A failed reset rolls back to the pre-reset image. */
  reset(): void {
    this.abandonBulk();
    this.appliedSeqCache = null;
    const previous = this.db.serialize?.();
    this.db.close?.();
    try {
      this.db = this.backend.reset();
      this.closedFlag = false;
      migrate(this.db, this.backend.ftsModule);
      scrubTrashTombstones(this.db);
    } catch (error) {
      this.recoverAfterFailedSwap(previous);
      throw error;
    }
  }

  // --- deterministic remote apply, dependency parking & dispositions (store v45) -------

  /** True once `close()` ran without a subsequent connection swap. */
  get isClosed(): boolean {
    return this.closedFlag;
  }

  /** Unique-name raw SQL savepoint — safe inside an outer db.transaction on every adapter (no nested fixed-name SAVEPOINT collision). */
  private withSavepoint<T>(fn: () => T): T {
    const sp = `store_sp_${++this.savepointCounter}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      this.db.exec(`RELEASE ${sp}`);
      return out;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${sp}`);
      this.db.exec(`RELEASE ${sp}`);
      throw error;
    }
  }

  private insertDispositionEnvelope(
    env: Envelope,
    opts: { relaySeq: number | null; errorClass: string; dispositionKind: string; message: string },
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO quarantined_envelope
           (id, workspace_id, op_type, error, payload, quarantined_at,
            hlc_physical, hlc_logical, actor_id,
            envelope_json, relay_seq, error_class, disposition_kind,
            error_message, created_at, legacy_partial)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        env.id,
        env.workspaceId,
        env.opType,
        opts.message,
        JSON.stringify(env.payload),
        env.timestamp,
        env.hlc.physical,
        env.hlc.logical,
        env.actorId,
        JSON.stringify(env),
        opts.relaySeq,
        opts.errorClass,
        opts.dispositionKind,
        opts.message,
        Date.parse(env.timestamp),
      );
  }

  private initDrainContext(ctx: DrainContext): void {
    ctx.initialized = true;
    ctx.insertedCandidates.clear();
    const rows = this.db
      .prepare(
        "SELECT envelope_id, envelope_json, seq, missing_target_id, last_error FROM pending_dependency ORDER BY seq ASC, envelope_id ASC",
      )
      .all() as Array<{
      envelope_id: string;
      envelope_json: string;
      seq: number;
      missing_target_id: string | null;
      last_error: string | null;
    }>;
    const candidateTargets = new Set<string>();
    for (const row of rows) {
      const env = JSON.parse(row.envelope_json) as Envelope;
      const entry: ParkedDrainEntry = {
        envelopeId: row.envelope_id,
        envelope: env,
        seq: row.seq,
        lastError: row.last_error,
        missingTargetId: row.missing_target_id,
        targetNodeId: primaryTargetNodeIdOf(env, row.missing_target_id),
        skippedNow: false,
        removed: false,
      };
      this.addDrainEntry(ctx, entry);
      if (entry.targetNodeId !== null) candidateTargets.add(entry.targetNodeId);
    }
    const present = new Set<string>();
    const targets = [...candidateTargets];
    for (const chunk of inListChunks(targets)) {
      const ph = chunk.map(() => "?").join(",");
      const found = this.db
        .prepare(`SELECT id FROM node WHERE id IN (${ph})`)
        .all(...chunk) as Array<{ id: string }>;
      for (const r of found) present.add(r.id);
    }
    for (const target of targets) {
      if (!present.has(target)) ctx.absentTargetIds.add(target);
    }
    for (const entry of ctx.entries) this.syncDrainEntrySkipped(ctx, entry);
  }

  private addDrainEntry(ctx: DrainContext, entry: ParkedDrainEntry): void {
    ctx.byId.set(entry.envelopeId, entry);
    ctx.entries.push(entry);
    ctx.needsCompact = true;
    if (entry.targetNodeId !== null) {
      let set = ctx.byTarget.get(entry.targetNodeId);
      if (set === undefined) {
        set = new Set();
        ctx.byTarget.set(entry.targetNodeId, set);
      }
      set.add(entry);
    }
  }

  private removeDrainEntry(ctx: DrainContext, entry: ParkedDrainEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    ctx.byId.delete(entry.envelopeId);
    ctx.needsCompact = true;
    if (entry.skippedNow) {
      entry.skippedNow = false;
      ctx.skippedCount -= 1;
    }
    if (entry.targetNodeId !== null) {
      const set = ctx.byTarget.get(entry.targetNodeId);
      if (set !== undefined) {
        set.delete(entry);
        if (set.size === 0) ctx.byTarget.delete(entry.targetNodeId);
      }
    }
  }

  private syncDrainEntrySkipped(ctx: DrainContext, entry: ParkedDrainEntry): void {
    const next =
      !entry.removed && entry.targetNodeId !== null && ctx.absentTargetIds.has(entry.targetNodeId);
    if (entry.skippedNow !== next) {
      ctx.skippedCount += next ? 1 : -1;
      entry.skippedNow = next;
    }
  }

  private setDrainEntryTarget(ctx: DrainContext, entry: ParkedDrainEntry, targetNodeId: string | null): void {
    if (entry.targetNodeId !== targetNodeId) {
      if (entry.targetNodeId !== null) {
        const set = ctx.byTarget.get(entry.targetNodeId);
        if (set !== undefined) {
          set.delete(entry);
          if (set.size === 0) ctx.byTarget.delete(entry.targetNodeId);
        }
      }
      entry.targetNodeId = targetNodeId;
      if (targetNodeId !== null) {
        let set = ctx.byTarget.get(targetNodeId);
        if (set === undefined) {
          set = new Set();
          ctx.byTarget.set(targetNodeId, set);
        }
        set.add(entry);
      }
    }
    this.syncDrainEntrySkipped(ctx, entry);
  }

  private refreshDrainTargetAbsence(ctx: DrainContext, targetNodeId: string): void {
    const present =
      this.db.prepare("SELECT 1 FROM node WHERE id = ?").get(targetNodeId) !== undefined;
    if (present) ctx.absentTargetIds.delete(targetNodeId);
    else ctx.absentTargetIds.add(targetNodeId);
    ctx.insertedCandidates.delete(targetNodeId);
    const affected = ctx.byTarget.get(targetNodeId);
    if (affected !== undefined) {
      for (const entry of affected) this.syncDrainEntrySkipped(ctx, entry);
    }
  }

  private upsertParkedInDrainContext(
    ctx: DrainContext,
    env: Envelope,
    seq: number,
    lastError: string,
    missingTargetId: string | null,
  ): void {
    let entry = ctx.byId.get(env.id);
    if (entry === undefined) {
      entry = {
        envelopeId: env.id,
        envelope: env,
        seq,
        lastError,
        missingTargetId,
        targetNodeId: null,
        skippedNow: false,
        removed: false,
      };
      this.addDrainEntry(ctx, entry);
    } else {
      entry.lastError = lastError;
    }
    entry.missingTargetId = missingTargetId;
    this.setDrainEntryTarget(ctx, entry, primaryTargetNodeIdOf(env, missingTargetId));
    if (entry.targetNodeId !== null) {
      this.refreshDrainTargetAbsence(ctx, entry.targetNodeId);
    }
  }

  private compactDrainEntries(ctx: DrainContext): void {
    if (!ctx.needsCompact) return;
    ctx.entries = ctx.entries.filter((entry) => !entry.removed);
    ctx.entries.sort(
      (a, b) => a.seq - b.seq || (a.envelopeId < b.envelopeId ? -1 : a.envelopeId > b.envelopeId ? 1 : 0),
    );
    ctx.needsCompact = false;
  }

  /**
   * Must run inside an open transaction. Returns applied (in apply order) and
   * dispositions produced. Retries every non-skipped parked row in `(seq,
   * envelope_id)` order to fixpoint; primary-target misses whose `node` row is
   * still absent are skipped without an apply attempt because their first
   * `requireNode` check would throw the identical NotFoundError again.
   */
  private runDrainFixpointInTx(
    ctx: DrainContext,
    applied: RemoteApplyOutcome["applied"],
    dispositions: RemoteDispositionRecord[],
    recordCursor: (env: Envelope) => void,
  ): void {
    if (!ctx.initialized) this.initDrainContext(ctx);
    const deleteStmt = this.db.prepare("DELETE FROM pending_dependency WHERE envelope_id = ?");
    const updateStmt = this.db.prepare(
      "UPDATE pending_dependency SET last_error = ?, missing_target_id = ? WHERE envelope_id = ?",
    );
    for (;;) {
      if (ctx.byId.size === 0) return;
      if (ctx.skippedCount === ctx.byId.size) {
        let pendingTargetInsert = false;
        for (const id of ctx.insertedCandidates) {
          if (ctx.absentTargetIds.has(id)) {
            pendingTargetInsert = true;
            break;
          }
        }
        if (!pendingTargetInsert) return;
      }
      this.compactDrainEntries(ctx);
      let progress = false;
      for (const entry of ctx.entries) {
        if (entry.removed) continue;
        if (entry.skippedNow) {
          if (ctx.insertedCandidates.has(entry.targetNodeId!)) {
            this.refreshDrainTargetAbsence(ctx, entry.targetNodeId!);
          }
          if (entry.skippedNow) continue;
        }
        const env = entry.envelope;
        if (this.hasApplied(env.id)) {
          deleteStmt.run(env.id);
          this.removeDrainEntry(ctx, entry);
          progress = true;
          continue;
        }
        try {
          const summary = this.withSavepoint(() => applyEnvelope(this.db, env));
          recordCursor(env);
          deleteStmt.run(env.id);
          this.removeDrainEntry(ctx, entry);
          applied.push({ envelope: env, summary, fromDrain: true });
          progress = true;
        } catch (err) {
          if (isRemoteHaltError(err) || !(err instanceof StoreError)) throw err;
          if (err instanceof NotFoundError) {
            const msg = err.message;
            const miss = extractMissingTargetId(err);
            if (entry.lastError !== msg || entry.missingTargetId !== miss) {
              updateStmt.run(msg, miss, env.id);
              entry.lastError = msg;
              entry.missingTargetId = miss;
              this.setDrainEntryTarget(ctx, entry, primaryTargetNodeIdOf(env, miss));
              if (entry.targetNodeId !== null) {
                this.refreshDrainTargetAbsence(ctx, entry.targetNodeId);
              }
            }
            continue;
          }
          const cls = dispositionErrorClass(err);
          this.insertDispositionEnvelope(env, {
            relaySeq: entry.seq,
            errorClass: cls,
            dispositionKind: cls,
            message: err.message,
          });
          recordCursor(env);
          deleteStmt.run(env.id);
          this.removeDrainEntry(ctx, entry);
          dispositions.push({ envelope: env, errorClass: cls, dispositionKind: cls, message: err.message });
          progress = true;
        }
      }
      if (!progress) return;
    }
  }

  /**
   * Deterministic remote apply of a batch in server `seq` order:
   * - Every envelope validated BEFORE the transaction opens (`EnvelopeValidationError`
   *   / zod schema / unknown `opType` throws before any write — halt cursor fail-loud).
   * - Per envelope inside ONE outer batch transaction with per-envelope raw SAVEPOINT
   *   rollback (failed `applyEnvelope` partial writes never leak):
   *   - clean apply / duplicate → `applied_envelope` recorded (duplicates skip apply);
   *   - `NotFoundError` → durable `pending_dependency` park (NOT in `applied_envelope`);
   *   - other `StoreError` (non-`EnvelopeValidationError`) → `quarantined_envelope` row
   *     with full `envelope_json`, `relay_seq`, `error_class`, `disposition_kind`,
   *     `error_message`, deterministic `created_at`, and `applied_envelope` record;
   *   - non-`StoreError` programming errors halt (rethrow, roll back batch transaction).
   * - After EVERY cleanly applied input envelope, parked dependencies drain to fixpoint
   *   in `(seq, envelope_id)` order (never at page/sub-batch boundaries). Drain applies
   *   inside their own SAVEPOINTs; drain `NotFound` stays parked; drain non-NotFound
   *   `StoreError` moves to `quarantined_envelope` deterministically.
   */
  applyRemoteDeterministic(
    inputs: unknown[],
    options: { prevalidated?: boolean; seqs?: Record<string, number>; fallbackStartSeq?: number; generation?: number } = {},
  ): RemoteApplyOutcome {
    const validated = inputs.map((input) => validateEnvelope(input));
    const generation = options.generation ?? 0;
    const indexed = validated.map((env, i) => {
      const seq = options.seqs?.[env.id] ?? (options.fallbackStartSeq !== undefined ? options.fallbackStartSeq + i : undefined);
      if (seq === undefined || !Number.isInteger(seq) || seq < 0) {
        throw new Error(`applyRemoteDeterministic: missing relay seq for envelope ${env.id}`);
      }
      return { env, index: i, seq };
    });
    indexed.sort((a, b) => a.seq - b.seq || (a.env.id < b.env.id ? -1 : a.env.id > b.env.id ? 1 : 0));

    const results: Array<RemoteApplyItemResult | undefined> = new Array(inputs.length);
    const applied: RemoteApplyOutcome["applied"] = [];
    const dispositions: RemoteDispositionRecord[] = [];
    const cursorMax = new Map<string, number>();
    const drainCtx = createDrainContext();

    const recordCursor = (env: Envelope): void => {
      noteNodeInsertCandidate(drainCtx, env);
      this.recordEnvelope(env.id, env.timestamp);
      cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, this.appliedSeqCache ?? 0));
      if (this.bulkDepth > 0) this.bulkDidApply = true;
    };

    const upsertPendingStmt = this.db.prepare(
      `INSERT INTO pending_dependency
         (envelope_id, workspace_id, envelope_json, seq, missing_target_id, last_error, parked_generation)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(envelope_id) DO UPDATE SET
         last_error = excluded.last_error,
         missing_target_id = excluded.missing_target_id`,
    );

    this.db.transaction(() => {
      for (const item of indexed) {
        const { env, seq: seqNum } = item;
        if (this.hasApplied(env.id)) {
          results[item.index] = {
            envelope: env,
            summary: { opType: env.opType, affectedNodeIds: [], ignored: true },
            status: "duplicate",
          };
          continue;
        }
        try {
          const summary = this.withSavepoint(() => applyEnvelope(this.db, env));
          recordCursor(env);
          results[item.index] = { envelope: env, summary, status: "applied" };
          applied.push({ envelope: env, summary, fromDrain: false });
          this.runDrainFixpointInTx(drainCtx, applied, dispositions, recordCursor);
        } catch (err) {
          if (isRemoteHaltError(err) || !(err instanceof StoreError)) throw err;
          if (err instanceof NotFoundError) {
            const missingTargetId = extractMissingTargetId(err);
            upsertPendingStmt.run(
              env.id,
              env.workspaceId,
              JSON.stringify(env),
              seqNum,
              missingTargetId,
              err.message,
              generation,
            );
            if (drainCtx.initialized) {
              this.upsertParkedInDrainContext(drainCtx, env, seqNum, err.message, missingTargetId);
            }
            results[item.index] = {
              envelope: env,
              summary: { opType: env.opType, affectedNodeIds: [], ignored: true, parked: true, error: err.message },
              status: "parked",
            };
          } else {
            const cls = dispositionErrorClass(err);
            this.insertDispositionEnvelope(env, {
              relaySeq: seqNum,
              errorClass: cls,
              dispositionKind: cls,
              message: err.message,
            });
            recordCursor(env);
            dispositions.push({ envelope: env, errorClass: cls, dispositionKind: cls, message: err.message });
            results[item.index] = {
              envelope: env,
              summary: {
                opType: env.opType,
                affectedNodeIds: [],
                ignored: true,
                quarantined: true,
                dispositionKind: cls,
                errorClass: cls,
                error: err.message,
              },
              status: "dispositioned",
            };
          }
        }
      }
      for (const [workspaceId, seq] of cursorMax) this.advanceCursor(workspaceId, seq);
    })();

    return { results: results.map((r) => r!), applied, dispositions };
  }

  /** Explicit dependency drain outside pull (fixpoint in `(seq, envelope_id)` order, one transaction). */
  drainPendingDependencies(): { applied: RemoteApplyOutcome["applied"]; dispositions: RemoteDispositionRecord[] } {
    const applied: RemoteApplyOutcome["applied"] = [];
    const dispositions: RemoteDispositionRecord[] = [];
    const cursorMax = new Map<string, number>();
    const drainCtx = createDrainContext();
    const recordCursor = (env: Envelope): void => {
      noteNodeInsertCandidate(drainCtx, env);
      this.recordEnvelope(env.id, env.timestamp);
      cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, this.appliedSeqCache ?? 0));
      if (this.bulkDepth > 0) this.bulkDidApply = true;
    };
    this.db.transaction(() => {
      this.runDrainFixpointInTx(drainCtx, applied, dispositions, recordCursor);
      for (const [workspaceId, seq] of cursorMax) this.advanceCursor(workspaceId, seq);
    })();
    return { applied, dispositions };
  }

  /**
   * Generation-end drain + terminalization at explicit head H (call after the
   * last catch-up page, before WS frames and before any checkpoint upload):
   * drain ready parked to fixpoint, then transition EVERY remaining parked
   * row atomically to `quarantined_envelope` with disposition kind
   * `not_found_unresolved` (full envelope JSON preserved) and record in
   * `applied_envelope`. Pure function of prefix `1..H`.
   */
  finalizeRemoteGeneration(): RemoteFinalizeOutcome {
    const applied: RemoteApplyOutcome["applied"] = [];
    const dispositions: RemoteDispositionRecord[] = [];
    let terminalizedCount = 0;
    const cursorMax = new Map<string, number>();
    const drainCtx = createDrainContext();
    const recordCursor = (env: Envelope): void => {
      noteNodeInsertCandidate(drainCtx, env);
      this.recordEnvelope(env.id, env.timestamp);
      cursorMax.set(env.workspaceId, Math.max(cursorMax.get(env.workspaceId) ?? 0, this.appliedSeqCache ?? 0));
      if (this.bulkDepth > 0) this.bulkDidApply = true;
    };
    this.db.transaction(() => {
      this.runDrainFixpointInTx(drainCtx, applied, dispositions, recordCursor);
      const remaining = this.db
        .prepare("SELECT envelope_id, envelope_json, seq, last_error FROM pending_dependency ORDER BY seq ASC, envelope_id ASC")
        .all() as Array<{ envelope_id: string; envelope_json: string; seq: number; last_error: string | null }>;
      const deleteStmt = this.db.prepare("DELETE FROM pending_dependency WHERE envelope_id = ?");
      for (const row of remaining) {
        const env = JSON.parse(row.envelope_json) as Envelope;
        if (!this.hasApplied(env.id)) {
          const message = row.last_error ?? "unresolved dependency at generation head";
          this.insertDispositionEnvelope(env, {
            relaySeq: row.seq,
            errorClass: NOT_FOUND_UNRESOLVED_DISPOSITION,
            dispositionKind: NOT_FOUND_UNRESOLVED_DISPOSITION,
            message,
          });
          recordCursor(env);
          terminalizedCount += 1;
          dispositions.push({
            envelope: env,
            errorClass: NOT_FOUND_UNRESOLVED_DISPOSITION,
            dispositionKind: NOT_FOUND_UNRESOLVED_DISPOSITION,
            message,
          });
        }
        deleteStmt.run(env.id);
      }
      for (const [workspaceId, seq] of cursorMax) this.advanceCursor(workspaceId, seq);
    })();
    return { applied, dispositions, drainedCount: applied.length, terminalizedCount };
  }

  remoteQuarantinedCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM quarantined_envelope").get() as { n: number }).n;
  }

  pendingDependencyCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM pending_dependency").get() as { n: number }).n;
  }

  countPendingDependenciesUpTo(maxSeq: number): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS n FROM pending_dependency WHERE seq <= ?").get(maxSeq) as { n: number }
    ).n;
  }

  pendingDependencies(): PendingDependencyRow[] {
    const rows = this.db
      .prepare(
        `SELECT envelope_id, workspace_id, envelope_json, seq, missing_target_id, last_error, parked_generation
         FROM pending_dependency ORDER BY seq ASC, envelope_id ASC`,
      )
      .all() as Array<{
      envelope_id: string;
      workspace_id: string;
      envelope_json: string;
      seq: number;
      missing_target_id: string | null;
      last_error: string | null;
      parked_generation: number;
    }>;
    return rows.map((row) => ({
      envelopeId: row.envelope_id,
      workspaceId: row.workspace_id,
      envelope: JSON.parse(row.envelope_json) as Envelope,
      seq: row.seq,
      missingTargetId: row.missing_target_id,
      lastError: row.last_error,
      parkedGeneration: row.parked_generation,
    }));
  }

  /** Rich full-envelope remote disposition rows (`quarantined_envelope`), ordered deterministically. */
  remoteDispositions(): QuarantinedDispositionRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id, op_type, relay_seq, error_class, disposition_kind,
                error_message, envelope_json, legacy_partial, quarantined_at, created_at
         FROM quarantined_envelope
         ORDER BY COALESCE(relay_seq, -1) ASC, id ASC`,
      )
      .all() as Array<{
      id: string;
      workspace_id: string;
      op_type: string;
      relay_seq: number | null;
      error_class: string | null;
      disposition_kind: string | null;
      error_message: string | null;
      envelope_json: string | null;
      legacy_partial: number;
      quarantined_at: string;
      created_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      opType: r.op_type,
      relaySeq: r.relay_seq,
      errorClass: r.error_class,
      dispositionKind: r.disposition_kind,
      errorMessage: r.error_message,
      envelopeJson: r.envelope_json,
      legacyPartial: r.legacy_partial,
      quarantinedAt: r.quarantined_at,
      createdAt: r.created_at,
    }));
  }

  /** Sorted ids of `affectedNodeIds` from remote disposition envelopes that intersect [nodeIds]. */
  findQuarantinedAffectedOverlap(nodeIds: readonly string[]): string[] {
    if (nodeIds.length === 0) return [];
    const targets = new Set(nodeIds);
    const overlap = new Set<string>();
    const rows = this.db
      .prepare("SELECT envelope_json FROM quarantined_envelope WHERE envelope_json IS NOT NULL")
      .all() as Array<{ envelope_json: string }>;
    for (const row of rows) {
      try {
        const env = JSON.parse(row.envelope_json) as { affectedNodeIds?: unknown };
        if (!Array.isArray(env.affectedNodeIds)) continue;
        for (const id of env.affectedNodeIds) {
          if (typeof id === "string" && targets.has(id)) overlap.add(id);
        }
      } catch {
        // Ignore unparseable legacy metadata rows.
      }
    }
    return [...overlap].sort();
  }

  close(): void {
    this.abandonBulk();
    this.closedFlag = true;
    this.db.close?.();
  }
}
