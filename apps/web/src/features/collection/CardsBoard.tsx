/**
 * CardsBoard — the cards view's grouped rendering (property-dimension
 * groupBy): cards mode dispatches here when the container passes a usable
 * `groupByProperty` (a select property schema — single or multi). Columns
 * are seeded from the schema's options plus a trailing "None" column for
 * items with no (or no valid) value; multi-select schemas make the board
 * multi-membership (a card rides every column whose option it carries).
 *
 * Card order: when the surface carries a rank binding (the device-local
 * `board.order.<boardKey>` preference naming an ordinary finite-number
 * property schema — `useBoardOrderPreference`), within-column order is the
 * persisted (rank ASC, nodeId ASC) sort with missing ranks trailing by
 * (createdAt, nodeId) — the boardRank engine. A drag then writes through
 * `client.moveBoardCard`: the column value and the rank land as ONE
 * undo-journal batch (exactly one undo entry); a same-column drag writes
 * only the rank; a drop on "None" clears column AND rank. Without a binding
 * the board keeps the stable fallback order (the container's input order):
 * cross-column drops still write the column value, and a same-column drag
 * is an honest no-op with an explanation — per-device order is never
 * presented as synchronized order.
 *
 * Columns collapse via their header chevron (session state); cards reuse
 * the flat NodeCard, cover layouts included. Each column windows its card
 * list independently (the shared useWindowed + ShowMoreButton convention) —
 * the column count badge and the drop logic read the FULL bucket; only the
 * rendering is windowed, and the "Show more" affordance names the hidden
 * count at the column's end.
 */

import { useContext, useState } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

import { EmptyState, Badge } from "../../components/ui/kit/index.js";
import { SelectionButton } from "../../components/ui/kit/SelectionButton.js";
import { Icon } from "../../ui/Icon.js";
import { titleOfNode } from "../../ui/dateDisplay.js";
import { OutlinerContext, useOutlinerValue } from "../../ui/outliner-context.js";
import { useBoardOrderPreference, useCoverLayoutPreference } from "../../ui/viewPrefs.js";
import { NodeCard, CoverLayoutToggle } from "./CardsView.js";
import { useViewSelection, SelectionExportControls } from "./selectionExport.js";
import { useWindowed } from "./useWindowed.js";
import { ShowMoreButton } from "./ShowMoreButton.js";
import { useViewChromeTarget } from "./viewChrome.js";
import { groupsForSpec } from "./grouping.js";
import { compareBoardCards, finiteRankOf, type BoardCardSortKey } from "./boardRank.js";
import type { AnyClient, CoverLayout, NodeCollectionItem, NodeCollectionProps } from "./types.js";
import type { ViewSelection } from "./selectionExport.js";
import "./CardsBoard.css";

/** The bucket for items with no (or an unknown) option value. */
const NONE_COLUMN_ID = "__none__";

/** The card's current option values for the board property ([] when unset). */
function currentValues(
  props: NodeCollectionProps,
  schemaId: string,
  nodeId: string,
): { values: string[]; idx: number | undefined } {
  const prop = props.propertiesOf?.(nodeId)?.find((p) => p.propertySchemaId === schemaId);
  const raw = prop?.value;
  const values = Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === "string")
    : typeof raw === "string"
      ? [raw]
      : [];
  return { values, idx: prop?.idx };
}

/**
 * The unranked drop write (a board with no order binding): land a card on a
 * column — single-select sets the option (null = the None column clears),
 * multi-select merges. Extracted for direct testing.
 */
export async function applyCardGroupDrop(
  client: AnyClient,
  nodeId: string,
  propertySchemaId: string,
  targetOptionId: string | null,
  idx: number | undefined,
  multi = false,
): Promise<void> {
  if (targetOptionId === null) {
    if (idx !== undefined) await client.unsetProperty(nodeId, propertySchemaId, idx);
    return;
  }
  if (multi) {
    const { values } = currentValuesOf(client, nodeId, propertySchemaId);
    if (values.includes(targetOptionId)) return;
    await client.setProperty(nodeId, propertySchemaId, [...values, targetOptionId], idx ?? 0);
    return;
  }
  await client.setProperty(nodeId, propertySchemaId, targetOptionId, idx ?? 0);
}

/** Read-side helper for the multi merge (tests stub the client surface). */
function currentValuesOf(client: AnyClient, nodeId: string, schemaId: string): { values: string[] } {
  const prop = client.getEffectiveProperties(nodeId).find((p) => p.propertySchemaId === schemaId);
  const raw = prop?.value;
  return {
    values: Array.isArray(raw)
      ? raw.filter((entry): entry is string => typeof entry === "string")
      : typeof raw === "string"
        ? [raw]
        : [],
  };
}

