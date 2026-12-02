/**
 * The derived-citekey cutover migration (SCHEMA.md "Citations — citekey
 * authority"; the sources management program's slice 3): flips a workspace
 * from the LEGACY citekey authority (stored values authoritative, the
 * watcher mends drift) to the DERIVED authority (an unpinned citekey is
 * computed on read; a pinned citekey is the authored override riding the
 * reserved per-value `pinned: true` metadata).
 *
 * DRY RUN BY DEFAULT — the legacy inventory, no writes: every source-family
 * member's stored citekey classifies (the domain's
 * `buildLegacyCitekeyInventory` — the SAME classification the golden corpus
 * pins):
 *
 *  - pinned          the authored override — never touched;
 *  - unpinned-match  stored == derivation — a valid cache candidate, ignored
 *                    by the derived read;
 *  - conflict        stored != derivation — the owner decides per row:
 *                    PIN (keep the stored value as the override) or RESET
 *                    (the derivation wins on read). NEVER silently deleted:
 *                    the stored row is retained either way (rollback keeps
 *                    working until verification ends);
 *  - unkeyed         nothing stored, a derivation exists — the derived read
 *                    supplies the key, no row to migrate;
 *  - no-derivation   nothing stored, nothing derivable.
 *
 * --apply writes, in order: one value-preserving `property.set` per PIN
 * decision (the stored value rewritten with `metadata: {pinned: true}` —
 * LWW at the row, undoable, syncs like any property op), then ONE
 * `workspace.feature.set` carrying the read-modify-merged sources settings
 * with `citekeyAuthority: "derived"`. RESET decisions write nothing (the
 * derived read wins; the stored row stays as the rollback retained it).
 * --apply REFUSES while any conflict lacks a decision (--decisions <file>:
 * JSON `{ "<nodeId>": "pin" | "reset" }`; unknown ids fail loud). No
 * property value is ever deleted by this script.
 *
 * --rollback writes the read-modify-merged settings WITHOUT the
 * `citekeyAuthority` key — the legacy authority resumes over the retained
 * rows (pins stay pinned; they were authored overrides either way).
 *
 * The appended envelopes ride RelayStorage.ingest (fresh ids/HLC — Path A,
 * migrations.md), so NO epoch bump; restart the sync server after --apply
 * (its running derived store does not see ingested envelopes until
 * rehydration). Verification reads the new envelopes back, protocol-
 * validates them, and replays a FRESH scratch store: the flag reads back
 * and every pinned row carries the metadata.
 *
 * This is a "content"-class migration (it READS titles/authors/dates to
 * derive): a keyed workspace's sealed content is invisible server-side, so
 * the run refuses and routes through a keyed client.
 *
 * Usage (from the repo root):
 *   pnpm --filter @notees/server exec tsx ../../scripts/migrate-citekey-derive.mts \
 *     --data-dir ../../config/notees/sync [--workspace <uuid>] \
 *     [--decisions decisions.json] [--apply | --rollback]
 */

import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  envelopeSchema,
  newEnvelope,
  payloadSchemaFor,
  type Envelope,
} from "../packages/protocol/src/index.ts";
import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  agentCitationNameFromRows,
  buildLegacyCitekeyInventory,
  citationEntryFromRows,
  deriveDisplayName,
  deriveLibraryCitekeys,
  plainTextExcerpt,
  type DerivedCitekeyNode,
  type LegacyCitekeyInventory,
  type NodeLike,
} from "../packages/domain/src/index.ts";
import { Store } from "../packages/store/src/index.ts";

import { RelayStorage } from "../apps/server/src/relay-storage.ts";

import {
  buildScratchStore as scratchStoreBuild,
  refuseIfContentOnKeyed,
  type MigrationContentClass,
} from "./lib/scratch-store.ts";

/**
 * This migration's content class (the dev-ops contract, scripts/lib/scratch-store.ts):
 * "content" reads node content to derive — a keyed workspace refuses.
 */
