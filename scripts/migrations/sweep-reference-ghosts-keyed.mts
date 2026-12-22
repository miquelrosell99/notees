/**
 * The keyed V4 sweep ("sweep the reference-ghosts through the seal") — the
 * Path-B deletion arm for KEYED workspaces, the sibling of
 * scripts/repair-log-conformance.mts (whose content-class refusal against a
 * keyed workspace is correct law and stays untouched: a server-side scratch
 * replay cannot see sealed payloads, so the V4 structural judgment — which
 * reads node ids OUT of payloads — is impossible there).
 *
 * E2EE is the only supported mode: every tool works through the sealed
 * boundary or refuses naming the keyed route. This script IS the keyed
 * route. It rides the CLI's keyed session (`openLocalWorkspace`, the
 * repair-quarantined-node-refs pattern) for custody + the quarantine
 * cross-check, and decrypts an OFFLINE relay copy in-memory to run the
 * parity-pinned structural scan.
 *
 * What is plaintext where (verified against packages/sync +
 * packages/store before relying on it): the sync engine decrypts envelopes
 * BEFORE the store applies them (packages/sync/src/sync-engine.ts), so the
 * CLI's derived store carries PLAINTEXT payloads only in (a) the quarantine
 * table (`quarantined_envelope.payload` — the machine-readable poison list)
 * and (b) the durable local outbox (`local_op_log`). The full remote log is
 * NOT retained locally — the structural scan therefore reads the offline
 * replica's `envelope` rows and opens each sealed payload in-memory via the
 * protocol's `decryptEnvelope` (plaintext payloads pass through unchanged),
 * with the workspace key resolved through CLI custody (cached master key →
 * machine-key custody → NOTEES_EMAIL/PASSWORD unlock, exactly
 * `resolveKeyedCrypto`'s order).
 *
 * The scan judgment is V4's, byte for byte: `scripts/lib/log-refs.ts` (the
 * audit-parity extractor — one source of truth, imported) collects every
 * addressed id per envelope; `LOG_CREATE_ID_FIELDS` collects the complete
 * created set; an envelope addressing an id NO create anywhere authors is a
 * reference-ghost and is DELETED from the log (it mutates or references a
 * node that never existed in this workspace — no recoverable intent). The
 * complete-set judgment is order-independent: refs to later-created nodes
 * (repair-append) and to trashed/purged targets (the create exists) are
 * legitimate, never flagged.
 *
 * The quarantine cross-check guards BOTH directions. A quarantined envelope
 * whose payload references a missing target the structural scan did NOT flag
 * is an UNKNOWN shape (a ref outside the parity-pinned key set) — reported,
 * aborting before any write, never guessed. A quarantined envelope absent
 * from the offline copy means the replica is STALER than the live view the
 * quarantine table was synced from — reported, aborting (refresh the
 * backup; no planning against a half-known log). Quarantined rows whose refs
 * are all legitimate are another remedy's input (guard breaches self-heal or
 * ride repair-quarantined-node-refs) — counted and left alone.
 *
 * DRY RUN by default: decrypts the replica, prints the plan (per ghost:
 * seq/id/opType/dangling ids + the quarantine verdict), writes nothing.
 * --apply performs the Path-B rewrite OF THE REPLICA ONLY (the live relay.db
 * is never touched by this script — the swap is a stopped-container file
 * copy, per the deployment runbook): backup, one transaction deleting the
 * ghost rows, restore_epoch bump, stale snapshot + derived drops, then the
 * verify — a fresh keyed scan of the rewritten log finds zero ghosts AND
 * every survivor envelope is byte-identical (deletion is
 * encryption-agnostic: survivors must be byte-untouched, asserted).
 *
 * Usage (from the repo root; the tsx binary lives in apps/server):
 *   pnpm --filter @notees/server exec tsx ../../scripts/sweep-reference-ghosts-keyed.mts \
 *     --data-dir <offline replica of the relay data dir> \
 *     --server <url> --workspace <uuid> [--key <credential>] [--apply] [--force] \
 *     [--state-path <cli state.json>] [--profile <name>]
 */

