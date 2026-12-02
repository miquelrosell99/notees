/**
 * useGraphInteractions — the interactions layer: the pointer, wheel, and
 * keyboard register over the stage's handles. Dragging and selecting are
 * separate gestures (a click toggles, a drag never does); the wheel zooms
 * cursor-anchored; the keyboard surface is stage-scoped only (the graph
 * also renders inside the local card on a page, so no window listeners).
 *
 * Sits above the stage (it programs against GraphStageHandles) and below
 * the chrome (the view wires the returned handlers onto the canvases and
 * the stage element). Owns no renderer state of its own — the drag/pan
 * gesture refs are its only locals.
 */

import { useRef, type Dispatch, type SetStateAction } from "react";

import type { GraphEdge, GraphTopology } from "@notees/store";

import {
  bboxForNodes,
  clampZoom,
  fitBoundingBoxCamera,
  panByScreenDelta,
  wheelZoomFactor,
  zoomAtCenter,
  zoomAtWorldPoint,
} from "./cameraMath.js";
import type { GraphStageHandles } from "./useGraphStage.js";

/** The hover state the view holds: a node (accent neighborhood + nudged
 *  label) or an edge (the kind/weight/evidence tooltip). */
export type GraphHover =
  | { kind: "node"; id: string; x: number; y: number }
  | { kind: "edge"; edge: GraphEdge; x: number; y: number }
  | null;

export interface GraphInteractionsInput {
  handles: GraphStageHandles;
  display: GraphTopology | null;
  selectedIds: string[];
  setSelectedIds: Dispatch<SetStateAction<string[]>>;
  setHover: Dispatch<SetStateAction<GraphHover>>;
  onNodeClick: ((nodeId: string) => void) | undefined;
}

export interface GraphInteractions {
  onPointerDown: (event: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLCanvasElement>) => void;
  onWheel: (event: React.WheelEvent<HTMLCanvasElement>) => void;
  onDoubleClick: (event: React.MouseEvent<HTMLCanvasElement>) => void;
  onStageKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  zoomBy: (direction: 1 | -1) => void;
  focusSelection: () => void;
  recenter: () => void;
  onMinimapNavigate: (worldX: number, worldY: number) => void;
}