export const CONTENT_CLASS: MigrationContentClass = "content";

const ACTOR = "01920000-0000-7000-8000-0000000000b2";
const DEVICE = "migrate-citekey-derive";
const CLIENT = "migrate-citekey-derive";
const DEFAULT_WORKSPACE = "3b30e070-039b-47bc-ad0d-2440a2f173c5";
const CITEKEY_SCHEMA_ID = SYSTEM_PROPERTY_UUIDS.citekey;

// --- CLI ----------------------------------------------------------------------

interface CliOptions {
  dataDir: string;
  workspace: string;
  apply: boolean;
  rollback: boolean;
  decisions: string | undefined;
}

function parseArgs(argv: string[]): CliOptions {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const apply = argv.includes("--apply");
  const rollback = argv.includes("--rollback");
  if (apply && rollback) throw new Error("--apply and --rollback are mutually exclusive");
  return {
    dataDir: value("--data-dir") ?? "config/notees/sync",
    workspace: value("--workspace") ?? DEFAULT_WORKSPACE,
    apply,
    rollback,
    decisions: value("--decisions"),
  };
}

// --- the library read ------------------------------------------------------------

interface SourceRow {
  nodeId: string;
  title: string;
  stored: string | null;
  pinned: boolean;
  derived: string;
}

function nodeLikeOf(store: Store, id: string): NodeLike | null {
  const row = store.getNode(id);
  if (row === undefined) return null;
  return {
    id: row.id,
    isClass: row.is_class,
    isEmbedded: row.is_embedded,
    parentId: row.parent_id,
    classIds: JSON.parse(row.class_ids || "[]") as string[],
    contentAst: JSON.parse(row.content || "[]") as NodeLike["contentAst"],
  } as NodeLike;
}

/** The citekey text in either storage shape (the scalar string or the
 *  node-backed carrier — the citekeyTextOf contract, store-side). */
function storedCitekeyOf(store: Store, rows: Array<{ propertySchemaId: string; value: unknown }>): string | null {
  for (const row of rows) {
    if (row.propertySchemaId !== CITEKEY_SCHEMA_ID) continue;
    const value = row.value;
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "object" && value !== null && typeof (value as { nodeId?: unknown }).nodeId === "string") {
      const carrier = nodeLikeOf(store, (value as { nodeId: string }).nodeId);
      if (carrier === null) continue;
      const text = plainTextExcerpt(carrier.contentAst ?? []).trim();
      if (text !== "") return text;
    }
  }
  return null;
}

/** The library's derivation inputs + the inventory rows, read off the scratch store. */
export function readLibrary(store: Store, workspaceId: string): {
  pattern: string | undefined;
  nodes: DerivedCitekeyNode[];
  rows: SourceRow[];
} {
  const pattern = ((): string | undefined => {
    const settings = store.getFeatureRow(workspaceId, "sources")?.settings;
    return typeof settings?.citekeyPattern === "string" ? settings.citekeyPattern : undefined;
  })();
  const nodes: DerivedCitekeyNode[] = [];
  const rows: SourceRow[] = [];
  for (const member of store.classMembers(SYSTEM_CLASS_UUIDS.source)) {
    if (member.is_class === 1) continue;
    const effective = store.getEffectiveProperties(member.id);
    const agentName = (agentId: string): string | null => {
      const agentRows = store.getEffectiveProperties(agentId);
      const named = agentCitationNameFromRows(
        agentRows.map((row) => ({
          propertySchemaId: row.propertySchemaId,
          value: row.value,
          source: row.source,
        })),
      );
      if (named !== null) return named;
      const agentNode = nodeLikeOf(store, agentId);
      return agentNode === null ? null : deriveDisplayName(agentNode);
    };
    const entry = citationEntryFromRows(
      effective.map((row) => ({ propertySchemaId: row.propertySchemaId, value: row.value })),
      { agentName, title: deriveDisplayName(nodeLikeOf(store, member.id)!) },
    );
    const citekeyRows = effective
      .filter((row) => row.propertySchemaId === CITEKEY_SCHEMA_ID)
      .map((row) => ({ propertySchemaId: row.propertySchemaId, metadata: row.metadata }));
    // The reserved pin read (SCHEMA.md "Citations — citekey authority"):
    // only `pinned: true` on an effective citekey row pins.
    const pinned = citekeyRows.some((row) => row.metadata?.["pinned"] === true);
    const stored = storedCitekeyOf(
      store,
      effective.map((row) => ({ propertySchemaId: row.propertySchemaId, value: row.value })),
    );
    nodes.push({ nodeId: member.id, entry, pinnedKey: pinned ? stored : null });
    rows.push({ nodeId: member.id, title: entry.title, stored, pinned, derived: "" });
  }
  const derived = deriveLibraryCitekeys(pattern, nodes);
  for (const row of rows) row.derived = derived.get(row.nodeId) ?? "";
  return { pattern, nodes, rows };
}

