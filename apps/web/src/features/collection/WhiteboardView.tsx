/**
 * WhiteboardView — the Freeform (`whiteboard`) view mode of a node
 * collection: a spatial canvas of the host node's children. Cards are the
 * host's inline-body child blocks; card positions and shapes/strokes ride
 * the layout token on the host (lazily upserted on the first geometry write,
 * never required to enter the mode). Registered as a secondary-tier switcher
 * mode so ANY node can be viewed spatially; `whiteboard`-classed nodes simply
 * default to it.
 */

import { WhiteboardCanvas } from "../../ui/WhiteboardCanvas.js";
import { titleOf } from "../../ui/dateDisplay.js";
import { registerView } from "./registry.js";
import type { NodeCollectionProps } from "./types.js";

export function WhiteboardView(props: NodeCollectionProps) {
  const hostId = props.parent?.id ?? props.rootId ?? "";
  return (
    <div className="node-collection-whiteboard">
      {props.parent !== undefined && (
        <div className="nt-wb-focused-title">{titleOf(props.client, props.parent.id, { budget: "full" })}</div>
      )}
      <WhiteboardCanvas
        client={props.client}
        hostId={hostId}
        embedded={props.whiteboardEmbedded ?? false}
      />
    </div>
  );
}

registerView({
  id: "whiteboard",
  label: "Freeform",
  icon: "mdi-draw",
  tier: "secondary",
  component: WhiteboardView,
  capabilities: { errorBoundary: true },
});
