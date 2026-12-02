/**
 * graph-baseline.mts — the graph-view performance baseline (slice 0 of the
 * graph-view greenfield portfolio): deterministic seeded workspaces at the
 * 7,000- and 10,000-node scale, measured against the SHIPPED pipeline pieces
 * that run without a browser:
 *
 *   - display shaping: applyGraphSettings (the filter.ts display masks) under
 *     the default settings and under the family-complete set;
 *   - the force engine: init (seed placement + Louvain communities) and the
 *     per-tick cost through to the settle gate — the exact math the physics
 *     worker runs (the worker is a thin self-ticking wrapper; the graph
 *     opens on the seeded layout and settles in front of the user, so
 *     ticks-to-settled × per-tick cost IS the settle wall-clock);
 *   - heap after settling (run with --expose-gc for a clean reading);
 *   - a positions hash — the determinism handle: a replacement renderer or
 *     engine must reproduce it for the same seed.
 *
 * What this harness deliberately does NOT measure (no browser here): cold
 * settled first paint in-page, pan/zoom and family-toggle p95 FRAME times,
 * GL context-loss recovery. Those need the live-stack probe; the baseline
 * note (.audits/graph-baseline-2026-12-02.md) records them as deferred and
 * names the capture path. Family-toggle GL/worker recreation counts are
 * pinned by test instead (apps/web/test/graph-interactions.test.tsx — zero
 * reconstructions across toggles).
 *
 * Synthetic data only — every node/edge is generated here from a seeded
 * PRNG; no workspace data is read anywhere (repo law).
 *
 * Usage (from the repo root):
 *   pnpm --filter @notees/server exec tsx <repo>/scripts/graph-baseline.mts \
 *     [--sizes 7000,10000] [--seed 42] [--out report.json]
 *   NODE_OPTIONS=--expose-gc …   # clean heap-after-settle readings
 *
 * Generator + engine determinism pins: scripts/graph-baseline.test.mts
 * (node --import tsx --test scripts/graph-baseline.test.mts).
 */

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { GraphEdge, GraphEdgeKind, GraphTopology } from "../packages/store/src/index.ts";
import {
  DEFAULT_GRAPH_SETTINGS,
  applyGraphSettings,
} from "../apps/web/src/features/collection/graph/filter.ts";
import {
  GraphEngine,
  buildGraphEngineConfig,
  type GraphEngineEdge,
  type GraphEngineNode,
} from "../apps/web/src/features/collection/graph/engine/index.ts";

// --- deterministic PRNG (mulberry32 — same idiom as bench-replay) -------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- the synthetic workspace ---------------------------------------------------

/** Deterministic uuid-shaped id for index i. */
function nodeId(i: number): string {
  return `00000000-0000-7000-8000-${i.toString(16).padStart(12, "0")}`;
}

const BASE_MS = Date.parse("2024-01-01T00:00:00.000Z");
const SPAN_MS = 540 * 24 * 60 * 60 * 1000; // ~18 months of history

/**
 * A workspace-shaped GraphTopology: ~1.5% classes + a small tag vocabulary,
 * a parent forest over the pages, class membership, and the five edge
 * families at workspace-like densities (mentions ~1.1/node, semantic
 * co-occurrence ~0.8/node, temporal ~0.4/node, property ~0.25/node, tags
 * ~0.75/node). Deterministic for a given seed.
 */