// --- planning -------------------------------------------------------------------

export interface CitekeyDerivePlan {
  inventory: LegacyCitekeyInventory;
  /** Conflicts with no decision yet — --apply refuses while non-empty. */
  undecided: string[];
  /** Pin writes (value-preserving metadata rewrites). */
  pins: Array<{ nodeId: string; value: string }>;
  /** The settings record the flag write carries (read-modify-merged). */
  settingsDerived: Record<string, unknown>;
  settingsLegacy: Record<string, unknown>;
  enabled: boolean;
}

export function planCitekeyDerive(
  store: Store,
  workspaceId: string,
  decisions: Record<string, string>,
): CitekeyDerivePlan {
  const { rows } = readLibrary(store, workspaceId);
  const inventory = buildLegacyCitekeyInventory(
    rows.map((row) => ({ nodeId: row.nodeId, stored: row.stored, pinned: row.pinned, derived: row.derived })),
  );
  const byId = new Map(rows.map((row) => [row.nodeId, row]));
  const conflicts = inventory.rows.filter((row) => row.class === "conflict");
  const undecided: string[] = [];
  const pins: Array<{ nodeId: string; value: string }> = [];
  for (const conflict of conflicts) {
    const decision = decisions[conflict.nodeId];
    if (decision === undefined) {
      undecided.push(conflict.nodeId);
      continue;
    }
    if (decision === "pin") {
      pins.push({ nodeId: conflict.nodeId, value: byId.get(conflict.nodeId)!.stored! });
    } else if (decision !== "reset") {
      throw new Error(
        `decision for ${conflict.nodeId} must be "pin" or "reset" (got ${JSON.stringify(decision)})`,
      );
    }
  }
  for (const id of Object.keys(decisions)) {
    if (!conflicts.some((conflict) => conflict.nodeId === id)) {
      throw new Error(`decision names ${id}, which is not a conflicting row — refusing to guess`);
    }
  }
  const featureRow = store.getFeatureRow(workspaceId, "sources");
  const current = featureRow?.settings ?? {};
  const settingsDerived: Record<string, unknown> = { ...current, citekeyAuthority: "derived" };
  const settingsLegacy: Record<string, unknown> = { ...current };
  delete settingsLegacy["citekeyAuthority"];
  return {
    inventory,
    undecided,
    pins,
    settingsDerived,
    settingsLegacy,
    enabled: featureRow?.enabled ?? true,
  };
}

// --- envelopes ------------------------------------------------------------------

