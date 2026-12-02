/**
 * Attachments goes global (2026-12-02, the file-drop slice — amends the
 * 2026-10-20 seed-scope audit's local ruling): dropping a file on ANY node
 * attaches it through the seeded `attachments` property, so every node must
 * be ELIGIBLE to carry it. The seed flips to `global: true` (absent
 * scopeClassIds); the source binding row stays (bindings are per-class
 * config, zero availability semantics — the url→source precedent).
 *
 * Seeds only shape NEW workspaces; live workspaces converge by an APPENDED
 * envelope (migrations.md Path A — the immutable relay log is never edited):
 * one `propertySchema.update { propertySchemaId: attachments, scopeClassIds: null }`
 * per workspace whose converged row is still local. `scopeClassIds: null` is
 * the pinned keep/clear contract (fixtures property-schema-update-fields.json
 * / property-schema-scope.json) — accepted by every client's
 * propertySchema.update validator since the property-scope batch (no
 * lockstep gate; the migrate-seed-scope-flips precedent).
 *
 * The plan is read from a SCRATCH derived store (latest snapshot + log tail),
 * so the compared scope is the converged log state. The envelope is validated
 * through the protocol zod schemas BEFORE anything is inserted. Idempotent:
 * a second run plans nothing (the converged scope is already NULL).
 *
 * DRY RUN BY DEFAULT: without --apply the script prints the full plan and
 * writes nothing. --apply inserts through RelayStorage.ingest and then
 * verifies: the new envelope reads back from the log and a FRESH scratch
 * store applying the tail since the snapshot converges the row to
 * scope_class_ids NULL.
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-attachments-global.mts \
 *     --data-dir ../../config/notees/sync [--workspace <uuid> | --all] [--apply]
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  envelopeSchema,
  newEnvelope,
  payloadSchemaFor,
  type Envelope,
} from "../packages/protocol/src/index.ts";
import { SYSTEM_PROPERTY_UUIDS } from "../packages/domain/src/index.ts";
import { Store } from "../packages/store/src/index.ts";

import { RelayStorage } from "../apps/server/src/relay-storage.ts";

import {
  buildScratchStore as scratchStoreBuild,
  refuseIfContentOnKeyed,
  type MigrationContentClass,
} from "./lib/scratch-store.ts";

/**
 * This migration's content class (the dev-ops contract, scripts/lib/scratch-store.ts):
 * "scaffolding" touches the schema/binding rows every replica derives identically.
 */
export const CONTENT_CLASS: MigrationContentClass = "scaffolding";

const ACTOR = "01920000-0000-7000-8000-0000000000a2";
const DEVICE = "migrate-attachments-global";
const CLIENT = "migrate-attachments-global";
const DEFAULT_WORKSPACE = "3b30e070-039b-47bc-ad0d-2440a2f173c5";

const ATTACHMENTS = SYSTEM_PROPERTY_UUIDS.attachments;

// --- CLI ----------------------------------------------------------------------

interface CliOptions {
  dataDir: string;
  workspace: string;
  all: boolean;
  apply: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    dataDir: value("--data-dir") ?? "config/notees/sync",
    workspace: value("--workspace") ?? DEFAULT_WORKSPACE,
    all: argv.includes("--all"),
    apply: argv.includes("--apply"),
  };
}

/** Every workspace id the relay log carries. */
function listWorkspaces(relay: RelayStorage): string[] {
  const rows = relay.db
    .prepare("SELECT DISTINCT workspace_id FROM envelope ORDER BY workspace_id")
    .all() as Array<{ workspace_id: string }>;
  return rows.map((row) => row.workspace_id);
}

// --- scratch derived store ----------------------------------------------------

/**
 * The shared scratch build (scripts/lib/scratch-store.ts — the sealed gate +
 * the skip accounting) plus this migration's house skip line.
 */
function buildScratchStore(relay: RelayStorage, workspaceId: string): Store {
  return scratchStoreBuild(relay, workspaceId, ({ encrypted, pending }) => {
    console.log(
      `  (scratch: ${encrypted} encrypted + ${pending} pending envelope(s) skipped — ` +
        "a keyed workspace's sealed content is invisible to a server-side plan)",
    );
  });
}

// --- planning -----------------------------------------------------------------

interface FlipPlan {
  /** The converged scope list (null = already global — nothing to do). */
  currentScope: string[] | null;
  /** The schema row is absent from this workspace entirely. */
  schemaMissing: boolean;
}

function planFlip(store: Store): FlipPlan {
  const row = store.database
    .prepare("SELECT scope_class_ids FROM property_schema WHERE id = ?")
    .get(ATTACHMENTS) as { scope_class_ids: string | null } | undefined;
  return {
    currentScope:
      row === undefined
        ? null
        : row.scope_class_ids === null
          ? null
          : (JSON.parse(row.scope_class_ids) as string[]),
    schemaMissing: row === undefined,
  };
}

// --- envelopes ----------------------------------------------------------------

