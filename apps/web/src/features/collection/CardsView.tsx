/**
 * CardsView — cards mode, the v1 node card 1:1.
 *
 * ONE card shape on every surface (the flat grid, the grouped board, tree
 * contexts):
 *
 *   - the cover slot (no-cover / top / left / right) with its empty-state
 *     Add-cover affordance. For the horizontal layouts the content is a
 *     two-column grid: the cover spans the row stack in its cell AS A CARD
 *     ELEMENT (matted, rounded sub-card; the image fills the mat absolutely
 *     so a portrait stretches the card no more than its rows), and the row
 *     hairlines extend across the cover column via subgrid — the card reads
 *     as ONE surface;
 *   - the FIRST row: the containing-page breadcrumbs (a parentless node
 *     renders nothing — the row collapses away);
 *   - the title header: the title IS the page-view title — the same
 *     bullet-less BlockRow (variant="title", read-only): the content stream
 *     renders its inline tokens (class links, mentions), a click opens the
 *     node through the card's OutlinerContext (the page header's trampoline
 *     contract), and a RIGHT-CLICK opens the node's context menu (the v1
 *     context-menu register; the menu button is gone — the selection checkbox
 *     is the card's only hover chrome). Document-chrome nodes carry text-only
 *     titles (the store's flatten invariant), so rich chips ride block
 *     members' cards;
 *   - the classes row, the tags row, and the property rows (in that order —
 *    ): their own hairline-separated rows (the dividers are
 *     the owner's refinement; v1's rows were bare). The classes row is the
 *     nodeview bar's interactive class list (NodePills) and the tags row the
 *     page header's TagsRow composition (label hidden) — classes and tags are
 *     ADDABLE from the card (date nodes stay locked, the ClassesRow rule).
 *     The properties section IS the nodeview properties table
 *     (PropertiesTable): one column for the property
 *     name, one for its value, every bound property riding with unset ones
 *     as empty fields, values editable like the panel;
 *   - the content row: the node's child blocks under a header bar (collapse
 *     chevron + "Content"), ALWAYS resolved: attached
 *     `children` win (tree contexts); flat collections resolve them from the
 *     client per card. Cards ignore the tree/maxDepth prop family on purpose.
 *     Collapsed by default — the chevron shows the content on demand; the
 *     collapsed body unmounts (no dead rows on a deep subtree). When the
 *     page body's condensed layer is on (`props.condensed`), the content
 *     rows condense as DISPLAY-ONLY growth: stretching
 *     works, the card grows in the grid and the masonry reflows — the rows
 *     are read-only, so there is no edit entry. The title header and the
 *     classes/tags/properties rows never condense — the layer owns block
 *     prose only.
 *
 * Editing split: classes, tags, and properties (the
 * nodeview table) are editable on the card; the title and child blocks stay
 * read-only — the outline mode remains the editing surface for content.
 *
 * The top-level card set is windowed (the shared useWindowed +
 * ShowMoreButton convention) — the grid renders the loaded window and names
 * the remaining count at its end. Selection-export checkboxes ride the flat
 * node sets (tree contexts stay chrome-less, the established contract).
 *
 * SORT: the flat grid carries the sort button (the
 * table's mdi-sort control, generalized) — a small panel offering Last
 * edited (the default: `updatedAt`, newest first) and Name A–Z; the resort
 * re-narrows the window. Tree contexts and the grouped board hide the
 * button — the content order and the property columns respectively own
 * their order there.
 *
 * FLOW + COVER POSITION: two independent device-global
 * card parameters ride the flat grid's toolbar — the cover-position picker
 * (no-cover / top / left / right: WHERE a card's cover sits, renamed from
 * the old "card layout" — the values were always cover placements) and the
 * flow picker (stack / grid / masonry: HOW the card set arranges into
 * columns — `CardFlow` in types.ts; one enum, not a multi-column × grid
 * pair: the boolean decomposition creates a meaningless single-column-grid
 * combination). Both persist device-locally (`cards.coverLayout`,
 * `cards.flow`); surfaces shape only the unset fallbacks. The grouped board
 * renders neither toggle's effect on its own column structure — its columns
 * are the property groupBy, not a visual layout.
 */

