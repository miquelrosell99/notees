/**
 * The contacts family property seed (contacts-management slice 1): the six
 * contact-channel schemas — multi text `email`/`phone`/`address` and single
 * text `website` bound to the `agent` base (person/organization inherit
 * through the extends chain), plus `jobTitle` and the multi object `worksAt`
 * relation (filtered to organizations) on `person` — seed at the reserved
 * …0005- block (packages/domain SYSTEM_PROPERTY_SPECS; email/phone PINNED +
 * node-row-previewed, the rest plain).
 *
 * Seeds only shape NEW workspaces (the server seed authors both rows); live
 * workspaces converge by APPENDED envelopes (migrations.md Path A — the
 * immutable relay log is never edited):
 *
 *  - a contacts SCHEMA is missing → one `propertySchema.create` (the seed
 *    shape at the reserved id, scoped to the bound class) followed by one
 *    `class.property.set` carrying the seed's flags, both in the SAME
 *    ingest;
 *  - the schema exists but the bound-class BINDING ROW is missing → the
 *    `class.property.set` alone;
 *  - the binding row EXISTS without a seed-declared flag (email/phone
 *    unpinned or unpreviewed) → `class.property.set { pinned: true }` /
 *    `{ showInNodeRows: true }` (patch semantics — one-directional: a
 *    user-set flag the seed does not declare is never cleared);
 *  - the stored scope excludes the bound class (a class-local list that
 *    would make the R5 dead-config check reject the binding) →
 *    `propertySchema.update { scopeClassIds: [bindClass] }` FIRST, the
 *    binding in the same ingest, ordered after it (the
 *    migrate-url-source-binding precedent). A stored GLOBAL scope (null) is
 *    wider than the seed but legal — reported, never touched (INSERT-or-
 *    ignore: first writer wins);
 *  - attribute drift on an EXISTING schema (type/name/multi mismatching the
 *    seed) is REPORTED, never touched — client-authored data is never
 *    clobbered;
 *  - a bound-class NODE (`agent`/`person`) is absent → that class's rows
 *    are skipped (the web contacts-hub ensure self-heals the family).
 *
 * The plan is read from a SCRATCH derived store (latest snapshot + log tail —
 * the same restore+catch-up shape the sync server hydrates with), so the
 * compared rows are the converged log state. Every envelope is validated
 * through the protocol zod schemas BEFORE anything is inserted. Idempotent:
 * a second run plans nothing (the schemas + flagged binding rows exist).
 *
 * DRY RUN BY DEFAULT: without --apply the script prints the full plan and
 * writes nothing. --apply inserts through RelayStorage.ingest and then
 * verifies: the new envelopes read back from the log and a FRESH scratch
 * store applying the tail since the snapshot (zero StoreError throws, the
 * schema + flagged binding rows present).
 *
 * THE LIVE-STACK PATH (recommended): `--apply --server http://localhost:8377`
 * posts the batch to the sync server's `POST /api/admin/append` (operator
 * key from `<data-dir>/api_key.txt`, or `--api-key`) — the ONE write path
 * (relay ingest + derived apply), so the server's own stores converge
 * before the response: no restart, no derived-cache wipe, no side-channel
 * relay.db writes under a running server. Idempotent either way.
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-contact-properties.mts \
 *     --data-dir /path/to/your/stack/config/notees/sync [--workspace <uuid> | --all] [--apply] \
 *     [--server http://localhost:8377] [--api-key <operator key>]
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { envelopeSchema, payloadSchemaFor, type Envelope } from "../packages/protocol/src/index.ts";
import { Store } from "../packages/store/src/index.ts";

import { RelayStorage } from "../apps/server/src/relay-storage.ts";

import {
  buildScratchStore as scratchStoreBuild,
  refuseIfContentOnKeyed,
  type MigrationContentClass,
} from "./lib/scratch-store.ts";

/**
 * This migration's content class (the dev-ops contract, scripts/lib/scratch-store.ts):
 * "content" plans against the object graph — refused server-side on a keyed workspace (run it through a keyed client).
 */
export const CONTENT_CLASS: MigrationContentClass = "content";

const DEFAULT_WORKSPACE = "3b30e070-039b-47bc-ad0d-2440a2f173c5";


// The migration's planning core is NODE-FREE (scripts/lib/migrations/ — the
// client-side executor pattern): the pending probe, the planner, the op
// builder, and the envelope builder all live there, importable verbatim by
// a keyed client through the vendor pin. This script keeps the CLI shape by
// delegating; its rehearsal suite is the pin (it imports the planner and
// builder through the re-export below).
import {
  buildEnvelopes,
  CONTACTS_BATCH,
  MIGRATION_IDENTITY,
  planContacts,
  validateEnvelopes,
} from "./lib/migrations/contact-properties.ts";

export {
  buildEnvelopes,
  planContacts,
  type ContactsPlan,
} from "./lib/migrations/contact-properties.ts";


