/**
 * graph-interactions tests — the pointer / keyboard / time-lapse / hover
 * parity register at the GraphView level, against stubbed renderer + engine
 * adapters (the port boundary: jsdom has no GPU and no Worker; the real
 * adapters are covered by graph-pixi / graph-engine / graph-controller).
 *
 * What this file pins, per register item:
 *  - pointer: node drag lifecycle (dragStart/dragMove/dragEnd + renderer
 *    override, selection untouched), click toggles the selection, a drag
 *    never does, empty-space drag pans and preserves the selection, an
 *    empty click clears it, the wheel zooms cursor-anchored;
 *  - keyboard: +/- zoom at center, arrows pan (Shift = 4x), F focuses the
 *    selection, R recenters, modifier chords and text-editing targets pass
 *    through untouched;
 *  - double-click opens the node and clears the selection;
 *  - hover: node hover drives the accent neighborhood + the hovered-node
 *    channel; edge hover drives the edge channel + the evidence tooltip;
 *  - time-lapse: opening sets the renderer cutoff; a node created after
 *    the cutoff is not hoverable, draggable, selectable, or openable;
 *    scrubbing to max reveals it; the Edges toggle swaps to the
 *    stamp-free edge array; closing restores;
 *  - the node-set signature owns the GL stack: a link-family toggle pushes
 *    edges into the LIVE engine/renderer (no reconstruction), the engine
 *    update reheats only when edges were ADDED, and the renderer keeps the
 *    family-complete edge set (the chips gate the family MASK, never the
 *    topology);
 *  - renderer-failure honesty: the shader-failure and backend-missing
 *    message branches;
 *  - reduced motion starts the simulation paused.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { fireEvent, render, screen } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import {
  GRAPH_ZOOM_FACTOR,
  panByScreenDelta,
  zoomAtCenter,
  zoomAtWorldPoint,
  type GraphCamera,
} from "../src/features/collection/graph/cameraMath.js";
import { LINK_TYPE_IDS } from "../src/features/collection/graph/filter.js";
import { GraphView } from "../src/features/collection/graph/GraphView.js";
import { SEED_INBOX_ID } from "./seeded";

// ─── Adapter stubs (the port boundary) ───────────────────────────────────────

interface RecordedEdge {
  source: string;
  target: string;
  linkType: number;
  createdAt?: number;
}

interface StubEngineFrame {
  positions: Float32Array;
  nodeIds: string[];
  nodeCount: number;
  energy: number;
  ticks: number;
  settled: boolean;
}

const stage = vi.hoisted(() => ({
  renderers: [] as Array<Record<string, unknown>>,
  engines: [] as Array<Record<string, unknown>>,
  pick: { node: null as string | null, edge: -1 },
  fitCamera: { x: 0, y: 0, zoom: 0.5 },
  initError: null as Error | null,
}));

vi.mock("../src/features/collection/graph/renderer/pixiRenderer.js", () => ({
  GraphPixiRenderer: class StubRenderer {
    cameras: GraphCamera[] = [];
    edgesCalls: RecordedEdge[][] = [];
    timeLapseCalls: Array<{ enabled: boolean; cutoffSec: number }> = [];
    selectedCalls: string[][] = [];
    hoveredNodes: string[] = [];
    hoveredEdges: number[] = [];
    neighborhoods: Array<string | null> = [];
    dragged: Array<string | null> = [];
    overrides: Array<{ id: string; x: number; y: number }> = [];
    familyMasks: number[] = [];
    destroyed = false;

    constructor() {
      stage.renderers.push(this as unknown as Record<string, unknown>);
    }
    init(): void {
      if (stage.initError !== null) throw stage.initError;
    }
    destroy(): void {
      this.destroyed = true;
    }
    resize(): void {}
    setNodeVisuals(): void {}
    setNodeTimes(): void {}
    setEdges(edges: RecordedEdge[]): void {
      this.edgesCalls.push(edges);
    }
    setTimeLapse(enabled: boolean, cutoffSec: number): void {
      this.timeLapseCalls.push({ enabled, cutoffSec });
    }
    setSelectedNodes(ids: string[]): void {
      this.selectedCalls.push([...ids]);
    }
    setHoveredNode(id: string): void {
      this.hoveredNodes.push(id);
    }
    setHoveredEdge(index: number): void {
      this.hoveredEdges.push(index);
    }
    setHoverNeighborhood(id: string | null): void {
      this.neighborhoods.push(id);
    }
    setDraggedNode(id: string | null): void {
      this.dragged.push(id);
    }
    setEdgeMask(): void {}
    setFamilyMask(mask: number): void {
      this.familyMasks.push(mask);
    }
    setCamera(x: number, y: number, zoom: number): void {
      this.cameras.push({ x, y, zoom });
    }
    updatePositions(): void {}
    overridePosition(id: string, x: number, y: number): void {
      this.overrides.push({ id, x, y });
    }
    render(): void {}
    fitToCanvas(): GraphCamera {
      return { ...stage.fitCamera };
    }
    worldToScreen(wx: number, wy: number): { x: number; y: number } {
      return { x: wx, y: wy };
    }
    screenToWorld(px: number, py: number): { x: number; y: number } {
      return { x: px, y: py };
    }
    pickNode(): string | null {
      return stage.pick.node;
    }
    pickEdge(): number {
      return stage.pick.edge;
    }
    get nodePositions(): Float32Array {
      return new Float32Array(0);
    }
    get nodeOrder(): string[] {
      return [];
    }
  },
}));

vi.mock("../src/features/collection/graph/engineController.js", () => ({
  EngineController: class StubEngine {
    initCalls: Array<{ nodes: Array<{ nodeUuid: string }>; edges: unknown[] }> = [];
    topologyCalls: Array<{ edges: unknown[]; reheat: boolean | undefined }> = [];
    pausedCalls: boolean[] = [];
    drags: Array<{ op: string; id: string; x?: number; y?: number }> = [];
    disposed = false;
    /** Deterministic layout: node i at ((i%100)*40, floor(i/100)*40). */
    positions = new Map<string, { x: number; y: number }>();
    private readonly onFrame: (frame: StubEngineFrame) => void;

    constructor(onFrame: (frame: StubEngineFrame) => void) {
      this.onFrame = onFrame;
      stage.engines.push(this as unknown as Record<string, unknown>);
    }
    init(nodes: Array<{ nodeUuid: string }>, edges: unknown[]): void {
      this.initCalls.push({ nodes, edges });
      const positions = new Float32Array(nodes.length * 2);
      nodes.forEach((node, i) => {
        const x = (i % 100) * 40;
        const y = Math.floor(i / 100) * 40;
        positions[i * 2] = x;
        positions[i * 2 + 1] = y;
        this.positions.set(node.nodeUuid, { x, y });
      });
      this.onFrame({
        positions,
        nodeIds: nodes.map((n) => n.nodeUuid),
        nodeCount: nodes.length,
        energy: 0,
        ticks: 1,
        settled: true,
      });
    }
    setTopology(_nodes: unknown[], edges: unknown[], opts?: { reheat?: boolean }): void {
      this.topologyCalls.push({ edges, reheat: opts?.reheat });
    }
    setConfig(): void {}
    setPaused(paused: boolean): void {
      this.pausedCalls.push(paused);
    }
    step(): void {}
    get runsOnMainThread(): boolean {
      return false;
    }
    get isSettled(): boolean {
      return true;
    }
    dragStart(id: string): void {
      this.drags.push({ op: "start", id });
    }
    dragMove(id: string, x: number, y: number): void {
      this.drags.push({ op: "move", id, x, y });
    }
    dragEnd(id: string): void {
      this.drags.push({ op: "end", id });
    }
    pin(): void {}
    unpin(): void {}
    dispose(): void {
      this.disposed = true;
    }
  },
}));

