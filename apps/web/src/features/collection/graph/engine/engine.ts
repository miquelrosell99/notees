/**
 * Semantic Graph Engine..
 *
 * Orchestrates force-directed layout with:
 * • Structure-of-Arrays typed arrays
 * • Composable force plugins
 * • Per-node activity alpha with energy-gated settling (a node at alpha 0
 *   feels no force, so settled regions stay frozen during a local reheat)
 * • Louvain community detection
 * • Barnes–Hut cluster repulsion
 */

import type { GraphEngineConfig, GraphEngineEdge, GraphEngineState, GraphEngineNode } from './types.js';
import { LINK_REST_MULT, LINK_STIFF_MULT, LINK_COMPRESS_MULT } from './types.js';
import type { ForcePlugin } from './forces/interface.js';
import { SpringForce } from './forces/springs.js';
import { LocalRepelForce } from './forces/localRepel.js';
import { ClusterCohesionForce } from './forces/clusterCohesion.js';
import { ClusterRepulsionForce } from './forces/clusterRepulsion.js';
import { ComponentBubbleForce } from './forces/componentBubble.js';
import { CenterGravityForce } from './forces/centerGravity.js';
import { FastSpatialHash } from './spatialHash.js';
import { createIntegratorState, integrate } from './integrator.js';

// ─── Deterministic PRNG (xoshiro128**) ────────────────────────────────────────

class SeededRNG {
  private s0: number; private s1: number;
  private s2: number; private s3: number;

  constructor(seed: number) {
    let s = seed | 0;
    const sm = (): number => {
      s = (s + 0x9e3779b9) | 0;
      let t = s ^ (s >>> 16);
      t = Math.imul(t, 0x21f0aaad);
      t = t ^ (t >>> 15);
      t = Math.imul(t, 0x735a2d97);
      return (t ^ (t >>> 15)) >>> 0;
    };
    this.s0 = sm(); this.s1 = sm(); this.s2 = sm(); this.s3 = sm();
  }

  next(): number {
    const result = Math.imul(this.s1 * 5, 7) >>> 0;
    const t = this.s1 << 9;
    this.s2 ^= this.s0; this.s3 ^= this.s1;
    this.s1 ^= this.s2; this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = (this.s3 << 11) | (this.s3 >>> 21);
    return (result >>> 0) / 4294967296;
  }

  range(min: number, max: number): number { return min + this.next() * (max - min); }
}

// ─── Community detection (Louvain-inspired) ───────────────────────────────────

