/**
 * inbox-title: the seeded Inbox page's title converges on "Inbox"
 * (SYSTEM_PAGE_DISPLAY_NAMES). The TS seed used to author the raw manifest
 * key ("inbox", lowercase); the seed builders author the display name now,
 * and this migration converges LIVE workspaces by APPENDED envelopes
 * (migrations.md Path A — the immutable relay log is never edited): one
 * `object.update { objectId: <inbox>, contentAst: [{type:"text",text:"Inbox"}] }`
 * per workspace whose inbox page's stored content is EXACTLY the old
 * single-token seed literal. Any other title (including a user's own
 * rename) is reported as drift, never touched. The page missing is the seed
 * sweep's re-create job (it seeds the new title).
 *
 * The plan is read from a SCRATCH derived store (latest snapshot + log tail —
 * the same restore+catch-up shape the sync server hydrates with), so the
 * compared content is the converged log state. Every envelope is validated
 * through the protocol zod schemas BEFORE anything is inserted. Idempotent:
 * a second run plans nothing (the exact-content literal no longer matches).
 *
 * DRY RUN BY DEFAULT: without --apply the script prints the full plan and
 * writes nothing. --apply inserts through RelayStorage.ingest and then
 * verifies: the new envelope reads back from the log and a FRESH scratch
 * store applying the tail since the snapshot holds the new title.
 *
 * This migration's content class is "content" (it rewrites a node's
 * content): scripts/lib/scratch-store.ts refuses it server-side on KEYED
 * workspaces — run it through a keyed client: scripts/migrate-inbox-title-keyed.mts
 * rides the CLI's keyed session (the repair-quarantined-node-refs pattern),
 * or use this script directly against a keyless dev stack.
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-inbox-title.mts \
 *     --data-dir /path/to/your/stack/config/notees/sync [--workspace <uuid> | --all] [--apply]
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { envelopeSchema, payloadSchemaFor } from "../packages/protocol/src/index.ts";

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


// The migration's planning core is NODE-FREE (scripts/lib/migrations/ — the
// client-side executor pattern): the pending probe, the planner, and the
// envelope builder all live there, importable verbatim by a keyed client
// through the vendor pin. This script keeps the CLI shape by delegating.
import {
  buildEnvelopes,
  INBOX_ID,
  INBOX_TITLE,
  MIGRATION_IDENTITY,
  planInboxTitle,
  validateEnvelopes,
  type InboxTitlePlan,
} from "./lib/migrations/inbox-title.ts";

export {
  buildEnvelopes,
  planInboxTitle,
  type InboxTitlePlan,
} from "./lib/migrations/inbox-title.ts";


// --- CLI ----------------------------------------------------------------------

const DEFAULT_WORKSPACE = "<workspace-uuid>";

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
function buildScratchStore(relay: RelayStorage, workspaceId: string) {
  return scratchStoreBuild(relay, workspaceId, ({ encrypted, pending }) => {
    console.log(
      `  (scratch: ${encrypted} encrypted + ${pending} pending envelope(s) skipped — ` +
        "a keyed workspace's sealed content is invisible to a server-side plan)",
    );
  });
}


// --- planning + envelopes -------------------------------------------------------
// planInboxTitle / buildEnvelopes / validateEnvelopes live in the node-free core,
// re-exported above. The op-triple primitive behind the envelope builder is the
// shape a client-side executor stamps with its session constants through the
// normal write path.

// --- verification -------------------------------------------------------------

/**
 * Post-insert verification, straight from the persisted log:
 *  1. read the new envelopes back (count + protocol validation),
 *  2. build a FRESH scratch store from the same snapshot and apply the tail
 *     INCLUDING the new envelope — zero StoreError throws,
 *  3. assert the inbox page's derived display name reads "Inbox".
 */
function verify(
  relay: RelayStorage,
  workspaceId: string,
  snapshotSeq: number,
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
    const row = store.database
      .prepare("SELECT name FROM node WHERE id = ?")
      .get(INBOX_ID) as { name: string | null } | undefined;
    if (row === undefined) {
      throw new Error("verification failed: the inbox page row is missing after the migration");
    }
    if (row.name !== INBOX_TITLE) {
      throw new Error(`verification failed: the inbox title reads ${JSON.stringify(row.name)}, expected ${JSON.stringify(INBOX_TITLE)}`);
    }
  } finally {
    store.close();
  }

  console.log(
    `verify: ${rows.length} new envelope(s) read back; tail applied clean since seq ${snapshotSeq}; ` +
      "the inbox title converges on \"Inbox\".",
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
  const plan: InboxTitlePlan = planInboxTitle(store);
  store.close();

  if (plan.pageMissing) {
    console.log(
      "  inbox page not present — nothing to do (the seed sweep re-creates it with the new title).",
    );
    return;
  }
  if (plan.converged) {
    console.log('  inbox title already "Inbox" — nothing to do.');
    return;
  }
  if (!plan.legacyTitle) {
    console.log(
      "  inbox title is user-authored (not the old seed literal) — reported as drift, never touched.",
    );
    return;
  }

  console.log("planned inbox title rename:");
  console.log('  object.update { objectId: <inbox>, contentAst: [{type:"text",text:"Inbox"}] }');

  const envelopes = buildEnvelopes(workspaceId, plan, Date.now());
  validateEnvelopes(envelopes);
  console.log(`${envelopes.length} envelope(s) built and protocol-validated.`);

  if (!apply) {
    console.log("dry run — re-run with --apply to append these envelopes to the relay log.");
    return;
  }

  const { savedIds } = relay.ingest(envelopes);
  if (savedIds.length !== envelopes.length) {
    throw new Error(`ingest saved ${savedIds.length}/${envelopes.length} envelopes (duplicate ids?)`);
  }
  console.log(`ingested ${savedIds.length} envelope(s) into the relay log.`);

  verify(relay, workspaceId, snapshotSeq, envelopes.length);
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
      `inbox title: ${workspaces.length} workspace(s) ` +
        `(${options.apply ? "--apply" : "dry run"})`,
    );
    for (const workspaceId of workspaces) {
      refuseIfContentOnKeyed(options.dataDir, workspaceId, CONTENT_CLASS, "migrate-inbox-title.mts");
      migrateWorkspace(relay, workspaceId, options.apply);
    }
    if (options.apply) {
      console.log(
        "\ndone. The appended envelopes flow to every device through ordinary catch-up — " +
          "no restart or epoch bump needed (Path A append, not a log rewrite).",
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