// ─── Harness ─────────────────────────────────────────────────────────────────

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

// jsdom has no PointerEvent (see whiteboard-canvas.test.tsx): a minimal
// polyfill makes pointer events first-class in the harness. jsdom also
// lacks the pointer-capture API the canvas handlers call.
class PointerEventPolyfill extends MouseEvent {
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? "mouse";
    this.isPrimary = init.isPrimary ?? true;
  }
}

beforeAll(async () => {
  sqlModule = await initSqlJs();
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
  if (typeof Element.prototype.setPointerCapture !== "function") {
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
    Element.prototype.hasPointerCapture = () => false;
  }
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  stage.renderers.length = 0;
  stage.engines.length = 0;
  stage.pick.node = null;
  stage.pick.edge = -1;
  stage.fitCamera = { x: 0, y: 0, zoom: 0.5 };
  stage.initError = null;
  vi.unstubAllGlobals();
});

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(new MemoryRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

/** Two linked pages (a mention block on Alpha targets Beta) — 2 nodes,
 *  1 edge in the display. */
async function seedLinkedPages(
  client: WorkspaceClient,
): Promise<{ pageA: string; pageB: string }> {
  const pageA = await client.createObject({
    isEmbedded: false,
    contentAst: [{ type: "text", text: "Alpha" }],
  });
  // The time-lapse cutoff math needs distinct creation stamps.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const pageB = await client.createObject({
    isEmbedded: false,
    contentAst: [{ type: "text", text: "Beta" }],
  });
  await client.createObject({
    parentId: pageA,
    contentAst: [{ type: "mention", targetNodeId: pageB }],
  });
  return { pageA, pageB };
}