export function generateGraphTopology(nodeCount: number, seed: number): GraphTopology {
  const rng = mulberry32(seed);
  const classCount = Math.max(8, Math.round(nodeCount * 0.015));
  const tagCount = 24;
  const pageStart = classCount + tagCount;

  const nodes: GraphTopology["nodes"] = [];
  const edges: GraphEdge[] = [];
  const push = (edge: GraphEdge): void => {
    edges.push(edge);
  };
  const stamp = (i: number): string =>
    new Date(BASE_MS + Math.floor((i / nodeCount) * SPAN_MS) + Math.floor(rng() * 60_000)).toISOString();

  // Classes + tags first (no parents; classes of the workspace skeleton).
  for (let i = 0; i < pageStart; i++) {
    nodes.push({
      id: nodeId(i),
      isClass: true,
      parentId: null,
      classIds: [],
      color: null,
      icon: null,
      createdAt: stamp(i),
      contentSize: Math.floor(rng() * 400),
      mass: 1,
    });
  }

  // Pages: a parent forest (p=0.5 an earlier page is the parent) + 1–2
  // class memberships each.
  for (let i = pageStart; i < nodeCount; i++) {
    const parentIndex = rng() < 0.5 ? pageStart + Math.floor(rng() * (i - pageStart)) : null;
    const classIds = [nodeId(Math.floor(rng() * classCount))];
    if (rng() < 0.3) classIds.push(nodeId(Math.floor(rng() * classCount)));
    const parentId = parentIndex === null || Number.isNaN(parentIndex) ? null : nodeId(parentIndex);
    nodes.push({
      id: nodeId(i),
      isClass: false,
      parentId,
      classIds,
      color: null,
      icon: null,
      createdAt: stamp(i),
      contentSize: Math.floor(rng() * 2000),
      mass: 1,
    });
    if (parentId !== null) {
      push({ kind: "parent", source: parentId, target: nodeId(i), weight: 1, evidence: null, createdAt: null });
    }
    for (const classId of classIds) {
      push({ kind: "class", source: nodeId(i), target: classId, weight: 1, evidence: null, createdAt: null });
    }
    if (rng() < 0.5) {
      const tags = 1 + Math.floor(rng() * 2);
      for (let t = 0; t < tags; t++) {
        push({
          kind: "tag",
          source: nodeId(i),
          target: nodeId(classCount + Math.floor(rng() * tagCount)),
          weight: 1,
          evidence: null,
          createdAt: null,
        });
      }
    }
  }

  // Mentions / property / semantic / temporal between random pages.
  const families: Array<{ kind: GraphEdgeKind; count: number; maxWeight: number }> = [
    { kind: "mention", count: Math.round(nodeCount * 1.1), maxWeight: 3 },
    { kind: "property", count: Math.round(nodeCount * 0.25), maxWeight: 1 },
    { kind: "semantic", count: Math.round(nodeCount * 0.8), maxWeight: 6 },
    { kind: "temporal", count: Math.round(nodeCount * 0.4), maxWeight: 3 },
  ];
  const pageSpan = nodeCount - pageStart;
  for (const { kind, count, maxWeight } of families) {
    for (let e = 0; e < count; e++) {
      const a = pageStart + Math.floor(rng() * pageSpan);
      let b = pageStart + Math.floor(rng() * pageSpan);
      if (b === a) b = pageStart + ((b - pageStart + 1) % pageSpan);
      push({
        kind,
        source: nodeId(a),
        target: nodeId(b),
        weight: 1 + Math.floor(rng() * maxWeight),
        evidence: null,
        createdAt: null,
      });
    }
  }

  // Mass: parents accumulate descendant weight (approximate — the engine
  // consumes the number, the baseline only needs a realistic distribution).
  const childCount = new Map<string, number>();
  for (const edge of edges) {
    if (edge.kind === "parent") childCount.set(edge.source, (childCount.get(edge.source) ?? 0) + 1);
  }
  for (const node of nodes) {
    const children = childCount.get(node.id) ?? 0;
    if (children > 0) node.mass = 1 + children + Math.floor(rng() * 4);
  }

  return { nodes, edges };
}

// --- measurement ---------------------------------------------------------------

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface SizeReport {
  nodes: number;
  edges: number;
  edgesByKind: Record<string, number>;
  shapeDefaultMs: number;
  shapeAllFamiliesMs: number;
  displayNodesDefault: number;
  displayEdgesDefault: number;
  engineInitMs: number;
  ticksToSettled: number;
  settled: boolean;
  tickMs: { mean: number; p50: number; p95: number; max: number };
  settleSimMs: number;
  heapAfterSettleMB: number | null;
  rssMB: number;
  positionsHash: string;
}

const TICK_CAP = 5000;

