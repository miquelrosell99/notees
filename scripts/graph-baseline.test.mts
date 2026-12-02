/**
 * Pins for graph-baseline.mts — the baseline's comparability contract:
 * later replacements (the owner-gated renderer slice) compare against these
 * fixtures, so the generator and the engine run must be byte-deterministic
 * for a given seed.
 *
 * Run: node --import tsx --test scripts/graph-baseline.test.mts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { generateGraphTopology, measureSize } from "./graph-baseline.mts";

test("the generator is deterministic for a given seed", () => {
  const a = generateGraphTopology(500, 42);
  const b = generateGraphTopology(500, 42);
  assert.deepEqual(a, b);
});

test("a different seed yields a different workspace", () => {
  const a = generateGraphTopology(500, 42);
  const b = generateGraphTopology(500, 43);
  assert.notDeepEqual(a, b);
});

test("the workspace shape: classes + tags + pages, every edge endpoint in the node set", () => {
  const { nodes, edges } = generateGraphTopology(1000, 42);
  assert.equal(nodes.length, 1000);
  const ids = new Set(nodes.map((n) => n.id));
  assert.equal(ids.size, 1000);
  for (const edge of edges) {
    assert.ok(ids.has(edge.source), `edge source ${edge.source} in the node set`);
    assert.ok(ids.has(edge.target), `edge target ${edge.target} in the node set`);
  }
  const kinds = new Set(edges.map((e) => e.kind));
  for (const kind of ["mention", "property", "tag", "parent", "class", "semantic", "temporal"]) {
    assert.ok(kinds.has(kind as (typeof edges)[number]["kind"]), `family ${kind} present`);
  }
  // Orphans exist (the orphan filter has something to cut) but the graph is
  // mostly connected.
  const linked = new Set<string>();
  for (const edge of edges) {
    linked.add(edge.source);
    linked.add(edge.target);
  }
  assert.ok(linked.size > nodes.length * 0.5);
});

test("the engine run is deterministic: same seed, same ticks and positions hash", () => {
  const a = measureSize(300, 42);
  const b = measureSize(300, 42);
  assert.equal(a.positionsHash, b.positionsHash);
  assert.equal(a.ticksToSettled, b.ticksToSettled);
  assert.ok(a.ticksToSettled > 0);
});