interface StubRendererHandle {
  cameras: GraphCamera[];
  edgesCalls: RecordedEdge[][];
  timeLapseCalls: Array<{ enabled: boolean; cutoffSec: number }>;
  selectedCalls: string[][];
  hoveredNodes: string[];
  hoveredEdges: number[];
  neighborhoods: Array<string | null>;
  dragged: Array<string | null>;
  overrides: Array<{ id: string; x: number; y: number }>;
  familyMasks: number[];
}

interface StubEngineHandle {
  initCalls: Array<{ nodes: Array<{ nodeUuid: string }>; edges: unknown[] }>;
  topologyCalls: Array<{ edges: unknown[]; reheat: boolean | undefined }>;
  pausedCalls: boolean[];
  drags: Array<{ op: string; id: string; x?: number; y?: number }>;
  positions: Map<string, { x: number; y: number }>;
}

const lastRenderer = (): StubRendererHandle =>
  stage.renderers.at(-1) as unknown as StubRendererHandle;
const lastEngine = (): StubEngineHandle =>
  stage.engines.at(-1) as unknown as StubEngineHandle;
const lastCamera = (): GraphCamera => lastRenderer().cameras.at(-1)!;

async function renderStage(
  client: WorkspaceClient,
  props: { onNodeClick?: (id: string) => void } = {},
): Promise<{ container: HTMLElement; canvas: HTMLCanvasElement; stageEl: HTMLElement }> {
  const { container } = render(<GraphView client={client} {...props} />);
  await vi.waitFor(() => expect(stage.engines.length).toBeGreaterThan(0));
  await vi.waitFor(() =>
    expect(lastRenderer().cameras.length).toBeGreaterThan(0),
  );
  const canvas = container.querySelector<HTMLCanvasElement>(".nt-graph__canvas");
  const stageEl = container.querySelector<HTMLElement>(".nt-graph__stage");
  expect(canvas).not.toBeNull();
  expect(stageEl).not.toBeNull();
  return { container, canvas: canvas!, stageEl: stageEl! };
}

// ─── Pointer register ────────────────────────────────────────────────────────