import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Envelope } from "../../packages/protocol/src/index.ts";
import { RelayStorage, storedToEnvelope } from "../../apps/server/src/relay-storage.ts";
import { defaultStatePath, serverState } from "../../clients/cli/src/state.ts";
import { openLocalWorkspace, resolveKeyedCrypto } from "../../clients/cli/src/local-workspace.ts";

import { LOG_CREATE_ID_FIELDS, referencedNodeIds } from "../lib/log-refs.ts";

interface CliOptions {
  dataDir: string;
  server: string;
  workspace: string;
  key: string;
  apply: boolean;
  force: boolean;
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
  const dataDir = value("--data-dir");
  if (server === undefined || workspace === undefined || dataDir === undefined) {
    throw new Error(
      "sweep-reference-ghosts-keyed: --data-dir, --server, and --workspace are required " +
        "(env NOTEES_DATA_DIR is not honored — the data dir must be named explicitly, " +
        "so a bare run can never default onto a live stack)",
    );
  }
  const statePath = value("--state-path") ?? defaultStatePath();
  const profile = value("--profile") ?? "default";
  const base = server.replace(/\/+$/, "");
  const stateKey = `${profile}:${base}`;
  // Credential order mirrors the CLI's resolveKey: --key > NOTEES_API_KEY >
  // the credential stored by `notees auth login` for this server+profile.
  const key =
    value("--key") ??
    process.env.NOTEES_API_KEY ??
    serverState(statePath, stateKey).credential?.token ??
    "";
  if (key.length === 0) {
    throw new Error(
      "sweep-reference-ghosts-keyed: a credential is required — pass --key, set NOTEES_API_KEY, " +
        "or run `notees auth login` for this server (a keyed workspace needs a USER credential: " +
        "an operator key can never read the workspace key, 403 by design)",
    );
  }
  return {
    dataDir,
    server: base,
    workspace,
    key,
    apply: argv.includes("--apply"),
    force: argv.includes("--force"),
    statePath,
    profile,
  };
}

interface Ghost {
  seq: number;
  envelopeId: string;
  opType: string;
  ghostRefs: string[];
  /** True when the local store's quarantine table holds this envelope. */
  quarantinedLocally: boolean;
}

interface ScanResult {
  envelopes: number;
  ghosts: Ghost[];
  /** Quarantined rows whose refs are all legitimate — another remedy's input. */
  quarantinedOtherCause: number;
}

/**
 * The structural V4 scan over the replica's full log, sealed payloads opened
 * in-memory. One pass builds the complete created set AND the per-envelope
 * reference sets (order-independent by construction), then ghosts are the
 * envelopes whose addressed ids miss the created set.
 */
async function scanLog(
  relay: RelayStorage,
  workspaceId: string,
  decrypt: (envelope: Envelope) => Promise<Envelope>,
): Promise<{ rows: Array<{ seq: number; id: string; opType: string; payload: unknown }>; createdAll: Set<string> }> {
  const db = (relay as unknown as { db: import("better-sqlite3").Database }).db;
  const stored = db
    .prepare("SELECT * FROM envelope WHERE workspace_id = ? ORDER BY seq ASC")
    .all(workspaceId) as import("../../apps/server/src/relay-storage.ts").StoredEnvelope[];
  const opened: Envelope[] = [];
  for (let i = 0; i < stored.length; i += 500) {
    opened.push(...(await Promise.all(stored.slice(i, i + 500).map((row) => decrypt(storedToEnvelope(row))))));
  }
  const createdAll = new Set<string>();
  const rows: Array<{ seq: number; id: string; opType: string; payload: unknown }> = [];
  for (let i = 0; i < stored.length; i += 1) {
    const envelope = opened[i]!;
    const payload = envelope.payload as Record<string, unknown>;
    rows.push({ seq: stored[i]!.seq, id: envelope.id, opType: envelope.opType, payload });
    const createField = LOG_CREATE_ID_FIELDS[envelope.opType];
    if (createField !== undefined) {
      const id = payload[createField];
      if (typeof id === "string") createdAll.add(id);
    }
  }
  return { rows, createdAll };
}

