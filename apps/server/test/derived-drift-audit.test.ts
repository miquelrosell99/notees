/**
 * The derived-store drift audit (WorkspaceManager): a creation-typed
 * envelope whose entity is absent from the projection is divergence — the
 * cursor checks (hasApplied / lastSeq vs latestSeq) can all read clean
 * while content rows are missing (a torn file, a surgical delete — the
 * prod incident: the projection answered 150 schemas where the log's
 * replay proves 189). Hydration never restores snapshot bytes (the log is
 * the only rebuild source), so every row in the store is replay output and
 * the audit judges all of it.
 *
 * Pinned here:
 *  - hydrate catches old drift (content row deleted, applied_envelope
 *    intact — the prod signature), rebuilds from the log, and converges;
 *  - the sweep audits the delta, heals a surgically-missing create by
 *    re-applying it, and never flags legitimately purged nodes (permanent
 *    delete, trash + trash.empty) or pending skips;
 *  - convergence() reports auditedSeq/diverged honestly.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
async function exciseNodeRow(manager: WorkspaceManager, objectId: string): Promise<void> {
  const store = await manager.storeFor(TEST_WORKSPACE);
  store.database.prepare("DELETE FROM node WHERE id = ?").run(objectId);
}

async function nodeExists(manager: WorkspaceManager, objectId: string): Promise<boolean> {
  const store = await manager.storeFor(TEST_WORKSPACE);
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
    expect(await nodeExists(seed, objectId)).toBe(true);

    // Simulate the poison: drop the content row, keep applied_envelope.
    await exciseNodeRow(seed, objectId);
    await seed.close();

    // Reboot on the same derived file: replay skips everything by
    // hasApplied, the cursor reads clean — only the content audit catches it.
    const rebooted = bootManager();
    await rebooted.sweepNow(TEST_WORKSPACE);
    const convergence = rebooted.convergence(TEST_WORKSPACE);
    expect(convergence.diverged).toBe(false);
    expect(await nodeExists(rebooted, objectId)).toBe(true);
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
    await exciseNodeRow(seed, healeeId);
    await seed.close();

    const rebooted = bootManager();
    await rebooted.sweepNow(TEST_WORKSPACE);
    const convergence = rebooted.convergence(TEST_WORKSPACE);
    expect(convergence.diverged).toBe(false);
    expect(convergence.auditedSeq).toBe(convergence.latestSeq);
    expect(await nodeExists(rebooted, healeeId)).toBe(true);
    // The legitimately purged nodes stay gone (rebuilt store, no resurrection).
    expect(await nodeExists(rebooted, permanentId)).toBe(false);
    expect(await nodeExists(rebooted, trashedId)).toBe(false);
  });
});