function DraggableCard({
  item,
  props,
  coverLayout,
  selection,
}: {
  item: NodeCollectionItem;
  props: NodeCollectionProps;
  coverLayout: CoverLayout;
  selection?: { checked: boolean; onToggle: () => void } | undefined;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({
    id: item.node.id,
  });
  return (
    <div
      ref={setNodeRef}
      className={`board-card${isDragging ? " board-card--dragging" : ""}`}
      style={{ transform: CSS.Transform.toString(transform) }}
      {...attributes}
      {...listeners}
    >
      <NodeCard item={item} props={props} coverLayout={coverLayout} selection={selection} />
    </div>
  );
}

function BoardColumn({
  columnId,
  label,
  count,
  items,
  props,
  collapsed,
  onToggleCollapse,
  coverLayout,
  selectable,
  selection,
}: {
  columnId: string;
  label: string;
  count: number;
  items: NodeCollectionItem[];
  props: NodeCollectionProps;
  collapsed: boolean;
  onToggleCollapse: () => void;
  coverLayout: CoverLayout;
  /** Selection export: card checkboxes + the column's checked set. */
  selectable: boolean;
  selection: ViewSelection;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: columnId });
  // The column's cards are the windowed collection — the header
  // count above still names the FULL bucket, and drags resolve positions
  // against it (ordered() at the board level), so the window is display-only.
  const { visible, remaining, showMore } = useWindowed(items, {
    enabled: props.windowed ?? true,
  });
  return (
    <section className={`board-column${isOver ? " board-column--over" : ""}`} data-column-id={columnId}>
      <header className="board-column__header">
        <button
          type="button"
          className="board-column__toggle"
          aria-label={`${collapsed ? "Expand" : "Collapse"} column ${label}`}
          aria-expanded={!collapsed}
          onClick={onToggleCollapse}
        >
          <Icon
            path={collapsed ? "mdi-chevron-right" : "mdi-chevron-down"}
            size={0.8}
            className="board-column__chevron"
          />
        </button>
        <span className="board-column__title">{label}</span>
        <Badge className="board-column__count" size="xs">{count}</Badge>
      </header>
      {!collapsed && (
        <div className="board-column__body" ref={setNodeRef}>
          <SortableContext items={visible.map((item) => item.node.id)} strategy={verticalListSortingStrategy}>
            {visible.map((item) => (
              <DraggableCard
                key={item.node.id}
                item={item}
                props={props}
                coverLayout={coverLayout}
                selection={
                  selectable
                    ? {
                        checked: selection.isSelected(item.node.id),
                        onToggle: () => selection.toggle(item.node.id),
                      }
                    : undefined
                }
              />
            ))}
          </SortableContext>
          {items.length === 0 && <div className="board-column__empty" aria-hidden="true" />}
          <ShowMoreButton remaining={remaining} onShowMore={showMore} />
        </div>
      )}
    </section>
  );
}

