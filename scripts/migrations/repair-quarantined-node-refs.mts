/**
 * The quarantined-node-refs repair (Path A migration, dry-run default): heal
 * the envelopes a workspace's derived stores quarantined because a property
 * value references a node the LOG never creates — the live incident class:
 * a prune below an unchecked watermark ate the target's create (the
 * date-chain year-2024 node), and every fresh replay wedges on the
 * referencing property.set ("value references node … which does not
 * exist"). The seed-parity audit catches missing SEEDS; references to
 * ordinary nodes are structurally invisible to it — this script is the
 * surgical arm (the general detection rides the server's reference audit).
 *
 * The plan rides a KEYED CLIENT (the CLI's local-first session): a synced
 * local projection carries the quarantine table — the honest, machine-read
 * list of exactly the dangling references (the applier's NotFoundError
 * quarantines the op). For every quarantined envelope, the referenced node
 * ids are extracted from its payload; a missing DATE-CHAIN target is healed
 * by re-authoring the deterministic chain creates (content-addressed — the
 * same id the reference names, the ensure-then-link idiom). Non-date
 * missing targets cannot be fabricated — they are REPORTED, never guessed.
 *
 * After --apply, the self-heal sweep retries the quarantined envelopes
 * (StoreError skips count as pending) — run `notees sync` once to drain.
 *
 * DRY RUN BY DEFAULT: without --apply the script prints the plan (per
 * target: id, precision, label, the quarantined ops that reference it) and
 * writes nothing. Idempotent: a second run plans nothing (the creates
 * exist; the envelopes drained).
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/repair-quarantined-node-refs.mts \
 *     --server <url> --key <credential> --workspace <uuid> [--apply] \
 *     [--state-path <cli state.json>] [--profile <name>]
 */

import { dateNodeId, dateNodeLabel, parseDateNodeId } from "../../packages/domain/src/dates.ts";
import { SYSTEM_CLASS_UUIDS } from "../../packages/domain/src/seeds.ts";
import { defaultStatePath } from "../../clients/cli/src/state.ts";
import { openLocalWorkspace } from "../../clients/cli/src/local-workspace.ts";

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
      "repair-quarantined-node-refs: --server, --key, and --workspace are required " +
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

/** Every node reference anywhere in the payload — property values ({nodeId},
 *  ranges {start,end}), external refs, qualifiers, AND the addressed-op keys
 *  (object.update/create carry `objectId`, class ops `classId`). */
function referencedNodeIds(payload: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (
          (key === "nodeId" || key === "objectId" || key === "classId") &&
          typeof entry === "string"
        ) {
          ids.push(entry);
        } else {
          walk(entry);
        }
      }
    }
  };
  walk(payload);
  return ids;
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
    const quarantined = local.store.quarantinedEnvelopes();
    console.log(`workspace ${options.workspace}`);
    console.log(`quarantined envelope(s): ${quarantined.length}`);
    for (const row of quarantined) {
      console.log(`  [${row.quarantinedAt}] ${row.opType} — ${row.error}`);
    }

    // Collect the missing referenced targets + the ops that reference them.
    const referencedBy = new Map<string, Array<{ opType: string; error: string; id: string }>>();
    for (const row of quarantined) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      for (const id of referencedNodeIds(payload)) {
        if (local.store.getNode(id) !== undefined) continue;
        const list = referencedBy.get(id) ?? [];
        list.push({ opType: row.opType, error: row.error, id: row.id });
        referencedBy.set(id, list);
      }
    }

    if (referencedBy.size === 0) {
      console.log(
        quarantined.length === 0
          ? "converged — nothing quarantined"
          : "no missing node references among the quarantined envelopes (their failures have another cause — read the errors above)",
      );
      return;
    }

    // Split: date-chain targets (healable — deterministic re-author) vs the
    // unhealable (reported, never fabricated).
    const healable: Array<{ id: string; label: string; chain: Array<{ id: string; label: string; classId: string; parentId: string | null }> }> = [];
    const reported: Array<{ id: string; refs: number }> = [];
    for (const [id, refs] of referencedBy) {
      const parsed = parseDateNodeId(id);
      if (parsed === null) {
        reported.push({ id, refs: refs.length });
        continue;
      }
      // The chain up to the referenced precision (year → month → day), each
      // node at its canonical deterministic id (dateNodeId) under its
      // deterministic chain parent.
      const chain: Array<{ id: string; label: string; classId: string; parentId: string | null }> = [];
      const y = String(parsed.year).padStart(4, "0");
      const m = String(parsed.month ?? 1).padStart(2, "0");
      const d = String(parsed.day ?? 1).padStart(2, "0");
      chain.push({ id: dateNodeId(`${y}-01-01`, "year"), label: dateNodeLabel(parsed, "year"), classId: SYSTEM_CLASS_UUIDS.year, parentId: null });
      // The zero slots of a coarser id (…MM00 / …DD00 padding) parse as 0 —
      // only build down to the referenced precision.
      if (parsed.month !== null && parsed.month >= 1) {
        chain.push({ id: dateNodeId(`${y}-${m}-01`, "month"), label: dateNodeLabel(parsed, "month"), classId: SYSTEM_CLASS_UUIDS.month, parentId: chain[0]!.id });
      }
      if (parsed.day !== null && parsed.day >= 1 && chain.length === 2) {
        chain.push({ id: dateNodeId(`${y}-${m}-${d}`, "day"), label: dateNodeLabel(parsed, "day"), classId: SYSTEM_CLASS_UUIDS.day, parentId: chain[1]!.id });
      }
      healable.push({ id, label: chain[chain.length - 1]!.label, chain });
    }

    console.log(`\nplan: ${healable.length} date-chain target(s) to re-author, ${reported.length} unhealable reference(s) to report`);
    for (const target of healable) {
      console.log(
        `  heal ${target.id} (${target.label}) — referenced by ${referencedBy.get(target.id)!.length} quarantined op(s):`,
      );
      for (const step of target.chain) {
        console.log(`    create ${step.label} [${step.id}]${step.parentId !== null ? ` under ${step.parentId}` : ""}`);
      }
    }
    for (const entry of reported) {
      console.log(`  REPORT ${entry.id} — referenced by ${entry.refs} quarantined op(s); not a date-chain id, cannot be fabricated`);
    }

    if (!options.apply) {
      console.log("\nDRY RUN — re-run with --apply to author the chain creates through the one write path.");
      return;
    }

    // Apply: create each missing chain node (existence-checked — a partial
    // chain converges), then let the self-heal sweep retry the quarantined
    // envelopes (StoreError skips count as pending).
    let authored = 0;
    for (const target of healable) {
      for (const step of target.chain) {
        if (local.store.getNode(step.id) !== undefined) continue;
        await local.createObject(
          {
            id: step.id,
            isEmbedded: false,
            classIds: [step.classId],
            ...(step.parentId !== null ? { parentId: step.parentId } : {}),
            name: step.label,
          },
          { push: false },
        );
        authored += 1;
      }
    }
    await local.push();
    console.log(`applied: ${authored} chain node(s) authored.`);
    console.log("next: run `notees sync` — the self-heal sweep retries the quarantined envelopes now that their targets exist; the quarantine table drains.");
    if (reported.length > 0) {
      console.log("the REPORT lines need the owner's eyes — a non-date node the log never creates cannot be guessed.");
    }
  } finally {
    local.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