function detectCommunities(
  nodeCount: number,
  nodeIds: string[],
  adjacency: Map<string, Map<string, number>>,
  totalWeight: number,
  rng: SeededRNG,
  priorCommunities?: Map<string, number>,
  resolution = 0.8,
): Map<string, number> {
  const idToIdx = new Map<string, number>();
  for (let i = 0; i < nodeIds.length; i++) idToIdx.set(nodeIds[i]!, i);

  if (totalWeight === 0) {
    const r = new Map<string, number>();
    for (let i = 0; i < nodeIds.length; i++) r.set(nodeIds[i]!, i);
    return r;
  }

  // Louvain weighted by link type: structural links (short rest length)
  // define a community more than loose cooccurrence/temporal links.
  const m2 = totalWeight * 2;
  const deg = new Float32Array(nodeCount);
  for (let i = 0; i < nodeIds.length; i++) {
    let w = 0;
    for (const edgeW of adjacency.get(nodeIds[i]!)!.values()) w += edgeW;
    deg[i] = w;
  }

  const nodeCommunity = new Int32Array(nodeCount);
  if (priorCommunities && priorCommunities.size > 0) {
    const priorIdRemap = new Map<number, number>();
    let nextPriorId = 0;
    for (let i = 0; i < nodeCount; i++) {
      const pc = priorCommunities.get(nodeIds[i]!);
      if (pc !== undefined) {
        if (!priorIdRemap.has(pc)) priorIdRemap.set(pc, nextPriorId++);
        nodeCommunity[i] = priorIdRemap.get(pc)!;
      } else {
        nodeCommunity[i] = nextPriorId++;
      }
    }
  } else {
    for (let i = 0; i < nodeCount; i++) nodeCommunity[i] = i;
  }

  const communityDegSum = new Float64Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) communityDegSum[nodeCommunity[i]!]! += deg[i]!;

  const hasWarmStart = priorCommunities && priorCommunities.size > 0;
  const basePasses = hasWarmStart ? 6 : 20;
  const maxPasses = nodeCount > 2000
    ? Math.max(3, Math.min(basePasses, Math.ceil(8000 / nodeCount)))
    : basePasses;

  const shuffled = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) shuffled[i] = i;
  const shuffle = (): void => {
    for (let i = nodeCount - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const tmp = shuffled[i]!; shuffled[i] = shuffled[j]!; shuffled[j] = tmp;
    }
  };

  const neighborComm = new Map<number, number>();

  /**
   * Node-level local moving (the classic Louvain phase 1). Returns the total
   * gain of the final round — ~0 means converged.
   */
  const runNodePasses = (): number => {
    let lastGain = 0;
    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false; let totalGain = 0;
      shuffle();
      for (let si = 0; si < nodeCount; si++) {
        const i = shuffled[si]!;
        const nodeId = nodeIds[i]!;
        const neighbors = adjacency.get(nodeId);
        if (!neighbors || neighbors.size === 0) continue;

        const currentComm = nodeCommunity[i]!;
        const ki = deg[i]!;

        neighborComm.clear();
        let edgesToCurrentComm = 0;
        for (const [nId, w] of neighbors) {
          const nIdx = idToIdx.get(nId);
          if (nIdx === undefined) continue;
          const nc = nodeCommunity[nIdx]!;
          neighborComm.set(nc, (neighborComm.get(nc) ?? 0) + w);
          if (nc === currentComm) edgesToCurrentComm += w;
        }

        const sigmaCurrentWithout = communityDegSum[currentComm]! - ki;
        // The resolution parameter γ biases community size: γ < 1 coarsens
        // (stronger clustering — the owner-facing default), γ > 1 fragments.
        // Above ~1.25 on weighted graphs the modularity resolution limit
        // shatters real communities, so the default stays well under it.
        const removeLoss = edgesToCurrentComm / m2 - (resolution * ki * sigmaCurrentWithout) / (m2 * m2);

        let bestComm = currentComm, bestGain = 0;
        for (const [candidateComm, edgesToCandidate] of neighborComm) {
          if (candidateComm === currentComm) continue;
          const netGain = edgesToCandidate / m2 - (resolution * ki * communityDegSum[candidateComm]!) / (m2 * m2) - removeLoss;
          if (netGain > bestGain) { bestGain = netGain; bestComm = candidateComm; }
        }

        if (bestComm !== currentComm && bestGain > 1e-10) {
          communityDegSum[currentComm]! -= ki;
          nodeCommunity[i] = bestComm;
          communityDegSum[bestComm]! += ki;
          improved = true; totalGain += bestGain;
        }
      }
      lastGain = totalGain;
      if (!improved || totalGain < 1e-6) break;
    }
    return lastGain;
  };

  /**
   * Community-level moving (Louvain phase 2): whole communities merge into
   * neighboring communities when modularity improves. Single-level moving
   * alone cannot do this — on uniform rings it stalls in a pair-fragmented
   * local optimum where moving any ONE node is a loss, while merging whole
   * pairs is a win. Returns the community each old community merged into.
   */
  const runCommunityPass = (): { commCount: number; mergedInto: Int32Array } => {
    const remap = new Map<number, number>();
    let K = 0;
    for (let i = 0; i < nodeCount; i++) {
      const c = nodeCommunity[i]!;
      if (!remap.has(c)) remap.set(c, K++);
    }
    const kC = new Float64Array(K);
    const edges = new Map<number, Map<number, number>>(); // symmetric pair weights
    for (let c = 0; c < K; c++) edges.set(c, new Map());
    for (let i = 0; i < nodeCount; i++) {
      const ci = remap.get(nodeCommunity[i]!)!;
      nodeCommunity[i] = ci;
      kC[ci]! += deg[i]!;
    }
    for (let i = 0; i < nodeCount; i++) {
      const ci = nodeCommunity[i]!;
      for (const [nId, w] of adjacency.get(nodeIds[i]!)!) {
        const j = idToIdx.get(nId)!;
        if (j <= i) continue; // each original edge contributes once
        const cj = nodeCommunity[j]!;
        if (cj === ci) continue;
        edges.get(ci)!.set(cj, (edges.get(ci)!.get(cj) ?? 0) + w);
        edges.get(cj)!.set(ci, (edges.get(cj)!.get(ci) ?? 0) + w);
      }
    }

    const mergedInto = new Int32Array(K);
    for (let c = 0; c < K; c++) mergedInto[c] = c;
    const order = new Int32Array(K);
    for (let c = 0; c < K; c++) order[c] = c;
    for (let i = K - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const tmp = order[i]!; order[i] = order[j]!; order[j] = tmp;
    }

    for (let oi = 0; oi < K; oi++) {
      const C = order[oi]!;
      if (kC[C]! === 0) continue;
      const ec = edges.get(C)!;
      if (ec.size === 0) continue;

      let bestD = -1, bestGain = 0, bestE = 0;
      for (const [D, eCD] of ec) {
        if (kC[D]! === 0) continue;
        // ΔQ of merging C into D. Unlike node-level moving, C's internal
        // edges REMAIN internal (they land inside the merged community), so
        // there is no standalone-contribution loss term:
        //   ΔQ = 2·e_CD/m2 − 2γ·kC·kD/m2²
        const gain = 2 * (eCD / m2 - (resolution * kC[C]! * kC[D]!) / (m2 * m2));
        if (gain > bestGain + 1e-12) { bestGain = gain; bestD = D; bestE = eCD; }
      }
      if (bestD < 0) continue;

      // Merge C into bestD, redistributing C's edges to bestD's side.
      mergedInto[C] = bestD;
      kC[bestD]! += kC[C]!;
      kC[C] = 0;
      const dEdges = edges.get(bestD)!;
      for (const [X, w] of ec) {
        edges.get(X)!.delete(C);
        if (X === bestD || kC[X]! === 0) continue;
        const merged = (dEdges.get(X) ?? 0) + w;
        dEdges.set(X, merged);
        edges.get(X)!.set(bestD, merged);
      }
      ec.clear();
    }

    return { commCount: K, mergedInto };
  };

  // Alternate phase 1 (node moving) and phase 2 (community merging) until
  // neither improves — the full Louvain loop, not just its first phase.
  for (let round = 0; round < 5; round++) {
    const nodeGain = runNodePasses();
    const { commCount, mergedInto } = runCommunityPass();
    if (commCount <= 1) break;
    let anyMerge = false;
    for (let c = 0; c < commCount; c++) {
      if (mergedInto[c] !== c) anyMerge = true;
      // resolve merge chains (C → D → E)
      let root = mergedInto[c]!;
      while (mergedInto[root] !== root) root = mergedInto[root]!;
      mergedInto[c] = root;
    }
    if (!anyMerge && nodeGain < 1e-6) break;
    for (let i = 0; i < nodeCount; i++) nodeCommunity[i] = mergedInto[nodeCommunity[i]!]!;
    communityDegSum.fill(0);
    for (let i = 0; i < nodeCount; i++) communityDegSum[nodeCommunity[i]!]! += deg[i]!;
    if (!anyMerge) break;
  }

  const commRemap = new Map<number, number>();
  let nextId = 0;
  for (let i = 0; i < nodeCount; i++) {
    const c = nodeCommunity[i]!;
    if (!commRemap.has(c)) commRemap.set(c, nextId++);
  }

  const result = new Map<string, number>();
  for (let i = 0; i < nodeCount; i++) result.set(nodeIds[i]!, commRemap.get(nodeCommunity[i]!)!);
  return result;
}

