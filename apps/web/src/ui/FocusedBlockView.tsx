/**
 * FocusedBlockView — the focused block view (the bullet-zoom surface):
 * the focused node as the PARENT of a NodeCollection. Each view mode
 * decides the parent display: outline renders it as the root block row
 * with the children nested under it (the zoom grammar — parent row, rail,
 * indented children); prose renders it as an editable top-level header
 * (the title-variant row — title-is-content: the block's own text IS the
 * header), the children flattened below by the prose transform. The
 * Freeform (`whiteboard`) mode renders the spatial canvas of the focused
 * block's children under a title line. Cards and table have no defined
 * parent display yet — the view wears outline for them until the mode decides.
 *
 * A bare call since: the collection's BODY MODE (`rootId`) +
 * the self-hosted bundle carry everything — the outliner context (rooted
 * at the focused block), the edit thread (the overlay walks from the
 * focused block down to the editing child), and the "+ Add block" ghost
 * (riding the parent row's children container — the child indent level,
 * never a sibling of the focused block; prose trails it at the flattened
 * list's end). The view mode rides the same per-node device preference
 * the page view uses (`nodeBlocks.<id>`); the switcher itself stays page
 * chrome — on the main surface the focused view's chrome IS the page
 * view's panelled composition (the shared MainContentFrame + the nodeview
 * top bar + both panel columns, composed by the NodeView shell, see
 * there); the `panelled` prop drops this root's own `.nt-page` cap and
 * padding inside the frame's middle-cell registers.
 *
 * ReferenceSubtree stays for the genuine subtree renders (linked
 * references, the hover-preview trampoline) — the focused view is the
 * only zoom surface.
 */

import type { WorkerClient } from "@/core/worker-client.js";
import type { ClientNode, WorkspaceClient } from "@/core/workspace-client/index.js";

import { NodeCollection } from "../features/collection/NodeCollection.js";
import type { ViewMode } from "../features/collection/types.js";

export function FocusedBlockView({
  client,
  node,
  viewMode,
  readOnly = false,
  /**
   * The panelled main-surface register: the NodeView shell wraps this view
   * in the shared frame's middle cell (.nt-page-content > .nt-nodeview-body
   * own the scroll + the measure), so this root drops the `.nt-page` cap
   * and padding exactly like `.nt-page--panelled`.
   */
  panelled = false,
  /**
   * The panelled composition's properties side panel shows this node's
   * properties: the focused root row's inline "Properties" section hides
   * (the side panel owns them).
   */
  hidePropertySection = false,
  hideClassPills = false,
  onOpenNode,
  onOpenInSidebar,
}: {
  client: WorkspaceClient | WorkerClient;
  /** The focused node — the collection's parent. */
  node: ClientNode;
  /** The per-node child-blocks view preference (the page view's triad). */
  viewMode: ViewMode;
  /** Read-only projection (the hover preview): clicks navigate, never edit. */
  readOnly?: boolean;
  /** Panelled main-surface composition (see above). */
  panelled?: boolean;
  /**
   * The panelled composition's properties side panel is showing THIS node's
   * properties: the focused root row's own inline "Properties" section hides
   * (one surface owns the node's properties — the nested children keep
   * theirs; the panel covers the focused node only).
   */
  hidePropertySection?: boolean;
  /** The panelled NodeTopbar's ClassesRow shows this node's classes: the focused root row's own class column hides (nested rows keep theirs). */
  hideClassPills?: boolean;
  onOpenNode?: ((nodeId: string) => void) | undefined;
  /** The peek gesture (Shift+click a bullet): the collection self-hosts its
   *  outliner, so the peek callback arrives only through this prop. */
  onOpenInSidebar?: ((nodeId: string) => void) | undefined;
}) {
  // Cards/table have no defined parent display yet — the focused view wears
  // outline for them until the mode decides. Freeform (`whiteboard`) has a
  // direct parent display: the spatial canvas of the focused block's cards.
  const effectiveMode: ViewMode =
    viewMode === "prose" || viewMode === "whiteboard" ? viewMode : "outline";
  return (
    <div
      className={
        ["nt-page", "nt-focused-block", panelled ? "nt-focused-block--panelled" : ""]
          .filter(Boolean)
          .join(" ")
      }
    >
      <NodeCollection
        viewMode={effectiveMode}
        client={client}
        rootId={node.id}
        parent={node}
        tree
        editable={!readOnly}
        ghost={!readOnly}
        hideRootPropertySection={hidePropertySection}
        hideRootClassPills={hideClassPills}
        onNodeClick={(id) => onOpenNode?.(id)}
        onNodeShiftClick={(id) => onOpenInSidebar?.(id)}
      />
    </div>
  );
}