describe("pointer interactions", () => {
  it("node drag: dragStart/dragMove/dragEnd ride the engine, the renderer overrides live, the selection stays untouched", async () => {
    const client = await seedClient();
    const { pageA } = await seedLinkedPages(client);
    const { canvas } = await renderStage(client);
    const engine = lastEngine();
    const renderer = lastRenderer();

    stage.pick.node = pageA;
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    expect(engine.drags).toEqual([
      { op: "start", id: pageA },
      { op: "move", id: pageA, x: 100, y: 100 },
    ]);
    expect(renderer.dragged.at(-1)).toBe(pageA);

    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 120, pointerId: 1 });
    expect(renderer.overrides).toEqual([{ id: pageA, x: 150, y: 120 }]);
    expect(engine.drags.at(-1)).toEqual({ op: "move", id: pageA, x: 150, y: 120 });

    fireEvent.pointerUp(canvas, { clientX: 150, clientY: 120, pointerId: 1 });
    expect(engine.drags.at(-1)).toEqual({ op: "end", id: pageA });
    expect(renderer.dragged.at(-1)).toBeNull();
    // A drag is a reposition, never a selection gesture.
    expect(renderer.selectedCalls.every((call) => call.length === 0)).toBe(true);
    expect(screen.queryByRole("button", { name: /Selected ·/ })).toBeNull();
  });

  it("click toggles the selection; an empty-space drag pans and preserves it; an empty click clears it", async () => {
    const client = await seedClient();
    const { pageA } = await seedLinkedPages(client);
    const { canvas } = await renderStage(client);
    const renderer = lastRenderer();

    // Click (press + release without moving) toggles the node in.
    stage.pick.node = pageA;
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    await vi.waitFor(() => expect(renderer.selectedCalls.at(-1)).toEqual([pageA]));
    expect(await screen.findByRole("button", { name: "Selected · 1" })).toBeTruthy();

    // Clicking the same node again toggles it back out.
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    await vi.waitFor(() => expect(renderer.selectedCalls.at(-1)).toEqual([]));

    // Select again, then drag empty space: the camera pans (60px right,
    // 30px down at zoom 0.5 → −120/−60 world) and the selection survives.
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    await vi.waitFor(() => expect(renderer.selectedCalls.at(-1)).toEqual([pageA]));

    stage.pick.node = null;
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 160, clientY: 130, pointerId: 1 });
    await vi.waitFor(() => {
      const cam = lastCamera();
      expect(cam.x).toBeCloseTo(-120);
      expect(cam.y).toBeCloseTo(-60);
      expect(cam.zoom).toBeCloseTo(0.5);
    });
    fireEvent.pointerUp(canvas, { clientX: 160, clientY: 130, pointerId: 1 });
    expect(renderer.selectedCalls.at(-1)).toEqual([pageA]);

    // A click on empty space (no movement) clears the selection.
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
    await vi.waitFor(() => expect(renderer.selectedCalls.at(-1)).toEqual([]));
    expect(screen.queryByRole("button", { name: /Selected ·/ })).toBeNull();
  });

  it("the wheel zooms cursor-anchored with the shared v1 factor", async () => {
    const client = await seedClient();
    await seedLinkedPages(client);
    const { canvas } = await renderStage(client);

    const start: GraphCamera = { x: 0, y: 0, zoom: 0.5 };
    const zoomedIn = zoomAtWorldPoint(start, 100, 50, GRAPH_ZOOM_FACTOR);
    fireEvent.wheel(canvas, { deltaY: -120, clientX: 100, clientY: 50 });
    await vi.waitFor(() => {
      const cam = lastCamera();
      expect(cam.x).toBeCloseTo(zoomedIn.x);
      expect(cam.y).toBeCloseTo(zoomedIn.y);
      expect(cam.zoom).toBeCloseTo(zoomedIn.zoom);
    });

    const zoomedOut = zoomAtWorldPoint(zoomedIn, 100, 50, 1 / GRAPH_ZOOM_FACTOR);
    fireEvent.wheel(canvas, { deltaY: 120, clientX: 100, clientY: 50 });
    await vi.waitFor(() => {
      const cam = lastCamera();
      expect(cam.x).toBeCloseTo(zoomedOut.x);
      expect(cam.y).toBeCloseTo(zoomedOut.y);
      expect(cam.zoom).toBeCloseTo(zoomedOut.zoom);
    });
  });

  it("double-click opens the node under the cursor and clears the selection; empty space opens nothing", async () => {
    const client = await seedClient();
    const { pageA } = await seedLinkedPages(client);
    const onNodeClick = vi.fn();
    const { canvas } = await renderStage(client, { onNodeClick });
    const renderer = lastRenderer();

    stage.pick.node = pageA;
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    await vi.waitFor(() => expect(renderer.selectedCalls.at(-1)).toEqual([pageA]));

    fireEvent.doubleClick(canvas, { clientX: 100, clientY: 100 });
    expect(onNodeClick).toHaveBeenCalledWith(pageA);
    await vi.waitFor(() => expect(renderer.selectedCalls.at(-1)).toEqual([]));

    stage.pick.node = null;
    fireEvent.doubleClick(canvas, { clientX: 200, clientY: 200 });
    expect(onNodeClick).toHaveBeenCalledTimes(1);
  });
});