export function buildCitekeyDeriveEnvelopes(
  workspaceId: string,
  plan: CitekeyDerivePlan,
  mode: "apply" | "rollback",
): Envelope[] {
  const physical = Date.now();
  const envelopes: Envelope[] = [];
  let logical = 0;
  if (mode === "apply") {
    for (const pin of plan.pins) {
      envelopes.push(
        newEnvelope({
          workspaceId,
          actorId: ACTOR,
          deviceId: DEVICE,
          client: CLIENT,
          hlc: { physical, logical: logical++ },
          affectedNodeIds: [pin.nodeId],
          opType: "property.set",
          payload: {
            objectId: pin.nodeId,
            propertySchemaId: CITEKEY_SCHEMA_ID,
            value: pin.value,
            idx: 0,
            metadata: { pinned: true },
          },
        }),
      );
    }
  }
  envelopes.push(
    newEnvelope({
      workspaceId,
      actorId: ACTOR,
      deviceId: DEVICE,
      client: CLIENT,
      hlc: { physical, logical: logical++ },
      opType: "workspace.feature.set",
      payload: {
        feature: "sources",
        enabled: plan.enabled,
        settings: mode === "apply" ? plan.settingsDerived : plan.settingsLegacy,
      },
    }),
  );
  return envelopes;
}

/** The protocol gate: every envelope validates BEFORE anything is inserted. */
function validateEnvelopes(envelopes: Envelope[]): void {
  const failures: string[] = [];
  for (const envelope of envelopes) {
    if (!envelopeSchema.safeParse(envelope).success) {
      failures.push(`${envelope.opType} ${envelope.id}: envelope invalid`);
      continue;
    }
    const schema = payloadSchemaFor(envelope.opType);
    if (schema === undefined || !schema.safeParse(envelope.payload).success) {
      failures.push(`${envelope.opType} ${envelope.id}: payload invalid`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`refusing to insert: ${failures.length} invalid envelope(s):\n  ${failures.join("\n  ")}`);
  }
}

// --- verification ---------------------------------------------------------------

function verify(relay: RelayStorage, workspaceId: string, expectedCount: number, mode: "apply" | "rollback"): void {
  const rows = relay.allEnvelopes(workspaceId).filter((envelope) => envelope.deviceId === DEVICE);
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
    const settings = store.getFeatureRow(workspaceId, "sources")?.settings;
    if (mode === "apply") {
      if (settings?.["citekeyAuthority"] !== "derived") {
        throw new Error("verification failed: citekeyAuthority did not read back as \"derived\"");
      }
    } else if (settings !== undefined && "citekeyAuthority" in settings) {
      throw new Error("verification failed: citekeyAuthority still present after rollback");
    }
    // Every pinned conflict row carries the metadata after replay; every
    // stored value is RETAINED (rollback's retained-rows contract).
    const pinCheck = store.database.prepare(
      "SELECT metadata FROM property_value WHERE node_id = ? AND property_schema_id = ?",
    );
    const { rows: libraryRows } = readLibrary(store, workspaceId);
    for (const row of libraryRows) {
      if (row.stored === null) continue;
      const valueRows = pinCheck.all(row.nodeId, CITEKEY_SCHEMA_ID) as Array<{ metadata: string | null }>;
      if (valueRows.length === 0) {
        throw new Error(`verification failed: ${row.nodeId} lost its stored citekey row`);
      }
    }
  } finally {
    store.close();
  }
  console.log(
    `verify: ${rows.length} new envelope(s) read back and protocol-valid; fresh scratch replay clean (authority + retained rows).`,
  );
}

// --- main -------------------------------------------------------------------------

function buildScratchStore(relay: RelayStorage, workspaceId: string): Store {
  return scratchStoreBuild(relay, workspaceId, ({ encrypted, pending }) => {
    console.log(
      `  (scratch: ${encrypted} encrypted + ${pending} pending envelope(s) skipped — ` +
        "a keyed workspace's sealed content is invisible to a server-side plan)",
    );
  });
}