export function CardsBoard({ props }: { props: NodeCollectionProps }) {
  const { client, items = [], groupByProperty } = props;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [dragging, setDragging] = useState<NodeCollectionItem | null>(null);
  const [collapsedColumns, setCollapsedColumns] = useState<ReadonlySet<string>>(new Set());
  /** The polite announcer: honest no-ops and failed writes name themselves. */
  const [announcement, setAnnouncement] = useState<string | null>(null);
  /** The cover layout persists device-locally — never an op. The board
   *  rides no card-flow preference: its columns are the property groupBy,
   *  not a visual layout. */
  const [coverLayout, setCoverLayout] = useCoverLayoutPreference("no-cover");
  /** The rank binding persists device-locally per surface (`board.order.*`)
   *  — a stored id that no longer names a number property reads as unbound. */
  const [orderSchemaId, setOrderSchemaId] = useBoardOrderPreference(props.boardKey, (schemaId) =>
    client
      .listPropertySchemas()
      .some((schema) => schema.id === schemaId && (schema.type === "number" || schema.type === "integer")),
  );
  /** The opt-in schema creation in flight (the toggle disables meanwhile). */
  const [rankBusy, setRankBusy] = useState(false);
  /** Selection export — the same affordance the table toolbar has. */
  const selection = useViewSelection();
  // Hosted collections: the toolbar portals into the tab bar's right-hand
  // cluster; un-hosted it rides the body top.
  const chromeTarget = useViewChromeTarget();
  const selectable = props.selectable ?? true;
  /**
   * The board's cards carry the v1 node-card body (child-block rows), which
   * consume the OutlinerContext — the board hosts its own (the FlatRows
   * precedent) with the container's handlers wired in. Hooks above the
   * early returns (the empty states) — hook order stays unconditional.
   */
  const outer = useContext(OutlinerContext);
  const outliner = useOutlinerValue(client, items[0]?.node.id ?? "", {
    openNode: (id) => (props.onNodeClick ?? outer?.openNode ?? (() => {}))(id),
    openInSidebar: (id) => (props.onNodeShiftClick ?? outer?.openInSidebar ?? (() => {}))(id),
  });

  const spec =
    props.groupBy ??
    (groupByProperty !== undefined ? { kind: "property" as const, schemaId: groupByProperty } : undefined);
  const schema =
    spec !== undefined && spec.kind === "property"
      ? client.listPropertySchemas().find((s) => s.id === spec.schemaId)
      : undefined;

  if (items.length === 0) return null;

  if (schema === undefined || schema.options === null || schema.options.length === 0) {
    return (
      <EmptyState
        title="The board needs a select property"
        description="Add a select property with options to group the board by."
      />
    );
  }
  const multi = schema.multi === true;
  const validOptionIds = new Set(schema.options.map((option) => option.id));

  /**
   * The bucketing rides the shared group-by engine (option order, empty
   * options included, multi-membership for multi schemas) — the no-value
   * group is the board's "None" column, ALWAYS present here (empty included):
   * it is the clear-drop target.
   */
  const groupPrefix = `prop:${schema.id}:`;
  const groups = groupsForSpec(client, items, { kind: "property", schemaId: schema.id }, { noneLabel: "None", keepEmpty: true });
  const buckets = new Map<string, NodeCollectionItem[]>();
  const bucketOf = new Map<string, string>();
  for (const group of groups) {
    const columnId = group.id.slice(groupPrefix.length);
    buckets.set(columnId, group.items);
    for (const item of group.items) bucketOf.set(item.node.id, columnId);
  }
  if (!buckets.has(NONE_COLUMN_ID)) buckets.set(NONE_COLUMN_ID, []);
  /**
   * Column items in display order: with a rank binding, the persisted
   * (rank, nodeId) sort with missing ranks trailing by (createdAt, nodeId);
   * unbound, the stable fallback — the container's input order.
   */
  const ordered = (columnId: string): NodeCollectionItem[] => {
    const bucket = buckets.get(columnId) ?? [];
    if (orderSchemaId === null) return bucket;
    const keyOf = (item: NodeCollectionItem): BoardCardSortKey => ({
      rank: finiteRankOf(
        client
          .getPropertyRowShells(item.node.id)
          .find((row) => row.propertySchemaId === orderSchemaId)?.value,
      ),
      createdAt: item.node.createdAt,
      nodeId: item.node.id,
    });
    return [...bucket].sort((a, b) => compareBoardCards(keyOf(a), keyOf(b)));
  };
  const columns = [
    ...schema.options.map((option) => ({ id: option.id, label: option.label })),
    { id: NONE_COLUMN_ID, label: "None" },
  ];

  const toggleCollapse = (columnId: string) => {
    setCollapsedColumns((prev) => {
      const next = new Set(prev);
      if (next.has(columnId)) next.delete(columnId);
      else next.add(columnId);
      return next;
    });
  };

  const handleDragStart = (event: DragStartEvent) => {
    const item = items.find((entry) => entry.node.id === String(event.active.id));
    setDragging(item ?? null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const nodeId = String(event.active.id);
    setDragging(null);
    if (event.over === null) return;
    const overId = String(event.over.id);
    const sourceColumn = bucketOf.get(nodeId);
    if (sourceColumn === undefined) return;
    // Landing on a card resolves to that card's column (and position).
    const targetColumn = validOptionIds.has(overId) || overId === NONE_COLUMN_ID ? overId : bucketOf.get(overId);
    if (targetColumn === undefined) return;

    const { values, idx } = currentValues(props, schema.id, nodeId);
    const target = targetColumn === NONE_COLUMN_ID ? null : targetColumn;
    const sameColumn = targetColumn === sourceColumn && target !== null;

    if (orderSchemaId === null) {
      // Unbound board: cross-column drops still write the column value; a
      // same-column drag is an honest no-op — per-device order is never
      // presented as synchronized order.
      if (sameColumn) {
        setAnnouncement(
          "Card order can't be saved on this board — it has no order property. Cards keep their stable fallback order.",
        );
        return;
      }
      if (multi ? target === null && values.length === 0 : values[0] === target) return;
      void applyCardGroupDrop(client, nodeId, schema.id, target, idx, multi).catch(() => {
        setAnnouncement("The card couldn't be moved — the write failed. It stays where it was.");
      });
      return;
    }

    // The drop anchor: the card lands immediately AFTER `afterNodeId` in the
    // target column (null = at the top). Landing on a card takes that card's
    // place — a same-column drag moving DOWN lands after the covered card
    // (the arrayMove register the session reorder used); every other landing
    // on a card inserts before it; landing on the column body appends.
    const targetList = ordered(targetColumn).filter((item) => item.node.id !== nodeId);
    let afterNodeId: string | null;
    if (overId === targetColumn) {
      afterNodeId = targetList.length > 0 ? targetList[targetList.length - 1]!.node.id : null;
    } else {
      const overIndex = targetList.findIndex((item) => item.node.id === overId);
      if (overIndex === -1) return; // the covered card left the column — nothing honest to write
      if (sameColumn) {
        const original = ordered(sourceColumn);
        const oldIndex = original.findIndex((item) => item.node.id === nodeId);
        const overOriginalIndex = original.findIndex((item) => item.node.id === overId);
        if (oldIndex !== -1 && overOriginalIndex !== -1 && oldIndex < overOriginalIndex) {
          afterNodeId = overId;
        } else {
          afterNodeId = overIndex > 0 ? targetList[overIndex - 1]!.node.id : null;
        }
      } else {
        afterNodeId = overIndex > 0 ? targetList[overIndex - 1]!.node.id : null;
      }
    }

    void client
      .moveBoardCard({
        nodeId,
        columnSchemaId: schema.id,
        orderSchemaId,
        targetOptionId: target,
        multi,
        columnNodeIds: targetList.map((item) => item.node.id),
        afterNodeId,
      })
      .then((result) => {
        if (result.status === "noop") {
          setAnnouncement("The card is already there — nothing to move.");
        } else {
          setAnnouncement(null);
        }
      })
      .catch(() => {
        // The write surfaces through the client notification path; a rejected
        // drop leaves the card where it was (no local mutation happened).
        setAnnouncement("The card couldn't be moved — the write failed. It stays where it was.");
      });
  };

  /**
   * The ranking opt-in: "Ranked" creates the board's own ordinary
   * finite-number order schema (global-scope, unpinned, unpreviewed — an
   * op, so every device can write ranks) and binds it device-locally;
   * "Automatic" removes the binding — fallback sorting returns and the
   * saved ranks survive as ordinary property values.
   */
  const handleRankModeChange = (value: string) => {
    if (value === "ranked") {
      if (orderSchemaId !== null || rankBusy) return;
      setRankBusy(true);
      void client
        .createPropertySchema({ name: "Board rank", type: "number" })
        .then((schemaId) => {
          setOrderSchemaId(schemaId);
          setAnnouncement("Card order is ranked now — drags save the order on every device.");
        })
        .catch(() => {
          setAnnouncement("Ranking couldn't be enabled — the order property couldn't be created.");
        })
        .finally(() => setRankBusy(false));
      return;
    }
    setOrderSchemaId(null);
    setAnnouncement("Ranking is off — the board keeps its stable fallback order. Saved ranks are kept.");
  };

  const toolbar = (
    <div className="board-toolbar">
      <SelectionExportControls client={client} selection={selection} />
      {props.boardKey !== undefined && (
        <SelectionButton
          options={[
            { value: "auto", icon: "mdi-sort", label: "Automatic" },
            { value: "ranked", icon: "mdi-sort-numeric-ascending", label: "Ranked" },
          ]}
          value={orderSchemaId !== null ? "ranked" : "auto"}
          onChange={handleRankModeChange}
          size="sm"
          disabled={rankBusy}
          aria-label="Card order"
        />
      )}
      <CoverLayoutToggle value={coverLayout} onChange={setCoverLayout} />
    </div>
  );
  return (
    <div>
      {chromeTarget !== null ? createPortal(toolbar, chromeTarget) : toolbar}
      <DndContext
        sensors={sensors}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setDragging(null)}
      >
        <OutlinerContext.Provider value={outliner}>
          <div className="board">
            {columns.map((column) => (
              <BoardColumn
                key={column.id}
                columnId={column.id}
                label={column.label}
                count={buckets.get(column.id)?.length ?? 0}
                items={ordered(column.id)}
                props={props}
                collapsed={collapsedColumns.has(column.id)}
                onToggleCollapse={() => toggleCollapse(column.id)}
                coverLayout={coverLayout}
                selectable={selectable}
                selection={selection}
              />
            ))}
          </div>
          <div className="board-announcer" role="status" aria-live="polite">
            {announcement}
          </div>
        </OutlinerContext.Provider>
        <DragOverlay dropAnimation={null}>
          {dragging !== null && (
            <div className="board-ghost">{titleOfNode(dragging.node) || "Untitled"}</div>
          )}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