// ─── Keyboard register ───────────────────────────────────────────────────────

describe("keyboard interactions", () => {
  it("+/- zoom at the center, arrows pan (Shift = 4x), F focuses the selection, R recenters", async () => {
    const client = await seedClient();
    const { pageA } = await seedLinkedPages(client);
    const { canvas, stageEl } = await renderStage(client);

    fireEvent.keyDown(stageEl, { key: "+" });
    await vi.waitFor(() =>
      expect(lastCamera()).toEqual(zoomAtCenter({ x: 0, y: 0, zoom: 0.5 }, 1)),
    );
    fireEvent.keyDown(stageEl, { key: "-" });
    await vi.waitFor(() =>
      expect(lastCamera().zoom).toBeCloseTo(0.5),
    );

    fireEvent.keyDown(stageEl, { key: "ArrowRight" });
    await vi.waitFor(() =>
      expect(lastCamera()).toEqual(panByScreenDelta({ x: 0, y: 0, zoom: 0.5 }, 60, 0)),
    );
    fireEvent.keyDown(stageEl, { key: "ArrowUp", shiftKey: true });
    await vi.waitFor(() => {
      const cam = lastCamera();
      expect(cam.x).toBeCloseTo(120);
      expect(cam.y).toBeCloseTo(-480);
    });

    // F focuses the (single-node) selection: centered at the node's
    // position, zoom 1.5.
    stage.pick.node = pageA;
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
    fireEvent.pointerUp(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
    await vi.waitFor(() =>
      expect(lastRenderer().selectedCalls.at(-1)).toEqual([pageA]),
    );
    const pos = lastEngine().positions.get(pageA)!;
    fireEvent.keyDown(stageEl, { key: "f" });
    await vi.waitFor(() =>
      expect(lastCamera()).toEqual({ x: pos.x, y: pos.y, zoom: 1.5 }),
    );

    // R recenters onto the renderer's fit.
    stage.fitCamera = { x: 3, y: 4, zoom: 0.9 };
    fireEvent.keyDown(stageEl, { key: "r" });
    await vi.waitFor(() =>
      expect(lastCamera()).toEqual({ x: 3, y: 4, zoom: 0.9 }),
    );
  });

  it("modifier chords and text-editing targets pass through untouched", async () => {
    const client = await seedClient();
    await seedLinkedPages(client);
    const { stageEl } = await renderStage(client);
    const settled = lastCamera();

    fireEvent.keyDown(stageEl, { key: "+", ctrlKey: true });
    fireEvent.keyDown(stageEl, { key: "-", metaKey: true });
    fireEvent.keyDown(stageEl, { key: "ArrowLeft", altKey: true });

    const input = document.createElement("input");
    stageEl.appendChild(input);
    fireEvent.keyDown(input, { key: "+" });
    fireEvent.keyDown(input, { key: "ArrowRight" });

    // Let several frames run — the camera must not have moved.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(lastCamera()).toEqual(settled);
  });
});

// ─── Hover register ──────────────────────────────────────────────────────────

describe("hover interactions", () => {
  it("node hover drives the hovered-node channel + the accent neighborhood; leaving clears both", async () => {
    const client = await seedClient();
    const { pageA } = await seedLinkedPages(client);
    const { canvas } = await renderStage(client);
    const renderer = lastRenderer();

    stage.pick.node = pageA;
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 40, pointerId: 1 });
    // The hover channel rides the frame loop — the sealed projection lands a
    // beat later than the pointer event.
    await vi.waitFor(() => expect(renderer.hoveredNodes.at(-1)).toBe(pageA));
    await vi.waitFor(() => expect(renderer.neighborhoods.at(-1)).toBe(pageA));

    stage.pick.node = null;
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 60, pointerId: 1 });
    expect(renderer.hoveredNodes.at(-1)).toBe("");
    await vi.waitFor(() => expect(renderer.neighborhoods.at(-1)).toBeNull());
  });

  it("edge hover drives the edge channel and the kind/evidence tooltip", async () => {
    const client = await seedClient();
    await seedLinkedPages(client);
    const { canvas } = await renderStage(client);
    const renderer = lastRenderer();

    stage.pick.edge = 0;
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 80, pointerId: 1 });
    expect(renderer.hoveredEdges.at(-1)).toBe(0);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toContain("mention link");
    expect(tip.textContent).toContain("Alpha");
    expect(tip.textContent).toContain("Beta");

    stage.pick.edge = -1;
    fireEvent.pointerMove(canvas, { clientX: 90, clientY: 90, pointerId: 1 });
    expect(renderer.hoveredEdges.at(-1)).toBe(-1);
    await vi.waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });
});