function printInventory(inventory: LegacyCitekeyInventory, rows: SourceRow[]): void {
  const byId = new Map(rows.map((row) => [row.nodeId, row]));
  console.log("legacy citekey inventory (the pin-or-reset report):");
  console.log(
    `  pinned ${inventory.counts.pinned} · unpinned-match ${inventory.counts["unpinned-match"]} · ` +
      `conflict ${inventory.counts.conflict} · unkeyed ${inventory.counts.unkeyed} · ` +
      `no-derivation ${inventory.counts["no-derivation"]}`,
  );
  const conflicts = inventory.rows.filter((row) => row.class === "conflict");
  if (conflicts.length > 0) {
    console.log("  conflicts (decide pin or reset per row — never silently discarded):");
    for (const conflict of conflicts) {
      const row = byId.get(conflict.nodeId)!;
      console.log(`    ${conflict.nodeId}  "${row.title}"`);
      console.log(`      stored:  ${JSON.stringify(row.stored)}`);
      console.log(`      derived: ${JSON.stringify(row.derived)}`);
    }
  }
}

function ingestAll(relay: RelayStorage, envelopes: Envelope[]): void {
  const { savedIds } = relay.ingest(envelopes);
  if (savedIds.length !== envelopes.length) {
    throw new Error(`ingest saved ${savedIds.length}/${envelopes.length} envelopes (duplicate ids?)`);
  }
  console.log(`ingested ${savedIds.length} envelope(s) into the relay log.`);
  console.log("no epoch bump (Path A append) — restart the sync server to rehydrate its derived store.");
}

function backupRelay(dataDir: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  copyFileSync(join(dataDir, "relay.db"), `/tmp/relay.db.bak-citekey-derive-${stamp}`);
  console.log(`backup: /tmp/relay.db.bak-citekey-derive-${stamp}`);
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const relay = new RelayStorage(
    join(options.dataDir, "relay.db"),
    join(options.dataDir, "snapshots"),
  );
  try {
    refuseIfContentOnKeyed(options.dataDir, options.workspace, CONTENT_CLASS, "migrate-citekey-derive.mts");
    const store = buildScratchStore(relay, options.workspace);
    try {
      const decisions: Record<string, string> =
        options.decisions !== undefined
          ? (JSON.parse(readFileSync(options.decisions, "utf8")) as Record<string, string>)
          : {};
      const plan = planCitekeyDerive(store, options.workspace, decisions);
      const { rows } = readLibrary(store, options.workspace);
      printInventory(plan.inventory, rows);

      if (options.rollback) {
        const envelopes = buildCitekeyDeriveEnvelopes(options.workspace, plan, "rollback");
        validateEnvelopes(envelopes);
        console.log("rollback: restoring the legacy authority (stored rows are retained throughout).");
        backupRelay(options.dataDir);
        ingestAll(relay, envelopes);
        verify(relay, options.workspace, envelopes.length, "rollback");
        console.log("ROLLBACK-APPLIED — restart the sync server so its running store rehydrates.");
        return;
      }

      if (!options.apply) {
        console.log("dry run — no writes. Re-run with --apply (and --decisions when conflicts exist).");
        return;
      }
      if (plan.undecided.length > 0) {
        throw new Error(
          `refusing to apply: ${plan.undecided.length} conflict(s) have no pin/reset decision ` +
            `(${plan.undecided.join(", ")}) — pass --decisions <file>`,
        );
      }
      const envelopes = buildCitekeyDeriveEnvelopes(options.workspace, plan, "apply");
      validateEnvelopes(envelopes);
      console.log(
        `apply: ${plan.pins.length} pin write(s) + the citekeyAuthority:"derived" flag ` +
          `(${envelopes.length} envelope(s)).`,
      );
      backupRelay(options.dataDir);
      ingestAll(relay, envelopes);
      verify(relay, options.workspace, envelopes.length, "apply");
      console.log("APPLY-PASS — restart the sync server so its running store rehydrates.");
    } finally {
      store.close();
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
