/**
 * GraphView — the workspace graph: every page and class
 * as a node, every rolled-up link as an edge,
 * force-directed in a worker (or on a fixed radial layout), drawn by the
 * PixiJS renderer with a Canvas 2D label overlay and a minimap.
 *
 * Rules baked in: blocks NEVER render as nodes (they surface only as
 * edge evidence); the journal chain is in the topology but filtered off by
 * default (per-level: year/month/day); the semantic (co-occurrence) and
 * temporal (same-day) families render weighted, sparsified, and toggleable
 * alongside the structural families; orphan filtering, QueryAST color groups
 * (the ONLY painting mechanism — the retired class colors migrated into
 * groups), the circle/tree layout modes, and per-surface settings persistence
 * ride the same toolbar.
 *
 * `local` scopes the topology to a node's neighborhood (the right-rail card);
 * `items` scopes it to a node collection (the registry mode): the item ids
 * roll up to the graph node set (a block item maps to the page holding it),
 * and edges with an endpoint outside the collection DROP — the scoped map
 * draws the collection's own pages-and-classes skeleton, nothing else.
 * Without `items` the full workspace map stands (the graph route).
 *
 * The chrome composes from the kit (the ghost-button tool idiom, the
 * icon-radio mode selector, the boolean switch, the ButtonWithPanel popovers,
 * the Chip toggle pills, NodeViewSection collapsible sections, the Card
 * container, ListSortable drag-reorder, the Slider) and the edges own the
 * canvas: the bottom edge holds the control dock (recenter/pause/zoom/focus)
 * bottom-left, the mode bar + time-lapse strip bottom-center, the minimap
 * bottom-right; the right edge holds the curation rail (Selection + Colors)
 * — a flex sibling of the stage, so the drawable area excludes it and the
 * minimap hugs the remaining canvas. The interaction/navigation register
 * extends the v1 one:
 * drag empty space pans, the wheel zooms cursor-anchored (the minimap wheel
 * too), dragging a node rearranges it (instant local override + worker pin),
 * clicking a node toggles it in the multi-selection (a click — a drag that
 * moved never touches the selection: dragging and selecting are separate
 * gestures), double-click opens,
 * empty click clears — plus the keyboard surface (+/- zoom, arrows pan,
 * F focus, R recenter). Node hover highlights the neighborhood in the app's
 * accent color (Obsidian-style: the hovered node, its incident edges, and
 * its linked nodes accent; everything else stays visible but dimmed in its
 * own color) and the hovered node's label always renders, nudged a few
 * pixels down as the identifier — no tooltip box; at the constellation zoom
 * level (lod 0, zoom < 0.25) edges are hidden wholesale and a hover surfaces
 * ONLY the hovered node's incident edges (or the single hovered edge), never
 * the whole topology; edges keep the richer kind/weight/evidence tooltip.
 *
 * The view is the composition root over four one-way layers: the topology
 * (useGraphTopology — store reads, scope rollup, the reload signature), the
 * stage (useGraphStage — renderer + engine lifecycle, the render loop, the
 * GL-stack ownership signature), the interactions (useGraphInteractions —
 * pointer/wheel/keyboard over the stage handles), and the chrome
 * (GraphToolbar / GraphRail / GraphStageChrome). Device-local prefs live in
 * prefs.ts.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import type { Group } from "@notees/query";

import type { NodeCollectionProps } from "../types.js";
import { containingPageIdOf } from "../sectionViewResolve.js";
import { registerView } from "../registry.js";
import { EmptyState, LoadingScreen } from "../../../components/ui/kit/index.js";
import { resolveCssColor } from "../../../components/ui/kit/colorPresets.js";
import { writeDeviceSetting } from "../../settings/deviceSettings.js";

import { wheelZoomFactor, zoomAtWorldPoint } from "./cameraMath.js";
import {
  ALL_FAMILIES_ON,
  DEFAULT_GRAPH_SETTINGS,
  applyGraphSettings,
  graphCounts,
  type GraphSettings,
} from "./filter.js";
import {
  evaluateColorGroups,
  isLegacyColorGroup,
  migrateColorGroup,
  type GraphColorGroup,
} from "./colorGroups.js";
import { PREFS_KEY, PREFS_VERSION, loadPrefs, type GraphPrefs } from "./prefs.js";
import { useGraphTopology } from "./useGraphTopology.js";
import { useGraphStage } from "./useGraphStage.js";
import { useGraphInteractions, type GraphHover } from "./useGraphInteractions.js";
import { GraphToolbar } from "./GraphToolbar.js";
import { GraphRail } from "./GraphRail.js";
import {
  GraphControlDock,
  GraphEdgeTooltip,
  GraphModeBar,
  GraphTimeLapseStrip,
} from "./GraphStageChrome.js";
import { GraphMinimap } from "./minimap.js";
import "./GraphView.css";

export function GraphView({ client, items, onNodeClick, local }: NodeCollectionProps & {
  /** Neighborhood scope (the right-rail local-graph card). */
  local?: { anchorId: string; depth: number; onDepthChange?: ((depth: number) => void) | undefined } | undefined;
}) {
  const prefsSurface = local !== undefined ? "local" : "full";
  const [initialPrefsLoad] = useState(() => loadPrefs(prefsSurface));
  const [prefs, setPrefs] = useState<GraphPrefs>(initialPrefsLoad.prefs);
  /**
   * False when the stored bag is a versioned envelope from a NEWER build —
   * fail closed: run on defaults and never write back over it.
   */
  const persistPrefsRef = useRef(initialPrefsLoad.persist);
  /**
   * The rail's expanded section (session-local): which NodeViewSection is
   * open — the chips open the rail onto their section. Both collapsed
   * (null) is a valid resting state; the rail itself stays open.
   */
  const [railSection, setRailSection] = useState<"selection" | "colors" | null>(null);
  /** The Selection section wrapper — the Selected chip scrolls to it. */
  const selectionSectionRef = useRef<HTMLDivElement | null>(null);
  const [hover, setHover] = useState<GraphHover>(null);
  /** The multi-selection (the v1 register: click toggles, list is reorderable). */
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  /** Time-lapse chrome — session-local, like pause (never persisted). */
  const [timeLapseOpen, setTimeLapseOpen] = useState(false);
  const [timeLapsePlaying, setTimeLapsePlaying] = useState(false);
  const [timeLapsePos, setTimeLapsePos] = useState(0);
  const [timeLapseEdges, setTimeLapseEdges] = useState(true);

  const anchorId = local?.anchorId;
  const depth = local?.depth;

  const { topology, scope } = useGraphTopology({ client, anchorId, depth, items });

  // Settings persistence (device-local, never an op): the versioned
  // envelope — a legacy marker-key bag lands here re-shaped after its
  // one-time load migration. Suppressed entirely while the stored bag is a
  // NEWER build's envelope (fail closed, never overwrite).
  useEffect(() => {
    if (!persistPrefsRef.current) return;
    const timer = setTimeout(() => {
      const { paused: _paused, ...persisted } = prefs;
      writeDeviceSetting(PREFS_KEY(prefsSurface), { version: PREFS_VERSION, prefs: persisted });
    }, 400);
    return () => clearTimeout(timer);
  }, [prefs, prefsSurface]);

  // Browser tab title for the FULL-SURFACE graph only: name the tab on
  // mount, restore the previous title on unmount. The string matches the
  // app shell's one-writer rule (App tabTitle names the graph hub
  // identically). The embedded local-graph card (right rail) and a hosted
  // collection scope must never touch the title — the host page names the
  // tab.
  useEffect(() => {
    if (local !== undefined || items !== undefined) return;
    const previous = document.title;
    document.title = "Graph - Notees";
    return () => {
      document.title = previous;
    };
  }, [local, items]);

  /**
   * The display-shaping settings — field-level deps so unrelated prefs
   * (pause, radius, …) never rebuild the GL stack. layoutMode rides here
   * too: force ↔ fixed is a different pipeline, rebuilt on the switch.
   */
  const settings: GraphSettings = useMemo(
    () => ({
      showClasses: prefs.showClasses,
      journalYear: prefs.journalYear,
      journalMonth: prefs.journalMonth,
      journalDay: prefs.journalDay,
      showSystemPages: prefs.showSystemPages,
      showOrphans: prefs.showOrphans,
      families: prefs.families,
      semanticTopK: prefs.semanticTopK,
      semanticMinWeight: prefs.semanticMinWeight,
    }),
    [
      prefs.showClasses,
      prefs.journalYear,
      prefs.journalMonth,
      prefs.journalDay,
      prefs.showSystemPages,
      prefs.showOrphans,
      prefs.families,
      prefs.semanticTopK,
      prefs.semanticMinWeight,
    ],
  );

  const display = useMemo(
    () => (topology === null ? null : applyGraphSettings(topology, settings, scope)),
    [topology, settings, scope],
  );

  /**
   * The renderer's edge set spans EVERY family: the Visibility chips gate
   * families in the renderer (the family mask), not in the topology, so
   * hovering a node can reveal its switched-off edges — the owner's
   * "hovering should always show its edges, even when currently set to not
   * visible". Physics still rides the family-filtered `display` (a hidden
   * family keeps exerting its springs — visibility never re-layouts).
   */
  const displayAllFamilies = useMemo(
    () =>
      topology === null
        ? null
        : applyGraphSettings(topology, { ...settings, families: ALL_FAMILIES_ON }, scope),
    [topology, settings, scope],
  );

  const counts = display === null ? null : graphCounts(display);

  /** The time-lapse range across ALL displayed nodes (the scrubber maps onto it). */
  const createdRange = useMemo(() => {
    if (display === null) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const node of display.nodes) {
      const sec = Date.parse(node.createdAt) / 1000;
      if (Number.isFinite(sec)) {
        min = Math.min(min, sec);
        max = Math.max(max, sec);
      }
    }
    return min <= max ? { min, max } : null;
  }, [display]);

  /**
   * The GL-stack ownership signature: workspace + layout mode + the node-id
   * set. Edge-only display changes (link-family toggles, the semantic
   * sliders) leave it unchanged — the stage's lifecycle effect stays put and
   * the incremental effect pushes the new edges into the LIVE engine and
   * renderer. No teardown, no fresh worker, no warm-up, no blank.
   */
  const nodeSetSig = useMemo(
    () =>
      display === null
        ? null
        : `${client.getWorkspaceId()}|${prefs.layoutMode}|${display.nodes.map((n) => n.id).join(",")}`,
    [display, client, prefs.layoutMode],
  );

  // Color groups evaluation (first match wins). The ONLY painting mechanism
  // since the retired per-class color list
  // migrated one-time into groups below. Async — the worker client's query
  // runner is async. The *Self conditions anchor at the local card's
  // neighborhood page; the full surface has no single host, so it offers no
  // Self mode.
  const colorGroupSelfId =
    local !== undefined ? containingPageIdOf(client, local.anchorId) : undefined;
  const [groupColors, setGroupColors] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!prefs.colorGroupsOn || prefs.colorGroups.length === 0) {
      setGroupColors(new Map());
      return;
    }
    let cancelled = false;
    void evaluateColorGroups(client, prefs.colorGroups, resolveCssColor, colorGroupSelfId).then((colors) => {
      if (!cancelled) setGroupColors(colors);
    });
    return () => {
      cancelled = true;
    };
  }, [client, prefs.colorGroupsOn, prefs.colorGroups, colorGroupSelfId]);

  /** Query groups sort — the list order IS the first-match-wins priority. */
  const moveColorGroup = (fromIndex: number, toIndex: number): void => {
    setPrefs((prev) => {
      const next = [...prev.colorGroups];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      return { ...prev, colorGroups: next };
    });
  };

  // The one-time load migrations, run per device on mount (the debounced
  // prefs write lands the migrated shape back in the device store):
  //   1. persisted color groups may still hold pre-AST legacy rows (text-DSL
  //      strings) — parse through the DSL parser and re-persist as ASTs;
  //   2. the retired per-class color list (colors
  //      unify on query groups) converts each entry into a class-matching
  //      color group appended AFTER the existing groups, and the list clears.
  // Already-migrated stores pass through untouched.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (migratedRef.current) return;
    migratedRef.current = true;
    setPrefs((prev) => {
      let colorGroups = prev.colorGroups;
      if (colorGroups.some((group) => isLegacyColorGroup(group))) {
        colorGroups = colorGroups.map((group) => migrateColorGroup(client, group));
      }
      if (prev.classColors.length > 0) {
        const fromClassColors: GraphColorGroup[] = prev.classColors.map((entry) => ({
          id: crypto.randomUUID(),
          label: client.getDisplayName(entry.classId) ?? "",
          color: entry.color,
          ast: {
            type: "group",
            logic: "and",
            children: [
              {
                type: "member",
                family: "class",
                op: "in",
                target: { mode: "ids", ids: [entry.classId] },
              },
            ],
          } as Group,
        }));
        colorGroups = [...colorGroups, ...fromClassColors];
      }
      if (colorGroups === prev.colorGroups) return prev;
      return { ...prev, colorGroups, classColors: [] };
    });
  }, [client]);

  // The rail toggle register: a chip opens the rail onto its section; the
  // Selected chip also scrolls its section into view (the rail scrolls when
  // both sections are tall). jsdom has no scrollIntoView — feature-gated.
  useEffect(() => {
    if (!prefs.railOpen || railSection !== "selection") return;
    const section = selectionSectionRef.current;
    if (section !== null && typeof section.scrollIntoView === "function") {
      section.scrollIntoView({ block: "nearest" });
    }
  }, [prefs.railOpen, railSection]);

  // ── The stage + interactions layers ─────────────────────────────────────────
  const hoveredNodeId = hover !== null && hover.kind === "node" ? hover.id : null;
  const { handles, glError, awaitingFirstFrame } = useGraphStage({
    client,
    display,
    displayAllFamilies,
    nodeSetSig,
    groupColors,
    hoveredNodeId,
    selectedIds,
    paused: prefs.paused,
    layoutMode: prefs.layoutMode,
    families: prefs.families,
    nodeSize: prefs.nodeSize,
    baseNodeRadius: prefs.baseNodeRadius,
    linkDirection: prefs.linkDirection,
    preset: prefs.preset,
    centralGravityOn: prefs.centralGravityOn,
    linkCountAttraction: prefs.linkCountAttraction,
    massAccumulation: prefs.massAccumulation,
    clustering: prefs.clustering,
    clusterSeparation: prefs.clusterSeparation,
    timeLapseOpen,
    timeLapsePlaying,
    timeLapsePos,
    timeLapseEdges,
    createdRange,
    setTimeLapsePos,
    setTimeLapsePlaying,
  });
  const interactions = useGraphInteractions({
    handles,
    display,
    selectedIds,
    setSelectedIds,
    setHover,
    onNodeClick,
  });

  // ── Selection + rail helpers ─────────────────────────────────────────────────
  const moveSelectionItem = (fromIndex: number, toIndex: number): void =>
    setSelectedIds((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      return next;
    });

  const patch = (partial: Partial<GraphPrefs>): void =>
    setPrefs((prev) => ({ ...prev, ...partial }));

  /**
   * The rail toggle register (the top-bar chips): a chip opens the rail
   * onto its section; clicking the active section's chip again closes the
   * rail. The Selected chip additionally scrolls to its section (effect).
   */
  const openRailSection = (section: "selection" | "colors"): void => {
    patch({ railOpen: true });
    setRailSection(section);
  };
  const toggleColorsRail = (): void => {
    if (!prefs.railOpen) openRailSection("colors");
    else if (railSection === "colors") patch({ railOpen: false });
    else setRailSection("colors");
  };
  const toggleSelectionRail = (): void => {
    if (!prefs.railOpen) openRailSection("selection");
    else if (railSection === "selection") patch({ railOpen: false });
    else setRailSection("selection");
  };

  const toggleTimeLapse = (): void => {
    if (timeLapseOpen) {
      setTimeLapseOpen(false);
      setTimeLapsePlaying(false);
    } else {
      setTimeLapsePos(0);
      setTimeLapsePlaying(false);
      setTimeLapseOpen(true);
    }
  };

  /**
   * The filtered-out empty state's reset affordance: back to the shipped
   * defaults (every family on, classes and orphans visible, the journal
   * levels and the semantic defaults off/on per DEFAULT_GRAPH_SETTINGS).
   * Scoped collections (the registry mode) offer no reset — the scope is the
   * collection, not a user-toggled filter.
   */
  const resetFilters = (): void =>
    patch({
      showClasses: DEFAULT_GRAPH_SETTINGS.showClasses,
      journalYear: DEFAULT_GRAPH_SETTINGS.journalYear,
      journalMonth: DEFAULT_GRAPH_SETTINGS.journalMonth,
      journalDay: DEFAULT_GRAPH_SETTINGS.journalDay,
      showSystemPages: DEFAULT_GRAPH_SETTINGS.showSystemPages,
      showOrphans: DEFAULT_GRAPH_SETTINGS.showOrphans,
      families: { ...DEFAULT_GRAPH_SETTINGS.families },
    });

  // ── Render ─────────────────────────────────────────────────────────────────
  if (display === null || counts === null) {
    return (
      <div className="nt-graph nt-graph--loading">
        <LoadingScreen fullscreen={false} label="Projecting the workspace topology…" />
      </div>
    );
  }

  if (glError !== null) {
    // One honest register: the graph renderer
    // failed — say what actually happened (a shader compile/link failure on
    // strict linkers, or the browser denying the GPU backend).
    const shaderFailure = /shader|link|compile/i.test(glError);
    return (
      <div className="nt-graph nt-graph--error">
        <EmptyState
          title="Graph renderer failed"
          description={
            shaderFailure
              ? `The graph shaders failed to build in this browser. (${glError})`
              : `The graph could not start its renderer in this browser. (${glError})`
          }
        />
      </div>
    );
  }

  /**
   * The reference empty surfaces: an empty workspace (the full surface
   * only — a local neighborhood always has its anchor), an empty
   * neighborhood (names the depth), and everything-filtered-out on the
   * full surface (carries the reset). An empty display renders INSTEAD of
   * the stage: no canvas mounts, so no renderer initializes on a graph
   * with nothing to draw.
   */
  const graphEmpty = display.nodes.length === 0;
  const nothingToGraph = local === undefined && topology !== null && topology.nodes.length === 0;

  /** The layout mode bar (the v1 register): a transparent dock centered at
   *  the bottom edge of the stage, overlaying the graph. The time-lapse
   *  toggle rides the same bar; its timeline strip opens just above. */
  const modeBar = (
    <GraphModeBar
      layoutMode={prefs.layoutMode}
      onLayoutModeChange={(mode) => patch({ layoutMode: mode })}
      timeLapseOpen={timeLapseOpen}
      onToggleTimeLapse={toggleTimeLapse}
    />
  );

  /** The time-lapse timeline strip (just above the mode bar). */
  const timeLapseStrip = timeLapseOpen && (
    <GraphTimeLapseStrip
      playing={timeLapsePlaying}
      pos={timeLapsePos}
      edges={timeLapseEdges}
      onTogglePlaying={() => setTimeLapsePlaying((playing) => !playing)}
      onScrub={(value) => {
        setTimeLapsePlaying(false);
        setTimeLapsePos(value);
      }}
      onEdgesChange={setTimeLapseEdges}
      onClose={() => {
        setTimeLapseOpen(false);
        setTimeLapsePlaying(false);
      }}
    />
  );

  /** The rail itself (full surface only): kit Card + the two sections. */
  const railOpenFull = local === undefined && prefs.railOpen;
  const rail = railOpenFull ? (
    <GraphRail
      client={client}
      railSection={railSection}
      onRailSectionChange={setRailSection}
      selectedIds={selectedIds}
      setSelectedIds={setSelectedIds}
      moveSelectionItem={moveSelectionItem}
      prefs={prefs}
      patch={patch}
      moveColorGroup={moveColorGroup}
      colorGroupSelfId={colorGroupSelfId}
      selectionSectionRef={selectionSectionRef}
    />
  ) : null;

  return (
    <div className={railOpenFull ? "nt-graph nt-graph--rail-open" : "nt-graph"}>
      <GraphToolbar
        prefs={prefs}
        patch={patch}
        counts={counts}
        local={local}
        selectedCount={selectedIds.length}
        railSection={railSection}
        onToggleSelectionRail={toggleSelectionRail}
        onToggleColorsRail={toggleColorsRail}
      />
      <div className="nt-graph__main">
      {nothingToGraph || graphEmpty ? (
        <div className="nt-graph__stage nt-graph__stage--empty">
          {nothingToGraph ? (
            <EmptyState
              title="Nothing to graph yet"
              description="Add pages and blocks to see how they connect."
            />
          ) : scope !== undefined ? (
            <EmptyState
              title="Nothing to map in this collection"
              description="The scoped map draws the links among the collection's own items — none survive the scope and the visibility filters."
            />
          ) : local !== undefined ? (
            <EmptyState
              title={`No connected nodes within ${local.depth} ${local.depth === 1 ? "level" : "levels"}`}
              description="Try increasing the levels to see more connections."
            />
          ) : (
            <EmptyState
              title="All nodes hidden by filters"
              description="Adjust visibility filters or reset them to see the graph."
              {...(scope === undefined
                ? { actionLabel: "Reset filters", onAction: resetFilters }
                : {})}
            />
          )}
          {modeBar}
          {timeLapseStrip}
        </div>
      ) : (
      <div
        className="nt-graph__stage"
        ref={handles.containerRef}
        tabIndex={0}
        onKeyDown={interactions.onStageKeyDown}
        onPointerDown={(event) => {
          // The canvas itself owns drag/pan; chrome clicks keep their focus.
          if (event.target === handles.canvasRef.current) {
            event.currentTarget.focus();
            // Pointer-driven focus must not wear the keyboard accent ring
            // (some browsers match :focus-visible on a programmatic focus
            // after a click) — cleared on the first keydown below.
            event.currentTarget.dataset.pointerFocus = "true";
          }
        }}
        onKeyDownCapture={(event) => {
          // Keyboard use restores the ring (the attribute suppresses it).
          delete event.currentTarget.dataset.pointerFocus;
        }}
      >
        {modeBar}
        {timeLapseStrip}
        <GraphControlDock
          layoutMode={prefs.layoutMode}
          paused={prefs.paused}
          hasSelection={selectedIds.length > 0}
          onRecenter={interactions.recenter}
          onTogglePaused={() => patch({ paused: !prefs.paused })}
          onZoom={interactions.zoomBy}
          onFocus={interactions.focusSelection}
        />
        <canvas
          ref={handles.canvasRef}
          className="nt-graph__canvas"
          onPointerDown={interactions.onPointerDown}
          onPointerMove={interactions.onPointerMove}
          onPointerUp={interactions.onPointerUp}
          onWheel={interactions.onWheel}
          onDoubleClick={interactions.onDoubleClick}
        />
        <canvas ref={handles.labelCanvasRef} className="nt-graph__labels" aria-hidden="true" />
        {local === undefined && (
          <canvas
            ref={handles.minimapCanvasRef}
            className="nt-graph__minimap"
            width={200}
            height={140}
            aria-label="Graph minimap"
            onWheel={(event) => {
              // Scroll-to-zoom with the main canvas's exact math: the world
              // point under the cursor (via the minimap's own linear map)
              // stays put. Pinch (ctrlKey) behaves the same as the main wheel.
              const rect = event.currentTarget.getBoundingClientRect();
              const world = GraphMinimap.screenToWorld(
                ((event.clientX - rect.left) / rect.width) * event.currentTarget.width,
                ((event.clientY - rect.top) / rect.height) * event.currentTarget.height,
                event.currentTarget.width,
                event.currentTarget.height,
                handles.frameRef.current,
                handles.cameraRef.current,
              );
              handles.cameraRef.current = zoomAtWorldPoint(
                handles.cameraRef.current,
                world.x,
                world.y,
                wheelZoomFactor(event.deltaY),
              );
            }}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              const rect = event.currentTarget.getBoundingClientRect();
              const world = GraphMinimap.screenToWorld(
                ((event.clientX - rect.left) / rect.width) * event.currentTarget.width,
                ((event.clientY - rect.top) / rect.height) * event.currentTarget.height,
                event.currentTarget.width,
                event.currentTarget.height,
                handles.frameRef.current,
                handles.cameraRef.current,
              );
              interactions.onMinimapNavigate(world.x, world.y);
            }}
            onPointerMove={(event) => {
              if (event.buttons !== 1) return;
              const rect = event.currentTarget.getBoundingClientRect();
              const world = GraphMinimap.screenToWorld(
                ((event.clientX - rect.left) / rect.width) * event.currentTarget.width,
                ((event.clientY - rect.top) / rect.height) * event.currentTarget.height,
                event.currentTarget.width,
                event.currentTarget.height,
                handles.frameRef.current,
                handles.cameraRef.current,
              );
              interactions.onMinimapNavigate(world.x, world.y);
            }}
          />
        )}
        {hover !== null && hover.kind === "edge" && (
          <GraphEdgeTooltip edge={hover.edge} x={hover.x} y={hover.y} client={client} />
        )}
        {/* The loading overlay covers the stage between "topology projected"
            and "first pixels" — the worker's warm-up fast-forwards the layout
            to settled before the first frame, which takes seconds at large
            node counts. It clears the moment the first real frame lands. */}
        {awaitingFirstFrame && (
          <div className="nt-graph__stage-loading">
            <LoadingScreen fullscreen={false} label="Warming up the layout…" />
          </div>
        )}
      </div>
      )}
      {rail}
      </div>
    </div>
  );
}

registerView({
  id: "graph",
  label: "Graph",
  icon: "mdi-graph-outline",
  component: GraphView,
  tier: "secondary",
  // Availability: a collection offers the map only when it carries links to
  // draw — a link-less or empty collection gets no dead option.
  availability: (ctx) => ctx.linkedItemCount >= 1,
  capabilities: {},
});