// ─── Disc-center planning (seed placement) ────────────────────────────────────

/**
 * The minimum community size whose disc must be explicitly de-overlapped at
 * seed time. Below this the √k spiral already spaces centers at or beyond
 * the shell, and the short-range local repulsion handles the rest.
 */
const PLACEMENT_BIG_MIN = 8;

export interface DiscPlanItem {
  /** Member count — drives the big/mid/singleton phase classification. */
  count: number;
  /** The item's disc radius in world units. */
  rad: number;
}

export interface DiscPlanResult {
  /** Item center offsets (2 floats per item, same order as the input). */
  offsets: Float32Array;
  /** The layout's extent — max over items of |offset| + rad. */
  extent: number;
}

/**
 * Plan non-overlapping-ish centers for a set of sized discs on a golden-angle
 * spiral, in three phases by size (descending order):
 *   • big (count ≥ PLACEMENT_BIG_MIN) — a frontier walk: each disc sits at
 *     (frontier + rad + margin), so large discs NEVER overlap. Overlapping
 *     large discs at seed time were the layout bomb: thousands of piled-up
 *     nodes sum their local repulsion to the velocity clamp and the whole
 *     graph goes ballistic, spending its entire alpha budget in flight.
 *   • mid (2..BIG_MIN-1) — the classic area-filling √k spiral with the
 *     spacing shell, starting beyond the big-disc ring.
 *   • singletons — a TIGHT √k spiral (near the equilibrium density the
 *     center gravity sustains) beyond the mid ring, so orphan fields open
 *     compact instead of as a sparse disc a hundred ideal-distances wide.
 */
export function planDiscCenters(
  items: DiscPlanItem[],
  opts: { bigMargin: number; midShell: number; tightShell: number; angle0: number },
): DiscPlanResult {
  const order = items.map((_, i) => i).sort((a, b) => items[b]!.count - items[a]!.count);
  const offsets = new Float32Array(items.length * 2);
  const golden = 2.399963229728653;
  let angle = opts.angle0;
  let frontier = 0;
  let bigRing = 0;
  let midRing = 0;
  let midCount = 0;
  let singleCount = 0;
  let extent = 0;
  for (let rank = 0; rank < order.length; rank++) {
    const i = order[rank]!;
    const { count, rad } = items[i]!;
    let r: number;
    if (count >= PLACEMENT_BIG_MIN) {
      // The largest disc (rank 0) sits at the center — the component's or
      // cluster family's densest member anchors the group.
      r = rank === 0
        ? 0
        : Math.max(frontier + rad + opts.bigMargin, opts.bigMargin * Math.sqrt(rank + 1));
      frontier = r + rad;
      bigRing = frontier;
    } else if (count >= 2) {
      midCount++;
      r = (bigRing > 0 ? bigRing : 0) + opts.midShell * Math.sqrt(midCount);
      if (r + rad > midRing) midRing = r + rad;
    } else {
      singleCount++;
      const base = Math.max(bigRing, midRing);
      r = base > 0 ? base + opts.tightShell * Math.sqrt(singleCount) : opts.tightShell * Math.sqrt(singleCount);
    }
    angle += golden;
    const x = r * Math.cos(angle);
    const y = r * Math.sin(angle);
    offsets[i * 2] = x;
    offsets[i * 2 + 1] = y;
    if (r + rad > extent) extent = r + rad;
  }
  return { offsets, extent };
}

// ─── Connected components (BFS) ───────────────────────────────────────────────

function findConnectedComponents(
  nodeIds: string[],
  adjacency: Map<string, Map<string, number>>,
): Map<string, number> {
  const component = new Map<string, number>();
  let componentId = 0;
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const startId of nodeIds) {
    if (visited.has(startId)) continue;
    queue.length = 0; queue.push(startId); visited.add(startId);
    while (queue.length > 0) {
      const nodeId = queue.shift()!;
      component.set(nodeId, componentId);
      const neighbors = adjacency.get(nodeId);
      if (neighbors) {
        for (const nId of neighbors.keys()) {
          if (!visited.has(nId)) { visited.add(nId); queue.push(nId); }
        }
      }
    }
    componentId++;
  }
  return component;
}

// ─── Engine ───────────────────────────────────────────────────────────────────

/** Identity of an engine edge for topology diffs (directed, typed). */
function edgeKey(e: GraphEngineEdge): string {
  return `${e.source} ${e.target} ${e.type ?? ""}`;
}

/**
 * A topology update that ADDS more than this fraction of the new edge set
 * re-heats globally — scoping is meaningless when most of the web is new
 * (the first layout, a wholesale re-shape). Below it, only the added
 * edges' neighborhoods wake (the drag-reheat semantics).
 */
const TOPOLOGY_GLOBAL_REHEAT_FRACTION = 0.5;

export class GraphEngine {
  config: GraphEngineConfig;
  private rng: SeededRNG;

  // Node count
  n = 0;
  private cap = 0;

  // Motion slab
  posX:  Float32Array = new Float32Array(0);
  posY:  Float32Array = new Float32Array(0);
  velX:  Float32Array = new Float32Array(0);
  velY:  Float32Array = new Float32Array(0);

  // Force ping-pong
  axBuf: Float32Array = new Float32Array(0);
  ayBuf: Float32Array = new Float32Array(0);
  oldAx: Float32Array = new Float32Array(0);
  oldAy: Float32Array = new Float32Array(0);

