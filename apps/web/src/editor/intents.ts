/**
 * intents.ts — the editor's pure intent engine (slice 1 of the editor
 * kernel extraction).
 *
 * Every STRUCTURAL keyboard gesture the block editor executes (Enter split,
 * Backspace merge/delete, Delete merge, Tab/Shift+Tab reparent, sibling
 * reorder) plans here as a pure function:
 *
 *   (tree snapshot, caret, gesture) → { ops, inverseOps, caret } | Noop(reason)
 *
 * The React shell (BlockTextEditor) gathers the snapshot — fresh reads, the
 * unflushed draft already applied to `base` — allocates every id the plan
 * needs BEFORE the call, and executes the returned ops through the ordinary
 * client write path IN ORDER. The engine never touches the client, the DOM,
 * or the clock, so the full gesture contract is unit-testable and the golden
 * op batches replay through the real appliers.
 *
 * Inverse ops are computed from the SAME before-state snapshot (prior
 * content, parents, anchors), honoring the undo contract: undo submits
 * inverses as NEW local ops, never DOM snapshots, never history rewrites.
 * Production undo stays on the session undo journal (which captures the same
 * inverses at apply time — core/undo-journal.ts); the engine's inverseOps
 * exist so tests can prove the plan round-trips to the before-state.
 *
 * Guards reuse the domain predicates (parseDateNodeId — the date-chain
 * parent/class/embedding lock, SCHEMA.md "Datetime") rather than copied UI
 * rules; a gesture the platform makes illegal is a typed Noop here, and the
 * store's MoveGuardError remains the fail-loud backstop for anything the
 * snapshot could not see.
 */

import type { ContentAst } from "@notees/protocol";
import { parseDateNodeId } from "@notees/domain";

import { spliceTokens } from "@/editor/edit-apply.js";
import { proseFromAst, type ClassNameResolver, type MentionNameResolver } from "@/editor/prose.js";
import { withCandidateSpans } from "@/editor/capture.js";
import type { ClientWriteOp } from "@/core/workspace-client/index.js";

/** Prose resolvers — the same pair the editor threads through every kernel call. */
export interface IntentResolvers {
  resolveClassName?: ClassNameResolver;
  resolveMentionName?: MentionNameResolver;
}

/** Why a gesture produced no ops (the typed Noop contract). */
export type NoopReason =
  /** The gesture would create/move/delete at the workspace root or damage the page itself. */
  | "page-level-edge"
  /** Date-chain nodes are parent/class/embedding-locked (SCHEMA.md "Datetime"). */
  | "date-chain-locked"
  /** Backspace-merge guard: the merge target is neither a same-parent childless pair nor the only-child-into-parent case. */
  | "merge-guard"
  /** Indent/reorder up: no previous sibling exists. */
  | "no-previous-sibling"
  /** Delete-at-end/reorder down: no next sibling exists. */
  | "no-next-sibling"
  /** Delete-at-end merge guard: the next sibling carries children. */
  | "next-sibling-has-children"
  /** The gesture was issued against a block the snapshot does not know. */
  | "unknown-block";

export interface IntentCaret {
  blockId: string;
  at: "start" | "end" | number;
}

export type IntentPlan =
  | {
      kind: "ops";
      ops: ClientWriteOp[];
      /** New-op inverses computed from the same before-state (see the module doc). */
      inverseOps: ClientWriteOp[];
      caret: IntentCaret | null;
    }
  | { kind: "noop"; reason: NoopReason };

const noop = (reason: NoopReason): IntentPlan => ({ kind: "noop", reason });

// --- snapshot fragments ---------------------------------------------------------

/** Sibling anchors of a block under its CURRENT parent (move-inverse facts). */
export interface PlacementFacts {
  parentId: string | null;
  previousSiblingId: string | null;
  nextSiblingId: string | null;
}

