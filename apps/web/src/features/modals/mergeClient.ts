/**
 * mergeClient — the merge seams the merge modals ride. Plan-07 retired the
 * server merge route: BOTH modes plan and apply against the local derived
 * store (in-process on the UI thread, worker mode inside the worker via
 * RPC). One leg, zero server reads.
 *
 * The preview carries the plan's FINGERPRINT (`mergePlanFingerprint` — the
 * stale-state contract): the modal displays the summary, and before any op
 * applies it re-previews every pair and compares — a mismatch means the
 * library changed since the preview, and the merge refuses loud instead of
 * applying a different merge than the one approved.
 */

import type { MergePlanSummary } from "@notees/store";

import type { AnyClient } from "../../ui/app/clients.js";

/** The dry-run preview of merging `sourceId` into `targetId`: the counts
 *  plus the stale-state fingerprint. */
export function previewMerge(
  client: AnyClient,
  sourceId: string,
  targetId: string,
): Promise<{ summary: MergePlanSummary; fingerprint: string }> {
  return Promise.resolve(client.planMergePreview(sourceId, targetId));
}

/**
 * The stale-state gate: re-preview every (source, target) pair and compare
 * against the fingerprints the user saw. Any mismatch throws — the caller
 * surfaces the error line and nothing applies.
 */
export async function assertMergePreviewsCurrent(
  client: AnyClient,
  pairs: ReadonlyArray<{ sourceId: string; targetId: string; fingerprint: string }>,
): Promise<void> {
  for (const pair of pairs) {
    const fresh = await previewMerge(client, pair.sourceId, pair.targetId);
    if (fresh.fingerprint !== pair.fingerprint) {
      throw new Error(
        "The library changed since the merge preview — review the merge again before applying.",
      );
    }
  }
}

/** Apply one source → target merge (the caller sequences multi-source). */
export function applyMerge(client: AnyClient, sourceId: string, targetId: string): Promise<void> {
  // One undo-journal batch per source (the planner's contract).
  return client.mergeNodes(sourceId, targetId).then(() => {});
}
