/**
 * The derived-store drift audit (WorkspaceManager): a creation-typed
 * envelope whose entity is absent from the projection is divergence — the
 * cursor checks (hasApplied / lastSeq vs latestSeq) can all lie at once
 * when a poisoned snapshot restores applied_envelope rows claiming coverage
 * the content tables lack (the live 2026-11-26 incident: the server's
 * projection answered 150 schemas where the log's replay proves 189).
 *
 * Pinned here:
 *  - hydrate catches old drift (content row deleted, applied_envelope
 *    intact — the prod signature), rebuilds from the log, and converges;
 *  - a poisoned snapshot (consistent bytes minus content rows) triggers the
 *    same rebuild on first touch;
 *  - the sweep audits the delta, heals a surgically-missing create by
 *    re-applying it, and never flags legitimately purged nodes (permanent
 *    delete, trash + trash.empty) or pending skips;
 *  - convergence() reports auditedSeq/diverged honestly.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { buildSystemSeedEnvelopes } from "@notees/domain";

import { RelayStorage, WorkspaceManager } from "../src/index.js";
import { pagePayload, testEnvelope, TEST_WORKSPACE } from "./helpers";

let dataDir = "";
let managers: WorkspaceManager[] = [];

function freshDir(): string {
  dataDir = mkdtempSync(join(tmpdir(), "notees-drift-audit-"));
  return dataDir;
}

afterEach(() => {
  for (const manager of managers) void manager.close();
  managers = [];
  if (dataDir !== "") {
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = "";
  }
});

function bootManager(dir = dataDir): WorkspaceManager {
  const relay = new RelayStorage(join(dir, "relay.db"), join(dir, "snapshots"));
  // sweepIntervalMs 0 — the tests drive sweepNow() explicitly.
  const manager = new WorkspaceManager(relay, join(dir, "derived"), 0);
  managers.push(manager);
  return manager;
}

const createPage = (name: string) =>
  testEnvelope({ opType: "object.create", payload: pagePayload(name) });

/** The platform seed stamped for the fixture workspace — every baseline the
 * seed-parity audit arm checks must carry the manifest. */
const seedEnvelopes = () =>
  buildSystemSeedEnvelopes((opType, payload) => testEnvelope({ opType, payload }));

/** The prod poison signature: the node's content row is gone, applied_envelope claims it. */
function exciseNodeRow(manager: WorkspaceManager, objectId: string): void {
  const store = manager.storeFor(TEST_WORKSPACE);
  store.database.prepare("DELETE FROM node WHERE id = ?").run(objectId);
}

function nodeExists(manager: WorkspaceManager, objectId: string): boolean {
  const store = manager.storeFor(TEST_WORKSPACE);
  return (
    store.database.prepare("SELECT 1 AS ok FROM node WHERE id = ?").get(objectId) !== undefined
  );
}