  // Per-node metadata
  pinnedArr:  Uint8Array   = new Uint8Array(0);
  clIdArr:    Int32Array   = new Int32Array(0);
  compIdArr:  Int32Array   = new Int32Array(0);
  degArr:     Int32Array   = new Int32Array(0);
  iRadArr:    Float32Array = new Float32Array(0);
  massArr:    Float32Array = new Float32Array(0);
  /** Per-node activity in [0,1]; forces scale by it, it decays per tick. */
  alphaArr:   Float32Array = new Float32Array(0);
  nodeIdArr:  string[]     = [];
  activeNodeIndices: Int32Array = new Int32Array(0);
  activeCount = 0;

  // Pre-resolved edge arrays
  edgeSrc:     Int32Array   = new Int32Array(0);
  edgeTgt:     Int32Array   = new Int32Array(0);
  edgeRest:    Float32Array = new Float32Array(0);
  edgeStiff:   Float32Array = new Float32Array(0);
  edgeCompress: Float32Array = new Float32Array(0);
  numEdges = 0;

  // Cluster centroid arrays
  clCx:    Float32Array = new Float32Array(0);
  clCy:    Float32Array = new Float32Array(0);
  clCount: Int32Array   = new Int32Array(0);
  clRad:   Float32Array = new Float32Array(0);
  clFx:    Float32Array = new Float32Array(0);
  clFy:    Float32Array = new Float32Array(0);
  bigClusterBuf: Int32Array = new Int32Array(0);
  bigClusterCount = 0;

  // Sub-systems
  spatialHash = new FastSpatialHash(500, 512);

  // Topology
  private edges: GraphEngineEdge[] = [];
  private adjacency = new Map<string, Map<string, number>>();
  private nodeIndex = new Map<string, number>();
  private componentMap = new Map<string, number>();
  private clusterMap = new Map<string, number>();

  // Simulation state
  energy = Infinity;
  ticks = 0;
  /** True once every node is quiet (alpha < alphaMin) and still — the
   *  worker stops ticking and interaction reheats locally. */
  settled = false;
  private settleStreak = 0;
  private integratorState = createIntegratorState({} as GraphEngineConfig);

  // Forces
  private forces: ForcePlugin[] = [];

  constructor(nodes: GraphEngineNode[], edges: GraphEngineEdge[], config: GraphEngineConfig) {
    this.config = config;
    this.rng = new SeededRNG(config.seed);
    this.integratorState = createIntegratorState(config);
    this.spatialHash = new FastSpatialHash(config.localRepelRadius, 512);
    this._initForces();
    this.setTopology(nodes, edges);
    // Full activity from the start — setTopology's reheat already seeds it.
  }

  private _initForces(): void {
    this.forces = [
      new SpringForce(),
      new LocalRepelForce(),
      new ClusterCohesionForce(),
      new ClusterRepulsionForce(),
      new ComponentBubbleForce(),
      new CenterGravityForce(),
    ];
  }

  // ─── Memory ─────────────────────────────────────────────────────────────────

  private ensureCap(needed: number): void {
    if (needed <= this.cap) return;
    const c = Math.max(needed, 256);
    const old = this.cap;

    const motBuf = new ArrayBuffer(4 * c * 4);
    const posX = new Float32Array(motBuf, 0 * c * 4, c);
    const posY = new Float32Array(motBuf, 1 * c * 4, c);
    const velX = new Float32Array(motBuf, 2 * c * 4, c);
    const velY = new Float32Array(motBuf, 3 * c * 4, c);
    if (old > 0) {
      posX.set(this.posX.subarray(0, old)); posY.set(this.posY.subarray(0, old));
      velX.set(this.velX.subarray(0, old)); velY.set(this.velY.subarray(0, old));
    }
    this.posX = posX; this.posY = posY;
    this.velX = velX; this.velY = velY;

    const pingBuf = new ArrayBuffer(2 * c * 4);
    const axBuf = new Float32Array(pingBuf, 0, c);
    const ayBuf = new Float32Array(pingBuf, c * 4, c);
    const pongBuf = new ArrayBuffer(2 * c * 4);
    const oldAx = new Float32Array(pongBuf, 0, c);
    const oldAy = new Float32Array(pongBuf, c * 4, c);
    if (old > 0) {
      axBuf.set(this.axBuf.subarray(0, old)); ayBuf.set(this.ayBuf.subarray(0, old));
      oldAx.set(this.oldAx.subarray(0, old)); oldAy.set(this.oldAy.subarray(0, old));
    }
    this.axBuf = axBuf; this.ayBuf = ayBuf;
    this.oldAx = oldAx; this.oldAy = oldAy;

    const grow = <T extends Float32Array | Int32Array | Uint8Array>(oldArr: T, Ctor: new (n: number) => T): T => {
      const a = new Ctor(c);
      (a as unknown as Float32Array).set(oldArr as unknown as Float32Array);
      return a;
    };

    this.pinnedArr = grow(this.pinnedArr, Uint8Array);
    this.clIdArr   = grow(this.clIdArr, Int32Array);
    this.compIdArr = grow(this.compIdArr, Int32Array);
    this.degArr    = grow(this.degArr, Int32Array);
    this.iRadArr   = grow(this.iRadArr, Float32Array);
    this.massArr   = grow(this.massArr, Float32Array);
    this.alphaArr  = grow(this.alphaArr, Float32Array);
    const nextNodeIdArr = new Array<string>(c);
    for (let i = 0; i < old; i++) nextNodeIdArr[i] = this.nodeIdArr[i]!;
    this.nodeIdArr = nextNodeIdArr;
    this.activeNodeIndices = new Int32Array(Math.max(c, 256));

    this.cap = c;
  }

