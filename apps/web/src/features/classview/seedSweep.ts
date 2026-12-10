/**
 * The client-side seed sweep (the 2026-12-10 seed-convergence hardening,
 * Pillar 2 — keyed workspaces): after a workspace opens and its initial
 * bootstrap has completed, existence-check every seeded system class and
 * system page against the local projection and deploy the MISSING ones
 * through the normal write path (`deploySystemClass` — ancestors first, the
 * class node at its fixed seed uuid, extends, the property family, the
 * display-template tail; system pages ride `object.create` at their fixed
 * ids). A converged workspace plans nothing and writes nothing (the screen is
 * one `listClasses` read); a workspace whose log lost seed envelopes (the
 * incident: prune below an unchecked watermark, a poisoned restore lineage)
 * heals the LOG for the whole fleet — any single sweeping client converges
 * every projection, forever.
 *
 * Placement: the tail of `openStoreConnection` — both creation paths complete
 * the initial bootstrap (snapshot restore + catch-up) before resolving, so
 * the store is log-complete at that moment; later realtime envelopes only
 * add. Fire-and-forget with a caught error: a sweep failure must never break
 * a connect (the next open retries; the heal is idempotent).
 */

import {
  SEEDED_SYSTEM_CLASSES,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PAGE_UUIDS,
} from "@notees/domain";

import type { WorkspaceClient } from "@/core/workspace-client/index.js";
import type { WorkerClient } from "@/core/worker-client.js";

import { deploySystemClass } from "./systemClassDeploy.js";

type AnyClient = WorkspaceClient | WorkerClient;

/**
 * Deploy every seeded class/page missing from the local projection. Returns
 * the number of classes + pages deployed (0 = converged no-op). Runs
 * sequentially — deploySystemClass recurses ancestors and each step is
 * existence-checked, so partial overlap converges by idempotence.
 */
export async function sweepMissingSystemClasses(client: AnyClient): Promise<number> {
  const present = new Set((await client.listClasses()).map((node) => node.id));
  const missing = SEEDED_SYSTEM_CLASSES.filter((key) => !present.has(SYSTEM_CLASS_UUIDS[key]));
  let deployed = 0;
  for (const key of missing) {
    await deploySystemClass(client, key);
    deployed += 1;
  }
  for (const [title, pageId] of Object.entries(SYSTEM_PAGE_UUIDS)) {
    if (client.getNodeRaw(pageId) !== undefined) continue;
    await client.createObject({ id: pageId, name: title, isEmbedded: false });
    deployed += 1;
  }
  return deployed;
}
