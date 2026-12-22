/**
 * Rich-text marks migration, the keyed arm (Path A through the CLI's
 * local-first keyed session): converts explicit `[label](href)` spans and
 * legacy `typed_link` tokens on live nodes into semantic `link` and `verb`
 * marks. Existing bare URLs are never linkified (migration changes
 * representation only, never link semantics).
 *
 * Custody via `openLocalWorkspace` (`resolveKeyedCrypto` inside the session):
 * plan over the synced plaintext projection, submit `object.update` envelopes
 * through the normal validated write path (with `textSplice` where the RGA
 * store provides one), and push before exit.
 *
 * DRY RUN BY DEFAULT: without `--apply` the script prints the planned nodes
 * and writes nothing. Idempotent: a second run plans nothing.
 *
 * Usage (from the repo root):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-rich-text-marks-keyed.mts \
 *     --server <url> [--key <credential>] (--workspace <uuid> | --all) [--apply] \
 *     [--state-path <cli state.json>] [--profile <name>]
 */

import { defaultStatePath, serverState } from "../../clients/cli/src/state.ts";
import { openLocalWorkspace } from "../../clients/cli/src/local-workspace.ts";
import { buildOps, planRichTextMarkMigration } from "../lib/migrations/rich-text-marks.ts";

interface CliOptions {
  server: string;
  key: string;
  workspace: string | null;
  all: boolean;
  apply: boolean;
  statePath: string;
  profile: string;
}

function parseArgs(argv: string[]): CliOptions {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
  };
  const server = value("--server") ?? process.env.NOTEES_SERVER;
  const workspace = value("--workspace") ?? process.env.NOTEES_WORKSPACE;
  const all = argv.includes("--all");
  if (server === undefined || (workspace === undefined && !all)) {
    throw new Error("migrate-rich-text-marks-keyed: --server and (--workspace or --all) are required");
  }
  const statePath = value("--state-path") ?? defaultStatePath();
  const profile = value("--profile") ?? "default";
  const base = server.replace(/\/+$/, "");
  const key =
    value("--key") ??
    process.env.NOTEES_API_KEY ??
    serverState(statePath, `${profile}:${base}`).credential?.token ??
    "";
  if (key.length === 0) {
    throw new Error("migrate-rich-text-marks-keyed: a credential is required (--key, NOTEES_API_KEY, or `notees auth login`)");
  }
  return { server: base, key, workspace: workspace ?? null, all, apply: argv.includes("--apply"), statePath, profile };
}

async function listWorkspaces(server: string, key: string): Promise<string[]> {
  const response = await fetch(`${server}/api/workspaces`, { headers: { "x-api-key": key } });
  if (!response.ok) throw new Error(`cannot list workspaces (HTTP ${response.status})`);
  const body = (await response.json()) as Array<{ id: string }> | { workspaces: Array<{ id: string }> };
  return (Array.isArray(body) ? body : body.workspaces).map((row) => row.id).sort();
}

async function migrateWorkspace(options: CliOptions, workspaceId: string): Promise<void> {
  const local = await openLocalWorkspace({
    server: options.server,
    apiKey: options.key,
    workspaceId,
    storeDir: `${options.statePath.replace(/\/[^/]+$/, "")}/stores`,
    statePath: options.statePath,
    stateKey: `${options.profile}:${options.server}`,
    onSyncPhase: (phase, message) => console.error(`[sync] ${phase}: ${message}`),
  });
  try {
    const plan = planRichTextMarkMigration(local.store);
    console.log(`workspace ${workspaceId}: ${plan.items.length} node(s) to migrate`);
    if (plan.items.length === 0) return;

    if (!options.apply) {
      for (const item of plan.items) {
        console.log(`  ${item.objectId}: ${JSON.stringify(item.before)} -> ${JSON.stringify(item.after)}`);
      }
      console.log("  dry run — re-run with --apply to author the updates.");
      return;
    }

    for (const op of buildOps(local.store, plan)) {
      await local.submit(op.opType, op.payload, op.affected);
    }
    const after = planRichTextMarkMigration(local.store);
    if (after.items.length !== 0) {
      throw new Error(`verification failed: ${after.items.length} node(s) still need migration after apply`);
    }
    if (local.pushWarning !== null) {
      console.error(`  WARNING: ${local.pushWarning} — writes are durable locally; run \`notees sync\`.`);
    }
    console.log(`  applied and verified: ${plan.items.length} node(s) migrated idempotently.`);
  } finally {
    local.close();
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const workspaces = options.all ? await listWorkspaces(options.server, options.key) : [options.workspace!];
  for (const workspaceId of workspaces) {
    await migrateWorkspace(options, workspaceId);
  }
  if (!options.apply) console.log("\nDRY RUN — re-run with --apply to author the updates.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
