/**
 * BoardView — the kanban board as a first-class registry view mode.
 *
 * The board's rendering lives in CardsBoard (the cards mode's grouped
 * dispatch reuses the same component): one component, two doors. The
 * registry entry exists so a surface can offer the board EXPLICITLY — the
 * switcher names it, the ranking opt-in and the drop write contract ride
 * along — without routing through "cards + a select group-by" (which stays
 * the behavior every existing board host keeps). A board mode whose surface
 * has no usable select group-by renders the board's honest empty state.
 *
 * URL and tab title (law 9): the board is a view MODE, not a route — its
 * host surfaces own both (every board host is a law-9 surface already: the
 * hubs own their paths and titles, class pages own /<uuid>). The mode adds
 * no route of its own, exactly like the pivot/gantt/calendar registry modes.
 */

import { registerView } from "./registry.js";
import { CardsBoard } from "./CardsBoard.js";
import type { NodeCollectionProps } from "./types.js";

export function BoardView(props: NodeCollectionProps) {
  return <CardsBoard props={props} />;
}

registerView({
  id: "board",
  label: "Board",
  icon: "mdi-view-column-outline",
  component: BoardView,
  capabilities: { coverLayout: true, groupBy: true },
});
