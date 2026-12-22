/**
 * Offline pre-v4 → v4 relay.db upgrade (Envelope v4 sealed metadata cutover).
 *
 * Run ONLY with `notees-sync` STOPPED (`docker compose stop notees-sync`).
 * Preserves every coordination table (accounts, sessions, API keys, recovery
 * codes, workspace directory/members, wrapped workspace keys, prefs, views,
 * shares/grants, shared spaces, workflows, plugins, restore_epoch, asset
 * index) and every valid `sealed = 1` snapshot (stripping the retired
 * `notees-key-epoch:v1:<epoch>\n` prefix on rotated blobs). Recreates only the
 * retired clear-metadata relay log tables (`envelope`, `snapshot`,
 * `compaction_segment`, `workspace_log`), whose pre-v4 envelope rows v4
 * clients cannot open (the envelope AAD and inner record changed).
 *
 * DRY RUN by default; `--apply` writes a consistent backup under
 * `<data-dir>/pre-v4-backup-<timestamp>/` before migrating.
 *
 * Usage (from the repo root; tsx lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-relay-to-v4.mts \
 *     --data-dir <stack-data-dir> [--apply]
 */

import { resolve } from "node:path";

import {
  applyRelayV4Upgrade,
  formatRelayV4UpgradePlan,
  inspectRelayV4Upgrade,
} from "../../apps/server/src/relay-v4-upgrade.ts";

function parseArgs(argv: string[]): { dataDir: string; apply: boolean } {
  const index = argv.indexOf("--data-dir");
  const raw = index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
  if (raw === undefined || raw.startsWith("--")) {
    throw new Error(
      "migrate-relay-to-v4: --data-dir <path> is required (explicit path only, so a bare run can never touch a default stack)",
    );
  }
  return { dataDir: resolve(raw), apply: argv.includes("--apply") };
}

async function main(): Promise<void> {
  const { dataDir, apply } = parseArgs(process.argv.slice(2));
  if (!apply) {
    const plan = inspectRelayV4Upgrade(dataDir);
    console.log(formatRelayV4UpgradePlan(plan));
    if (plan.needsUpgrade) {
      console.log("\nDRY RUN — nothing written. Stop notees-sync, then re-run with --apply to back up and migrate.");
    }
    return;
  }
  const result = await applyRelayV4Upgrade(dataDir);
  console.log(formatRelayV4UpgradePlan(result.plan));
  if (result.backupPath === null) {
    console.log("\nAlready on the v4 relay schema — nothing to do.");
    return;
  }
  console.log(`\nBackup written: ${result.backupPath}`);
  console.log(`Stripped legacy snapshot key-epoch headers: ${result.strippedHeaders}`);
  console.log(
    "Next: docker compose up -d notees-sync && node scripts/screenshots/verify-min.mjs — then open the web " +
      "client on a synced device, confirm the graph and upload a fresh restore point if one was missing.",
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