// ─── Time-lapse register ─────────────────────────────────────────────────────

describe("time-lapse", () => {
  it("the cutoff hides late nodes from every pointer gesture; scrubbing to max reveals them; Edges swaps the stamp-free array; close restores", async () => {
    window.localStorage.clear();
    // The seeded roster holds EARLIER creation stamps than the test pages —
    // hide it (classes + system pages, inbox trashed) so the time-lapse
    // range spans exactly the two test pages (Alpha's stamp is the min).
    window.localStorage.setItem(
      "notees.settings.graphPrefs.full",
      JSON.stringify({ showClasses: false, showSystemPages: false }),
    );
    const client = await seedClient();
    await client.deleteObject(SEED_INBOX_ID, { permanent: true });
    const { pageA, pageB } = await seedLinkedPages(client);
    const onNodeClick = vi.fn();
    const { canvas } = await renderStage(client, { onNodeClick });
    const renderer = lastRenderer();
    const engine = lastEngine();

    // Open the strip: the renderer gets the enabled cutoff at the range min
    // (Alpha's own stamp — Alpha stays visible, Beta is after the cutoff).
    fireEvent.click(screen.getByRole("button", { name: "Time lapse" }));
    await screen.findByRole("button", { name: "Play time-lapse" });
    await vi.waitFor(() =>
      expect(renderer.timeLapseCalls.at(-1)!.enabled).toBe(true),
    );
    const openedAt = renderer.timeLapseCalls.at(-1)!.cutoffSec;

    // Beta (created after the cutoff) is not hoverable…
    stage.pick.node = pageB;
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 40, pointerId: 1 });
    expect(renderer.hoveredNodes.at(-1)).toBe("");
    expect(renderer.neighborhoods.every((n) => n !== pageB)).toBe(true);
    // …not draggable…
    fireEvent.pointerDown(canvas, { clientX: 40, clientY: 40, button: 0, pointerId: 1 });
    expect(engine.drags).toEqual([]);
    // …not selectable (the release is an empty-space click)…
    fireEvent.pointerUp(canvas, { clientX: 40, clientY: 40, pointerId: 1 });
    expect(renderer.selectedCalls.every((call) => !call.includes(pageB))).toBe(true);
    // …and not openable.
    fireEvent.doubleClick(canvas, { clientX: 40, clientY: 40 });
    expect(onNodeClick).not.toHaveBeenCalled();

    // Alpha (created AT the cutoff) still answers the pointer.
    stage.pick.node = pageA;
    fireEvent.pointerMove(canvas, { clientX: 50, clientY: 50, pointerId: 1 });
    expect(renderer.hoveredNodes.at(-1)).toBe(pageA);

    // Scrub to max: the cutoff reaches Beta's stamp and Beta reappears.
    const thumb = screen.getByRole("slider", { name: "Time-lapse position" });
    fireEvent.keyDown(thumb, { key: "End" });
    await vi.waitFor(() => {
      const last = renderer.timeLapseCalls.at(-1)!;
      expect(last.enabled).toBe(true);
      expect(last.cutoffSec).toBeGreaterThan(openedAt);
    });
    stage.pick.node = pageB;
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 60, pointerId: 1 });
    await vi.waitFor(() => expect(renderer.hoveredNodes.at(-1)).toBe(pageB));

    // The Edges toggle swaps to the stamp-free edge array (same topology).
    const stamped = renderer.edgesCalls.at(-1)!;
    expect(stamped.length).toBeGreaterThan(0);
    expect(stamped.some((edge) => edge.createdAt !== undefined)).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "Edges" }));
    await vi.waitFor(() => {
      const swapped = renderer.edgesCalls.at(-1)!;
      expect(swapped.length).toBe(stamped.length);
      expect(swapped.every((edge) => edge.createdAt === undefined)).toBe(true);
    });

    // Closing the strip disables the time-lapse on the renderer.
    fireEvent.click(screen.getByRole("button", { name: "Close time-lapse" }));
    await vi.waitFor(() =>
      expect(renderer.timeLapseCalls.at(-1)).toEqual({ enabled: false, cutoffSec: 0 }),
    );
  });
});

