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
 * Chrome (the kanban slice's register):
 *  - COLUMN REORDER (the header overflow's Move left/right) writes the
 *    schema's OPTION ORDER — an op, synced like any schema edit;
 *  - COLLAPSE and WIP LIMITS are device-local prefs (`board.collapsed.*`,
 *    `board.wip.*` — never ops); a WIP excess is a visible warning, never
 *    a block (drops and writes always land);
 *  - KEYBOARD moves mirror the drag: Alt+ArrowUp/Down reorders within the
 *    column (move before/after), Alt+ArrowLeft/Right moves across columns —
 *    the same performMove write path, the same one-undo batches;
 *  - every outcome names itself in the polite announcer (moves with their
 *    landing position, honest no-ops, failed writes);
 *  - READ-ONLY boards (props.readOnly) render every row and keep the
 *    display prefs, but no drag, no keyboard move, no ranking toggle, no
 *    column actions;
 *  - touch drags ride the TouchSensor (a short press delay so scrolling
 *    stays scroll); pointer drags keep the 4px activation distance.
 *
 * Columns collapse via their header chevron; cards reuse the flat NodeCard,
 * cover layouts included. Each column windows its card list independently
 * (the shared useWindowed + ShowMoreButton convention) — the column count
 * badge and the drop logic read the FULL bucket; only the rendering is
 * windowed, and the "Show more" affordance names the hidden count at the
 * column's end.
 */

import { useContext, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  TouchSensor,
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

import { EmptyState, Badge, MoreActions, TextField } from "../../components/ui/kit/index.js";
import { SelectionButton } from "../../components/ui/kit/SelectionButton.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { titleOfNode } from "../../ui/dateDisplay.js";
import { OutlinerContext, useOutlinerValue } from "../../ui/outliner-context.js";
import { useBoardOrderPreference, useCoverLayoutPreference } from "../../ui/viewPrefs.js";
import { useDeviceSetting } from "../settings/deviceSettings.js";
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
  readOnly,
  onKeyDown,
}: {
  item: NodeCollectionItem;
  props: NodeCollectionProps;
  coverLayout: CoverLayout;
  selection?: { checked: boolean; onToggle: () => void } | undefined;
  readOnly: boolean;
  onKeyDown: (event: React.KeyboardEvent, item: NodeCollectionItem) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({
    id: item.node.id,
    disabled: readOnly,
  });
  return (
    <div
      ref={setNodeRef}
      className={`board-card${isDragging ? " board-card--dragging" : ""}${readOnly ? " board-card--readonly" : ""}`}
      style={{ transform: CSS.Transform.toString(transform) }}
      onKeyDown={(event) => onKeyDown(event, item)}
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
  readOnly,
  reorderable,
  canMoveLeft,
  canMoveRight,
  onMoveColumn,
  wipLimit,
  onSetWipLimit,
  onCardKeyDown,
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
  readOnly: boolean;
  /** An option column (the None column never reorders — it always trails). */
  reorderable: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onMoveColumn: (direction: -1 | 1) => void;
  /** The device-local WIP limit (null = none); an excess warns, never blocks. */
  wipLimit: number | null;
  onSetWipLimit: (limit: number | null) => void;
  onCardKeyDown: (event: React.KeyboardEvent, item: NodeCollectionItem) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: columnId });
  /** The WIP limit's inline editor (the header swaps the count for it). */
  const [editingWip, setEditingWip] = useState(false);
  const [wipDraft, setWipDraft] = useState("");
  // The column's cards are the windowed collection — the header
  // count above still names the FULL bucket, and drags resolve positions
  // against it (ordered() at the board level), so the window is display-only.
  const { visible, remaining, showMore } = useWindowed(items, {
    enabled: props.windowed ?? true,
  });
  const overWip = wipLimit !== null && count > wipLimit;
  const applyWipDraft = () => {
    const parsed = Number.parseInt(wipDraft, 10);
    if (Number.isFinite(parsed) && parsed > 0) onSetWipLimit(parsed);
    setEditingWip(false);
  };
  const columnActions = [
    ...(reorderable
      ? [
          { id: "move-left", icon: "mdi-arrow-left", label: "Move column left", disabled: !canMoveLeft, onSelect: () => onMoveColumn(-1) },
          { id: "move-right", icon: "mdi-arrow-right", label: "Move column right", disabled: !canMoveRight, onSelect: () => onMoveColumn(1) },
        ]
      : []),
    {
      id: "set-wip",
      icon: "mdi-speedometer",
      label: wipLimit === null ? "Set WIP limit…" : `Change WIP limit (${wipLimit})…`,
      onSelect: () => {
        setWipDraft(wipLimit === null ? "" : String(wipLimit));
        setEditingWip(true);
      },
    },
    ...(wipLimit !== null
      ? [{ id: "clear-wip", icon: "mdi-close-circle-outline", label: "Clear WIP limit", onSelect: () => onSetWipLimit(null) }]
      : []),
  ];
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
        {editingWip ? (
          <span className="board-column__wip-edit">
            <TextField
              size="sm"
              type="number"
              min={1}
              value={wipDraft}
              aria-label={`WIP limit for column ${label}`}
              onChange={(event) => setWipDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") applyWipDraft();
                if (event.key === "Escape") setEditingWip(false);
              }}
              onBlur={applyWipDraft}
              autoFocus
            />
          </span>
        ) : (
          <Badge
            className={`board-column__count${overWip ? " board-column__count--over" : ""}`}
            size="xs"
            {...(overWip ? { variant: "warning" as const } : {})}
          >
            {wipLimit !== null ? `${count}/${wipLimit}` : count}
          </Badge>
        )}
        {overWip && (
          <span className="board-column__wip-warning" title={`Over the WIP limit of ${wipLimit}`}>
            <Icon path="mdi-alert-outline" size={0.7} />
          </span>
        )}
        {!readOnly && (
          <MoreActions items={columnActions} className="board-column__actions" />
        )}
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
                readOnly={readOnly}
                onKeyDown={onCardKeyDown}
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
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    // Touch drags: a short press delay keeps scroll gestures scrolling.
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
  );
  const [dragging, setDragging] = useState<NodeCollectionItem | null>(null);
  /** The polite announcer: moves, honest no-ops, and failed writes name themselves. */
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
  const spec =
    props.groupBy ??
    (groupByProperty !== undefined ? { kind: "property" as const, schemaId: groupByProperty } : undefined);
  /** Collapse + WIP limits persist device-locally per surface (never ops);
   *  the group-by schema is the fallback identity for keyless surfaces. */
  const chromeKey = props.boardKey ?? (spec !== undefined && spec.kind === "property" ? `schema.${spec.schemaId}` : "");
  const [collapsedList, setCollapsedList] = useDeviceSetting<string[]>(`board.collapsed.${chromeKey}`, []);
  const collapsedColumns = useMemo(() => new Set(collapsedList), [collapsedList]);
  const [wipLimits, setWipLimits] = useDeviceSetting<Record<string, number>>(`board.wip.${chromeKey}`, {});
  /** Selection export — the same affordance the table toolbar has. */
  const selection = useViewSelection();
  // Hosted collections: the toolbar portals into the tab bar's right-hand
  // cluster; un-hosted it rides the body top.
  const chromeTarget = useViewChromeTarget();
  const selectable = props.selectable ?? true;
  const readOnly = props.readOnly === true;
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
  const columnLabelOf = (columnId: string): string =>
    columns.find((column) => column.id === columnId)?.label ?? columnId;

  const toggleCollapse = (columnId: string) => {
    const next = new Set(collapsedColumns);
    if (next.has(columnId)) next.delete(columnId);
    else next.add(columnId);
    setCollapsedList([...next]);
  };

  const wipLimitOf = (columnId: string): number | null => {
    const raw = wipLimits[columnId];
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
  };

  const setWipLimit = (columnId: string, limit: number | null) => {
    const next = { ...wipLimits };
    if (limit === null) delete next[columnId];
    else next[columnId] = limit;
    setWipLimits(next);
    setAnnouncement(
      limit === null
        ? `WIP limit cleared for column ${columnLabelOf(columnId)}.`
        : `WIP limit for column ${columnLabelOf(columnId)} set to ${limit}. An excess warns — it never blocks moves.`,
    );
  };

  /**
   * Column reorder writes the schema's OPTION ORDER (an op — synced like
   * any schema edit, journaled like any write). The None column is not an
   * option: it never moves and always trails.
   */
  const moveColumn = (columnId: string, direction: -1 | 1) => {
    if (schema.options === null) return;
    const index = schema.options.findIndex((option) => option.id === columnId);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= schema.options.length) return;
    const next = [...schema.options];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    void client
      .updatePropertySchema(schema.id, { options: next })
      .then(() => {
        setAnnouncement(`Column ${columnLabelOf(columnId)} moved ${direction === -1 ? "left" : "right"}.`);
      })
      .catch(() => {
        setAnnouncement("The column order couldn't be saved — the write failed.");
      });
  };

  /**
   * The ONE move path (drag and keyboard alike): the drop lands the card
   * after `afterNodeId` in `targetColumn` (null = at the top). Bound boards
   * ride client.moveBoardCard (column + rank, one undo batch); unbound
   * boards write the column value only, and a same-column move is an honest
   * no-op with an explanation.
   */
  const performMove = (nodeId: string, targetColumn: string, afterNodeId: string | null): void => {
    const sourceColumn = bucketOf.get(nodeId);
    if (sourceColumn === undefined) return;
    const target = targetColumn === NONE_COLUMN_ID ? null : targetColumn;
    const targetList = ordered(targetColumn).filter((item) => item.node.id !== nodeId);
    const node = items.find((entry) => entry.node.id === nodeId)?.node ?? client.getNode(nodeId);
    const title = (node !== undefined ? titleOfNode(node) : null) || "Untitled";
    const landing = () => {
      const position = afterNodeId === null ? 1 : targetList.findIndex((item) => item.node.id === afterNodeId) + 2;
      return `Moved ${title} to ${columnLabelOf(targetColumn)}, position ${position} of ${targetList.length + 1}.`;
    };

    if (orderSchemaId === null) {
      if (targetColumn === sourceColumn && target !== null) {
        setAnnouncement(
          "Card order can't be saved on this board — it has no order property. Cards keep their stable fallback order.",
        );
        return;
      }
      const { values, idx } = currentValues(props, schema.id, nodeId);
      const noop = multi
        ? target === null
          ? values.length === 0
          : values.includes(target)
        : target === null
          ? values.length === 0
          : values[0] === target;
      if (noop) {
        setAnnouncement("The card is already there — nothing to move.");
        return;
      }
      void applyCardGroupDrop(client, nodeId, schema.id, target, idx, multi)
        .then(() => setAnnouncement(landing()))
        .catch(() => {
          setAnnouncement("The card couldn't be moved — the write failed. It stays where it was.");
        });
      return;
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
        setAnnouncement(result.status === "noop" ? "The card is already there — nothing to move." : landing());
      })
      .catch(() => {
        // The write surfaces through the client notification path; a rejected
        // drop leaves the card where it was (no local mutation happened).
        setAnnouncement("The card couldn't be moved — the write failed. It stays where it was.");
      });
  };

  const handleDragStart = (event: DragStartEvent) => {
    const item = items.find((entry) => entry.node.id === String(event.active.id));
    setDragging(item ?? null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const nodeId = String(event.active.id);
    setDragging(null);
    if (event.over === null || readOnly) return;
    const overId = String(event.over.id);
    const sourceColumn = bucketOf.get(nodeId);
    if (sourceColumn === undefined) return;
    // Landing on a card resolves to that card's column (and position).
    const targetColumn = validOptionIds.has(overId) || overId === NONE_COLUMN_ID ? overId : bucketOf.get(overId);
    if (targetColumn === undefined) return;
    const sameColumn = targetColumn === sourceColumn && targetColumn !== NONE_COLUMN_ID;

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
    performMove(nodeId, targetColumn, afterNodeId);
  };

  /**
   * The keyboard mirror of the drag: Alt+ArrowUp/Down moves the card before/
   * after within its column, Alt+ArrowLeft/Right moves it to the adjacent
   * column (appended). The None column holds no ranked order — moves within
   * it are honest no-ops; moving OUT of it works like any cross-column move.
   */
  const handleCardKeyDown = (event: React.KeyboardEvent, item: NodeCollectionItem) => {
    if (!event.altKey || readOnly) return;
    const key = event.key;
    if (key !== "ArrowUp" && key !== "ArrowDown" && key !== "ArrowLeft" && key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const nodeId = item.node.id;
    const sourceColumn = bucketOf.get(nodeId);
    if (sourceColumn === undefined) return;
    if (key === "ArrowUp" || key === "ArrowDown") {
      if (sourceColumn === NONE_COLUMN_ID) {
        setAnnouncement("Cards in None have no column to order — move the card into a column first.");
        return;
      }
      const list = ordered(sourceColumn);
      const index = list.findIndex((entry) => entry.node.id === nodeId);
      if (index === -1) return;
      const without = list.filter((entry) => entry.node.id !== nodeId);
      if (key === "ArrowUp") {
        if (index === 0) return; // already at the top
        const anchorIndex = index - 2; // the card it lands after, in `without`
        performMove(nodeId, sourceColumn, anchorIndex >= 0 ? without[anchorIndex]!.node.id : null);
      } else {
        if (index === list.length - 1) return; // already at the bottom
        performMove(nodeId, sourceColumn, without[index]!.node.id);
      }
      return;
    }
    const columnIds = columns.map((column) => column.id);
    const columnIndex = columnIds.indexOf(sourceColumn);
    const nextIndex = key === "ArrowLeft" ? columnIndex - 1 : columnIndex + 1;
    if (nextIndex < 0 || nextIndex >= columnIds.length) return;
    const targetColumn = columnIds[nextIndex]!;
    const targetList = ordered(targetColumn).filter((entry) => entry.node.id !== nodeId);
    performMove(nodeId, targetColumn, targetList.length > 0 ? targetList[targetList.length - 1]!.node.id : null);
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
      {props.boardKey !== undefined && !readOnly && (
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
            {columns.map((column, columnIndex) => (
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
                readOnly={readOnly}
                reorderable={column.id !== NONE_COLUMN_ID}
                canMoveLeft={columnIndex > 0}
                canMoveRight={columnIndex < schema.options!.length - 1}
                onMoveColumn={(direction) => moveColumn(column.id, direction)}
                wipLimit={wipLimitOf(column.id)}
                onSetWipLimit={(limit) => setWipLimit(column.id, limit)}
                onCardKeyDown={handleCardKeyDown}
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
