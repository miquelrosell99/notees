/**
 * useFileAttachDrop — the OS-file drag-onto-a-node gesture: dragging files
 * over a surface highlights the resolved drop target (a row via the row
 * attribute, else the container's own node) and dropping attaches the files
 * through the attachFilesToNode pipeline (the seeded `attachments` property
 * is global — every node is eligible). ONE delegated handler per surface:
 * rows need no per-row wiring, the resolver reads the row attribute off the
 * event target (`data-block-id` in the outliner, `data-node-id` in the
 * hub's table).
 *
 * The gesture is the native HTML5 file channel (`dataTransfer.types`
 * carries "Files") — disjoint from the workspace's dnd-kit block drags,
 * which never see these events. The highlight is an imperative class toggle
 * (`nt-filedrop-target`): the resolved row is not React state, so the hook
 * owns the class's whole lifecycle (move, leave, drop, unmount).
 */

import { useEffect, useRef } from "react";
import type { DragEvent } from "react";

import { notificationStore } from "../components/ui/kit/notificationStore.js";
import { attachFilesToNode } from "../features/metadata/attachFiles.js";
import type { AnyClient } from "../features/metadata/shared.js";

const TARGET_CLASS = "nt-filedrop-target";

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

export interface FileAttachDropProps {
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

export function useFileAttachDrop(options: {
  /** Undefined = inert (the URL-less shell hosts render without a client). */
  client: AnyClient | undefined;
  /** The drop target when no row resolves (the page surface's own node);
   *  omitted = only row drops land (the hub table). */
  containerNodeId?: string;
  /** The row attribute carrying the target node id (e.g. "data-block-id"). */
  rowAttribute?: string;
  enabled?: boolean;
}): FileAttachDropProps {
  const { client, containerNodeId, rowAttribute, enabled = true } = options;
  const highlighted = useRef<HTMLElement | null>(null);

  const clearHighlight = (): void => {
    highlighted.current?.classList.remove(TARGET_CLASS);
    highlighted.current = null;
  };

  // Never leave a stale highlight behind (unmount mid-drag).
  useEffect(() => clearHighlight, []);

  const resolveTarget = (
    event: DragEvent,
  ): { nodeId: string; el: HTMLElement } | null => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target !== null && rowAttribute !== undefined) {
      const row = target.closest<HTMLElement>(`[${rowAttribute}]`);
      const rowId = row?.getAttribute(rowAttribute);
      if (row != null && rowId != null && rowId !== "") return { nodeId: rowId, el: row };
    }
    if (containerNodeId !== undefined) {
      return { nodeId: containerNodeId, el: event.currentTarget as HTMLElement };
    }
    return null;
  };

  return {
    onDragOver: (event) => {
      if (!enabled || client === undefined || !carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      const resolved = resolveTarget(event);
      if (resolved === null) {
        clearHighlight();
        return;
      }
      if (highlighted.current !== resolved.el) {
        clearHighlight();
        resolved.el.classList.add(TARGET_CLASS);
        highlighted.current = resolved.el;
      }
    },
    onDragLeave: (event) => {
      if (!enabled) return;
      // Only a leave that exits the surface clears (child-to-child moves
      // re-fire dragover on the new target anyway).
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      clearHighlight();
    },
    onDrop: (event) => {
      if (!enabled || client === undefined || !carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const resolved = resolveTarget(event);
      clearHighlight();
      if (resolved === null) return;
      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;
      void attachFilesToNode(client, resolved.nodeId, files).then((outcome) => {
        if (outcome.attached.length > 0) {
          notificationStore.success(
            outcome.attached.length === 1
              ? "Attached 1 file"
              : `Attached ${outcome.attached.length} files`,
          );
        }
        for (const failure of outcome.failures) {
          notificationStore.error("Couldn't attach file", failure.message);
        }
      });
    },
  };
}