/** The move inverse: back to the prior parent, anchored where the block stood. */
function moveInverse(id: string, prior: PlacementFacts): ClientWriteOp {
  return {
    kind: "move",
    id,
    parentId: prior.parentId,
    ...(prior.previousSiblingId !== null
      ? { afterId: prior.previousSiblingId }
      : prior.nextSiblingId !== null
        ? { beforeId: prior.nextSiblingId }
        : {}),
  };
}

/** The delete inverse: soft-deletes restore (content and subtree ride the tombstone). */
function deleteInverse(id: string): ClientWriteOp {
  return { kind: "restore", id };
}

/** The create inverse: trash the freshly created node (soft — restorable). */
function createInverse(id: string): ClientWriteOp {
  return { kind: "delete", id };
}

function updateInverse(id: string, priorAst: ContentAst): ClientWriteOp {
  return { kind: "update", id, fields: { contentAst: priorAst } };
}

// --- Enter -----------------------------------------------------------------------

export interface EnterSnapshot {
  blockId: string;
  parentId: string | null;
  /** Draft-applied, selection-cut content — the gesture base. */
  cut: ContentAst;
  /** Caret offset into the cut prose (null = unknown, treated as end). */
  caret: number | null;
  /** Ordered child ids (FRESH read — the first-child branch decides on it). */
  childIds: string[];
  /** Text-property carrier semantics (single-value carriers nest Enter). */
  carrier: { multi: boolean } | null;
  /** The focused block view's root row: Enter NEVER sibling-splits. */
  rootEnterNests: boolean;
  /** Pre-allocated id for the created block (allocated BEFORE the call). */
  newId: string;
}

/**
 * Enter: split at the caret / insert before / insert after. Mirrors the
 * outliner contract: mid-text the tail moves right after (sibling, first
 * child when children exist, always-child for the focused root row and
 * single-value carriers); at the start a new empty block lands BEFORE; at
 * the end/empty a sibling after — or the first child when children exist.
 */
export function planEnter(snapshot: EnterSnapshot, resolvers: IntentResolvers = {}): IntentPlan {
  const { blockId, parentId, cut, caret, childIds, carrier, rootEnterNests, newId } = snapshot;
  const singleCarrier = carrier !== null && !carrier.multi;
  const cutLen = proseFromAst(cut, resolvers.resolveClassName, resolvers.resolveMentionName).length;
  const firstChildId = childIds[0];

  if (caret !== null && caret < cutLen && (caret > 0 || rootEnterNests)) {
    // MID-TEXT: the head stays, the tail moves right after.
    const head = spliceTokens(cut, caret, cutLen, [], resolvers.resolveClassName, resolvers.resolveMentionName);
    const tail = spliceTokens(cut, 0, caret, [], resolvers.resolveClassName, resolvers.resolveMentionName);
    const nest = !singleCarrier && (firstChildId !== undefined || rootEnterNests);
    const headCommitted = withCandidateSpans(head);
    const create: ClientWriteOp = {
      kind: "create",
      input: {
        id: newId,
        parentId: singleCarrier || nest ? blockId : parentId,
        contentAst: withCandidateSpans(tail),
        ...(singleCarrier
          ? firstChildId !== undefined
            ? { beforeId: firstChildId }
            : {}
          : nest
            ? firstChildId !== undefined
              ? { beforeId: firstChildId }
              : {}
            : parentId !== null
              ? { afterId: blockId }
              : {}),
      },
    };
    return {
      kind: "ops",
      ops: [{ kind: "update", id: blockId, fields: { contentAst: headCommitted } }, create],
      inverseOps: [createInverse(newId), updateInverse(blockId, cut)],
      caret: { blockId: newId, at: "start" },
    };
  }

  if (caret === 0 && cutLen > 0 && !rootEnterNests) {
    // START: a new empty block BEFORE this one — or a first CHILD for a
    // single-value carrier.
    const create: ClientWriteOp = {
      kind: "create",
      input: {
        id: newId,
        parentId: singleCarrier ? blockId : parentId,
        contentAst: [],
        ...(singleCarrier
          ? firstChildId !== undefined
            ? { beforeId: firstChildId }
            : {}
          : parentId !== null
            ? { beforeId: blockId }
            : {}),
      },
    };
    return {
      kind: "ops",
      ops: [create],
      inverseOps: [createInverse(newId)],
      caret: { blockId: newId, at: "start" },
    };
  }

  // END / EMPTY: a sibling after — but a block WITH CHILDREN takes the new
  // block as its FIRST child (the Roam rule); the focused root row and the
  // single-value carrier ALWAYS take the child branch.
  if (singleCarrier || rootEnterNests || childIds.length > 0) {
    const create: ClientWriteOp = {
      kind: "create",
      input: {
        id: newId,
        parentId: blockId,
        contentAst: [],
        ...(firstChildId !== undefined ? { beforeId: firstChildId } : {}),
      },
    };
    return {
      kind: "ops",
      ops: [create],
      inverseOps: [createInverse(newId)],
      caret: { blockId: newId, at: "start" },
    };
  }
  const create: ClientWriteOp = {
    kind: "create",
    input: {
      id: newId,
      parentId,
      contentAst: [],
      ...(parentId !== null ? { afterId: blockId } : {}),
    },
  };
  return {
    kind: "ops",
    ops: [create],
    inverseOps: [createInverse(newId)],
    caret: { blockId: newId, at: "start" },
  };
}