  private ensureClusterCap(k: number): void {
    if (this.clCx.length >= k) return;
    const c = Math.max(k, 128);
    this.clCx = new Float32Array(c);
    this.clCy = new Float32Array(c);
    this.clCount = new Int32Array(c);
    this.clRad = new Float32Array(c);
    this.clFx = new Float32Array(c);
    this.clFy = new Float32Array(c);
    this.bigClusterBuf = new Int32Array(c);
  }

  // ─── Topology ───────────────────────────────────────────────────────────────

  setTopology(nodes: GraphEngineNode[], edges: GraphEngineEdge[], opts?: { reheat?: boolean }): void {
    const N = nodes.length;
    this.ensureCap(N);

    // Diff inputs for the reheat decision, captured against the OLD
    // topology before it is replaced: a display update that keeps the node
    // set and only adds edges (a link family switched on) needs to wake
    // just the added edges' neighborhoods, not the whole map.
    const prevEdgeKeys = new Set<string>();
    for (const e of this.edges) prevEdgeKeys.add(edgeKey(e));
    let nodeSetChanged = nodes.length !== this.n;
    if (!nodeSetChanged) {
      for (const nd of nodes) {
        if (!this.nodeIndex.has(nd.nodeUuid)) {
          nodeSetChanged = true;
          break;
        }
      }
    }
    this.n = N;

    // Preserve positions of nodes that survive a topology change so that
    // toggling filters or changing levels does not throw away the layout.
    const oldPositions = new Map<string, { x: number; y: number }>();
    for (const [id, idx] of this.nodeIndex) {
      oldPositions.set(id, { x: this.posX[idx]!, y: this.posY[idx]! });
    }

    this.adjacency.clear();
    this.nodeIndex.clear();
    for (const nd of nodes) this.adjacency.set(nd.nodeUuid, new Map());

    this.edges = [];
    let totalWeight = 0;
    const nodeIdSet = new Set(nodes.map(nd => nd.nodeUuid));
    for (const e of edges) {
      if (nodeIdSet.has(e.source) && nodeIdSet.has(e.target) && e.source !== e.target) {
        this.edges.push({
          source: e.source,
          target: e.target,
          ...(e.type !== undefined ? { type: e.type } : {}),
          ...(e.weight !== undefined ? { weight: e.weight } : {}),
        });
        // Louvain weight: structural links (short rest length) count most.
        const w = 1 / (LINK_REST_MULT[e.type || 'reference'] ?? 1);
        const fwd = this.adjacency.get(e.source)!;
        fwd.set(e.target, (fwd.get(e.target) ?? 0) + w);
        const bwd = this.adjacency.get(e.target)!;
        bwd.set(e.source, (bwd.get(e.source) ?? 0) + w);
        totalWeight += w;
      }
    }

    const nodeIds = nodes.map(nd => nd.nodeUuid);
    this.componentMap = findConnectedComponents(nodeIds, this.adjacency);
    const priorClusters = this.clusterMap.size > 0 ? this.clusterMap : undefined;
    this.clusterMap = detectCommunities(N, nodeIds, this.adjacency, totalWeight, this.rng, priorClusters);

    for (let i = 0; i < N; i++) {
      const inp = nodes[i]!;
      this.nodeIdArr[i] = inp.nodeUuid;
      this.posX[i] = 0; this.posY[i] = 0;
      this.velX[i] = 0; this.velY[i] = 0;
      this.oldAx[i] = 0; this.oldAy[i] = 0;
      this.pinnedArr[i] = inp.pinned ? 1 : 0;
      this.massArr[i] = inp.mass !== undefined && inp.mass > 0 ? inp.mass : 1;
      this.clIdArr[i] = this.clusterMap.get(inp.nodeUuid) ?? 0;
      this.compIdArr[i] = this.componentMap.get(inp.nodeUuid) ?? 0;
      this.degArr[i] = this.adjacency.get(inp.nodeUuid)?.size ?? 0;
      this.iRadArr[i] = 0;
      this.nodeIndex.set(inp.nodeUuid, i);
    }

    this._computeInitialPositions();
    for (let i = 0; i < N; i++) {
      const inp = nodes[i]!;
      const old = oldPositions.get(inp.nodeUuid);
      const explicitX = inp.x !== undefined && inp.x !== 0;
      const explicitY = inp.y !== undefined && inp.y !== 0;
      if (explicitX) {
        this.posX[i] = inp.x!;
      } else if (old) {
        this.posX[i] = old.x;
      }
      if (explicitY) {
        this.posY[i] = inp.y!;
      } else if (old) {
        this.posY[i] = old.y;
      }
    }

    this._rebuildEdgeArrays();
    this._rebuildActiveIndices();
    this._updateClusterData();

    // Re-initialize forces with new topology
    for (const f of this.forces) f.initialize(this);

    // A topology change re-animates what the change actually disturbs —
    // unless the caller asks for quiet (display filtering that only REMOVES
    // edges: the surviving layout is preserved and already at rest, so no
    // reheat is wanted or needed).
    //   • Node-set change (or the first topology): global reheat — new
    //     nodes need the full relax, exactly as before.
    //   • Same node set, edges ADDED (a link family switched on): only the
    //     added edges' neighborhoods wake, with the drag reheat's radius
    //     and alpha — the 2026-12-02 settling-storm fix. The global reheat
    //     woke every node for a family toggle, and the renderer paid for
    //     ~10k moving sprites per streamed frame until the sim settled.
    //     Adding most of the web at once falls back to global (scoping is
    //     meaningless there).
    //   • Nothing added: the surviving web is already at rest — stay quiet.
    if (opts?.reheat !== false) {
      if (nodeSetChanged) {
        this.reheat();
      } else {
        const addedEndpoints: number[] = [];
        let addedCount = 0;
        for (const e of this.edges) {
          if (prevEdgeKeys.has(edgeKey(e))) continue;
          addedCount++;
          const si = this.nodeIndex.get(e.source);
          const ti = this.nodeIndex.get(e.target);
          if (si !== undefined) addedEndpoints.push(si);
          if (ti !== undefined) addedEndpoints.push(ti);
        }
        if (addedCount > 0) {
          if (addedCount > this.edges.length * TOPOLOGY_GLOBAL_REHEAT_FRACTION) {
            this.reheat();
          } else {
            this.reheatAroundPoints(addedEndpoints, this.config.influenceRadius, this.config.reheatAlpha);
          }
        }
      }
    }
  }

