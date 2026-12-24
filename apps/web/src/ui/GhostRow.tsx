/**
 * GhostRow — the ghost add row: the page root
 * trails exactly ONE muted "+ Add block" row as the last sibling of the main
 * level; the focused block view trails ONE as the last CHILD of the focused
 * block (the child indent level, via BlockRow's `trailingGhost` slot). The
 * click realizes it into a real empty block after the last child
 * and focuses it. Blocks no longer trail their own ghosts at every depth
 * (one ghost per page, not one per level). The owner
 * ruling stands in spirit: the ghost is the SOLE add affordance and shows
 * even on empty bodies — in outline AND prose mode (prose hides bullets,
 * so the `prose` flag drops this row's gutter to read as plain trailing
 * text). Cards rides the twin GhostCard as the grid's last cell. Read-only
 * projections and embedded renders mount none.
 *
 * The row is display state only — it never enters a SortableContext items
 * array, carries no sortable/drag wiring, and the click is the single write.
 *
 * GhostCard — the cards-mode twin: where the block list
 * wears card mode (the page body), the add affordance is a ghost CARD in
 * the grid's last cell, not a row: the same dashed, muted slot the card
 * grid reads it as, "+ Add card", realizing into a new child block (a new
 * card) after the last one. Since the COLLECTION owns the
 * choice: NodeCollection's `ghost` opt constructs the mode-appropriate
 * affordance (outline/prose trail GhostRow, cards passes GhostCard through
 * the collection's `trailingGhost` slot) and the write (create + caret
 * hand-off through the active outliner session) — hosts name only the
 * parent (`rootId`, or `parent.id` in the focused grammar).
 */

import type { OutlinerContextValue } from "./outliner-context.js";
import type { WorkspaceClient } from "@/core/workspace-client/index.js";

import { MdiIcon as Icon } from '../lib/MdiIcon.js';

import "./GhostRow.css";

/** The ghost identity: `__ghost-<parentId>` (never a real node id). */
export function ghostIdFor(parentId: string): string {
  return `__ghost-${parentId}`;
}

interface GhostRowProps {
  parentId: string;
  onRealize: () => void;
  /**
   * Prose mode (the view transform hides every bullet): drop the gutter so
   * the row reads as plain trailing text, flush with the prose paragraphs.
   */
  prose?: boolean | undefined;
  /**
   * The label stays visible without hover/focus — the page root renders
   * persistent on an EMPTY body: a lone faint bullet is no invitation on a
   * blank page (the reach-for reveal stays the register elsewhere).
   */
  persistent?: boolean | undefined;
  /** Visible action label and its accessible-name override for non-block hosts. */
  label?: string | undefined;
  ariaLabel?: string | undefined;
}

export function GhostRow({ parentId, onRealize, prose = false, persistent = false, label = "+ Add block", ariaLabel = "Add block" }: GhostRowProps) {
  const classes = ["nt-ghost-row"];
  if (prose) classes.push("nt-ghost-row--prose");
  if (persistent) classes.push("nt-ghost-row--persistent");
  return (
    <div
      className={classes.join(" ")}
      data-ghost={ghostIdFor(parentId)}
      data-ghost-parent={parentId}
    >
      {/* The gutter/bullet renders the normal row chrome at this depth (a
          faint dot — never a real bullet's weight; no chevron, no drag, no
          zoom), keeping the affordance aligned with the rows above it. */}
      <span className="nt-ghost-row__gutter" aria-hidden="true">
        <span className="nt-ghost-row__bullet" />
      </span>
      <button
        type="button"
        className="nt-ghost-row__add"
        aria-label={ariaLabel}
        onClick={(event) => {
          event.stopPropagation();
          onRealize();
        }}
      >
        {label}
      </button>
    </div>
  );
}

/**
 * Realize a ghost into a real block: create
 * the empty child of the ghost's parent AFTER its last real child, then hand
 * the caret to the new block. A flush of any pending draft happens through
 * the usual debounced exit — the create is one object.create.
 */
export async function realizeGhost(
  client: Pick<WorkspaceClient, "getChildrenFresh" | "createObject">,
  outliner: Pick<OutlinerContextValue, "requestFocus">,
  parentId: string,
): Promise<void> {
  // FRESH children read (the getChildrenFresh contract): the afterId anchor
  // is a structural write decision — a cold render-cache key answers [] and
  // the new block would lose its end-of-list anchor in the worker client
  // (browser-only; the in-process client's reads are always fresh).
  const children = await client.getChildrenFresh(parentId);
  const last = children[children.length - 1];
  const id = await client.createObject({
    parentId,
    contentAst: [],
    ...(last !== undefined ? { afterId: last.id } : {}),
  });
  outliner.requestFocus(id, "start");
}

/**
 * The cards-mode ghost: the last grid cell in card mode (the page body) —
 * a dashed, muted "+ Add card" slot wearing the card's corner shape, never
 * a real card's content. The click realizes it exactly like the row ghost:
 * a new empty child block (a new card) after the last one. Display state
 * only — no sortable/drag wiring, the click is the single write.
 */
export function GhostCard({ parentId, onRealize }: GhostRowProps) {
  return (
    <button
      type="button"
      className="nt-ghost-card"
      data-ghost={ghostIdFor(parentId)}
      data-ghost-parent={parentId}
      aria-label="Add card"
      onClick={(event) => {
        event.stopPropagation();
        onRealize();
      }}
    >
      <Icon path="mdi-plus" size={0.9} aria-hidden="true" />
      <span className="nt-ghost-card__label">Add card</span>
    </button>
  );
}