function buildEnvelope(workspaceId: string): Envelope {
  return newEnvelope({
    workspaceId,
    actorId: ACTOR,
    deviceId: DEVICE,
    client: CLIENT,
    hlc: { physical: Date.now(), logical: 0 },
    affectedNodeIds: [],
    opType: "propertySchema.update",
    payload: { propertySchemaId: ATTACHMENTS, scopeClassIds: null },
  });
}

/** The protocol gate: the envelope must satisfy the envelope schema AND the
 *  per-op payload schema before anything is inserted. */
function validateEnvelope(envelope: Envelope): void {
  const envResult = envelopeSchema.safeParse(envelope);
  if (!envResult.success) {
    throw new Error(`refusing to insert: envelope invalid — ${envResult.error.message}`);
  }
  const schema = payloadSchemaFor(envelope.opType);
  if (schema === undefined || !schema.safeParse(envelope.payload).success) {
    throw new Error(`refusing to insert: ${envelope.opType} payload fails protocol validation`);
  }
}

// --- verification -------------------------------------------------------------

/**
 * Post-insert verification, straight from the persisted log: the new envelope
 * reads back (protocol-valid), and a FRESH scratch store applying the tail
 * INCLUDING it converges the attachments row to scope_class_ids NULL.
 */
function verify(relay: RelayStorage, workspaceId: string, snapshotSeq: number): void {
  const rows = relay
    .allEnvelopes(workspaceId)
    .filter((envelope) => envelope.deviceId === DEVICE);
  if (rows.length !== 1) {
    throw new Error(`read-back mismatch: expected 1 new envelope, found ${rows.length}`);
  }
  const stored = envelopeSchema.parse(rows[0]);
  const schema = payloadSchemaFor(stored.opType);
  if (schema === undefined || !schema.safeParse(stored.payload).success) {
    throw new Error(`read-back envelope ${stored.id} (${stored.opType}) fails protocol validation`);
  }

  const store = buildScratchStore(relay, workspaceId);
  try {
    const row = store.database
      .prepare("SELECT scope_class_ids FROM property_schema WHERE id = ?")
      .get(ATTACHMENTS) as { scope_class_ids: string | null } | undefined;
    if (row === undefined) {
      throw new Error("verification failed: the attachments schema row is missing after the migration");
    }
    if (row.scope_class_ids !== null) {
      throw new Error(
        `verification failed: attachments scope_class_ids = ${row.scope_class_ids}, expected NULL`,
      );
    }
  } finally {
    store.close();
  }

  console.log(
    `verify: 1 new envelope read back (propertySchema.update); ` +
      `tail applied clean since seq ${snapshotSeq}; attachments converges to global scope.`,
  );
}

// --- main ---------------------------------------------------------------------

function migrateWorkspace(relay: RelayStorage, workspaceId: string, apply: boolean): void {
  const snapshot = relay.latestSnapshot(workspaceId);
  const snapshotSeq = snapshot?.up_to_seq ?? 0;
  const latestSeq = relay.latestSeq(workspaceId);
  console.log(
    `\nworkspace ${workspaceId}: log seq ${latestSeq}, snapshot ${snapshot?.id ?? "(none)"} at seq ${snapshotSeq}`,
  );

  const store = buildScratchStore(relay, workspaceId);
  const plan = planFlip(store);
  store.close();

  if (plan.schemaMissing) {
    console.log(
      "  attachments not authored in this workspace (nothing to do — the server seed authors it global).",
    );
    return;
  }
  if (plan.currentScope === null) {
    console.log("  already global — nothing to do.");
    return;
  }
  console.log(
    `  attachments (${ATTACHMENTS})  scopeClassIds ${JSON.stringify(plan.currentScope)} → null (global)`,
  );

  const envelope = buildEnvelope(workspaceId);
  validateEnvelope(envelope);
  console.log("1 envelope built and protocol-validated.");

  if (!apply) {
    console.log("dry run — re-run with --apply to append the envelope to the relay log.");
    return;
  }

  const { savedIds } = relay.ingest([envelope]);
  if (savedIds.length !== 1) {
    throw new Error(`ingest saved ${savedIds.length}/1 envelopes (duplicate id?)`);
  }
  console.log("ingested 1 envelope into the relay log.");

  verify(relay, workspaceId, snapshotSeq);
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const relay = new RelayStorage(
    join(options.dataDir, "relay.db"),
    join(options.dataDir, "snapshots"),
  );

  try {
    const workspaces = options.all ? listWorkspaces(relay) : [options.workspace];
    console.log(
      `attachments-global flip: ${workspaces.length} workspace(s) (${options.apply ? "--apply" : "dry run"})`,
    );
    for (const workspaceId of workspaces) {
      refuseIfContentOnKeyed(options.dataDir, workspaceId, CONTENT_CLASS, "migrate-attachments-global.mts");
      migrateWorkspace(relay, workspaceId, options.apply);
    }
    if (options.apply) {
      console.log(
        "\ndone. RESTART the sync server so its running derived store rehydrates from the appended log.",
      );
    }
  } finally {
    relay.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