describe("the derived-store drift audit", () => {
  it("hydrate catches old drift (missing content row, claimed coverage) and rebuilds from the log", async () => {
    freshDir();
    const seed = bootManager();
    await seed.apply(TEST_WORKSPACE, seedEnvelopes());
    const envelope = createPage("drift-victim");
    const objectId = (envelope.payload as { objectId: string }).objectId;
    await seed.apply(TEST_WORKSPACE, [envelope]);
    expect(nodeExists(seed, objectId)).toBe(true);

    // Simulate the poison: drop the content row, keep applied_envelope.
    exciseNodeRow(seed, objectId);
    await seed.close();

    // Reboot on the same derived file: replay skips everything by
    // hasApplied, the cursor reads clean — only the content audit catches it.
    const rebooted = bootManager();
    await rebooted.sweepNow(TEST_WORKSPACE);
    const convergence = rebooted.convergence(TEST_WORKSPACE);
    expect(convergence.diverged).toBe(false);
    expect(nodeExists(rebooted, objectId)).toBe(true);
  });

  it("the dangling-reference arm latches on a log that references a node it never creates — and the repair append unlatches on the next sweep", async () => {
    freshDir();
    // One relay, shared: the poison rides a REMOTE append on the manager's
    // own log (a second RelayStorage file would be an unrelated log).
    const relay = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));
    const manager = new WorkspaceManager(relay, join(dataDir, "derived"), 0);
    managers.push(manager);
    await manager.apply(TEST_WORKSPACE, seedEnvelopes());
    const carrier = createPage("ref-carrier");
    const carrierId = (carrier.payload as { objectId: string }).objectId;
    const classId = "11111111-2222-4333-8444-5555555500a1";
    const schemaId = "11111111-2222-4333-8444-5555555500b1";
    const ghostId = "11111111-2222-4333-8444-5555555500e1";
    await manager.apply(TEST_WORKSPACE, [
      testEnvelope({
        opType: "class.create",
        payload: { classId, contentAst: [{ type: "text", text: "target" }] },
      }),
      testEnvelope({
        opType: "propertySchema.create",
        payload: {
          propertySchemaId: schemaId,
          name: "ref",
          type: "datetime",
          datePrecision: "year",
          targetClassFilter: [classId],
        },
      }),
      carrier,
    ]);

    // The pruned-ghost shape arrives the way it did in production: a REMOTE
    // append (a client device wrote it; the prune later ate the target's
    // create) — never the server's own applyNow, which stays fail-loud.
    relay.ingest([
      testEnvelope({
        opType: "property.set",
        payload: { objectId: carrierId, propertySchemaId: schemaId, value: { nodeId: ghostId } },
      }),
    ]);
    // A fresh boot replays the tail (the poison quarantines — remote batch)
    // and the post-hydration audit walks the full log: a reference with no
    // create anywhere — the arm latches.
    await manager.close();
    const rebooted = bootManager();
    await rebooted.sweepNow(TEST_WORKSPACE);
    expect(rebooted.convergence(TEST_WORKSPACE).diverged).toBe(true);

    // The repair append: the missing target's create lands — the latched
    // sweep re-audits the full window, the ref resolves, the latch clears.
    relay.ingest([
      testEnvelope({
        opType: "object.create",
        payload: {
          objectId: ghostId,
          isEmbedded: false,
          classIds: [classId],
          contentAst: [{ type: "text", text: "healed" }],
        },
      }),
    ]);
    // The repair heals the LOG: a fresh boot's full-window audit finds the
    // reference resolved — the latch never re-sets (the sweep's in-process
    // unlatch rides the same arms without needing the restart).
    await rebooted.close();
    const healed = bootManager();
    await healed.sweepNow(TEST_WORKSPACE);
    expect(healed.convergence(TEST_WORKSPACE).diverged).toBe(false);
  });

  it("a poisoned snapshot (coverage claims without content) triggers the rebuild on first touch", async () => {
    freshDir();
    // A healthy log: the manager applies normally, then we snapshot the
    // store, excise a content row from the SNAPSHOT BYTES, and serve those.
    const healthy = bootManager();
    await healthy.apply(TEST_WORKSPACE, seedEnvelopes());
    const envelope = createPage("snapshot-victim");
    const objectId = (envelope.payload as { objectId: string }).objectId;
    await healthy.apply(TEST_WORKSPACE, [envelope]);
    const healthyBytes = healthy.storeFor(TEST_WORKSPACE).snapshot() as Uint8Array;
    await healthy.close();

    // Poison the image: delete the node row inside a copy of the snapshot
    // bytes (better-sqlite3 opens files, not buffers).
    const poisonPath = join(dataDir, "poison.db");
    rmSync(poisonPath, { force: true });
    writeFileSync(poisonPath, Buffer.from(healthyBytes));
    const poisonDb = new Database(poisonPath);
    poisonDb.prepare("DELETE FROM node WHERE id = ?").run(objectId);
    const poisonBytes = poisonDb.serialize();
    poisonDb.close();

    const relay = new RelayStorage(join(dataDir, "relay2.db"), join(dataDir, "snapshots2"));
    const poisoned = new WorkspaceManager(relay, join(dataDir, "derived2"), 0);
    managers.push(poisoned);
    relay.ingest(seedEnvelopes());
    relay.ingest([envelope]);
    relay.saveSnapshot(TEST_WORKSPACE, "11111111-2222-7333-8444-555555555555", { physical: 1, logical: 0 }, 1, Buffer.from(poisonBytes));

    // Fresh handle on the empty derived dir: restores the poison, tail
    // replays nothing (hasApplied claims coverage), the full-log audit
    // must catch the missing node and rebuild.
    await poisoned.sweepNow(TEST_WORKSPACE);
    expect(poisoned.convergence(TEST_WORKSPACE).diverged).toBe(false);
    expect(nodeExists(poisoned, objectId)).toBe(true);
  });

  it("the boot audit rebuilds around legitimate purges — permanent deletes and trash.empty never flag", async () => {
    freshDir();
    const seed = bootManager();
    await seed.apply(TEST_WORKSPACE, seedEnvelopes());

    const healee = createPage("heal-me");
    const healeeId = (healee.payload as { objectId: string }).objectId;
    const permanent = createPage("permanent-gone");
    const permanentId = (permanent.payload as { objectId: string }).objectId;
    const trashed = createPage("trashed-then-emptied");
    const trashedId = (trashed.payload as { objectId: string }).objectId;
    await seed.apply(TEST_WORKSPACE, [healee, permanent, trashed]);
    await seed.apply(TEST_WORKSPACE, [
      testEnvelope({ opType: "object.delete", payload: { objectId: permanentId, permanent: true } }),
      testEnvelope({ opType: "object.delete", payload: { objectId: trashedId, permanent: false } }),
      testEnvelope({ opType: "trash.empty", payload: {} }),
    ]);

    // Prod poison on the survivor; the purged siblings must not be flagged.
    exciseNodeRow(seed, healeeId);
    await seed.close();

    const rebooted = bootManager();
    await rebooted.sweepNow(TEST_WORKSPACE);
    const convergence = rebooted.convergence(TEST_WORKSPACE);
    expect(convergence.diverged).toBe(false);
    expect(convergence.auditedSeq).toBe(convergence.latestSeq);
    expect(nodeExists(rebooted, healeeId)).toBe(true);
    // The legitimately purged nodes stay gone (rebuilt store, no resurrection).
    expect(nodeExists(rebooted, permanentId)).toBe(false);
    expect(nodeExists(rebooted, trashedId)).toBe(false);
  });
});
