/**
 * inbox-title, the keyed arm (Path A through the CLI's local-first session):
 * the seeded Inbox page's title converges on "Inbox" for KEYED workspaces —
 * the sibling of scripts/migrate-inbox-title.mts, whose content-class refusal
 * on a keyed workspace is correct law (a server-side scratch replay cannot
 * see sealed payloads). This script IS the keyed route its header names: it
 * rides the CLI's keyed session (`openLocalWorkspace`, the
 * repair-quarantined-node-refs pattern) so the plan reads the synced local
 * projection (plaintext at the derived store) and the rename rides the one
 * write path — custody via `resolveKeyedCrypto`'s order inside the session
 * (cached master key → machine-key → password unlock), sealed at the
 * boundary, pushed before exit.
 *
 * The plan reuses the node-free core (scripts/lib/migrations/inbox-title.ts)
 * verbatim — the client-side executor pattern: `planInboxTitle` judges the
 * synced store, `buildOps` yields the wire-neutral triple, and the session's
 * `submit` seam stamps it with the CLI's actor/device/HLC through the normal
 * write path (validate → apply → enqueue → push). Only the EXACT old
 * single-token seed literal ("inbox", the raw manifest key the TS seed used
 * to author) is renamed; a user-authored title is reported as drift, never
 * touched; the page missing is the seed sweep's re-create job.
 *
 * DRY RUN BY DEFAULT: without --apply the script prints the per-workspace
 * plan and writes nothing. Idempotent: a second run plans nothing.
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-inbox-title-keyed.mts \
 *     --server <url> [--key <credential>] [--workspace <uuid> | --all] [--apply] \
 *     [--state-path <cli state.json>] [--profile <name>]
 */

import { defaultStatePath, serverState } from "../../clients/cli/src/state.ts";
import { openLocalWorkspace } from "../../clients/cli/src/local-workspace.ts";

import {
  buildOps,
  planInboxTitle,
  type InboxTitlePlan,
} from "../lib/migrations/inbox-title.ts";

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
    throw new Error(
      "migrate-inbox-title-keyed: --server and (--workspace or --all) are required " +
        "(or NOTEES_SERVER / NOTEES_WORKSPACE)",
    );
  }
  const statePath = value("--state-path") ?? defaultStatePath();
  const profile = value("--profile") ?? "default";
  const base = server.replace(/\/+$/, "");
  // Credential order mirrors the CLI's resolveKey: --key > NOTEES_API_KEY >
  // the credential stored by `notees auth login` for this server+profile.
  const key =
    value("--key") ??
    process.env.NOTEES_API_KEY ??
    serverState(statePath, `${profile}:${base}`).credential?.token ??
    "";
  if (key.length === 0) {
    throw new Error(
      "migrate-inbox-title-keyed: a credential is required — pass --key, set NOTEES_API_KEY, " +
        "or run `notees auth login` for this server",
    );
  }
  return {
    server: base,
    key,
    workspace: workspace ?? null,
    all,
    apply: argv.includes("--apply"),
    statePath,
    profile,
  };
}

/** Every workspace id the credential can see (the coordination read). */
async function listWorkspaces(server: string, key: string): Promise<string[]> {
  const response = await fetch(`${server}/api/workspaces`, {
    headers: { "x-api-key": key },
  });
  if (!response.ok) {
    throw new Error(`cannot list workspaces (HTTP ${response.status})`);
  }
  const body = (await response.json()) as Array<{ id: string }> | { workspaces: Array<{ id: string }> };
  const list = Array.isArray(body) ? body : body.workspaces;
  return list.map((row) => row.id).sort();
}

function describe(plan: InboxTitlePlan): string {
  if (plan.pageMissing) return "inbox page not present — the seed sweep re-creates it with the new title";
  if (plan.legacyTitle) return 'stored title is the old lowercase seed literal ("inbox") — RENAME planned';
  if (plan.converged) return 'title already "Inbox" — nothing to do';
  return "title is user-authored (not the old seed literal) — drift, never touched";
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
    const plan = planInboxTitle(local.store);
    console.log(`workspace ${workspaceId}: ${describe(plan)}`);
    if (!plan.legacyTitle) return;

    if (!options.apply) {
      console.log("  dry run — re-run with --apply to author the rename through the one write path.");
      return;
    }

    // The wire-neutral op triple, stamped + validated + applied + pushed by
    // the session's submit seam (fail-loud BEFORE anything enters the outbox).
    const op = buildOps(plan)[0]!;
    await local.submit(op.opType, op.payload, op.affected);

    const after = planInboxTitle(local.store);
    if (!after.converged) {
      throw new Error(`verification failed: the inbox title did not converge (plan now ${JSON.stringify(after)})`);
    }
    if (local.pushWarning !== null) {
      console.error(`  WARNING: ${local.pushWarning} — the write is durable in the local op log; run \`notees sync\`.`);
    }
    console.log('  applied: the rename envelope is pushed; the title reads "Inbox".');
  } finally {
    local.close();
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const workspaces = options.all ? await listWorkspaces(options.server, options.key) : [options.workspace!];
  console.log(
    `inbox title (keyed): ${workspaces.length} workspace(s) ` +
      `(${options.apply ? "--apply" : "dry run"})`,
  );
  for (const workspaceId of workspaces) {
    await migrateWorkspace(options, workspaceId);
  }
  if (!options.apply) {
    console.log("\nDRY RUN — re-run with --apply to author the renames.");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