import { useCallback, useEffect, useMemo, useState, useContext } from "react";
import { createPortal } from "react-dom";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";

import { parseDateNodeId, SYSTEM_CLASS_UUIDS } from "@notees/domain";

import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { BlockRow } from "../../ui/BlockRow.js";
import { titleOfNode, titleOf } from "../../ui/dateDisplay.js";
import { rendersWithDocumentChromeOf } from "../../ui/renderStateLabel.js";
import { OutlinerContext, useOutlinerValue } from "../../ui/outliner-context.js";
import { SelectionButton, Checkbox, ImageModal, ButtonWithPanel } from "../../components/ui/kit/index.js";
import { registerView } from "./registry.js";
import { useWindowed } from "./useWindowed.js";
import { useViewChromeTarget } from "./viewChrome.js";import { useLazyInView } from "./useLazyInView.js";
import { ShowMoreButton } from "./ShowMoreButton.js";
import { compareItemsByEditDate, compareItemsByMode } from "./collectionSort.js";
import { SortFieldsPanel } from "./SortFieldsPanel.js";
import { compareBySortSpecs, sortFieldKey, type SortFieldSpec } from "./sorting.js";
import { assetImageUrl, cardImageAssetId } from "./assetThumbs.js";
import { isCoverAsset, setNodeCover } from "../metadata/coverProperty.js";
import { AssetUploadModal } from "../modals/AssetUploadModal.js";
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import { Badge } from "../../components/ui/kit/Badge.js";
import { Breadcrumbs } from "../node-menu/Breadcrumbs.js";
import { NodeMenuButton } from "../node-menu/NodeMenuButton.js";
import { NodePills } from "../metadata/NodePills.js";
import { NodeContextMenu } from "../node-menu/NodeContextMenu.js";
import { PropertiesTable, TagsRow } from "../metadata/index.js";
import { childQuery } from "./childQuery.js";
import { useCoverLayoutPreference, useCardFlowPreference } from "../../ui/viewPrefs.js";
import { CardsBoard } from "./CardsBoard.js";
import { useViewSelection, SelectionExportControls } from "./selectionExport.js";
import type { CardFlow, CoverLayout, NodeCollectionItem, NodeCollectionProps, SortMode } from "./types.js";
import "./CardsView.css";

function toBlockTree(item: NodeCollectionItem): import("@/core/workspace-client/index.js").BlockTreeNode {
  return { node: item.node, children: (item.children ?? []).map(toBlockTree) };
}

/**
 * The card cover image: the LIST renders instantly — every card
 * under a cover layout shows its imagery placeholder; the expensive fetch
 * (full bytes → data URL → decode) starts only when the card nears the
 * viewport (useLazyInView), and the loaded image clicks open into the
 * ImageModal lightbox (the AssetImage pattern: download + fullscreen +
 * Esc).
 *
 * The layout prop is the gate, not a cosmetic switch: "no-cover" renders
 * nothing AND skips the lazy fetch (no placeholder, no observation, no
 * bytes) — the card is text-only, as the CoverLayoutToggle advertises.
 *
 * The slot is ALSO the empty-state surface: under a
 * cover layout the slot renders even when the node has no cover — the
 * "Add cover" affordance (the CoverCard precedent) opens the
 * image-only AssetUploadModal and the uploaded asset node becomes the
 * cover (setNodeCover — the coverAssetId wire field). Asset-classed nodes
 * never hit it: their imagery is their own bytes.
 */