// --- Backspace at the start of text (merge into previous) -------------------------

export interface MergeIntoPreviousSnapshot {
  blockId: string;
  parentId: string | null;
  /** Draft-applied source content. */
  base: ContentAst;
  /** The resolved merge target: previous sibling, else the parent when this
   *  block is an only child and the parent renders as an inline block. Null
   *  when neither exists (the key is a no-op). */
  target: { id: string; parentId: string | null; base: ContentAst; childIds: string[] } | null;
  /** Fresh child ids of the source block. */
  sourceChildIds: string[];
}

/**
 * Backspace at the start: merge this block's content into the previous
 * block — the previous SIBLING, or the parent when this block is an only
 * child — past the guard (same-parent childless, or an only-child into its
 * parent). The source's children follow it under the merge target.
 */
export function planMergeIntoPrevious(
  snapshot: MergeIntoPreviousSnapshot,
  resolvers: IntentResolvers = {},
): IntentPlan {
  const { blockId, parentId, base, target, sourceChildIds } = snapshot;
  if (target === null) return noop("no-previous-sibling");
  const sameParentChildless = parentId === target.parentId && sourceChildIds.length === 0;
  const onlyChildIntoParent = parentId === target.id && target.childIds.length === 1;
  if (!sameParentChildless && !onlyChildIntoParent) return noop("merge-guard");
  const caretAt = proseFromAst(target.base, resolvers.resolveClassName, resolvers.resolveMentionName).length;
  // Splice at the target's end so adjacent text runs coalesce.
  const merged = withCandidateSpans(
    spliceTokens(target.base, caretAt, caretAt, base, resolvers.resolveClassName, resolvers.resolveMentionName),
  );
  const ops: ClientWriteOp[] = [{ kind: "update", id: target.id, fields: { contentAst: merged } }];
  const inverseOps: ClientWriteOp[] = [updateInverse(target.id, target.base), updateInverse(blockId, base)];
  // The only-child case can still leave children on the source — they follow
  // it under the merge target (anchored in order).
  let after: string | undefined;
  for (const orphan of sourceChildIds) {
    ops.push({ kind: "move", id: orphan, parentId: target.id, ...(after !== undefined ? { afterId: after } : {}) });
    inverseOps.push({ kind: "move", id: orphan, parentId: blockId });
    after = orphan;
  }
  ops.push({ kind: "delete", id: blockId });
  inverseOps.push(deleteInverse(blockId));
  return { kind: "ops", ops, inverseOps, caret: { blockId: target.id, at: caretAt } };
}

// --- Backspace on an empty block ----------------------------------------------------

export interface BackspaceOnEmptySnapshot {
  blockId: string;
  parentId: string | null;
  /** Ordered child ids. */
  childIds: string[];
  previousSiblingId: string | null;
}