  private _rebuildEdgeArrays(): void {
    const E = this.edges.length;
    const cap = Math.max(E * 2, 64);
    if (this.edgeSrc.length < E) {
      this.edgeSrc     = new Int32Array(cap);
      this.edgeTgt     = new Int32Array(cap);
      this.edgeRest    = new Float32Array(cap);
      this.edgeStiff   = new Float32Array(cap);
      this.edgeCompress = new Float32Array(cap);
    }
    const deg = this.degArr;
    const rest0 = this.config.idealDistance;
    const clId = this.clIdArr;
    let valid = 0;
    for (const e of this.edges) {
      const si = this.nodeIndex.get(e.source);
      const ti = this.nodeIndex.get(e.target);
      if (si === undefined || ti === undefined) continue;
      const maxDeg = Math.max(deg[si]!, deg[ti]!, 1);
      const isInterCluster = clId[si] !== clId[ti]!;
      const type = e.type || 'reference';
      const restMult = LINK_REST_MULT[type]! ?? 1.0;
      const stiffMult = LINK_STIFF_MULT[type]! ?? 1.0;
      const compressMult = LINK_COMPRESS_MULT[type]! ?? 1.0;
      this.edgeSrc[valid]     = si;
      this.edgeTgt[valid]     = ti;
      // Inter-cluster bridges stay visible but loose — they must not weld
      // communities together against the soft-shell repulsion.
      this.edgeRest[valid]    = (isInterCluster ? rest0 * 2.2 : rest0) * restMult;
      const stiffScale = this.config.linkCountAttraction ? 1 / Math.sqrt(maxDeg) : 1 / maxDeg;
      this.edgeStiff[valid]   = stiffScale * (isInterCluster ? 0.35 : 1.0) * stiffMult;
      this.edgeCompress[valid] = compressMult;
      valid++;
    }
    this.numEdges = valid;
  }

  private _rebuildActiveIndices(): void {
    const N = this.n;
    const pin = this.pinnedArr;
    let count = 0;
    for (let i = 0; i < N; i++) {
      if (!pin[i]) this.activeNodeIndices[count++] = i;
    }
    this.activeCount = count;
  }

  // ─── Initial positions ──────────────────────────────────────────────────────

  private _computeInitialPositions(): void {
    const cfg = this.config, rng = this.rng, N = this.n;

    const componentGroups = new Map<number, number[]>();
    for (let i = 0; i < N; i++) {
      const cId = this.compIdArr[i]!;
      let g = componentGroups.get(cId);
      if (!g) { g = []; componentGroups.set(cId, g); }
      g.push(i);
    }

    const shellRadius = (count: number): number =>
      Math.min(cfg.idealDistance * 0.5 * Math.sqrt(count), cfg.idealDistance * 6);
    const tightShell = cfg.idealDistance * 0.4;
    const clusterMargin = Math.max(cfg.clusterSpacing, cfg.clusterMargin);

    // Pass A: plan cluster centers (relative to the component center) for
    // every component. The component's radius is the plan's extent.
    const clusterPlans = new Map<number, { clIds: number[]; offsets: Float32Array; extent: number }>();
    const compIds = [...componentGroups.keys()];
    for (const cId of compIds) {
      const nodeIndices = componentGroups.get(cId)!;
      const clusterGroups = new Map<number, number[]>();
      for (const idx of nodeIndices) {
        const kId = this.clIdArr[idx]!;
        let cg = clusterGroups.get(kId);
        if (!cg) { cg = []; clusterGroups.set(kId, cg); }
        cg.push(idx);
      }
      const clIds = [...clusterGroups.keys()];
      const plan = planDiscCenters(
        clIds.map((k) => {
          const count = clusterGroups.get(k)!.length;
          return { count, rad: shellRadius(count) };
        }),
        { bigMargin: clusterMargin, midShell: clusterMargin, tightShell, angle0: rng.next() * Math.PI * 2 },
      );
      clusterPlans.set(cId, { clIds, offsets: plan.offsets, extent: plan.extent });
    }

    // Pass B: plan component centers — radius-aware like the clusters, so a
    // big component's disc never swallows its neighbors at seed time. The
    // mid/tight shells target ~400/~120 unit spacings (the Fermat spiral's
    // asymptotic point spacing is ≈ 1.77 × the shell): with alpha-gated
    // settling the seed IS the final layout for anything without springs —
    // the bands open at the density they should rest at.
    const compPlan = planDiscCenters(
      compIds.map((cId) => ({ count: componentGroups.get(cId)!.length, rad: clusterPlans.get(cId)!.extent })),
      {
        bigMargin: Math.max(cfg.componentSpacing, clusterMargin),
        midShell: Math.max(cfg.idealDistance * 2.26, clusterMargin * 0.4),
        tightShell: cfg.idealDistance * 0.68,
        angle0: 0,
      },
    );
    const compCenter = new Map<number, { x: number; y: number }>();
    for (let ci = 0; ci < compIds.length; ci++) {
      compCenter.set(compIds[ci]!, { x: compPlan.offsets[ci * 2]!, y: compPlan.offsets[ci * 2 + 1]! });
    }

    // Pass C: emit node positions — component center + cluster offset +
    // the phylotaxis spiral within the cluster (spacing ≈ ideal distance).
    const goldenAngle = 2.399963229728653;
    for (const cId of compIds) {
      const cc = compCenter.get(cId)!;
      const { clIds, offsets } = clusterPlans.get(cId)!;
      const nodeIndices = componentGroups.get(cId)!;
      const clusterGroups = new Map<number, number[]>();
      for (const idx of nodeIndices) {
        const kId = this.clIdArr[idx]!;
        let cg = clusterGroups.get(kId);
        if (!cg) { cg = []; clusterGroups.set(kId, cg); }
        cg.push(idx);
      }
      for (let ki = 0; ki < clIds.length; ki++) {
        const members = clusterGroups.get(clIds[ki]!)!;
        const clCX = cc.x + offsets[ki * 2]!;
        const clCY = cc.y + offsets[ki * 2 + 1]!;
        const spiralAngle0 = rng.next() * Math.PI * 2;
        for (let ni = 0; ni < members.length; ni++) {
          const idx = members[ni]!;
          const r = cfg.idealDistance * 0.5 * Math.sqrt(ni + 1);
          const angle = spiralAngle0 + ni * goldenAngle;
          this.posX[idx] = clCX + r * Math.cos(angle);
          this.posY[idx] = clCY + r * Math.sin(angle);
          this.iRadArr[idx] = r;
        }
      }
    }
  }