function planGhosts(
  rows: Array<{ seq: number; id: string; opType: string; payload: unknown }>,
  createdAll: Set<string>,
  quarantinedIds: Set<string>,
): Ghost[] {
  const ghosts: Ghost[] = [];
  for (const row of rows) {
    const refs = referencedNodeIds(row.opType, row.payload);
    const dangling = refs.filter((ref) => !createdAll.has(ref));
    if (dangling.length > 0) {
      ghosts.push({
        seq: row.seq,
        envelopeId: row.id,
        opType: row.opType,
        ghostRefs: dangling,
        quarantinedLocally: quarantinedIds.has(row.id),
      });
    }
  }
  return ghosts;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.apply && !options.force) {
    // The rewrite targets the replica, but the same stopped-server discipline
    // stands: if a live notees-sync is reachable, --data-dir had better not be
    // its data dir. --force is the escape hatch for fixture/temp dirs.
    try {
      const out = execSync("docker inspect -f '{{.State.Running}}' notees-sync 2>/dev/null || true", {
        encoding: "utf8",
      }).trim();
      if (out === "true") {
        throw new Error("notees-sync is RUNNING — stop it before any --apply against its data dir");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("notees-sync is RUNNING")) throw error;
      console.log("docker check unavailable; proceeding (apply writes ONLY --data-dir's relay.db).");
    }
  }

  if (!existsSync(join(options.dataDir, "relay.db"))) {
    throw new Error(`sweep-reference-ghosts-keyed: no relay.db under ${options.dataDir}`);
  }

  // --- custody: the workspace key through the CLI's resolution order -------
  const keyResponse = await fetch(
    `${options.server}/api/workspaces/${encodeURIComponent(options.workspace)}/key`,
    { headers: { "x-api-key": options.key } },
  );
  if (keyResponse.status === 404) {
    throw new Error(
      `workspace ${options.workspace} is KEYLESS — the keyed sweep is not its arm; ` +
        "repair-log-conformance.mts serves keyless logs (its content-class refusal only " +
        "exists for sealed workspaces)",
    );
  }
  if (!keyResponse.ok) {
    throw new Error(
      `cannot read the workspace key (HTTP ${keyResponse.status}) — workspace keys are user ` +
        "custody: sign in with `notees auth login` so the CLI holds a user credential (the " +
        "operator key answers 403 by design)",
    );
  }
  const { wrappedKey } = (await keyResponse.json()) as { wrappedKey: string };
  const resolved = await resolveKeyedCrypto({
    base: options.server,
    apiKey: options.key,
    workspaceId: options.workspace,
    wrappedKey,
    fetchImpl: fetch,
    statePath: options.statePath,
    stateKey: `${options.profile}:${options.server}`,
  });
  console.log(`key custody: ${resolved.source} (workspace key resolved through the CLI state)`);
  const decrypt = resolved.provider.decryptEnvelope;

  // --- the offline replica: full-log structural scan ------------------------
  const relay = new RelayStorage(join(options.dataDir, "relay.db"), join(options.dataDir, "snapshots"));
  try {
    const { rows, createdAll } = await scanLog(relay, options.workspace, decrypt);
    const replicaIds = new Set(rows.map((row) => row.id));
    const ghosts = planGhosts(rows, createdAll, new Set());

    // --- the keyed session: quarantine cross-check ---------------------------
    const local = await openLocalWorkspace({
      server: options.server,
      apiKey: options.key,
      workspaceId: options.workspace,
      storeDir: `${options.statePath.replace(/\/[^/]+$/, "")}/stores`,
      statePath: options.statePath,
      stateKey: `${options.profile}:${options.server}`,
      onSyncPhase: (phase, message) => console.error(`[sync] ${phase}: ${message}`),
    });
    let unknown: Array<{ id: string; opType: string; refs: string[] }> = [];
    let staleQuarantine: string[] = [];
    let quarantinedOtherCause = 0;
    let quarantineCount = 0;
    try {
      const quarantined = local.store.quarantinedEnvelopes();
      quarantineCount = quarantined.length;
      const quarantinedIds = new Set(quarantined.map((row) => row.id));
      for (const ghost of ghosts) ghost.quarantinedLocally = quarantinedIds.has(ghost.envelopeId);

      for (const row of quarantined) {
        if (!replicaIds.has(row.id)) {
          // The synced quarantine view is NEWER than the offline copy — the
          // replica cannot speak for this envelope. Abort below.
          staleQuarantine.push(row.id);
          continue;
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(row.payload) as Record<string, unknown>;
        } catch {
          continue; // unparseable quarantine row — the sibling's tolerance
        }
        const refs = referencedNodeIds(row.opType, payload);
        const missing = refs.filter((ref) => !createdAll.has(ref));
        const planned = ghosts.some((ghost) => ghost.envelopeId === row.id);
        if (missing.length > 0 && !planned) {
          // The quarantine names a missing target the parity-pinned extractor
          // does not flag — a shape outside the judgment. Report, never guess.
          unknown.push({ id: row.id, opType: row.opType, refs: missing });
        } else if (missing.length === 0) {
          quarantinedOtherCause += 1;
        }
      }
    } finally {
      local.close();
    }

    // --- report ---------------------------------------------------------------
    const quarantinedCount = ghosts.filter((ghost) => ghost.quarantinedLocally).length;
    console.log(`workspace ${options.workspace}`);
    console.log(
      `local quarantine table (fresh keyed sync): ${quarantineCount} row(s)`,
    );
    console.log(
      `${rows.length} envelope(s) in the offline log, ${createdAll.size} created id(s), ` +
        `${ghosts.length} reference-ghost envelope(s)` +
        (ghosts.length > 0
          ? ` (${quarantinedCount} quarantined locally, ${ghosts.length - quarantinedCount} apply cleanly against the void)`
          : ""),
    );
    for (const ghost of ghosts) {
      console.log(
        `  seq=${ghost.seq} ${ghost.opType} ${ghost.envelopeId}\n` +
          `    V4 drop envelope (reference-ghost) -> ${ghost.ghostRefs.join(", ")}` +
          (ghost.quarantinedLocally ? "\n    quarantined locally (the apply threw)" : ""),
      );
    }
    if (quarantinedOtherCause > 0) {
      console.log(
        `quarantine cross-check: ${quarantinedOtherCause} quarantined envelope(s) carry only ` +
          "legitimate refs (another remedy's input — not swept)",
      );
    }

    if (staleQuarantine.length > 0) {
      console.log(
        `\nREFUSING: ${staleQuarantine.length} quarantined envelope(s) are absent from the offline ` +
          "copy — the replica is staler than the synced quarantine view. Refresh the backup, " +
          "re-copy, re-run. Nothing was written.",
      );
      for (const id of staleQuarantine.slice(0, 10)) console.log(`  ${id}`);
      process.exit(1);
    }
    if (unknown.length > 0) {
      console.log(
        `\n${unknown.length} UNREPAIRABLE quarantined violation(s) — refs outside the parity-pinned ` +
          "key set; no strategy; aborting before any write.",
      );
      for (const entry of unknown.slice(0, 10)) {
        console.log(`  ${entry.opType} ${entry.id}: ${entry.refs.join(", ")}`);
      }
      process.exit(1);
    }
    if (ghosts.length === 0) {
      console.log("\nlog is clean — nothing to sweep.");
      return;
    }
    if (!options.apply) {
      console.log(
        `\nDRY RUN: ${ghosts.length} envelope(s) sweepable. --apply deletes them from the OFFLINE ` +
          "copy only (one transaction, restore_epoch bump, snapshot/derived drops, survivor " +
          "byte-compare), then the stopped-container swap on the production host carries the " +
          "rewrite live — the live relay.db is never touched by this script.",
      );
      return;
    }

    // --- apply: the Path-B rewrite of the replica -----------------------------
    const db = (relay as unknown as { db: import("better-sqlite3").Database }).db;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = `/tmp/sweep-reference-ghosts-bak-${stamp}`;
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(join(options.dataDir, "relay.db"), join(backupDir, "relay.db"));
    console.log(`backup: ${backupDir}/relay.db`);

    // Survivor byte-capture: deletion must leave every other row untouched.
    const payloadBefore = new Map(
      (
        db
          .prepare("SELECT id, payload FROM envelope WHERE workspace_id = ?")
          .all(options.workspace) as Array<{ id: string; payload: string }>
      ).map((row) => [row.id, row.payload]),
    );
    const ghostIds = new Set(ghosts.map((ghost) => ghost.envelopeId));

    const tx = db.transaction(() => {
      const drop = db.prepare("DELETE FROM envelope WHERE id = ?");
      for (const ghost of ghosts) drop.run(ghost.envelopeId);
    });
    tx();

    const epoch = relay.bumpRestoreEpoch(options.workspace);
    console.log(`workspace ${options.workspace}: restore_epoch -> ${epoch}`);
    const snaps = db
      .prepare("SELECT id FROM snapshot WHERE workspace_id = ?")
      .all(options.workspace) as Array<{ id: string }>;
    const dropRow = db.prepare("DELETE FROM snapshot WHERE id = ?");
    for (const snap of snaps) {
      dropRow.run(snap.id);
      const file = join(options.dataDir, "snapshots", `${snap.id}.db`);
      if (existsSync(file)) {
        rmSync(file);
        console.log(`  dropping stale snapshot ${snap.id}`);
      }
    }
    const derived = join(options.dataDir, "derived", `${options.workspace}.db`);
    if (existsSync(derived)) {
      console.log(`  dropping derived cache ${options.workspace}.db`);
      rmSync(derived);
    }

    // Verify: integrity + the survivors are byte-identical + the rewritten
    // log re-scans clean through the same keyed judgment.
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (integrity.integrity_check !== "ok") {
      throw new Error(`integrity_check failed after the rewrite: ${integrity.integrity_check}`);
    }
    const payloadAfter = new Map(
      (
        db
          .prepare("SELECT id, payload FROM envelope WHERE workspace_id = ?")
          .all(options.workspace) as Array<{ id: string; payload: string }>
      ).map((row) => [row.id, row.payload]),
    );
    for (const [id, before] of payloadBefore) {
      if (ghostIds.has(id)) {
        if (payloadAfter.has(id)) throw new Error(`ghost envelope ${id} survived the deletion`);
        continue;
      }
      if (payloadAfter.get(id) !== before) {
        throw new Error(`survivor envelope ${id} changed bytes — the rewrite touched more than the ghosts`);
      }
    }
    if (payloadAfter.size !== payloadBefore.size - ghosts.length) {
      throw new Error("survivor count mismatch after the rewrite");
    }
    console.log(`survivors byte-identical: ${payloadAfter.size} envelope(s) untouched`);

    const rescan = await scanLog(relay, options.workspace, decrypt);
    const residual = planGhosts(rescan.rows, rescan.createdAll, new Set());
    if (residual.length > 0) {
      console.log(`\nVERIFY FAILED — ${residual.length} reference-ghost(s) remain after the sweep:`);
      for (const ghost of residual) console.log(`  seq=${ghost.seq} ${ghost.opType}: ${ghost.ghostRefs.join(", ")}`);
      process.exit(1);
    }
    console.log("\nVERIFY-PASS: fresh keyed scan of the rewritten log finds zero reference-ghosts.");
    console.log("Next: the stopped-container swap on the production host (the backups are the");
    console.log("rollback), then a fresh keyed rehydrate — wipe the local store, sync — must");
    console.log("quarantine zero envelopes, and verify-min must answer VERIFY-PASS.");
  } finally {
    relay.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
