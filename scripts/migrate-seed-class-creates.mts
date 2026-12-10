/**
 * The seed-class-creates repair (the 2026-12-10 seed-convergence hardening,
 * Pillar 3 — Path A migration, dry-run default): re-author the seed
 * `class.create` / system-page `object.create` envelopes a workspace's log
 * LOST (a prune below an unchecked watermark, a poisoned restore lineage —
 * the live incident: 73 of 77 seeded class nodes absent from every restore
 * baseline while membership/schemas/extends survived in the log).
 *
 * The plan rides a KEYED CLIENT (the CLI's local-first session — the
 * scratch-store builders are blind to sealed content by design): a synced
 * local projection is the honest "what the log can build" state, the
 * quarantine table carries the rename history the creates must adopt (the
 * owner's renamed classes keep their titles — a bare re-seed would clobber
 * them on the applier's conflict arm), and `submitEnvelope` pushes the heal
 * through the one write path, sealed, so the server and every projection
 * converge before the response.
 *
 * DRY RUN BY DEFAULT: without --apply the script prints the full plan
 * (per-class creates with their adopted/seeded titles, the page creates,
 * the counts) and writes nothing. Idempotent: a second run plans nothing
 * (existence-checked against the now-healed log).
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-seed-class-creates.mts \
 *     --server <url> --key <credential> --workspace <uuid> [--apply] \
 *     [--state-path <cli state.json>] [--profile <name>]
 */

import {
  buildSeedSweepEnvelopes,
  planSeedSweep,
  readSeedSweepStateSqlite,
  adoptedTitlesFromQuarantine,
} from "../packages/domain/src/seed-sweep.ts";
import { defaultStatePath } from "../clients/cli/src/state.ts";
import { openLocalWorkspace } from "../clients/cli/src/local-workspace.ts";

interface CliOptions {
  server: string;
  key: string;
  workspace: string;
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
  const key = value("--key") ?? process.env.NOTEES_API_KEY;
  const workspace = value("--workspace") ?? process.env.NOTEES_WORKSPACE;
  if (server === undefined || key === undefined || workspace === undefined) {
    throw new Error(
      "migrate-seed-class-creates: --server, --key, and --workspace are required " +
        "(or NOTEES_SERVER / NOTEES_API_KEY / NOTEES_WORKSPACE)",
    );
  }
  return {
    server,
    key,
    workspace,
    apply: argv.includes("--apply"),
    statePath: value("--state-path") ?? defaultStatePath(),
    profile: value("--profile") ?? "default",
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const local = await openLocalWorkspace({
    server: options.server,
    apiKey: options.key,
    workspaceId: options.workspace,
    storeDir: `${options.statePath.replace(/\/[^/]+$/, "")}/stores`,
    statePath: options.statePath,
    stateKey: `${options.profile}:${options.server.replace(/\/+$/, "")}`,
    onSyncPhase: (phase, message) => console.error(`[sync] ${phase}: ${message}`),
  });

  try {
    const state = readSeedSweepStateSqlite(local.store.database);
    const quarantineRows = local.store.quarantinedEnvelopes().map((row) => ({
      opType: row.opType,
      payload: row.payload,
    }));
    const adoptedTitles = adoptedTitlesFromQuarantine(quarantineRows);
    const plan = planSeedSweep(state, adoptedTitles);

    console.log(`workspace ${options.workspace}`);
    console.log(
      `plan: ${plan.classCreates.length} class create(s), ${plan.pageCreates.length} system page(s), ` +
        `${plan.schemaCreates.length} schema(s), ${plan.bindingCreates.length} binding row(s), ` +
        `${plan.extendsCreates.length} extends set(s)`,
    );
    for (const create of plan.classCreates) {
      const title =
        create.adoptedTitle ??
        (create.declareOnly ? "(declaration only — stored title preserved)" : "(seeded title)");
      console.log(
        `  class.create ${create.name} [${create.classId}]` +
          `${create.archiveAfterCreate ? " + archive" : ""} — ${title}`,
      );
    }
    for (const page of plan.pageCreates) console.log(`  object.create page "${page.title}" [${page.pageId}]`);
    if (plan.converged) {
      console.log("converged — nothing to do (the log already carries the full seed manifest)");
      return;
    }
    if (!options.apply) {
      console.log("\nDRY RUN — re-run with --apply to author the envelopes through the one write path.");
      return;
    }

    const envelopes = buildSeedSweepEnvelopes(
      (opType, payload, affected) => local.makeEnvelope(opType, payload, affected ?? []),
      plan,
    );
    for (const envelope of envelopes) {
      await local.submitEnvelope(envelope, { push: false });
    }
    await local.push();
    console.log(`applied: ${envelopes.length} envelope(s) pushed through the relay batch endpoint.`);
    console.log("verify: wipe a local projection (delete the store file) and re-sync — the seed");
    console.log("manifest must replay completely (only pre-repair rename updates may quarantine).");
  } finally {
    local.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