  // ─── Cluster data ───────────────────────────────────────────────────────────

  private _updateClusterData(): void {
    const N = this.n;
    const clId = this.clIdArr;
    let maxClId = 0;
    for (let i = 0; i < N; i++) { if (clId[i]! > maxClId) maxClId = clId[i]!; }
    const K = maxClId + 1;
    this.ensureClusterCap(K);

    const cx = this.clCx, cy = this.clCy, cc = this.clCount, crad = this.clRad;
    cx.fill(0, 0, K); cy.fill(0, 0, K); cc.fill(0, 0, K); crad.fill(0, 0, K);

    for (let i = 0; i < N; i++) {
      const c = clId[i]!; cx[c]! += this.posX[i]!; cy[c]! += this.posY[i]!; cc[c]!++;
    }

    const idealDist = this.config.idealDistance;
    let bigCount = 0;
    for (let i = 0; i < K; i++) {
      if (cc[i]! > 0) {
        cx[i]! /= cc[i]!; cy[i]! /= cc[i]!;
        // The community's shell radius — the same measure cohesion uses, and
        // the surface the inter-cluster soft shell pushes apart.
        crad[i] = Math.min(idealDist * 0.5 * Math.sqrt(cc[i]!), idealDist * 6);
        if (cc[i]! > 1) this.bigClusterBuf[bigCount++] = i;
      }
    }
    this.bigClusterCount = bigCount;
  }

  // ─── Simulation step ────────────────────────────────────────────────────────

  step(): void {
    if (this.n === 0) return;

    // Cool every node's activity toward 0.
    const decay = this.config.alphaDecay;
    const alphas = this.alphaArr;
    for (let i = 0; i < this.n; i++) {
      alphas[i]! -= alphas[i]! * decay;
    }

    this._updateClusterData();

    // Apply forces (each scales by the per-node alpha)
    for (const f of this.forces) {
      f.apply();
    }

    // Integrate
    this.energy = integrate(
      this.integratorState,
      this.config,
      this.n,
      this.activeCount,
      this.activeNodeIndices,
      this.posX, this.posY,
      this.velX, this.velY,
      this.axBuf, this.ayBuf,
      this.oldAx, this.oldAy,
      this.alphaArr,
      this.massArr,
    );
    this.ticks++;

    // Swap force buffers O(1) + zero scratch with native fill
    const tmpAx = this.axBuf; this.axBuf = this.oldAx; this.oldAx = tmpAx;
    const tmpAy = this.ayBuf; this.ayBuf = this.oldAy; this.oldAy = tmpAy;
    this.axBuf.fill(0, 0, this.n);
    this.ayBuf.fill(0, 0, this.n);

    this._updateSettled();
  }

  /**
   * Settling gate: past the hot unfold (alpha below the cool threshold),
   * graph still (mean kinetic energy below the epsilon), AND — the term
   * that keeps a settle honest — the residual unscaled force below
   * settleResidualEps. Without the residual term the gate freezes on
   * schedule: alpha starves the forces to zero, velocities read "still"
   * while the configuration sits far from balance, and the stored imbalance
   * wakes with a vengeance the moment a drag reheats the neighborhood
   * (measured: a "settled" 4-node star jumped ~62 units on a drag reheat;
   * with the gate it moves ~1). The cool threshold sits well above alphaMin
   * on purpose: a graph that reaches force balance early should freeze
   * early, not wait out the whole cooling schedule. A starvation fallback
   * settles a graph that could not balance inside the cooling budget
   * (forces ≈ 0 leave nothing to wake).
   */
  private _updateSettled(): void {
    if (this.settled) return;
    const cfg = this.config;
    const alphas = this.alphaArr;
    let maxAlpha = 0;
    for (let k = 0; k < this.activeCount; k++) {
      const a = alphas[this.activeNodeIndices[k]!]!;
      if (a > maxAlpha) maxAlpha = a;
    }
    const cool = maxAlpha < cfg.alphaCool;
    const quiet = this.energy < cfg.settleEnergyEps;
    const balanced = this.integratorState.maxResidual < cfg.settleResidualEps;
    const starved = maxAlpha < cfg.alphaMin * 0.05;
    if ((cool && quiet && balanced) || (starved && quiet)) {
      if (++this.settleStreak >= cfg.settleTicks) {
        this.velX.fill(0, 0, this.n); this.velY.fill(0, 0, this.n);
        this.oldAx.fill(0, 0, this.n); this.oldAy.fill(0, 0, this.n);
        // Frozen means frozen: every alpha hits exactly 0 so no force can
        // re-apply on the next tick — a local reheat leaves distant nodes
        // with not a pixel of drift.
        this.alphaArr.fill(0, 0, this.n);
        this.settled = true;
      }
    } else {
      this.settleStreak = 0;
    }
  }