export function measureSize(nodeCount: number, seed: number): SizeReport {
  const topology = generateGraphTopology(nodeCount, seed);

  const edgesByKind: Record<string, number> = {};
  for (const edge of topology.edges) {
    edgesByKind[edge.kind] = (edgesByKind[edge.kind] ?? 0) + 1;
  }

  // Display shaping — the filter.ts masks, default settings (semantic off)
  // and the family-complete set (what the renderer's edge list spans).
  const shapeStart = performance.now();
  const display = applyGraphSettings(topology, DEFAULT_GRAPH_SETTINGS);
  const shapeDefaultMs = performance.now() - shapeStart;
  const allFamiliesStart = performance.now();
  applyGraphSettings(topology, {
    ...DEFAULT_GRAPH_SETTINGS,
    families: { mention: true, property: true, tag: true, parent: true, class: true, semantic: true, temporal: true },
  });
  const shapeAllFamiliesMs = performance.now() - allFamiliesStart;

  // Engine — the GraphView defaults (balanced, gravity off, clustering on).
  const degree = new Map<string, number>();
  for (const edge of display.edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  const engineNodes: GraphEngineNode[] = display.nodes.map((node) => ({
    nodeUuid: node.id,
    connectionCount: degree.get(node.id) ?? 0,
    mass: node.mass,
    pinned: false,
  }));
  const engineEdges: GraphEngineEdge[] = display.edges.map((edge) => ({
    source: edge.source,
    target: edge.target,
    type: edge.kind,
    weight: edge.weight,
  }));
  const config = buildGraphEngineConfig({
    preset: "balanced",
    centralGravity: 0,
    linkCountAttraction: false,
    massAccumulation: true,
    clustering: true,
    clusterSeparation: 65,
  });

  const initStart = performance.now();
  const engine = new GraphEngine(engineNodes, engineEdges, config);
  const engineInitMs = performance.now() - initStart;

  const tickTimes: number[] = [];
  let state = engine.getState();
  while (!state.settled && state.ticks < TICK_CAP) {
    const tickStart = performance.now();
    engine.step();
    tickTimes.push(performance.now() - tickStart);
    state = engine.getState();
  }

  const sorted = [...tickTimes].sort((a, b) => a - b);
  const settleSimMs = tickTimes.reduce((sum, t) => sum + t, 0);

  const hash = createHash("sha256");
  hash.update(Buffer.from(state.posX.buffer, 0, state.nodeCount * 4));
  hash.update(Buffer.from(state.posY.buffer, 0, state.nodeCount * 4));
  hash.update(state.nodeIdArr.slice(0, state.nodeCount).join(","));
  const positionsHash = hash.digest("hex").slice(0, 16);

  let heapAfterSettleMB: number | null = null;
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") {
    gc();
    gc();
    heapAfterSettleMB = round2(process.memoryUsage().heapUsed / 1_048_576);
  }
  const rssMB = round2(process.memoryUsage().rss / 1_048_576);

  engine.dispose();

  return {
    nodes: topology.nodes.length,
    edges: topology.edges.length,
    edgesByKind,
    shapeDefaultMs: round2(shapeDefaultMs),
    shapeAllFamiliesMs: round2(shapeAllFamiliesMs),
    displayNodesDefault: display.nodes.length,
    displayEdgesDefault: display.edges.length,
    engineInitMs: round2(engineInitMs),
    ticksToSettled: state.ticks,
    settled: state.settled,
    tickMs: {
      mean: round2(settleSimMs / Math.max(1, tickTimes.length)),
      p50: round2(percentile(sorted, 50)),
      p95: round2(percentile(sorted, 95)),
      max: round2(percentile(sorted, 100)),
    },
    settleSimMs: round2(settleSimMs),
    heapAfterSettleMB,
    rssMB,
    positionsHash,
  };
}

// --- CLI -----------------------------------------------------------------------

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
}

function main(): void {
  const sizes = arg("sizes", "7000,10000").split(",").map((s) => parseInt(s, 10));
  const seed = parseInt(arg("seed", "42"), 10);
  const out = arg("out", "");

  const cpu = cpus()[0];
  const report = {
    tool: "graph-baseline.mts",
    seed,
    environment: {
      node: process.version,
      platform: `${platform()} ${release()} ${arch()}`,
      cpu: cpu !== undefined ? `${cpu.model} (${cpus().length} threads)` : "unknown",
      totalMemMB: Math.round(totalmem() / 1_048_576),
      gcExposed: typeof (globalThis as { gc?: () => void }).gc === "function",
    },
    sizes: sizes.map((size) => {
      process.stderr.write(`graph-baseline: measuring ${size} nodes (seed ${seed})…\n`);
      return measureSize(size, seed);
    }),
  };

  const json = JSON.stringify(report, null, 2);
  if (out !== "") {
    writeFileSync(out, `${json}\n`);
    process.stderr.write(`graph-baseline: wrote ${out}\n`);
  }
  process.stdout.write(`${json}\n`);
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedAsScript) main();