export function useGraphInteractions(input: GraphInteractionsInput): GraphInteractions {
  const { handles, display, selectedIds, setSelectedIds, setHover, onNodeClick } = input;
  const {
    canvasRef,
    rendererRef,
    engineRef,
    cameraRef,
    frameRef,
    positionsRef,
    dirtyRef,
    timeLapseRef,
    nodeTimesSecRef,
  } = handles;

  const draggingRef = useRef<{ nodeId: string; startX: number; startY: number } | null>(null);
  const panRef = useRef<{ startX: number; startY: number; camX: number; camY: number } | null>(null);

  const toggleSelected = (id: string): void =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]));

  const worldAt = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const canvas = canvasRef.current;
    const renderer = rendererRef.current;
    if (canvas === null || renderer === null) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    return renderer.screenToWorld(
      (event.clientX - rect.left) * dpr,
      (event.clientY - rect.top) * dpr,
    );
  };

  /**
   * Node picking with the time-lapse rule: a node created after the current
   * cutoff is fully hidden on the GL canvas — it must not be hoverable,
   * draggable, or openable either.
   */
  const pickVisibleNode = (worldX: number, worldY: number, radius: number): string | null => {
    const renderer = rendererRef.current;
    if (renderer === null) return null;
    const id = renderer.pickNode(worldX, worldY, radius);
    if (id === null) return null;
    const tl = timeLapseRef.current;
    if (tl.enabled) {
      const created = nodeTimesSecRef.current.get(id);
      if (created !== undefined && created > tl.cutoffSec) return null;
    }
    return id;
  };

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const renderer = rendererRef.current;
    const engine = engineRef.current;
    if (renderer === null) return;
    const world = worldAt(event);
    const nodeId = pickVisibleNode(world.x, world.y, 24 / cameraRef.current.zoom);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (nodeId !== null) {
      // Selection and dragging are separate gestures: the selection toggles
      // only when the pointer comes back up without having moved (a click);
      // a real drag just repositions the node.
      draggingRef.current = { nodeId, startX: event.clientX, startY: event.clientY };
      renderer.setDraggedNode(nodeId);
      engine?.dragStart(nodeId);
      engine?.dragMove(nodeId, world.x, world.y);
    } else {
      panRef.current = {
        startX: event.clientX,
        startY: event.clientY,
        camX: cameraRef.current.x,
        camY: cameraRef.current.y,
      };
    }
  };

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const renderer = rendererRef.current;
    if (renderer === null) return;
    const engine = engineRef.current;
    const world = worldAt(event);
    if (draggingRef.current !== null) {
      // Local override for instant feel (v1); the worker frame lands next tick.
      renderer.overridePosition(draggingRef.current.nodeId, world.x, world.y);
      if (engine !== null) {
        engine.dragMove(draggingRef.current.nodeId, world.x, world.y);
      } else {
        // Fixed layout: drag rides the renderer's position override only.
        const frame = frameRef.current;
        if (frame !== null) {
          const idx = frame.nodeIds.indexOf(draggingRef.current.nodeId);
          if (idx >= 0) {
            frame.positions[idx * 2] = world.x;
            frame.positions[idx * 2 + 1] = world.y;
            dirtyRef.current = true;
          }
        }
      }
      event.currentTarget.style.cursor = "grabbing";
      return;
    }
    if (panRef.current !== null) {
      const dpr = window.devicePixelRatio || 1;
      const dx = (event.clientX - panRef.current.startX) * dpr;
      const dy = (event.clientY - panRef.current.startY) * dpr;
      cameraRef.current.x = panRef.current.camX - dx / cameraRef.current.zoom;
      cameraRef.current.y = panRef.current.camY - dy / cameraRef.current.zoom;
      event.currentTarget.style.cursor = "grabbing";
      return;
    }
    const nodeId = pickVisibleNode(world.x, world.y, 24 / cameraRef.current.zoom);
    const rect = event.currentTarget.getBoundingClientRect();
    const tip = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    event.currentTarget.style.cursor = nodeId !== null ? "pointer" : "grab";
    if (nodeId !== null) {
      setHover({ kind: "node", id: nodeId, ...tip });
      renderer.setHoveredNode(nodeId);
      return;
    }
    const edgeIndex = display === null ? -1 : renderer.pickEdge(world.x, world.y, 10 / cameraRef.current.zoom);
    if (display !== null && edgeIndex >= 0) {
      const edge = display.edges[edgeIndex];
      if (edge !== undefined) {
        setHover({ kind: "edge", edge, ...tip });
        renderer.setHoveredEdge(edgeIndex);
        return;
      }
    }
    setHover(null);
    renderer.setHoveredNode("");
    renderer.setHoveredEdge(-1);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const engine = engineRef.current;
    const renderer = rendererRef.current;
    if (draggingRef.current !== null) {
      const dragged = draggingRef.current.nodeId;
      const moved =
        Math.abs(event.clientX - draggingRef.current.startX) +
        Math.abs(event.clientY - draggingRef.current.startY);
      engine?.dragEnd(dragged);
      renderer?.setDraggedNode(null);
      draggingRef.current = null;
      // An un-dragged click (the pointer never really moved) toggles the node
      // in the selection; a drag ends as a reposition, selection untouched.
      if (moved < 4) {
        const world = worldAt(event);
        const still = pickVisibleNode(world.x, world.y, 24 / cameraRef.current.zoom);
        if (still === dragged) toggleSelected(dragged);
      }
      return;
    }
    if (panRef.current !== null) {
      const moved =
        Math.abs(event.clientX - panRef.current.startX) + Math.abs(event.clientY - panRef.current.startY);
      // A click on empty space clears the selection (the v1 register).
      if (moved < 4) setSelectedIds([]);
    }
    panRef.current = null;
  };

  // v1 navigation: cursor-anchored zoom (world point under the cursor stays
  // put) with the v1 clamp range — shared with the minimap wheel, the dock
  // buttons, and the keyboard shortcuts via cameraMath.
  const onWheel = (event: React.WheelEvent<HTMLCanvasElement>): void => {
    const renderer = rendererRef.current;
    if (renderer === null) return;
    const world = worldAt(event);
    cameraRef.current = zoomAtWorldPoint(
      cameraRef.current,
      world.x,
      world.y,
      wheelZoomFactor(event.deltaY),
    );
  };

  /** Dock/keyboard zoom: anchored at the canvas center (the camera position). */
  const zoomBy = (direction: 1 | -1): void => {
    cameraRef.current = zoomAtCenter(cameraRef.current, direction);
  };

  /** Focus: fit the selection's bounding box (single node → center at 1.5). */
  const focusSelection = (): void => {
    const frame = positionsRef.current;
    const canvas = canvasRef.current;
    if (frame === null || canvas === null || selectedIds.length === 0) return;
    if (selectedIds.length === 1) {
      const idx = frame.nodeIds.indexOf(selectedIds[0]!);
      if (idx < 0) return;
      cameraRef.current = {
        x: frame.positions[idx * 2]!,
        y: frame.positions[idx * 2 + 1]!,
        zoom: clampZoom(1.5),
      };
      return;
    }
    const bbox = bboxForNodes(frame.positions, frame.nodeIds, new Set(selectedIds));
    const dpr = window.devicePixelRatio || 1;
    const fit = fitBoundingBoxCamera(
      bbox,
      canvas.width / dpr,
      canvas.height / dpr,
      60,
    );
    if (fit !== null) cameraRef.current = fit;
  };

  /**
   * The graph surface keyboard register (Obsidian parity): +/- zoom at the
   * canvas center, arrows pan (Shift = 4×), F focuses the selection, R
   * recenters. Stage-scoped only — the graph also renders inside the local
   * card on a page, so no window listeners. Modifiers other than Shift and
   * text-editing targets pass through untouched.
   */
  const onStageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return;
    }
    const step = 60 * (event.shiftKey ? 4 : 1);
    switch (event.key) {
      case "+":
      case "=":
        zoomBy(1);
        event.preventDefault();
        return;
      case "-":
        zoomBy(-1);
        event.preventDefault();
        return;
      case "ArrowLeft":
        cameraRef.current = panByScreenDelta(cameraRef.current, -step, 0);
        event.preventDefault();
        return;
      case "ArrowRight":
        cameraRef.current = panByScreenDelta(cameraRef.current, step, 0);
        event.preventDefault();
        return;
      case "ArrowUp":
        cameraRef.current = panByScreenDelta(cameraRef.current, 0, -step);
        event.preventDefault();
        return;
      case "ArrowDown":
        cameraRef.current = panByScreenDelta(cameraRef.current, 0, step);
        event.preventDefault();
        return;
      default:
        break;
    }
    if (event.key === "f" || event.key === "F") focusSelection();
    else if (event.key === "r" || event.key === "R") recenter();
  };

  const onDoubleClick = (event: React.MouseEvent<HTMLCanvasElement>): void => {
    // v1: double-click opens the node under the cursor and clears the selection.
    const renderer = rendererRef.current;
    if (renderer === null) return;
    const world = worldAt(event);
    const hit = pickVisibleNode(world.x, world.y, 24 / cameraRef.current.zoom);
    if (hit !== null) {
      setSelectedIds([]);
      onNodeClick?.(hit);
    }
  };

  const recenter = (): void => {
    const renderer = rendererRef.current;
    if (renderer === null) return;
    cameraRef.current = renderer.fitToCanvas();
  };

  const onMinimapNavigate = (worldX: number, worldY: number): void => {
    cameraRef.current = { ...cameraRef.current, x: worldX, y: worldY };
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onWheel,
    onDoubleClick,
    onStageKeyDown,
    zoomBy,
    focusSelection,
    recenter,
    onMinimapNavigate,
  };
}