  /** Global reheat: every node returns to full activity (topology/config changes). */
  reheat(): void {
    this.alphaArr.fill(1, 0, this.n);
    this.settled = false;
    this.settleStreak = 0;
  }

  /**
   * Local reheat: nodes within `radius` of (x, y) get at least `value`
   * activity; everything else stays at whatever it had (0 at equilibrium).
   * This is what makes dragging a node perturb only its neighborhood.
   */
  reheatLocal(x: number, y: number, radius: number, value: number): void {
    const r2 = radius * radius;
    let touched = false;
    for (let i = 0; i < this.n; i++) {
      const dx = this.posX[i]! - x, dy = this.posY[i]! - y;
      if (dx * dx + dy * dy <= r2 && this.alphaArr[i]! < value) {
        this.alphaArr[i] = value;
        touched = true;
      }
    }
    if (touched) {
      this.settled = false;
      this.settleStreak = 0;
    }
  }

  /**
   * Batched local reheat around a set of nodes (the added edges' endpoints
   * on a family toggle): every node within `radius` of ANY of them gets at
   * least `value` activity. One grid pass over the endpoints keeps this
   * O(N + endpoints) — reheatLocal per endpoint would be O(N × endpoints).
   * Same semantics as reheatLocal: everything outside stays exactly put.
   */
  private reheatAroundPoints(nodeIndices: number[], radius: number, value: number): void {
    if (nodeIndices.length === 0) return;
    const inv = 1 / radius;
    const r2 = radius * radius;
    // Cell key → endpoint indices whose position falls in that cell.
    const cells = new Map<number, number[]>();
    for (const i of nodeIndices) {
      const cx = Math.floor(this.posX[i]! * inv) | 0;
      const cy = Math.floor(this.posY[i]! * inv) | 0;
      const key = ((cx * 73856093) ^ (cy * 19349663)) | 0;
      const cell = cells.get(key);
      if (cell === undefined) cells.set(key, [i]);
      else cell.push(i);
    }
    let touched = false;
    for (let i = 0; i < this.n; i++) {
      if (this.alphaArr[i]! >= value) continue;
      const cx = Math.floor(this.posX[i]! * inv) | 0;
      const cy = Math.floor(this.posY[i]! * inv) | 0;
      let hit = false;
      for (let gx = cx - 1; gx <= cx + 1 && !hit; gx++) {
        for (let gy = cy - 1; gy <= cy + 1 && !hit; gy++) {
          const cell = cells.get(((gx * 73856093) ^ (gy * 19349663)) | 0);
          if (cell === undefined) continue;
          for (const e of cell) {
            const dx = this.posX[i]! - this.posX[e]!;
            const dy = this.posY[i]! - this.posY[e]!;
            if (dx * dx + dy * dy <= r2) {
              hit = true;
              break;
            }
          }
        }
      }
      if (hit) {
        this.alphaArr[i] = value;
        touched = true;
      }
    }
    if (touched) {
      this.settled = false;
      this.settleStreak = 0;
    }
  }

  // ─── Public API ─────────────────────────────────────────────────────────────

  /** The max unscaled residual force from the last tick (the settle gate's
   *  equilibrium measure; 0 at a true freeze). */
  get residual(): number {
    return this.integratorState.maxResidual;
  }

  getState(): GraphEngineState {
    return {
      posX: this.posX.subarray(0, this.n),
      posY: this.posY.subarray(0, this.n),
      velX: this.velX.subarray(0, this.n),
      velY: this.velY.subarray(0, this.n),
      nodeIdArr: this.nodeIdArr.slice(0, this.n),
      nodeCount: this.n,
      energy: this.energy,
      ticks: this.ticks,
      settled: this.settled,
    };
  }

  pinNode(nodeUuid: string): void {
    const idx = this.nodeIndex.get(nodeUuid);
    if (idx !== undefined) {
      this.pinnedArr[idx] = 1;
      this._rebuildActiveIndices();
    }
  }

  unpinNode(nodeUuid: string): void {
    const idx = this.nodeIndex.get(nodeUuid);
    if (idx !== undefined) {
      this.pinnedArr[idx] = 0;
      this.velX[idx] = 0; this.velY[idx] = 0;
      this._rebuildActiveIndices();
    }
  }

  isPinned(nodeUuid: string): boolean {
    const idx = this.nodeIndex.get(nodeUuid);
    return idx !== undefined && this.pinnedArr[idx] === 1;
  }

  moveNode(nodeUuid: string, x: number, y: number): void {
    const idx = this.nodeIndex.get(nodeUuid);
    if (idx !== undefined) { this.posX[idx] = x; this.posY[idx] = y; }
  }

  setConfig(partial: Partial<GraphEngineConfig>): void {
    Object.assign(this.config, partial);
    if (partial.localRepelRadius !== undefined) this.spatialHash.setCellSize(partial.localRepelRadius);
    if (partial.seed !== undefined) this.rng = new SeededRNG(partial.seed);
    if (partial.linkCountAttraction !== undefined) this._rebuildEdgeArrays();
  }

  applyForce(nodeUuid: string, fx: number, fy: number): void {
    const idx = this.nodeIndex.get(nodeUuid);
    if (idx === undefined || this.pinnedArr[idx]) return;
    this.axBuf[idx]! += fx;
    this.ayBuf[idx]! += fy;
  }

  getNodePosition(nodeUuid: string): { x: number; y: number } | undefined {
    const idx = this.nodeIndex.get(nodeUuid);
    if (idx === undefined) return undefined;
    return { x: this.posX[idx]!, y: this.posY[idx]! };
  }

  dispose(): void {
    this.n = 0;
    this.edges = [];
    this.adjacency.clear();
    this.nodeIndex.clear();
  }
}
