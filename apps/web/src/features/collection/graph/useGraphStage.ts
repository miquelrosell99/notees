/**
 * useGraphStage — the stage layer: owns the renderer + engine lifecycle and
 * the render loop. The GL-stack ownership rule lives here: the
 * workspace + layout mode + node-id-set signature owns the GL stack; family
 * and edge-only display changes update the LIVE stage (incremental edge
 * push, quiet-or-reheat engine update) without teardown or re-layout.
 *
 * Sits above the topology layer (it consumes the display topologies) and
 * below the interactions layer (it exports the handles the pointer/keyboard
 * handlers program against). Everything renderer-facing flows through here;
 * React state reaches the rAF loop through refs, never through effect
 * teardown.
 */

import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";

import type { GraphEdge, GraphEdgeKind, GraphTopology } from "@notees/store";

import type { AnyClient } from "../types.js";
import {
  LINK_TYPE_IDS,
  edgeMaskForZoom,
  familyMaskForPrefs,
} from "./filter.js";
import { computeFixedLayout, type GraphLayoutMode } from "./layouts.js";
import {
  computeNodeSizing,
  type LinkDirection,
  type NodeSizeMode,
} from "./nodeRadius.js";
import { buildNodeVisuals } from "./nodeVisuals.js";
import { EngineController, type EngineFrame } from "./engineController.js";
import { type RendererEdge } from "./renderer/edgePlan.js";
import { GraphPixiRenderer } from "./renderer/pixiRenderer.js";
import type { GraphRenderer } from "./renderer/graphRenderer.js";
import {
  drawLabels,
  labelSignatureChanged,
  type LabelDrawSignature,
  type LabelFrame,
} from "./renderer/labelCanvas.js";
import { graphTheme } from "./renderer/theme.js";
import { GraphMinimap } from "./minimap.js";
import type { PhysicsPreset } from "./prefs.js";
import { resolveCssColor } from "../../../components/ui/kit/colorPresets.js";

/** Time-lapse playback: min → max over ~20s, then rest. */
const TIME_LAPSE_DURATION_MS = 20_000;

function hexToRgba(hex: string, alpha = 1): [number, number, number, number] | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (match === null) return undefined;
  const rgb = parseInt(match[1]!, 16);
  return [((rgb >> 16) & 0xff) / 255, ((rgb >> 8) & 0xff) / 255, (rgb & 0xff) / 255, alpha];
}

/**
 * The refs the interactions layer (and the view's JSX) program against.
 * Everything else the stage needs stays private to the hook.
 */
export interface GraphStageHandles {
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  labelCanvasRef: RefObject<HTMLCanvasElement | null>;
  minimapCanvasRef: RefObject<HTMLCanvasElement | null>;
  /** Typed as the interface, constructed as the Pixi adapter — the owner
   *  graduation ruling (2026-10-14) made Pixi the only graph renderer; the
   *  GraphRenderer contract stays as the seam. */
  rendererRef: MutableRefObject<GraphRenderer | null>;
  engineRef: MutableRefObject<EngineController | null>;
  cameraRef: MutableRefObject<{ x: number; y: number; zoom: number }>;
  /** The latest position frame (Focus bbox + label/pick passes read it live). */
  frameRef: MutableRefObject<EngineFrame | null>;
  positionsRef: MutableRefObject<{ positions: Float32Array; nodeIds: string[] } | null>;
  dirtyRef: MutableRefObject<boolean>;
  /** Time-lapse mirror readable by the pointer handlers (pick filtering). */
  timeLapseRef: MutableRefObject<{ enabled: boolean; cutoffSec: number }>;
  /** Node creation times, seconds since epoch (id → sec) — the label pass
   *  and the time-lapse pick filter read this live. */
  nodeTimesSecRef: MutableRefObject<Map<string, number>>;
}

