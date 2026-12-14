/**
 * palette-batch — the model behind the command palette's batch verbs.
 *
 * The palette's filtered result set (Pages / Content / Date Pages under the
 * active query and chips) doubles as the candidate set for bulk writes —
 * the in-app equivalent of the CLI's structural verbs (`class assign`,
 * `tag assign`, `object move`). The model is pure: candidate derivation
 * reads the client, op building returns ClientWriteOp arrays the host
 * executes through the client's batch primitive (ONE undo-journal entry
 * per gesture), and the modal owns the argument pick + review chrome.
 *
 * Scope guards: deterministic date-chain nodes (year/month/day — the
 * parent-locked, class-locked platform structure) never enter a batch
 * set; class rows and command rows are not node results and never enter
 * either. An empty set renders no verb rows at all.
 */

import { isDatePageNode } from "../../ui/dateDisplay.js";
import type { AnyClient } from "../../ui/app/clients.js";
import type { ClientWriteOp } from "../../core/workspace-client/types.js";

/** The four structural batch verbs (the palette's bulk-write surface). */
export type BatchVerb = "assign-class" | "unassign-class" | "add-tag" | "move-to";

/**
 * The verb table: palette-row presentation plus what the argument step
 * collects. `class` arguments render the workspace class list (FilterMenu);
 * `node` arguments render the node picker (tag = any page, move = the
 * destination parent).
 */
export const BATCH_VERBS: ReadonlyArray<{
  verb: BatchVerb;
  /** The palette row label; `{n}` is the candidate count. */
  label: string;
  icon: string;
  keywords: string;
  argument: "class" | "node";
  /** The undo-journal verb the applied batch is labeled with. */
  batchVerb: string;
}> = [
  {
    verb: "assign-class",
    label: "Assign class… to {n} results",
    icon: "mdiShapePlus",
    keywords: "batch assign class add bulk results",
    argument: "class",
    batchVerb: "assign class",
  },
  {
    verb: "unassign-class",
    label: "Remove class… from {n} results",
    icon: "mdi-minus-circle-outline",
    keywords: "batch remove class unassign bulk results",
    argument: "class",
    batchVerb: "remove class",
  },
  {
    verb: "add-tag",
    label: "Add tag… to {n} results",
    icon: "mdi-tag-plus-outline",
    keywords: "batch add tag bulk results",
    argument: "node",
    batchVerb: "add tag",
  },
  {
    verb: "move-to",
    label: "Move {n} results to…",
    icon: "mdi-folder-move-outline",
    keywords: "batch move relocate bulk results parent",
    argument: "node",
    batchVerb: "move pages",
  },
];

export function batchVerbMeta(verb: BatchVerb) {
  return BATCH_VERBS.find((entry) => entry.verb === verb)!;
}

/**
 * The groups whose rows name node results — the only rows eligible for a
 * batch set. Class rows name classes (assignment targets, never subjects),
 * Commands rows name actions, and the home sections never coexist with an
 * active query.
 */
const BATCHABLE_GROUPS = new Set(["Pages", "Content", "Date Pages", "Query"]);

/** The minimal palette-item shape candidate derivation reads. */
export interface BatchCandidateItem {
  key: string;
  group: string;
}

/**
 * Derive the batch candidate set from the palette's flattened results:
 * node-group rows only, node-id dedupe (the flatten step already dedupes
 * across groups — the guard stays cheap), live node resolution (a stale
 * row drops out), and the date-chain exclusion (platform structure is
 * never a bulk-write subject).
 */
export function batchCandidateIds(
  client: AnyClient,
  items: ReadonlyArray<BatchCandidateItem>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!BATCHABLE_GROUPS.has(item.group)) continue;
    const id = item.key.slice(item.key.indexOf(":") + 1);
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const node = client.getNode(id);
    if (node === undefined) continue;
    if (isDatePageNode(node)) continue;
    ids.push(id);
  }
  return ids;
}

/**
 * Build the write ops for one confirmed batch gesture: one op per subject
 * node, ONE undo entry via the caller's applyOps. The individual write
 * methods no-op on already-assigned membership, so a partially-overlapping
 * set converges instead of erroring; structural guards (the move guard's
 * placement checks) stay fail-loud at the store and surface in the modal.
 */
export function buildBatchOps(
  verb: BatchVerb,
  nodeIds: readonly string[],
  argumentId: string,
): ClientWriteOp[] {
  switch (verb) {
    case "assign-class":
      return nodeIds.map((id) => ({ kind: "assignClass", id, classId: argumentId }));
    case "unassign-class":
      return nodeIds.map((id) => ({ kind: "unassignClass", id, classId: argumentId }));
    case "add-tag":
      return nodeIds.map((id) => ({ kind: "assignTag", id, tagId: argumentId }));
    case "move-to":
      return nodeIds.map((id) => ({ kind: "move", id, parentId: argumentId }));
  }
}

/** The review list renders this many titles before collapsing to a count. */
export const BATCH_REVIEW_LIMIT = 10;
