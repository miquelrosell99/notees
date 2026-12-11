/**
 * repair-log-conformance.mts end-to-end, the V4 arm (reference-ghost
 * deletion — the 2026-11-02 prune class): a synthetic relay seeded with the
 * incident shape is planned by the operator script exactly as the runbook
 * documents — dry run writes nothing, --apply deletes exactly the ghost
 * envelopes with the epoch bump + verify replay, and a strict in-process
 * replay of the repaired log converges with zero throws.
 *
 * The regression this pins: creates pruned below an unchecked watermark left
 * later ops referencing never-created nodes, and the poison splits in two —
 * (a) ops that THROW on fresh replay (object.update / property.set {nodeId}
 * values, the NotFoundError family) and would abort the run as UNKNOWN
 * violations without the V4 absorb; (b) ops that apply CLEANLY against the
 * void because they carry no existence check (collection.member.* inserts,
 * external_ref.set's no-FK mapping, class.unassign's tombstone for a class
 * the node never carried) and would pass an apply-error-only diagnosis
 * entirely. V4 detects both STRUCTURALLY (one full-log pass, the
 * auditDanglingRefs key set): an envelope addressing an id no create
 * anywhere authors is a ghost. The legitimacy arms pin the judgment's
 * boundaries: a ref to a node created LATER in the log (the repair-append
 * case) and refs to trashed / permanently-deleted targets (the create
 * exists — trash is a state, not an absence) are NEVER flagged.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { newEnvelope } from "@notees/protocol";
import { Store } from "@notees/store";

import { RelayStorage } from "../src/relay-storage.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSX = join(REPO_ROOT, "apps", "server", "node_modules", ".bin", "tsx");
const SCRIPT = "../../scripts/repair-log-conformance.mts";

// Four workspaces in ONE relay (the live shape — one file, many workspaces).
const WS_GHOST = "5c8e2b00-1111-4000-8000-0000000000a1"; // the incident shape
const WS_LATER = "5c8e2b00-1111-4000-8000-0000000000a2"; // repair-append: create lands later
const WS_TRASH = "5c8e2b00-1111-4000-8000-0000000000a3"; // trashed / purged targets are legitimate
const WS_CLEAN = "5c8e2b00-1111-4000-8000-0000000000a4"; // no violations at all

// Real nodes (created in the log).
const R = "6d9f3c00-0000-4000-8000-000000000001"; // the incident workspace's carrier node
const R2 = "6d9f3c00-0000-4000-8000-000000000002"; // the healthy tail's node
const R3 = "6d9f3c00-0000-4000-8000-000000000003"; // the trash workspace's carrier
const T1 = "6d9f3c00-0000-4000-8000-000000000004"; // soft-trashed target
const T2 = "6d9f3c00-0000-4000-8000-000000000005"; // permanently-purged target
const L1 = "6d9f3c00-0000-4000-8000-000000000006"; // the later-created repair-append node

// Ghosts — ids no create anywhere authors.
const G_UPDATE = "7eae4d00-0000-4000-8000-000000000001"; // object.update target
const G_CLASS = "7eae4d00-0000-4000-8000-000000000002"; // class.unassign's never-declared class
const G_REF = "7eae4d00-0000-4000-8000-000000000003"; // property.set {nodeId} value
const G_DATE = "7eae4d00-0000-4000-8000-000000000004"; // property.set range start (date chain)
const G_EXTREF = "7eae4d00-0000-4000-8000-000000000005"; // external_ref.set nodeId
const G_COLL = "7eae4d00-0000-4000-8000-000000000006"; // collection.member.add collectionId

const SCHEMA_REF = "8fbf5e00-0000-4000-8000-000000000001"; // object-typed (node refs)
const SCHEMA_DATE = "8fbf5e00-0000-4000-8000-000000000002"; // datetime (date-chain refs)
const SCHEMA_TRASH = "8fbf5e00-0000-4000-8000-000000000003"; // the trash workspace's schema

const ACTOR = "01920000-0000-7000-8000-0000000000a4";

interface CliResult {
  stdout: string;
  status: number;
}

function runScript(args: string[]): CliResult {
  try {
    const stdout = execFileSync(TSX, [SCRIPT, ...args], {
      cwd: join(REPO_ROOT, "apps", "server"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return {
      stdout: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
      status: failed.status ?? 1,
    };
  }
}

let clock = 1_727_200_000_000;

function seedEnvelope(
  relay: RelayStorage,
  workspaceId: string,
  opType: string,
  payload: Record<string, unknown>,
  affected: string[],
): void {
  const physical = (clock += 100);
  relay.ingest([
    newEnvelope({
      workspaceId,
      actorId: ACTOR,
      deviceId: "seed-device",
      hlc: { physical, logical: 0 },
      affectedNodeIds: affected,
      opType,
      payload,
      timestamp: new Date(physical).toISOString(),
    }),
  ]);
}

const GHOST_COUNT = 6;

function seed(dataDir: string): void {
  const relay = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));

  // WS_GHOST — the incident shape, both poison carriers:
  // (a) throws on fresh replay (absorbed into the drop from the apply error),
  // (b) applies cleanly against the void (planned from the structural scan).
  seedEnvelope(relay, WS_GHOST, "object.create", {
    objectId: R,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "carrier" }],
  }, [R]);
  seedEnvelope(relay, WS_GHOST, "object.update", { objectId: G_UPDATE, color: "sky" }, [G_UPDATE]);
  // class.unassign on an EXISTING node, naming a class that was never
  // declared — the tombstone upserts cleanly (no class existence check).
  seedEnvelope(relay, WS_GHOST, "class.unassign", { objectId: R, classId: G_CLASS }, [R]);
  seedEnvelope(relay, WS_GHOST, "propertySchema.create", {
    propertySchemaId: SCHEMA_REF,
    name: "ref",
    type: "object",
  }, []);
  seedEnvelope(relay, WS_GHOST, "propertySchema.create", {
    propertySchemaId: SCHEMA_DATE,
    name: "when",
    type: "datetime",
  }, []);
  // Yesterday's store fix: a missing ref target is NotFoundError poison.
  seedEnvelope(relay, WS_GHOST, "property.set", {
    objectId: R,
    propertySchemaId: SCHEMA_REF,
    value: { nodeId: G_REF },
  }, [R]);
  // The date-chain incident proper: a range value whose start names a
  // pruned date node (the recursive walk catches either end).
  seedEnvelope(relay, WS_GHOST, "property.set", {
    objectId: R,
    propertySchemaId: SCHEMA_DATE,
    value: { start: { nodeId: G_DATE }, end: null },
  }, [R]);
  // external_ref.set: no FK, no existence check — the mapping lands on
  // nothing and replays clean.
  seedEnvelope(relay, WS_GHOST, "external_ref.set", {
    ref: "probe:ghost:1",
    nodeId: G_EXTREF,
  }, [G_EXTREF]);
  // collection.member.add: a pure INSERT — both ends may be ghosts.
  seedEnvelope(relay, WS_GHOST, "collection.member.add", {
    collectionId: G_COLL,
    objectId: R,
  }, [G_COLL, R]);
  // The healthy tail — every one of these must survive the repair.
  seedEnvelope(relay, WS_GHOST, "object.create", {
    objectId: R2,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "healthy" }],
  }, [R2]);
  seedEnvelope(relay, WS_GHOST, "property.set", {
    objectId: R2,
    propertySchemaId: SCHEMA_REF,
    value: { nodeId: R },
  }, [R2]);
  seedEnvelope(relay, WS_GHOST, "object.update", { objectId: R2, color: "pink" }, [R2]);

  // WS_LATER — the repair-append case: the reference lands BEFORE the
  // create it points at. The complete created-set judgment (audit parity)
  // says legitimate; the clean-applying external_ref.set shape keeps the
  // replay throw-free.
  seedEnvelope(relay, WS_LATER, "external_ref.set", {
    ref: "probe:later:1",
    nodeId: L1,
  }, [L1]);
  seedEnvelope(relay, WS_LATER, "object.create", {
    objectId: L1,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "appended later" }],
  }, [L1]);

  // WS_TRASH — trashed / permanently-purged targets: the row existed, the
  // create rides the log — trash is a state, not an absence. Never ghosts.
  seedEnvelope(relay, WS_TRASH, "object.create", {
    objectId: T1,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "soft target" }],
  }, [T1]);
  seedEnvelope(relay, WS_TRASH, "object.create", {
    objectId: R3,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "trash carrier" }],
  }, [R3]);
  seedEnvelope(relay, WS_TRASH, "object.delete", { objectId: T1 }, [T1]);
  seedEnvelope(relay, WS_TRASH, "propertySchema.create", {
    propertySchemaId: SCHEMA_TRASH,
    name: "ref",
    type: "object",
  }, []);
  // A live ref to the trashed node: the row still exists (active = 0).
  seedEnvelope(relay, WS_TRASH, "property.set", {
    objectId: R3,
    propertySchemaId: SCHEMA_TRASH,
    value: { nodeId: T1 },
  }, [R3]);
  seedEnvelope(relay, WS_TRASH, "object.create", {
    objectId: T2,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "purge target" }],
  }, [T2]);
  seedEnvelope(relay, WS_TRASH, "object.delete", { objectId: T2, permanent: true }, [T2]);
  // A live mapping to the PURGED node: the create legitimizes the absence.
  seedEnvelope(relay, WS_TRASH, "external_ref.set", {
    ref: "probe:purge:1",
    nodeId: T2,
  }, [T2]);

  // WS_CLEAN — no violations at all.
  seedEnvelope(relay, WS_CLEAN, "object.create", {
    objectId: L1,
    isEmbedded: false,
    contentAst: [{ type: "text", text: "clean page" }],
  }, [L1]);
  seedEnvelope(relay, WS_CLEAN, "object.update", { objectId: L1, color: "sky" }, [L1]);
  relay.close();
}

/** The strict hydration shape: any apply error fails the test. */
function strictHydrate(relay: RelayStorage, workspaceId: string, storePath: string): Store {
  const store = Store.openFile(storePath);
  let cursor = 0;
  for (;;) {
    const page = relay.catchUp(workspaceId, cursor, 10_000);
    for (const envelope of page.envelopes) store.apply(envelope);
    if (!page.hasMore || page.nextAfterSeq === null) break;
    cursor = page.nextAfterSeq;
  }
  return store;
}

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "notees-repair-log-conformance-"));
  seed(dataDir);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("repair-log-conformance V4 (reference-ghost deletion)", () => {
  it("dry run plans exactly the six ghosts — the throwing and the clean-applying carriers — and writes nothing", () => {
    const relayBefore = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));
    const countBefore = relayBefore.envelopeCount(WS_GHOST);
    relayBefore.close();

    const dry = runScript(["--data-dir", dataDir, "--workspace", WS_GHOST]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain(`${GHOST_COUNT} violation(s)`);
    expect(dry.stdout).toContain(`${GHOST_COUNT} envelope(s) repairable`);
    // One V4 line per ghost, each naming its dangling id.
    expect(dry.stdout.match(/V4 drop envelope \(reference-ghost\)/g)?.length).toBe(GHOST_COUNT);
    for (const ghost of [G_UPDATE, G_CLASS, G_REF, G_DATE, G_EXTREF, G_COLL]) {
      expect(dry.stdout).toContain(`V4 drop envelope (reference-ghost) -> ${ghost}`);
    }
    // The healthy tail is never planned.
    expect(dry.stdout).not.toContain(`-> ${R2}`);
    expect(dry.stdout).not.toContain(`-> ${R}`);

    const relayAfter = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));
    expect(relayAfter.envelopeCount(WS_GHOST)).toBe(countBefore);
    relayAfter.close();
  });

  it("legitimacy: a create landing LATER in the log heals the reference (repair-append case)", () => {
    const dry = runScript(["--data-dir", dataDir, "--workspace", WS_LATER]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("log is clean — nothing to repair");
    expect(dry.stdout).not.toContain("V4 drop envelope");
  });

  it("legitimacy: trashed and permanently-purged targets are never ghosts — the create exists", () => {
    const dry = runScript(["--data-dir", dataDir, "--workspace", WS_TRASH]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("log is clean — nothing to repair");
    expect(dry.stdout).not.toContain("V4 drop envelope");
  });

  it("a clean workspace plans nothing", () => {
    const dry = runScript(["--data-dir", dataDir, "--workspace", WS_CLEAN]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("log is clean — nothing to repair");
  });

  it("--apply deletes exactly the ghosts: epoch bump + zero-throw verify, strict replay converges, idempotent re-run", () => {
    // --force: the temp relay is not the live stack's — the stopped-server
    // guard the check stands for does not apply to a fixture data dir (the
    // script's own escape hatch for an unreachable docker probe).
    const apply = runScript(["--data-dir", dataDir, "--workspace", WS_GHOST, "--apply", "--force"]);
    expect(apply.status).toBe(0);
    expect(apply.stdout).toContain("backup:");
    expect(apply.stdout).toContain("restore_epoch -> 1");
    expect(apply.stdout).toContain("VERIFY-PASS");

    const relay = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));
    expect(relay.envelopeCount(WS_GHOST)).toBe(12 - GHOST_COUNT);
    expect(relay.restoreEpoch(WS_GHOST)).toBe(1);

    // The repaired log replays STRICTLY (any residual poison throws here)
    // and the healthy tail converged: the valid ref, the color write, and
    // NO rows derived from the deleted ghosts.
    const store = strictHydrate(relay, WS_GHOST, join(dataDir, `replica-${WS_GHOST}.db`));
    const value = store.database
      .prepare(
        "SELECT value FROM property_value WHERE node_id = ? AND property_schema_id = ?",
      )
      .get(R2, SCHEMA_REF) as { value: string };
    expect(JSON.parse(value.value)).toEqual({ nodeId: R });
    const color = store.database
      .prepare("SELECT color FROM node WHERE id = ?")
      .get(R2) as { color: string | null };
    expect(color.color).toBe("pink");
    const ghostMembership = store.database
      .prepare("SELECT COUNT(*) AS n FROM class_member_set WHERE class_id = ?")
      .get(G_CLASS) as { n: number };
    expect(ghostMembership.n).toBe(0);
    const ghostCollection = store.database
      .prepare("SELECT COUNT(*) AS n FROM collection_member WHERE collection_id = ?")
      .get(G_COLL) as { n: number };
    expect(ghostCollection.n).toBe(0);
    const ghostRef = store.database
      .prepare("SELECT COUNT(*) AS n FROM external_ref WHERE node_id = ?")
      .get(G_EXTREF) as { n: number };
    expect(ghostRef.n).toBe(0);
    store.close();
    relay.close();

    // A second run plans nothing — the ghosts are gone from the log.
    const second = runScript(["--data-dir", dataDir, "--workspace", WS_GHOST, "--apply", "--force"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("log is clean — nothing to repair");
  });

  it("the legitimacy workspaces survive an --apply of the ghost workspace untouched", () => {
    const apply = runScript(["--data-dir", dataDir, "--workspace", WS_GHOST, "--apply", "--force"]);
    expect(apply.status).toBe(0);

    const relay = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));
    expect(relay.envelopeCount(WS_LATER)).toBe(2);
    expect(relay.envelopeCount(WS_TRASH)).toBe(8);
    expect(relay.envelopeCount(WS_CLEAN)).toBe(2);
    const later = strictHydrate(relay, WS_LATER, join(dataDir, `replica-${WS_LATER}.db`));
    const mapped = later.database
      .prepare("SELECT node_id FROM external_ref WHERE ref = ?")
      .get("probe:later:1") as { node_id: string };
    expect(mapped.node_id).toBe(L1);
    later.close();
    relay.close();
  });
});