function CardCover({ item, props, layout }: { item: NodeCollectionItem; props: NodeCollectionProps; layout: CoverLayout }) {
  const client = props.client;
  const assetId = cardImageAssetId(item.node);
  const [sentinelRef, inView] = useLazyInView<HTMLElement>();
  const [url, setUrl] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const coverEnabled = layout !== "no-cover";

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    if (!coverEnabled || !inView || assetId === null) return;
    void assetImageUrl(client, assetId).then((resolved) => {
      if (!cancelled) setUrl(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [coverEnabled, inView, assetId, client]);

  if (!coverEnabled) return null;
  if (assetId === null) {
    return (
      <>
        <button
          type="button"
          className="node-card__cover node-card__cover--empty"
          aria-label={`Add cover image to ${titleOfNode(item.node) || "Untitled"}`}
          title="Add cover image"
          onClick={(event) => {
            event.stopPropagation();
            setUploadOpen(true);
          }}
        >
          <Icon path="mdi-image-plus" size={0.9} />
          <span>Add cover</span>
        </button>
        {uploadOpen && (
          <AssetUploadModal
            isOpen
            client={client}
            assetClassId={SYSTEM_CLASS_UUIDS.asset}
            accept="image/jpeg,image/png,image/webp"
            onClose={() => setUploadOpen(false)}
            onUploaded={(assetNodeId) => {
              setUploadOpen(false);
              setNodeCover(client, item.node.id, assetNodeId).catch((err: unknown) => {
                notificationStore.error(
                  "Couldn't set the cover",
                  err instanceof Error ? err.message : String(err),
                );
              });
            }}
          />
        )}
      </>
    );
  }
  if (url === null) {
    // Placeholder keeps the layout slot (same class family, no bytes yet).
    return (
      <div
        ref={sentinelRef as React.RefCallback<HTMLDivElement>}
        className="node-card__cover node-card__cover--pending"
        aria-hidden="true"
      />
    );
  }
  const assetName = client.getAssetInfo(assetId)?.originalName ?? undefined;
  return (
    <>
      <button
        type="button"
        ref={sentinelRef as React.RefCallback<HTMLButtonElement>}
        className="node-card__cover node-card__cover--button"
        title={assetName !== undefined ? `${assetName} (click to view full size)` : "View full size"}
        aria-label={assetName !== undefined ? `View ${assetName} full size` : "View image full size"}
        onClick={(event) => {
          event.stopPropagation();
          setZoomOpen(true);
        }}
      >
        <img src={url} alt="" loading="lazy" decoding="async" draggable="false" />
      </button>
      {zoomOpen && (
        <ImageModal
          isOpen
          onClose={() => setZoomOpen(false)}
          src={url}
          filename={assetName}
          alt={assetName ?? ""}
        />
      )}
    </>
  );
}

/**
 * One node card — the flat grid's card AND the grouped board's card body
 * (the v1 NodeCard register, read-only adaptation; see the file header).
 * Child blocks: attached `children` win (tree contexts); a flat collection
 * resolves them from the client — cards ALWAYS show content, ignoring the
 * tree/maxDepth prop family.
 */
export function NodeCard({
  item,
  props,
  coverLayout = "no-cover",
  selection,
}: {
  item: NodeCollectionItem;
  props: NodeCollectionProps;
  coverLayout?: CoverLayout;
  /**
   * selection export: when present, a checkbox rides the card's top
   * corner and the card highlights while checked. Absent = no selection
   * chrome (tree cards, surfaces that opt out).
   */
  selection?: { checked: boolean; onToggle: () => void } | undefined;
}) {
  const { client, onNodeClick } = props;
  const label = titleOfNode(item.node) || "Untitled";
  // Stable identity — the memoized BlockRow compares it by reference, so a
  // fresh arrow per render would defeat the row bail-out.
  const resolveName = useCallback((id: string) => titleOf(client, id), [client]);
  const openNode = (id: string) => onNodeClick?.(id);
  /** The title's right-click menu — position-only state. */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  /**
   * The body set: the item's attached children when the container built a
   * tree, else the client's live child blocks (comments cut — the childQuery
   * contract). The memo keys on the item identity: a selection toggle or a
   * chrome re-render does not re-walk the tree, a section re-resolution
   * (fresh item) does.
   */
  const childItems = useMemo(
    () => item.children ?? childQuery(client, item.node.id),
    [item, client],
  );
  /** The body collapse — display state, COLLAPSED by default (the v1 register;). */
  const [bodyCollapsed, setBodyCollapsed] = useState(true);
  /**
   * The classes/tags rows are editable, except on date nodes: parent-locked and class-locked
   * (SCHEMA.md "Datetime"), the ClassesRow lock rule.
   */
  const metadataLocked = parseDateNodeId(item.node.id) !== null;
  return (
    <article
      className={`node-card node-card--${coverLayout}${
        selection?.checked === true ? " node-card--selected" : ""
      }`}
      data-node-id={item.node.id}
    >
      {selection !== undefined && (
        <span className="node-card__select" onPointerDown={(event) => event.stopPropagation()}>
          <Checkbox
            size="sm"
            checked={selection.checked}
            aria-label={`Select ${label}`}
            onChange={selection.onToggle}
          />
        </span>
      )}
      {item.node.classIds.includes(SYSTEM_CLASS_UUIDS.asset) &&
        isCoverAsset(client, item.node.id) && (
        <span className="node-card__cover-badge" title="This asset is used as a page cover">
          <Badge variant="neutral" size="sm">Cover</Badge>
        </span>
      )}
      <div className="node-card__content">
        {/* The cover rides INSIDE the content: for the
            left/right layouts the content is a two-column grid — the cover is
            a matted card element in its cell, beside the LEAD stack (this
            wrapper: breadcrumbs → title → classes → tags); the properties
            section and the content row then span BOTH columns. For the top
            layout the cover is simply the full-width first row, before the
            breadcrumbs. */}
        <CardCover item={item} props={props} layout={coverLayout} />
        <div className="node-card__lead">
          {/* The FIRST row: the containing-page breadcrumbs — the chain walks
              the parents, so a parentless node renders nothing and the row
              collapses away on its own. Read-only on the card: navigation context, parent edits stay in the top
              bar. Property hops ride along: a card whose
              node is stored through a property names it in the trail. */}
          <div className="node-card__breadcrumbs">
            <Breadcrumbs
              client={client}
              nodeId={item.node.id}
              onOpenNode={openNode}
              editable={false}
              showPropertyHops
            />
          </div>
          <div className="node-card__header">
            {/* The title IS the page-view title — the same bullet-less BlockRow
                (variant="title", read-only): the content stream renders its
                inline tokens (class links, mentions), a click opens the node
                through the card's OutlinerContext (the page header's
                trampoline contract). Right-click opens the node's context
                menu (the menu button is gone; the selection
                checkbox is the card's only hover chrome). */}
            <div
              className="node-card__title"
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setMenu({ x: event.clientX, y: event.clientY });
              }}
            >
              <BlockRow
                variant="title"
                tree={{ node: item.node, children: [] }}
                client={client}
                resolveName={resolveName}
                readOnly
              />
            </div>
          </div>
          {menu !== null && (
            <NodeContextMenu
              state={{ x: menu.x, y: menu.y, node: item.node, isPage: rendersWithDocumentChromeOf(client, item.node) }}
              client={client}
              onClose={() => setMenu(null)}
              onOpenNode={(id: string) => {
                setMenu(null);
                openNode(id);
              }}
            />
          )}
          {/* Classes row — the nodeview bar's class list itself (NodePills,
             ): the picker, × removal (the journal-class lock
              rides inside), and drag reorder — classes are addable straight
              from the card. Date nodes stay locked (the ClassesRow rule), and
              a locked empty row renders nothing. */}
          {(item.node.classIds.length > 0 || !metadataLocked) && (
            <div className="node-card__metadata-row node-card__classes-row">
              <NodePills
                client={client}
                nodeId={item.node.id}
                classIds={item.node.classIds}
                readOnly={metadataLocked}
                onOpenPage={openNode}
              />
            </div>
          )}
          {/* Tags row — the page header's TagsRow composition, label hidden:
              add/remove/menu ride, tags are addable straight from the card.
              Same lock rule as the classes row. */}
          {(item.node.tagIds.length > 0 || !metadataLocked) && (
            <div className="node-card__metadata-row node-card__tags-row">
              <TagsRow
              client={client}
              nodeId={item.node.id}
              tagIds={item.node.tagIds}
              onOpenPage={openNode}
              readOnly={metadataLocked}
            />
          </div>
        )}
        </div>
        {/* The properties section: a row per property, label | value in two
            columns (the table-row register), hairline-separated rows. Spans
            BOTH columns beside a horizontal cover. */}
        {/* The properties section IS the nodeview properties table: one column for the property name (the 140px label
            column), one for its value — every bound property rides, unset
            ones as empty fields with the add affordance, values editable like
            the panel. Spans BOTH columns beside a horizontal cover. */}
        <div className="node-card__properties">
          <PropertiesTable client={client} nodeId={item.node.id} onOpenPage={openNode} />
        </div>
        {/* The content row: a header row (the collapse chevron + the label)
            rides over the child blocks — collapsed by
            default, the chevron shows the content on demand. Cards always
            resolve the children (the tree/maxDepth prop family is ignored). */}
        {childItems.length > 0 && (
          <div className="node-card__content-row">
            <div className="node-card__content-row-header">
              <button
                type="button"
                className="node-card__collapse-btn node-card__collapse-btn--has-children"
                title={bodyCollapsed ? "Expand" : "Collapse"}
                aria-label={bodyCollapsed ? `Expand ${label}` : `Collapse ${label}`}
                aria-expanded={!bodyCollapsed}
                onClick={() => setBodyCollapsed((value) => !value)}
              >
                <Icon path={bodyCollapsed ? "mdi-chevron-right" : "mdi-chevron-down"} size={0.8} />
              </button>
              <span className="node-card__content-row-label">Content</span>
            </div>
            {!bodyCollapsed && (
              <div className="node-card__body">
                <SortableContext
                  items={childItems.map((child) => child.node.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="nt-block-tree nt-block-tree--readonly">
                    {childItems.map((child) => (
                      <BlockRow
                        key={child.node.id}
                        tree={toBlockTree(child)}
                        client={client}
                        resolveName={resolveName}
                        readOnly
                        hideBacklinks={props.hideBacklinkCount}
                        condensed={props.condensed}
                      />
                    ))}
                  </div>
                </SortableContext>
              </div>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

const COVER_LAYOUT_OPTIONS: Array<{ value: CoverLayout; icon: string; label: string }> = [
  { value: "no-cover", icon: "mdi-card-outline", label: "No cover" },
  { value: "cover-left", icon: "mdi-dock-left", label: "Cover left" },
  { value: "cover-right", icon: "mdi-dock-right", label: "Cover right" },
  { value: "cover-top", icon: "mdi-dock-top", label: "Cover top" },
];

/** The cover-position picker (the four placements); the choice persists per device. */
export function CoverLayoutToggle({ value, onChange }: { value: CoverLayout; onChange: (layout: CoverLayout) => void }) {
  return (
    <SelectionButton
      options={COVER_LAYOUT_OPTIONS}
      value={value}
      onChange={(val) => onChange(val as CoverLayout)}
      size="sm"
      aria-label="Cover position"
      className="cover-layout-toggle"
    />
  );
}

const CARD_FLOW_OPTIONS: Array<{ value: CardFlow; icon: string; label: string }> = [
  { value: "stack", icon: "mdi-view-sequential-outline", label: "Single column" },
  { value: "grid", icon: "mdi-view-grid-outline", label: "Grid" },
  { value: "masonry", icon: "mdi-view-dashboard-outline", label: "Masonry" },
];

/**
 * The flat-cards flow picker: single column (a full-width stack), grid
 * (row-aligned columns), masonry (natural heights, packed vertically). The
 * choice persists per device; the grouped board rides no flow toggle — its
 * columns are the property groupBy, not a visual layout.
 */
export function CardFlowToggle({ value, onChange }: { value: CardFlow; onChange: (flow: CardFlow) => void }) {
  return (
    <SelectionButton
      options={CARD_FLOW_OPTIONS}
      value={value}
      onChange={(val) => onChange(val as CardFlow)}
      size="sm"
      aria-label="Card layout"
      className="card-flow-toggle"
    />
  );
}

/** The flat cards body — the window hook lives here (component-scoped). */
function FlatCards({
  items,
  props,
  coverLayout,
  onCoverLayout,
  cardFlow,
  onCardFlow,
  selection,
}: {
  items: NodeCollectionItem[];
  props: NodeCollectionProps;
  coverLayout: CoverLayout;
  onCoverLayout: (layout: CoverLayout) => void;
  cardFlow: CardFlow;
  onCardFlow: (flow: CardFlow) => void;
  selection: ReturnType<typeof useViewSelection>;
}) {
  /**
   * The sort state (session-local). TWO layers (the outline precedent):
   * the container's `defaultSortMode` names the UN-PICKED default (Last
   * edited — the ranked quick search rides the live-default re-derivation);
   * the multi-level sort popup (SortFieldsPanel over the
   * shared sorting.ts model) is the user pick: once any level exists it
   * LATCHES, and Reset (every level removed) returns to the default. The
   * flat grid sorts; a tree context keeps the content order and hides the
   * button (the outline view's editable-surface ruling's twin), as does
   * the grouped board (the property columns own the order there — the
   * drops write it).
   */
  const defaultMode: SortMode =
    props.defaultSortMode === "alphabetical" || props.defaultSortMode === "position"
      ? props.defaultSortMode
      : "edit-date";
  const sortMode = defaultMode;
  const [specs, setSpecs] = useState<SortFieldSpec[] | null>(null);
  const specsKey = specs === null ? "" : specs.map((spec) => `${sortFieldKey(spec.field)}:${spec.direction}`).join("|");
  const sortActive = specs !== null && specs.length > 0;
  const sortable = props.tree !== true;
  const sortedItems = useMemo(() => {
    if (!sortable) return items;
    if (sortActive) return [...items].sort((a, b) => compareBySortSpecs(props.client, specs, a, b));
    if (sortMode === "position") return items;
    const resolveClassName = (classId: string) => props.client.getDisplayName(classId);
    return [...items].sort(
      sortMode === "alphabetical"
        ? compareItemsByMode("alphabetical", resolveClassName)
        : compareItemsByEditDate(resolveClassName),
    );
  }, [items, sortable, sortMode, props.client, sortActive, specs]);
  // the card set is windowed; selection rides the loaded cards
  // (exports scope to the picked ids, never to the window). The window
  // re-narrows on every resort.
  const { visible, remaining, showMore } = useWindowed(sortedItems, {
    enabled: props.windowed ?? true,
    resetKey: `${sortMode}|${specsKey}`,
  });
  const selectable = (props.selectable ?? true) && props.tree !== true;
  /**
   * The card bodies render read-only BlockRows on EVERY cards surface (the
   * v1 card always shows content) — the grid hosts its own OutlinerContext
   * (the FlatRows precedent): the enclosing page/class view is the
   * navigation fallback, the shell hubs have none of their own.
   */
  const outer = useContext(OutlinerContext);
  const outliner = useOutlinerValue(props.client, visible[0]?.node.id ?? "", {
    openNode: (id) => (props.onNodeClick ?? outer?.openNode ?? (() => {}))(id),
    openInSidebar: (id) => (props.onNodeShiftClick ?? outer?.openInSidebar ?? (() => {}))(id),
  });
  // Hosted collections: the toolbar portals into the tab bar's right-hand
  // cluster; un-hosted it rides the body top.
  const chromeTarget = useViewChromeTarget();
  const toolbar = (
    <div className="cards-toolbar">
      <SelectionExportControls client={props.client} selection={selection} />
      {sortable && (
        <ButtonWithPanel
          icon="mdi-sort"
          variant="ghost"
          size="sm"
          panelPosition="bottom"
          panelAlignment="end"
          tooltip="Sort"
          aria-label="Sort"
          buttonProps={{ "aria-label": "Sort" }}
          active={sortActive}
        >
          {() => (
            <SortFieldsPanel
              client={props.client}
              items={items}
              sort={specs ?? []}
              onChange={(next) => setSpecs(next.length === 0 ? null : next)}
            />
          )}
        </ButtonWithPanel>
      )}
      <CardFlowToggle value={cardFlow} onChange={onCardFlow} />
      <CoverLayoutToggle value={coverLayout} onChange={onCoverLayout} />
    </div>
  );
  return (
    <div>
      {chromeTarget !== null ? createPortal(toolbar, chromeTarget) : toolbar}
      <OutlinerContext.Provider value={outliner}>
        <div className={`cards-grid cards-grid--${cardFlow}`}>
          {visible.map((item) => (
            <NodeCard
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
          <ShowMoreButton remaining={remaining} onShowMore={showMore} />
          {/* The "+ Add card" ghost (the page body): the
              grid's last cell — a dashed slot realizing into a new card.
              Display state only, no selection/checkbox chrome. */}
          {props.trailingGhost}
        </div>
      </OutlinerContext.Provider>
    </div>
  );
}

export function CardsView(props: NodeCollectionProps) {
  const { client, items = [], groupByProperty } = props;
  // The cover layout and the flat-cards flow persist device-locally — one
  // preference per device each, shared by every cards surface; never an op.
  // A surface may only shape the unset fallbacks (defaultCoverLayout /
  // defaultCardFlow); a persisted choice wins everywhere.
  const [coverLayout, setCoverLayout] = useCoverLayoutPreference(props.defaultCoverLayout ?? "no-cover");
  const [cardFlow, setCardFlow] = useCardFlowPreference(props.defaultCardFlow ?? "masonry");
  // selection export — flat node sets only (tree contexts stay chrome-less).
  const selection = useViewSelection();
  // An empty collection renders nothing — UNLESS the container trails the
  // "+ Add card" ghost (the page body): the ghost is the sole add affordance
  // on an empty cards body, so the grid mounts around it alone.
  if (items.length === 0 && props.trailingGhost === undefined) return null;
  // The grouped board IS cards mode with a select-property groupBy: the
  // generic `groupBy` spec (or the legacy `groupByProperty` shorthand)
  // resolving to a usable select schema → the same cards render as board
  // columns with between-column drops; otherwise the flat grid. ONE card
  // shape serves both (and tree contexts) — the card resolves its own
  // children, so the tree/hasChildren dispatch is gone.
  const spec =
    props.groupBy ??
    (groupByProperty !== undefined ? { kind: "property" as const, schemaId: groupByProperty } : undefined);
  const grouping =
    spec !== undefined && spec.kind === "property"
      ? client.listPropertySchemas().find((s) => s.id === spec.schemaId)
      : undefined;
  if (
    grouping !== undefined &&
    (grouping.type === "select" || grouping.type === "multi_select") &&
    grouping.options !== null &&
    grouping.options.length > 0
  ) {
    return <CardsBoard props={props} />;
  }
  return (
    <FlatCards
      items={items}
      props={props}
      coverLayout={coverLayout}
      onCoverLayout={setCoverLayout}
      cardFlow={cardFlow}
      onCardFlow={setCardFlow}
      selection={selection}
    />
  );
}

registerView({
  id: "cards",
  label: "Cards",
  icon: "mdi-view-grid-outline",
  component: CardsView,
  capabilities: { sorting: true, coverLayout: true, groupBy: true },
});