export interface GraphStageInput {
  client: AnyClient;
  display: GraphTopology | null;
  displayAllFamilies: GraphTopology | null;
  /** The GL-stack ownership signature (workspace + layout mode + node set). */
  nodeSetSig: string | null;
  groupColors: Map<string, string>;
  /** The hovered NODE id (edge hovers never reach the stage). */
  hoveredNodeId: string | null;
  selectedIds: string[];
  paused: boolean;
  layoutMode: GraphLayoutMode;
  families: Record<GraphEdgeKind, boolean>;
  nodeSize: NodeSizeMode;
  baseNodeRadius: number;
  linkDirection: LinkDirection;
  preset: PhysicsPreset;
  centralGravityOn: boolean;
  linkCountAttraction: boolean;
  massAccumulation: boolean;
  clustering: boolean;
  clusterSeparation: number;
  timeLapseOpen: boolean;
  timeLapsePlaying: boolean;
  timeLapsePos: number;
  timeLapseEdges: boolean;
  createdRange: { min: number; max: number } | null;
  setTimeLapsePos: (pos: number) => void;
  setTimeLapsePlaying: (playing: boolean) => void;
}

export function useGraphStage(input: GraphStageInput): {
  handles: GraphStageHandles;
  glError: string | null;
  awaitingFirstFrame: boolean;
} {
  const {
    client,
    display,
    displayAllFamilies,
    nodeSetSig,
    groupColors,
    hoveredNodeId,
    selectedIds,
    paused,
    layoutMode,
    families,
    nodeSize,
    baseNodeRadius,
    linkDirection,
    preset,
    centralGravityOn,
    linkCountAttraction,
    massAccumulation,
    clustering,
    clusterSeparation,
    timeLapseOpen,
    timeLapsePlaying,
    timeLapsePos,
    timeLapseEdges,
    createdRange,
    setTimeLapsePos,
    setTimeLapsePlaying,
  } = input;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const minimapCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<GraphRenderer | null>(null);
  const engineRef = useRef<EngineController | null>(null);
  const cameraRef = useRef({ x: 0, y: 0, zoom: 0.5 });
  const frameRef = useRef<EngineFrame | null>(null);
  const dirtyRef = useRef(false);
  /** World radius per node — the label pass reads it live (refs, not closures). */
  const idRadiusRef = useRef<Map<string, number>>(new Map());
  const positionsRef = useRef<{ positions: Float32Array; nodeIds: string[] } | null>(null);
  const nodeTimesSecRef = useRef<Map<string, number>>(new Map());
  /** The stamped / unstamped RendererEdge arrays (the Edges toggle swaps). */
  const edgesStampsOnRef = useRef<RendererEdge[]>([]);
  const edgesStampsOffRef = useRef<RendererEdge[]>([]);
  const timeLapseRef = useRef<{ enabled: boolean; cutoffSec: number }>({
    enabled: false,
    cutoffSec: 0,
  });
  /** The Edges-toggle mirror — the GL lifecycle re-applies it on rebuild. */
  const timeLapseEdgesRef = useRef(true);

  // Loop-visible mirrors — hover/selection/prefs must NOT rebuild the GL stack.
  const loopStateRef = useRef<{ hovered: string | null; selected: string[]; paused: boolean }>({
    hovered: null,
    selected: [],
    paused: false,
  });
  const layoutModeRef = useRef<GraphLayoutMode>("force");
  /** The Visibility chips as a renderer family mask — loop-read mirror. */
  const familyMaskRef = useRef(0x7f);
  /**
   * The label pass's display-name map: rebuilt
   * ONLY when the renderer's node-order identity changes or the 60-frame
   * names-cache clear fires — building a fresh Map over ~7k nodes EVERY
   * FRAME was a steady per-frame allocation the GC had to chase.
   */
  const labelNamesRef = useRef<{ order: readonly string[] | null; map: Map<string, string> }>({
    order: null,
    map: new Map(),
  });
  /**
   * The once-per-mount camera fit: the force path never fitted the opening camera — cameraRef starts
   * at the origin zoom 0.5, and a settled layout whose center isn't the origin
   * opened on empty canvas. Fitted on the FIRST engine frame, NEVER reset —
   * a display rebuild (filter toggle, reload) keeps the user's camera, like
   * Obsidian.
   */
  const fitDoneRef = useRef(false);
  /**
   * The label pass idle-skip signature: labels
   * redraw only when a label input changed since the previous frame —
   * camera, position frame, hover, selection, the name map, the time-lapse
   * cut, or the canvas size. Static frames cost nothing (the canvas2d
   * clear + hundreds of shadowed text draws were the main-thread load).
   * NaN seeds guarantee the first frame always draws.
   */
  const labelSigRef = useRef<LabelDrawSignature>({
    camX: NaN, camY: NaN, zoom: NaN,
    frame: null,
    hovered: null,
    selected: null,
    names: null,
    tlEnabled: false, tlCutoff: 0,
    width: 0, height: 0,
  });
  // The stage overlay between "topology shown (counts)" and "first pixels":
  // the engine init + warmup used to leave a blank canvas for seconds ("loading modal overlay"). Ref mirrors the state so the rAF
  // loop can clear it without re-rendering every frame.
  const [awaitingFirstFrame, setAwaitingFirstFrame] = useState(false);
  const awaitingFirstFrameRef = useRef(false);
  const [glError, setGlError] = useState<string | null>(null);
  // Write-only fps tick: the loop's once-a-second setState (a per-second
  // chrome re-render) — preserved verbatim from the pre-split view.
  const [, setFps] = useState(0);
  /** The signature the live renderer+engine stack was built for. */
  const glStackSigRef = useRef<string | null>(null);
  /** Set by the lifecycle rebuild; the incremental effect skips that pass. */
  const glJustRebuiltRef = useRef(false);
  /** Edge count behind the live engine — drives the quiet/reheat choice. */
  const edgeCountRef = useRef(0);

  const handles: GraphStageHandles = {
    containerRef,
    canvasRef,
    labelCanvasRef,
    minimapCanvasRef,
    rendererRef,
    engineRef,
    cameraRef,
    frameRef,
    positionsRef,
    dirtyRef,
    timeLapseRef,
    nodeTimesSecRef,
  };

  // Keep the loop mirrors current without re-running the GL lifecycle.
  useEffect(() => {
    loopStateRef.current.paused = paused;
    engineRef.current?.setPaused(paused);
  }, [paused]);
  useEffect(() => {
    layoutModeRef.current = layoutMode;
  }, [layoutMode]);
  useEffect(() => {
    // The chips gate the renderer's FAMILY mask (ambient authority — a node
    // hover reveals its incident edges through it, an edge hover never).
    familyMaskRef.current = familyMaskForPrefs(families);
  }, [families]);
  useEffect(() => {
    loopStateRef.current.selected = selectedIds;
    rendererRef.current?.setSelectedNodes(selectedIds);
  }, [selectedIds]);
  useEffect(() => {
    loopStateRef.current.hovered = hoveredNodeId;
  }, [hoveredNodeId]);

  // Hover change → the renderer's neighborhood highlight (flag rewrite once
  // per change, never per frame), painted in the app's current accent — the
  // theme cache re-resolves on data-accent flips. The hovered node's label
  // (nudged, always-on) is the identifier; there is no hover tooltip box.
  const hoverRef = useRef<string | null>(null);
  useEffect(() => {
    if (hoveredNodeId !== hoverRef.current) {
      rendererRef.current?.setHoverNeighborhood(hoveredNodeId, graphTheme().accent);
      hoverRef.current = hoveredNodeId;
    }
  }, [hoveredNodeId]);
  // Unmount only: restore the renderer's neutral (no-neighborhood) state.
  useEffect(
    () => () => {
      rendererRef.current?.setHoverNeighborhood(null);
    },
    [],
  );

  // Time-lapse drive: mirror the cutoff for the pick/label passes and set
  // the renderer's time uniforms. Scrubbing only moves uniforms — no repack.
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer === null) return;
    if (!timeLapseOpen || createdRange === null) {
      timeLapseRef.current = { enabled: false, cutoffSec: 0 };
      renderer.setTimeLapse(false, 0);
      return;
    }
    const cutoffSec =
      createdRange.min + ((createdRange.max - createdRange.min) * timeLapsePos) / 100;
    timeLapseRef.current = { enabled: true, cutoffSec };
    renderer.setTimeLapse(true, cutoffSec);
  }, [timeLapseOpen, timeLapsePos, createdRange]);

  // The Edges toggle: off = edges WITHOUT stamps (static at full opacity);
  // on = the topology-derived stamped array. The GL lifecycle effect
  // (declared below) re-applies the same choice on every rebuild — the
  // toggle only needs to reach the CURRENT renderer here.
  useEffect(() => {
    timeLapseEdgesRef.current = timeLapseEdges;
    rendererRef.current?.setEdges(
      timeLapseEdges ? edgesStampsOnRef.current : edgesStampsOffRef.current,
    );
  }, [timeLapseEdges]);

  // Playback: animate the cutoff from the current position to max over
  // ~20s, then rest. The simulation pause is independent of this.
  useEffect(() => {
    if (!timeLapseOpen || !timeLapsePlaying || createdRange === null) return;
    let raf = 0;
    const from = timeLapsePos;
    const start = performance.now();
    const tick = (): void => {
      const elapsed = performance.now() - start;
      const next = Math.min(100, from + (elapsed / TIME_LAPSE_DURATION_MS) * 100);
      setTimeLapsePos(next);
      if (next >= 100) {
        setTimeLapsePlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // timeLapsePos is read at play start; re-running per tick would restart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeLapsePlaying, timeLapseOpen, createdRange]);

  // ── Node sizing + visuals: live, no GL rebuild ────────────────────────────
  // Radii and colors recompute whenever a driver changes and ride
  // renderer.setNodeVisuals (the renderer repacks on the next frame).
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer === null || display === null) return;
    const { radii } = computeNodeSizing(
      display,
      nodeSize,
      baseNodeRadius,
      linkDirection,
    );
    idRadiusRef.current = radii;
    renderer.setNodeVisuals(
      display.nodes.map((node) => node.id),
      buildNodeVisuals(
        display,
        radii,
        groupColors,
        hexToRgba,
        resolveCssColor,
      ),
    );
  }, [display, nodeSize, baseNodeRadius, linkDirection, groupColors]);

  useEffect(() => {
    if (display === null || nodeSetSig === null) return;
    const canvas = canvasRef.current;
    const labelCanvas = labelCanvasRef.current;
    const container = containerRef.current;
    if (canvas === null || labelCanvas === null || container === null) return;

    awaitingFirstFrameRef.current = true;
    setAwaitingFirstFrame(true);

    const renderer: GraphRenderer = new GraphPixiRenderer({
      defaultRadius: 8,
      edgeWidth: 0.8,
    });
    try {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.floor(container.clientWidth * dpr));
      canvas.height = Math.max(1, Math.floor(container.clientHeight * dpr));
      labelCanvas.width = canvas.width;
      labelCanvas.height = canvas.height;
      renderer.init(canvas);
    } catch (error) {
      setGlError(error instanceof Error ? error.message : String(error));
      return;
    }
    rendererRef.current = renderer;
    setGlError(null);

    const theme = graphTheme();

    const { radii, degrees } = computeNodeSizing(
      display,
      nodeSize,
      baseNodeRadius,
      linkDirection,
    );
    idRadiusRef.current = radii;
    const visuals = buildNodeVisuals(
      display,
      radii,
      groupColors,
      hexToRgba,
      resolveCssColor,
    );
    const nodeIds = display.nodes.map((node) => node.id);
    renderer.setNodeVisuals(nodeIds, visuals);

    // Creation times: per-node seconds (index-aligned with the nodeIds just
    // sent) + a per-edge stamp — the edge's own stamp when it has one, else
    // the max of its endpoints' (a synthesized parent/class/co-occurrence
    // edge never appears before both its endpoints).
    const createdSec = new Map<string, number>();
    const secondsByIndex = new Float32Array(display.nodes.length);
    display.nodes.forEach((node, i) => {
      const sec = Date.parse(node.createdAt) / 1000;
      if (Number.isFinite(sec)) {
        createdSec.set(node.id, sec);
        secondsByIndex[i] = sec;
      } else {
        secondsByIndex[i] = -Infinity; // un-stamped: never hidden
      }
    });
    renderer.setNodeTimes(secondsByIndex);
    nodeTimesSecRef.current = createdSec;
    const edgeCreatedSec = (edge: GraphEdge): number | undefined => {
      const endpoints = Math.max(
        createdSec.get(edge.source) ?? -Infinity,
        createdSec.get(edge.target) ?? -Infinity,
      );
      if (edge.createdAt !== null) {
        const own = Date.parse(edge.createdAt) / 1000;
        if (Number.isFinite(own)) return Math.max(own, endpoints);
      }
      return endpoints === -Infinity ? undefined : endpoints;
    };

    const fixedLayout =
      layoutModeRef.current === "force" ? null : computeFixedLayout(layoutModeRef.current, display);

    const engineNodes = display.nodes.map((node) => {
      const fixed = fixedLayout?.get(node.id);
      return {
        nodeUuid: node.id,
        x: fixed?.x,
        y: fixed?.y,
        connectionCount: degrees.get(node.id)?.all ?? 0,
        mass: node.mass,
        pinned: fixed !== undefined,
      };
    });

    const engineEdges = display.edges.map((edge) => ({
      source: edge.source,
      target: edge.target,
      type: edge.kind,
      weight: edge.weight,
    }));
    const renderEdges: RendererEdge[] = (displayAllFamilies ?? display).edges.map((edge) => {
      const createdAt = edgeCreatedSec(edge);
      return {
        source: edge.source,
        target: edge.target,
        linkType: LINK_TYPE_IDS[edge.kind],
        // exactOptionalPropertyTypes: omit the key entirely when un-stamped.
        ...(createdAt !== undefined ? { createdAt } : {}),
        // Semantic/temporal ride the weight-scaled width; the structural web
        // rides a 1.5 floor — at the hairline default a long edge compressed
        // to one pixel by the fit-zoom vanished against the night ground.
        ...(edge.kind === "semantic" || edge.kind === "temporal"
          ? { width: 0.7 + Math.min(2.1, edge.weight * 0.3) }
          : { width: 1.5 }),
        color:
          edge.kind === "semantic" || edge.kind === "temporal"
            ? ([...theme.semanticEdge, 0.55] as [number, number, number, number])
            : // 0.8, not half: at 0.5 the structural web washed into the night
              // ground — edges existed per the counter but not to the eye.
              ([...theme.edgeDefault, 0.8] as [number, number, number, number]),
      };
    });
    edgesStampsOnRef.current = renderEdges;
    // The Edges=off time-lapse variant: same topology, no stamps (static).
    edgesStampsOffRef.current = renderEdges.map(({ createdAt: _stamp, ...rest }) => rest);
    // Re-apply the session-local time-lapse state on the FRESH renderer
    // (the driving effects above ran against the pre-rebuild instance):
    // the cutoff + the Edges=off edge variant survive topology reloads.
    renderer.setEdges(
      timeLapseEdgesRef.current ? edgesStampsOnRef.current : edgesStampsOffRef.current,
    );
    if (timeLapseRef.current.enabled) {
      renderer.setTimeLapse(true, timeLapseRef.current.cutoffSec);
    }

    if (fixedLayout === null) {
      const engine = new EngineController((frame) => {
        frameRef.current = frame;
        dirtyRef.current = true;
      });
      engineRef.current = engine;
      // Every open is a fresh, deterministic unfold: the seed is fixed and
      // the worker's warm-up fast-forwards to settled before the first
      // frame, so the first paint is the finished map (no position cache —
      // manual arrangements are session-local, Obsidian-style).
      engine.init(
        engineNodes.map(({ nodeUuid, x, y, connectionCount, mass, pinned }) => ({
          nodeUuid,
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          connectionCount,
          mass,
          pinned,
        })),
        engineEdges,
        {
          preset,
          centralGravity: centralGravityOn ? 30 : 0,
          linkCountAttraction,
          massAccumulation,
          clustering,
          clusterSeparation,
        },
      );
      engine.setPaused(loopStateRef.current.paused);
    } else {
      // Fixed radial layout: the computed positions ARE the frame — no
      // engine, physics chrome hidden, drag overrides the renderer only.
      const order = engineNodes.map((n) => n.nodeUuid);
      const positions = new Float32Array(order.length * 2);
      for (let i = 0; i < order.length; i++) {
        const p = fixedLayout.get(order[i]!) ?? { x: 0, y: 0 };
        positions[i * 2] = p.x;
        positions[i * 2 + 1] = p.y;
      }
      frameRef.current = { positions, nodeIds: order, nodeCount: order.length, energy: 0, ticks: 0, settled: true };
      positionsRef.current = { positions, nodeIds: order };
      dirtyRef.current = true;
      engineRef.current = null;
      const fit = renderer.fitToCanvas();
      cameraRef.current = fit;
    }

    // Mark the stack's ownership: the next effect pass with the SAME
    // signature (edge-only display change) rides the incremental updater;
    // a different signature tears this down via the cleanup as before.
    glStackSigRef.current = nodeSetSig;
    glJustRebuiltRef.current = true;
    edgeCountRef.current = engineEdges.length;

    const resizeObserver = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.floor(container.clientWidth * dpr));
      canvas.height = Math.max(1, Math.floor(container.clientHeight * dpr));
      labelCanvas.width = canvas.width;
      labelCanvas.height = canvas.height;
      renderer.resize(canvas.width, canvas.height);
    });
    resizeObserver.observe(container);

    let raf = 0;
    let frames = 0;
    let fpsWindowStart = performance.now();
    const namesCache = new Map<string, string>();
    const nameOf = (id: string): string => {
      let name = namesCache.get(id);
      if (name === undefined) {
        name = client.getDisplayName(id) ?? id;
        namesCache.set(id, name);
      }
      return name;
    };

    const loop = (): void => {
      raf = requestAnimationFrame(loop);
      const frame = frameRef.current;
      if (frame !== null && dirtyRef.current) {
        dirtyRef.current = false;
        renderer.updatePositions(frame.positions, frame.nodeIds);
        positionsRef.current = { positions: frame.positions, nodeIds: frame.nodeIds };
      }
      // Once per mount: frame the graph the moment the first engine frame
      // arrives (the force path never fitted the opening camera — see
      // fitDoneRef). Never re-fits: the user's camera survives rebuilds.
      if (!fitDoneRef.current && frameRef.current !== null) {
        fitDoneRef.current = true;
        cameraRef.current = renderer.fitToCanvas();
      }
      const engine = engineRef.current;
      if (engine !== null && engine.runsOnMainThread && !loopStateRef.current.paused) {
        engine.step();
      }
      const cam = cameraRef.current;
      renderer.setCamera(cam.x, cam.y, cam.zoom);
      renderer.setEdgeMask(edgeMaskForZoom(cam.zoom));
      renderer.setFamilyMask(familyMaskRef.current);
      renderer.render();
      // First real pixels are on the canvas — the stage overlay steps aside.
      // The frame presence matters: the overlay must survive the seconds the
      // worker's warm-up fast-forward takes (it clears on the first REAL
      // frame, not on the first empty rAF tick — a blank stage with a stray
      // dot was the old opening).
      if (awaitingFirstFrameRef.current && frame !== null) {
        awaitingFirstFrameRef.current = false;
        setAwaitingFirstFrame(false);
      }

      const lctx = labelCanvas.getContext("2d");
      if (lctx !== null) {
        if (frames % 60 === 0) {
          namesCache.clear();
          labelNamesRef.current.order = null; // force the name map rebuild
        }
        const nodeOrder = renderer.nodeOrder;
        if (labelNamesRef.current.order !== nodeOrder) {
          labelNamesRef.current = {
            order: nodeOrder,
            map: new Map(nodeOrder.map((id) => [id, nameOf(id)])),
          };
        }
        const tl = timeLapseRef.current;
        const selected = loopStateRef.current.selected;
        const nextSig: LabelDrawSignature = {
          camX: cam.x, camY: cam.y, zoom: cam.zoom,
          frame,
          hovered: loopStateRef.current.hovered,
          selected,
          names: labelNamesRef.current.map,
          tlEnabled: tl.enabled, tlCutoff: tl.cutoffSec,
          width: labelCanvas.width, height: labelCanvas.height,
        };
        if (labelSignatureChanged(labelSigRef.current, nextSig)) {
          const labelFrame: LabelFrame = {
            ctx: lctx,
            width: labelCanvas.width,
            height: labelCanvas.height,
            dpr: window.devicePixelRatio || 1,
            zoom: cam.zoom,
            positions: renderer.nodePositions,
            order: nodeOrder,
            names: labelNamesRef.current.map,
            radii: idRadiusRef.current,
            worldToScreen: (wx, wy) => renderer.worldToScreen(wx, wy),
            baseNodeRadius: 8,
            hovered: loopStateRef.current.hovered,
            selected: selected.length > 0 ? selected[selected.length - 1]! : null,
            colors: graphTheme(),
            createdTimes: nodeTimesSecRef.current,
            timeCutoffSec: tl.enabled ? tl.cutoffSec : undefined,
          };
          drawLabels(labelFrame);
          labelSigRef.current = nextSig;
        }
      }

      const minimap = minimapCanvasRef.current;
      if (minimap !== null) {
        const mctx = minimap.getContext("2d");
        if (mctx !== null) {
          GraphMinimap.draw(
            mctx,
            minimap.width,
            minimap.height,
            renderer.nodePositions,
            renderer.nodeOrder,
            cam,
            canvas.width,
            canvas.height,
          );
        }
      }

      frames += 1;
      const now = performance.now();
      if (now - fpsWindowStart >= 1000) {
        setFps(Math.round((frames * 1000) / (now - fpsWindowStart)));
        frames = 0;
        fpsWindowStart = now;
      }
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      engineRef.current?.dispose();
      engineRef.current = null;
      renderer.destroy();
      rendererRef.current = null;
      glStackSigRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeSetSig, client]);

  // ── Display-only updates (the incremental path — no rebuild) ────────────────
  // Edge-shaping changes — link-family toggles, the semantic-detail sliders —
  // leave the node set and the layout mode untouched, so the lifecycle effect
  // above does not re-run (its dep is the node-set signature) and this effect
  // pushes the new edges into the LIVE engine and renderer instead. The old
  // behavior rebuilt everything for a family toggle: renderer teardown +
  // fresh WebGL context, ~10k sprites and ~8k stroked edges re-created on the
  // main thread, and a brand-new worker re-running Louvain + the warm-up —
  // a blank stage and a frozen UI for seconds, all to hide some lines. The
  // engine preserves surviving node positions; a reheat only rides along
  // when edges were ADDED (removed edges only relax tension — the resting
  // layout stays honest without re-animating).
  useEffect(() => {
    if (display === null || nodeSetSig === null || rendererRef.current === null) return;
    if (glJustRebuiltRef.current) {
      // The lifecycle effect just (re)built the stack for this display —
      // it already applied everything; nothing incremental to do.
      glJustRebuiltRef.current = false;
      return;
    }
    if (glStackSigRef.current !== nodeSetSig) return; // node-set change: the lifecycle effect owns it

    const theme = graphTheme();
    const edgeCreatedSec = (edge: GraphEdge): number | undefined => {
      const endpoints = Math.max(
        nodeTimesSecRef.current.get(edge.source) ?? -Infinity,
        nodeTimesSecRef.current.get(edge.target) ?? -Infinity,
      );
      if (edge.createdAt !== null) {
        const own = Date.parse(edge.createdAt) / 1000;
        if (Number.isFinite(own)) return Math.max(own, endpoints);
      }
      return endpoints === -Infinity ? undefined : endpoints;
    };
    const renderEdges: RendererEdge[] = (displayAllFamilies ?? display).edges.map((edge) => {
      const createdAt = edgeCreatedSec(edge);
      return {
        source: edge.source,
        target: edge.target,
        linkType: LINK_TYPE_IDS[edge.kind],
        // exactOptionalPropertyTypes: omit the key entirely when un-stamped.
        ...(createdAt !== undefined ? { createdAt } : {}),
        // Semantic/temporal ride the weight-scaled width; the structural web
        // rides a 1.5 floor — at the hairline default a long edge compressed
        // to one pixel by the fit-zoom vanished against the night ground.
        ...(edge.kind === "semantic" || edge.kind === "temporal"
          ? { width: 0.7 + Math.min(2.1, edge.weight * 0.3) }
          : { width: 1.5 }),
        color:
          edge.kind === "semantic" || edge.kind === "temporal"
            ? ([...theme.semanticEdge, 0.55] as [number, number, number, number])
            : // 0.8, not half: at 0.5 the structural web washed into the night
              // ground — edges existed per the counter but not to the eye.
              ([...theme.edgeDefault, 0.8] as [number, number, number, number]),
      };
    });
    edgesStampsOnRef.current = renderEdges;
    edgesStampsOffRef.current = renderEdges.map(({ createdAt: _stamp, ...rest }) => rest);
    rendererRef.current.setEdges(
      timeLapseEdgesRef.current ? edgesStampsOnRef.current : edgesStampsOffRef.current,
    );
    if (timeLapseRef.current.enabled) {
      rendererRef.current.setTimeLapse(true, timeLapseRef.current.cutoffSec);
    }

    const engine = engineRef.current;
    if (engine !== null) {
      const engineNodes = display.nodes.map((node) => ({
        nodeUuid: node.id,
        // connectionCount is optional and unread by the engine; mass and the
        // pinned flag are the live inputs (force mode pins nothing here).
        mass: node.mass,
        pinned: false,
      }));
      const engineEdges = display.edges.map((edge) => ({
        source: edge.source,
        target: edge.target,
        type: edge.kind,
        weight: edge.weight,
      }));
      engine.setTopology(engineNodes, engineEdges, {
        reheat: engineEdges.length >= edgeCountRef.current,
      });
      edgeCountRef.current = engineEdges.length;
    }
  }, [display, displayAllFamilies, nodeSetSig]);

  // Live physics tuning — no GL rebuild (force layout only).
  useEffect(() => {
    if (layoutMode !== "force") return;
    engineRef.current?.setConfig({
      preset,
      centralGravity: centralGravityOn ? 30 : 0,
      linkCountAttraction,
      massAccumulation,
      clustering,
      clusterSeparation,
    });
  }, [preset, centralGravityOn, linkCountAttraction, massAccumulation, clustering, clusterSeparation, layoutMode]);

  return { handles, glError, awaitingFirstFrame };
}