/**
 * Backspace on an EMPTY block: with children, promote them into the block's
 * place and delete it; without, delete it and hand the caret to the previous
 * sibling (or the parent).
 */
export function planBackspaceOnEmpty(snapshot: BackspaceOnEmptySnapshot): IntentPlan {
  const { blockId, parentId, childIds, previousSiblingId } = snapshot;
  if (childIds.length > 0) {
    if (parentId === null) return noop("page-level-edge");
    const ops: ClientWriteOp[] = [];
    const inverseOps: ClientWriteOp[] = [];
    childIds.forEach((childId, index) => {
      // Promoted into the block's place: the first child anchors after the
      // block itself (the delete then compacts), each next after its
      // predecessor.
      ops.push({
        kind: "move",
        id: childId,
        parentId,
        afterId: index === 0 ? blockId : childIds[index - 1]!,
      });
      inverseOps.push({ kind: "move", id: childId, parentId: blockId });
    });
    ops.push({ kind: "delete", id: blockId });
    inverseOps.push(deleteInverse(blockId));
    return {
      kind: "ops",
      ops,
      inverseOps,
      caret: { blockId: previousSiblingId ?? parentId, at: "end" },
    };
  }
  return {
    kind: "ops",
    ops: [{ kind: "delete", id: blockId }],
    inverseOps: [deleteInverse(blockId)],
    caret:
      previousSiblingId !== null
        ? { blockId: previousSiblingId, at: "end" }
        : parentId !== null
          ? { blockId: parentId, at: "end" }
          : null,
  };
}

// --- Delete at the end of text -------------------------------------------------------

export interface DeleteAtEndSnapshot {
  blockId: string;
  parentId: string | null;
  /** Draft-applied content of this block. */
  base: ContentAst;
  /** The next sibling, when one exists. */
  nextSibling: { id: string; base: ContentAst; childIds: string[] } | null;
  /** Ordered child ids of THIS block (the only-child merge-up reads them). */
  childIds: string[];
  /** The single child's content (read when childIds.length === 1). */
  onlyChild: { id: string; base: ContentAst; childIds: string[] } | null;
}

/**
 * Delete at the end: merge a childless next sibling into this block; with NO
 * next sibling, an ONLY CHILD merges into this block (its children move up
 * into its place). The caret stays at the merge point.
 */
export function planDeleteAtEnd(snapshot: DeleteAtEndSnapshot, resolvers: IntentResolvers = {}): IntentPlan {
  const { blockId, base, nextSibling, childIds, onlyChild } = snapshot;
  const caretAt = proseFromAst(base, resolvers.resolveClassName, resolvers.resolveMentionName).length;
  if (nextSibling === null) {
    if (childIds.length !== 1 || onlyChild === null) return noop("no-next-sibling");
    // Only-child merge-up: the child's content splices at the end, its
    // children move up into its place, and it is deleted.
    const merged = withCandidateSpans(
      spliceTokens(base, caretAt, caretAt, onlyChild.base, resolvers.resolveClassName, resolvers.resolveMentionName),
    );
    const ops: ClientWriteOp[] = [{ kind: "update", id: blockId, fields: { contentAst: merged } }];
    const inverseOps: ClientWriteOp[] = [updateInverse(blockId, base), updateInverse(onlyChild.id, onlyChild.base)];
    let after: string | undefined;
    for (const grandChildId of onlyChild.childIds) {
      ops.push({ kind: "move", id: grandChildId, parentId: blockId, ...(after !== undefined ? { afterId: after } : {}) });
      inverseOps.push({ kind: "move", id: grandChildId, parentId: onlyChild.id });
      after = grandChildId;
    }
    ops.push({ kind: "delete", id: onlyChild.id });
    inverseOps.push(deleteInverse(onlyChild.id));
    return { kind: "ops", ops, inverseOps, caret: { blockId, at: caretAt } };
  }
  if (nextSibling.childIds.length > 0) return noop("next-sibling-has-children");
  const merged = withCandidateSpans(
    spliceTokens(base, caretAt, caretAt, nextSibling.base, resolvers.resolveClassName, resolvers.resolveMentionName),
  );
  return {
    kind: "ops",
    ops: [
      { kind: "update", id: blockId, fields: { contentAst: merged } },
      { kind: "delete", id: nextSibling.id },
    ],
    inverseOps: [updateInverse(blockId, base), updateInverse(nextSibling.id, nextSibling.base), deleteInverse(nextSibling.id)],
    caret: { blockId, at: caretAt },
  };
}