// ─── Live-stack ownership (family toggles never rebuild or re-layout) ────────

describe("display-only updates", () => {
  it("a link-family toggle rides the LIVE stack: no renderer/engine reconstruction, the engine reheats only when edges are added, the renderer keeps the family-complete edge set", async () => {
    const client = await seedClient();
    await seedLinkedPages(client);
    await renderStage(client);
    const renderer = lastRenderer();
    const engine = lastEngine();
    expect(stage.renderers).toHaveLength(1);
    expect(stage.engines).toHaveLength(1);
    expect(engine.initCalls).toHaveLength(1);

    // Hide Mentions: the display drops the only edge — an edge-only change.
    fireEvent.click(screen.getByRole("button", { name: "Visibility" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mentions" }));
    await vi.waitFor(() => expect(screen.getByText(/nodes · 0 edges/)).toBeTruthy());
    await vi.waitFor(() => expect(engine.topologyCalls.length).toBeGreaterThan(0));
    // The live engine got the smaller edge set WITHOUT a reheat (removed
    // edges only relax tension — the resting layout stays).
    const hidden = engine.topologyCalls.at(-1)!;
    expect(hidden.edges).toHaveLength(0);
    expect(hidden.reheat).toBe(false);
    // No reconstruction anywhere.
    expect(stage.renderers).toHaveLength(1);
    expect(stage.engines).toHaveLength(1);
    expect(engine.initCalls).toHaveLength(1);
    // The renderer still holds the family-complete edge set — the chips
    // gate the family MASK, never the topology the hover reveals through.
    const live = renderer.edgesCalls.at(-1)!;
    expect(live).toHaveLength(1);
    expect(live[0]!.linkType).toBe(LINK_TYPE_IDS.mention);
    await vi.waitFor(() =>
      expect(renderer.familyMasks.at(-1)! & (1 << LINK_TYPE_IDS.mention)).toBe(0),
    );

    // Show Mentions again: edges were ADDED — the reheat rides along.
    fireEvent.click(screen.getByRole("button", { name: "Mentions" }));
    await vi.waitFor(() => expect(screen.getByText(/nodes · 1 edges/)).toBeTruthy());
    await vi.waitFor(() => {
      const restored = engine.topologyCalls.at(-1)!;
      expect(restored.edges).toHaveLength(1);
      expect(restored.reheat).toBe(true);
    });
    expect(stage.renderers).toHaveLength(1);
    expect(stage.engines).toHaveLength(1);
  });
});

// ─── Renderer-failure honesty ────────────────────────────────────────────────

describe("renderer failure", () => {
  it("a shader compile/link failure names the shaders", async () => {
    const client = await seedClient();
    await seedLinkedPages(client);
    stage.initError = new Error("fragment shader failed to compile");
    render(<GraphView client={client} />);
    expect(await screen.findByText("Graph renderer failed")).toBeTruthy();
    expect(screen.getByText(/shaders failed to build in this browser/)).toBeTruthy();
  });

  it("a backend failure names the renderer start, not the shaders", async () => {
    const client = await seedClient();
    await seedLinkedPages(client);
    stage.initError = new Error("WebGL2 is not supported by this browser");
    render(<GraphView client={client} />);
    expect(await screen.findByText("Graph renderer failed")).toBeTruthy();
    expect(screen.getByText(/could not start its renderer in this browser/)).toBeTruthy();
  });
});

// ─── Reduced motion ──────────────────────────────────────────────────────────

describe("reduced motion", () => {
  it("starts the simulation paused (the dock offers Resume)", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }));
    const client = await seedClient();
    await seedLinkedPages(client);
    await renderStage(client);
    expect(
      screen.getByRole("button", { name: "Resume layout" }),
    ).toBeTruthy();
    expect(lastEngine().pausedCalls).toContain(true);
  });
});