// --- CLI ----------------------------------------------------------------------

interface CliOptions {
  dataDir: string;
  workspace: string;
  all: boolean;
  apply: boolean;
  /** The live-stack path: apply through POST /api/admin/append. */
  server: string | null;
  apiKey: string | null;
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
    server: value("--server") ?? null,
    apiKey: value("--api-key") ?? null,
  };
}

/** Every workspace id the relay log carries. */
function listWorkspaces(relay: RelayStorage): string[] {
  return relay.listWorkspaceIds();
}

/**
 * The operator credential for the --server path: --api-key wins, else the
 * stack's api_key.txt beside the data dir (the deploy layout).
 */
function operatorKeyOf(options: CliOptions): string {
  if (options.apiKey !== null) return options.apiKey;
  try {
    return readFileSync(join(options.dataDir, "api_key.txt"), "utf8").trim();
  } catch {
    throw new Error(
      "--server needs the operator key: pass --api-key or keep api_key.txt beside --data-dir",
    );
  }
}

/**
 * Apply one workspace's batch through the running server (the one write
 * path). Answers the saved ids — an empty list means the batch was already
 * applied (idempotent re-run); the server's derived stores converge before
 * the response, so no restart or cache wipe follows.
 */
async function appendViaServer(
  options: CliOptions,
  workspaceId: string,
  envelopes: Envelope[],
): Promise<{ savedIds: string[]; pending: number }> {
  const base = options.server!.replace(/\/$/, "");
  const response = await fetch(`${base}/api/admin/append`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-Key": operatorKeyOf(options) },
    body: JSON.stringify({ workspaceId, envelopes }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`POST /api/admin/append answered ${response.status}: ${body}`);
  }
  const result = (await response.json()) as { savedIds: string[]; pending: number };
  return { savedIds: result.savedIds, pending: result.pending };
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


// --- planning + envelopes -------------------------------------------------------
// planContacts / buildEnvelopes / validateEnvelopes live in the node-free core,
// re-exported above. The op-triple primitive behind the envelope builder is
// the shape a client-side executor stamps with its session constants through
// the normal write path.

// --- verification -------------------------------------------------------------

/**
 * Post-insert verification, straight from the persisted log:
 *  1. read the new envelopes back (count + protocol validation),
 *  2. build a FRESH scratch store from the same snapshot and apply the tail
 *     INCLUDING the new envelopes — zero StoreError throws,
 *  3. assert every contacts schema row exists and every planned binding row
 *     carries the seed's flags.
 */
function verify(
  relay: RelayStorage,
  workspaceId: string,
  expectedCount: number,
): void {
  const rows = relay
    .allEnvelopes(workspaceId)
    .filter((envelope) => envelope.deviceId === MIGRATION_IDENTITY.deviceId);
  if (rows.length !== expectedCount) {
    throw new Error(`read-back mismatch: expected ${expectedCount} new envelopes, found ${rows.length}`);
  }
  for (const envelope of rows) {
    const stored = envelopeSchema.parse(envelope);
    const schema = payloadSchemaFor(stored.opType);
    if (schema === undefined || !schema.safeParse(stored.payload).success) {
      throw new Error(`read-back envelope ${stored.id} (${stored.opType}) fails protocol validation`);
    }
  }

  const store = buildScratchStore(relay, workspaceId);
  try {
    for (const entry of CONTACTS_BATCH) {
      const schema = store.database
        .prepare("SELECT id FROM property_schema WHERE id = ?")
        .get(entry.schemaId) as { id: string } | undefined;
      if (schema === undefined) {
        throw new Error(
          `verification failed: the ${entry.name} schema row is missing after the migration`,
        );
      }
      const binding = store.database
        .prepare(
          "SELECT pinned, show_in_node_rows FROM class_property WHERE class_id = ? AND property_schema_id = ?",
        )
        .get(entry.bindClassId, entry.schemaId) as
        | { pinned: number; show_in_node_rows: number }
        | undefined;
      if (binding === undefined) {
        throw new Error(
          `verification failed: the ${entry.bindClassName}↔${entry.name} binding row is missing after the migration`,
        );
      }
      if (entry.pinned && binding.pinned !== 1) {
        throw new Error(
          `verification failed: the ${entry.bindClassName}↔${entry.name} binding row is not pinned after the migration`,
        );
      }
      if (entry.showInNodeRows && binding.show_in_node_rows !== 1) {
        throw new Error(
          `verification failed: the ${entry.bindClassName}↔${entry.name} binding row is not node-row-previewed after the migration`,
        );
      }
    }
  } finally {
    store.close();
  }

  console.log(
    `verify: ${rows.length} new envelope(s) read back; tail applied clean; ` +
      "the contacts schemas + flagged binding rows converge.",
  );
}

// --- main ---------------------------------------------------------------------

async function migrateWorkspace(relay: RelayStorage, options: CliOptions, workspaceId: string): Promise<void> {
  const apply = options.apply;
  const snapshot = relay.latestSnapshot(workspaceId);
  const snapshotSeq = snapshot?.up_to_seq ?? 0;
  const latestSeq = relay.latestSeq(workspaceId);
  console.log(
    `\nworkspace ${workspaceId}: log seq ${latestSeq}, snapshot ${snapshot?.id ?? "(none)"} at seq ${snapshotSeq}`,
  );

  const store = buildScratchStore(relay, workspaceId);
  const plan = planContacts(store);
  store.close();

  if (plan.classesMissing) {
    console.log(
      "  agent/person class nodes not present — nothing to do (the web contacts-hub ensure self-heals the family).",
    );
    return;
  }
  const pending = plan.properties.filter(
    (property) => property.schemaMissing || property.scopeConverge || property.binding.planSet,
  );
  if (pending.length === 0) {
    console.log(
      "  already converged — the contacts schemas + flagged binding rows exist. Nothing to do.",
    );
    return;
  }

  console.log("planned contacts family property seed:");
  for (const property of plan.properties) {
    if (property.schemaMissing) {
      console.log(
        `  propertySchema.create { propertySchemaId: <${property.name}>, name: ${JSON.stringify(property.displayName)}, type: ${property.type}, multi: ${property.multi}, scopeClassIds: [<${property.binding.className}>] }`,
      );
    }
    if (property.scopeConverge) {
      console.log(
        `  propertySchema.update { propertySchemaId: <${property.name}>, scopeClassIds: [<${property.binding.className}>] } FIRST — stored scope drifted: ` +
          JSON.stringify(property.storedScope),
      );
    }
    if (property.binding.planSet) {
      const flags = [
        ...(CONTACTS_BATCH.find((b) => b.schemaId === property.schemaId)!.pinned ? ["pinned: true"] : []),
        ...(CONTACTS_BATCH.find((b) => b.schemaId === property.schemaId)!.showInNodeRows
          ? ["showInNodeRows: true"]
          : []),
      ];
      console.log(
        `  class.property.set { classId: <${property.binding.className}>, propertySchemaId: <${property.name}>${flags.length > 0 ? `, ${flags.join(", ")}` : ""} }` +
          (property.binding.bound ? " — flag patch" : ""),
      );
    } else if (property.binding.classNodeMissing) {
      console.log(
        `  (${property.binding.className} class node absent — the ${property.name} binding row is the web ensure's job)`,
      );
    }
    for (const drift of property.attributeDrift) {
      console.log(`  reported drift (NOT touched): ${property.name}: ${drift}`);
    }
  }

  const envelopes = buildEnvelopes(workspaceId, plan, Date.now());
  validateEnvelopes(envelopes);
  console.log(`${envelopes.length} envelope(s) built and protocol-validated.`);

  if (!apply) {
    console.log("dry run — re-run with --apply to append these envelopes to the relay log.");
    return;
  }

  if (options.server !== null) {
    // The live-stack path: the server is the writer (relay ingest + derived
    // apply in one step). An empty savedIds is the idempotent re-run case —
    // the batch is already applied, not an error.
    const { savedIds, pending: skipped } = await appendViaServer(options, workspaceId, envelopes);
    console.log(
      savedIds.length === 0
        ? "  already applied on the server (idempotent re-run) — nothing to append."
        : `  applied ${savedIds.length} envelope(s) through the server (pending skips: ${skipped}). ` +
            "The server's derived stores converged before the response — no restart needed.",
    );
    return;
  }

  const { savedIds } = relay.ingest(envelopes);
  if (savedIds.length !== envelopes.length) {
    throw new Error(`ingest saved ${savedIds.length}/${envelopes.length} envelopes (duplicate ids?)`);
  }
  console.log(`ingested ${savedIds.length} envelope(s) into the relay log.`);

  verify(relay, workspaceId, envelopes.length);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const relay = new RelayStorage(
    join(options.dataDir, "relay.db"),
    join(options.dataDir, "snapshots"),
  );

  try {
    const workspaces = options.all ? listWorkspaces(relay) : [options.workspace];
    console.log(
      `contacts family property seed: ${workspaces.length} workspace(s) ` +
        `(${options.apply ? "--apply" : "dry run"}${options.server !== null ? ` via ${options.server}` : ""})`,
    );
    for (const workspaceId of workspaces) {
      refuseIfContentOnKeyed(options.dataDir, workspaceId, CONTENT_CLASS, "migrate-contact-properties.mts");
      await migrateWorkspace(relay, options, workspaceId);
    }
    if (options.apply && options.server === null) {
      console.log(
        "\ndone. The appended envelopes flow to every device through ordinary catch-up — " +
          "no restart or epoch bump needed (Path A append, not a log rewrite). " +
          "The server's own derived caches converge on its next open (a restart nudge) or " +
          "via the self-heal sweep; --server applies through the server and skips even that.",
      );
    }
  } finally {
    relay.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