// --- Tab / Shift+Tab -----------------------------------------------------------------

export interface IndentSnapshot {
  blockId: string;
  /** Current placement (the move inverse). */
  placement: PlacementFacts;
  previousSiblingId: string | null;
}

/** Tab: indent under the previous sibling (appended as its last child). */
export function planIndent(snapshot: IndentSnapshot): IntentPlan {
  const { blockId, placement, previousSiblingId } = snapshot;
  if (parseDateNodeId(blockId) !== null) return noop("date-chain-locked");
  if (previousSiblingId === null) return noop("no-previous-sibling");
  return {
    kind: "ops",
    ops: [{ kind: "move", id: blockId, parentId: previousSiblingId }],
    inverseOps: [moveInverse(blockId, placement)],
    caret: { blockId, at: "end" },
  };
}

export interface OutdentSnapshot {
  blockId: string;
  placement: PlacementFacts;
  grandParentId: string | null;
  /** The block's subsequent siblings (logical mode drags them under it). */
  followerIds: string[];
  /** The treeEditMode device setting: "logical" (default) groups followers. */
  mode: "direct" | "logical";
}

/** Shift+Tab: outdent to the grandparent, placed right after the current parent. */
export function planOutdent(snapshot: OutdentSnapshot): IntentPlan {
  const { blockId, placement, grandParentId, followerIds, mode } = snapshot;
  if (parseDateNodeId(blockId) !== null) return noop("date-chain-locked");
  const parentId = placement.parentId;
  if (parentId === null || grandParentId === null) return noop("page-level-edge");
  const ops: ClientWriteOp[] = [{ kind: "move", id: blockId, parentId: grandParentId, afterId: parentId }];
  const inverseOps: ClientWriteOp[] = [moveInverse(blockId, placement)];
  if (mode === "logical") {
    let after: string | undefined;
    for (const followerId of followerIds) {
      ops.push({ kind: "move", id: followerId, parentId: blockId, ...(after !== undefined ? { afterId: after } : {}) });
      inverseOps.push({ kind: "move", id: followerId, parentId });
      after = followerId;
    }
  }
  return { kind: "ops", ops, inverseOps, caret: { blockId, at: "end" } };
}

// --- Sibling reorder (Alt+Shift+↑/↓ — the no-drag move) ------------------------------

export interface ReorderSnapshot {
  blockId: string;
  placement: PlacementFacts;
  direction: "up" | "down";
}

/**
 * Reorder among siblings without dragging: up anchors beforeId on the
 * previous sibling, down afterId on the next. The caret stays in the editor.
 */
export function planReorder(snapshot: ReorderSnapshot): IntentPlan {
  const { blockId, placement, direction } = snapshot;
  if (parseDateNodeId(blockId) !== null) return noop("date-chain-locked");
  if (direction === "up") {
    if (placement.previousSiblingId === null) return noop("no-previous-sibling");
    return {
      kind: "ops",
      ops: [{ kind: "move", id: blockId, parentId: placement.parentId, beforeId: placement.previousSiblingId }],
      inverseOps: [moveInverse(blockId, placement)],
      caret: null,
    };
  }
  if (placement.nextSiblingId === null) return noop("no-next-sibling");
  return {
    kind: "ops",
    ops: [{ kind: "move", id: blockId, parentId: placement.parentId, afterId: placement.nextSiblingId }],
    inverseOps: [moveInverse(blockId, placement)],
    caret: null,
  };
}
