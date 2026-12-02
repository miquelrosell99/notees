/**
 * Intent-engine tests (slice 1): the pure (snapshot, caret, gesture) →
 * {ops, inverseOps, caret} | Noop(reason) planner.
 *
 * Three assertion layers per gesture:
 *  1. the plan itself — exact ops, anchors, caret, and typed Noop reasons;
 *  2. the inverse contract — applying ops then inverseOps through the REAL
 *     client write path restores the before-state tree (undo submits
 *     inverses as new ops; nothing rewrites history);
 *  3. convergence — the plan's ops replayed on a fresh identically-seeded
 *     client produce the same tree.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { chainNodeIds } from "@notees/domain";
import type { ContentAst } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import type { ClientWriteOp } from "../src/core/workspace-client/index.js";
import {
  planBackspaceOnEmpty,
  planDeleteAtEnd,
  planEnter,
  planIndent,
  planMergeIntoPrevious,
  planOutdent,
  planReorder,
  type IntentPlan,
} from "../src/editor/intents.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PAGE = "0192c000-0000-7000-8000-000000000010";
const BLOCK_A = "0192c000-0000-7000-8000-0000000000a1";
const BLOCK_B = "0192c000-0000-7000-8000-0000000000b2";
const BLOCK_C = "0192c000-0000-7000-8000-0000000000c3";
const CHILD_1 = "0192c000-0000-7000-8000-0000000000d4";
const CHILD_2 = "0192c000-0000-7000-8000-0000000000e5";
const NEW_ID = "0192c000-0000-7000-8000-0000000000f6";

const text = (value: string): ContentAst => [{ type: "text", text: value }];

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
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

interface SeedBlock {
  id: string;
  parentId?: string;
  ast: ContentAst;
}

async function seed(client: WorkspaceClient, blocks: SeedBlock[]): Promise<void> {
  await client.createObject({ id: PAGE, isEmbedded: false, name: "Intents" });
  for (const block of blocks) {
    await client.createObject({
      id: block.id,
      parentId: block.parentId ?? PAGE,
      contentAst: block.ast,
    });
  }
}

/** Execute a plan's ops through the real client write path, in order. */
async function execute(client: WorkspaceClient, ops: readonly ClientWriteOp[]): Promise<void> {
  for (const op of ops) {
    switch (op.kind) {
      case "create": {
        const { id, ...input } = op.input;
        await client.createObject(id !== undefined ? { ...input, id } : input);
        break;
      }
      case "update":
        await client.updateObject(op.id, op.fields);
        break;
      case "move":
        await client.moveObject(op.id, op.parentId, op.afterId, op.beforeId);
        break;
      case "delete":
        await client.deleteObject(op.id);
        break;
      case "restore":
        await client.restoreObject(op.id);
        break;
      default:
        throw new Error(`unsupported op kind in test executor: ${op.kind}`);
    }
  }
}

interface TreeShape {
  id: string;
  contentAst: ContentAst;
  children: TreeShape[];
}

function treeShape(client: WorkspaceClient): TreeShape[] {
  const map = (nodes: ReturnType<WorkspaceClient["getBlockTree"]>): TreeShape[] =>
    nodes.map((entry) => ({
      id: entry.node.id,
      contentAst: entry.node.contentAst,
      children: map(entry.children),
    }));
  return map(client.getBlockTree(PAGE));
}

function opsOf(plan: IntentPlan): ClientWriteOp[] {
  if (plan.kind !== "ops") throw new Error(`expected an ops plan, got noop ${plan.reason}`);
  return plan.ops;
}

function inverseOf(plan: IntentPlan): ClientWriteOp[] {
  if (plan.kind !== "ops") throw new Error(`expected an ops plan, got noop ${plan.reason}`);
  return plan.inverseOps;
}

function caretOf(plan: IntentPlan) {
  if (plan.kind !== "ops") throw new Error(`expected an ops plan, got noop ${plan.reason}`);
  return plan.caret;
}

function noopReason(plan: IntentPlan): string {
  if (plan.kind !== "noop") throw new Error("expected a noop plan");
  return plan.reason;
}

/** The full round-trip assertion: ops converge, inverses restore. */
async function expectRoundTrip(blocks: SeedBlock[], plan: IntentPlan, expectedTree: (tree: TreeShape[]) => void): Promise<void> {
  const client = await seedClient();
  await seed(client, blocks);
  const before = treeShape(client);
  await execute(client, opsOf(plan));
  expectedTree(treeShape(client));
  await execute(client, inverseOf(plan));
  expect(treeShape(client)).toEqual(before);
}

describe("planEnter", () => {
  it("mid-text: head update + tail create anchored after, caret at the new block's start", async () => {
    const plan = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("hello world"),
      caret: 6,
      childIds: [],
      carrier: null,
      rootEnterNests: false,
      newId: NEW_ID,
    });
    expect(plan).toEqual({
      kind: "ops",
      ops: [
        { kind: "update", id: BLOCK_A, fields: { contentAst: text("hello ") } },
        { kind: "create", input: { id: NEW_ID, parentId: PAGE, contentAst: text("world"), afterId: BLOCK_A } },
      ],
      inverseOps: [{ kind: "delete", id: NEW_ID }, { kind: "update", id: BLOCK_A, fields: { contentAst: text("hello world") } }],
      caret: { blockId: NEW_ID, at: "start" },
    });
    await expectRoundTrip([{ id: BLOCK_A, ast: text("hello world") }], plan, (tree) => {
      expect(tree.map((t) => t.contentAst)).toEqual([text("hello "), text("world")]);
    });
  });

  it("mid-text on a block WITH children: the tail nests as the FIRST child", async () => {
    const plan = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("hello world"),
      caret: 6,
      childIds: [CHILD_1],
      carrier: null,
      rootEnterNests: false,
      newId: NEW_ID,
    });
    expect(opsOf(plan)[1]).toEqual({
      kind: "create",
      input: { id: NEW_ID, parentId: BLOCK_A, contentAst: text("world"), beforeId: CHILD_1 },
    });
    await expectRoundTrip(
      [{ id: BLOCK_A, ast: text("hello world") }, { id: CHILD_1, parentId: BLOCK_A, ast: text("kid") }],
      plan,
      (tree) => {
        expect(tree[0]!.children.map((t) => t.id)).toEqual([NEW_ID, CHILD_1]);
      },
    );
  });

  it("at the start: an empty block BEFORE (beforeId anchor)", async () => {
    const plan = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("first"),
      caret: 0,
      childIds: [],
      carrier: null,
      rootEnterNests: false,
      newId: NEW_ID,
    });
    expect(opsOf(plan)).toEqual([
      { kind: "create", input: { id: NEW_ID, parentId: PAGE, contentAst: [], beforeId: BLOCK_A } },
    ]);
    await expectRoundTrip([{ id: BLOCK_A, ast: text("first") }], plan, (tree) => {
      expect(tree.map((t) => t.id)).toEqual([NEW_ID, BLOCK_A]);
    });
  });

  it("at the end of a childless block: an empty sibling after", async () => {
    const plan = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("only"),
      caret: 4,
      childIds: [],
      carrier: null,
      rootEnterNests: false,
      newId: NEW_ID,
    });
    expect(opsOf(plan)).toEqual([
      { kind: "create", input: { id: NEW_ID, parentId: PAGE, contentAst: [], afterId: BLOCK_A } },
    ]);
  });

  it("at the end of a block WITH children: the new block is the first child", () => {
    const plan = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("parent"),
      caret: 6,
      childIds: [CHILD_1],
      carrier: null,
      rootEnterNests: false,
      newId: NEW_ID,
    });
    expect(opsOf(plan)).toEqual([
      { kind: "create", input: { id: NEW_ID, parentId: BLOCK_A, contentAst: [], beforeId: CHILD_1 } },
    ]);
  });

  it("the focused view's root row never sibling-splits (rootEnterNests)", () => {
    // Mid-text: the tail becomes the first child even with no children yet.
    const mid = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("hello world"),
      caret: 6,
      childIds: [],
      carrier: null,
      rootEnterNests: true,
      newId: NEW_ID,
    });
    expect(opsOf(mid)[1]).toEqual({
      kind: "create",
      input: { id: NEW_ID, parentId: BLOCK_A, contentAst: text("world") },
    });
    // At caret 0 the whole text moves into the first child.
    const atStart = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("all"),
      caret: 0,
      childIds: [],
      carrier: null,
      rootEnterNests: true,
      newId: NEW_ID,
    });
    expect(opsOf(atStart)).toEqual([
      { kind: "update", id: BLOCK_A, fields: { contentAst: [] } },
      { kind: "create", input: { id: NEW_ID, parentId: BLOCK_A, contentAst: text("all") } },
    ]);
  });

  it("a single-value carrier always takes the child branch", () => {
    const plan = planEnter({
      blockId: BLOCK_A,
      parentId: PAGE,
      cut: text("value"),
      caret: 5,
      childIds: [],
      carrier: { multi: false },
      rootEnterNests: false,
      newId: NEW_ID,
    });
    expect(opsOf(plan)).toEqual([
      { kind: "create", input: { id: NEW_ID, parentId: BLOCK_A, contentAst: [] } },
    ]);
  });
});

describe("planMergeIntoPrevious", () => {
  it("same-parent childless: update the target, delete the source, caret at the merge point", async () => {
    const plan = planMergeIntoPrevious({
      blockId: BLOCK_B,
      parentId: PAGE,
      base: text("world"),
      target: { id: BLOCK_A, parentId: PAGE, base: text("hello "), childIds: [] },
      sourceChildIds: [],
    });
    expect(plan).toEqual({
      kind: "ops",
      ops: [
        { kind: "update", id: BLOCK_A, fields: { contentAst: text("hello world") } },
        { kind: "delete", id: BLOCK_B },
      ],
      inverseOps: [
        { kind: "update", id: BLOCK_A, fields: { contentAst: text("hello ") } },
        { kind: "update", id: BLOCK_B, fields: { contentAst: text("world") } },
        { kind: "restore", id: BLOCK_B },
      ],
      caret: { blockId: BLOCK_A, at: 6 },
    });
    await expectRoundTrip(
      [{ id: BLOCK_A, ast: text("hello ") }, { id: BLOCK_B, ast: text("world") }],
      plan,
      (tree) => {
        expect(tree).toHaveLength(1);
        expect(tree[0]!.contentAst).toEqual(text("hello world"));
      },
    );
  });

  it("an only child merges into its parent, its children following", async () => {
    const plan = planMergeIntoPrevious({
      blockId: BLOCK_B,
      parentId: BLOCK_A,
      base: text("child"),
      target: { id: BLOCK_A, parentId: PAGE, base: text("parent "), childIds: [BLOCK_B] },
      sourceChildIds: [CHILD_1],
    });
    expect(opsOf(plan)).toEqual([
      { kind: "update", id: BLOCK_A, fields: { contentAst: text("parent child") } },
      { kind: "move", id: CHILD_1, parentId: BLOCK_A },
      { kind: "delete", id: BLOCK_B },
    ]);
  });

  it("the guard refuses a same-parent merge when the source has children", () => {
    const plan = planMergeIntoPrevious({
      blockId: BLOCK_B,
      parentId: PAGE,
      base: text("world"),
      target: { id: BLOCK_A, parentId: PAGE, base: text("hello "), childIds: [] },
      sourceChildIds: [CHILD_1],
    });
    expect(noopReason(plan)).toBe("merge-guard");
  });

  it("no merge target is a typed noop", () => {
    const plan = planMergeIntoPrevious({
      blockId: BLOCK_A,
      parentId: PAGE,
      base: text("first"),
      target: null,
      sourceChildIds: [],
    });
    expect(noopReason(plan)).toBe("no-previous-sibling");
  });
});

describe("planBackspaceOnEmpty", () => {
  it("with children: promotes them into the block's place, then deletes it", async () => {
    const plan = planBackspaceOnEmpty({
      blockId: BLOCK_B,
      parentId: PAGE,
      childIds: [CHILD_1, CHILD_2],
      previousSiblingId: BLOCK_A,
    });
    expect(opsOf(plan)).toEqual([
      { kind: "move", id: CHILD_1, parentId: PAGE, afterId: BLOCK_B },
      { kind: "move", id: CHILD_2, parentId: PAGE, afterId: CHILD_1 },
      { kind: "delete", id: BLOCK_B },
    ]);
    expect(caretOf(plan)).toEqual({ blockId: BLOCK_A, at: "end" });
    await expectRoundTrip(
      [
        { id: BLOCK_A, ast: text("before") },
        { id: BLOCK_B, ast: [] },
        { id: CHILD_1, parentId: BLOCK_B, ast: text("one") },
        { id: CHILD_2, parentId: BLOCK_B, ast: text("two") },
      ],
      plan,
      (tree) => {
        expect(tree.map((t) => t.id)).toEqual([BLOCK_A, CHILD_1, CHILD_2]);
      },
    );
  });

  it("childless: deletes the block", () => {
    const plan = planBackspaceOnEmpty({
      blockId: BLOCK_B,
      parentId: PAGE,
      childIds: [],
      previousSiblingId: BLOCK_A,
    });
    expect(opsOf(plan)).toEqual([{ kind: "delete", id: BLOCK_B }]);
    expect(caretOf(plan)).toEqual({ blockId: BLOCK_A, at: "end" });
  });

  it("a childless block with children at the page level refuses loud", () => {
    const plan = planBackspaceOnEmpty({
      blockId: BLOCK_B,
      parentId: null,
      childIds: [CHILD_1],
      previousSiblingId: null,
    });
    expect(noopReason(plan)).toBe("page-level-edge");
  });
});

describe("planDeleteAtEnd", () => {
  it("merges a childless next sibling", async () => {
    const plan = planDeleteAtEnd({
      blockId: BLOCK_A,
      parentId: PAGE,
      base: text("hello "),
      nextSibling: { id: BLOCK_B, base: text("world"), childIds: [] },
      childIds: [],
      onlyChild: null,
    });
    expect(opsOf(plan)).toEqual([
      { kind: "update", id: BLOCK_A, fields: { contentAst: text("hello world") } },
      { kind: "delete", id: BLOCK_B },
    ]);
    await expectRoundTrip(
      [{ id: BLOCK_A, ast: text("hello ") }, { id: BLOCK_B, ast: text("world") }],
      plan,
      (tree) => {
        expect(tree).toHaveLength(1);
      },
    );
  });

  it("refuses when the next sibling has children", () => {
    const plan = planDeleteAtEnd({
      blockId: BLOCK_A,
      parentId: PAGE,
      base: text("a"),
      nextSibling: { id: BLOCK_B, base: text("b"), childIds: [CHILD_1] },
      childIds: [],
      onlyChild: null,
    });
    expect(noopReason(plan)).toBe("next-sibling-has-children");
  });

  it("with no next sibling, an only child merges up (grandchildren move into place)", () => {
    const plan = planDeleteAtEnd({
      blockId: BLOCK_A,
      parentId: PAGE,
      base: text("parent "),
      nextSibling: null,
      childIds: [BLOCK_B],
      onlyChild: { id: BLOCK_B, base: text("child"), childIds: [CHILD_1] },
    });
    expect(opsOf(plan)).toEqual([
      { kind: "update", id: BLOCK_A, fields: { contentAst: text("parent child") } },
      { kind: "move", id: CHILD_1, parentId: BLOCK_A },
      { kind: "delete", id: BLOCK_B },
    ]);
  });

  it("no next sibling and no single child is a typed noop", () => {
    const plan = planDeleteAtEnd({
      blockId: BLOCK_A,
      parentId: PAGE,
      base: text("a"),
      nextSibling: null,
      childIds: [],
      onlyChild: null,
    });
    expect(noopReason(plan)).toBe("no-next-sibling");
  });
});

describe("planIndent / planOutdent", () => {
  it("indent moves under the previous sibling with no anchor (append)", () => {
    const plan = planIndent({
      blockId: BLOCK_B,
      placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: null },
      previousSiblingId: BLOCK_A,
    });
    expect(opsOf(plan)).toEqual([{ kind: "move", id: BLOCK_B, parentId: BLOCK_A }]);
    expect(inverseOf(plan)).toEqual([
      { kind: "move", id: BLOCK_B, parentId: PAGE, afterId: BLOCK_A },
    ]);
  });

  it("indent with no previous sibling is a typed noop", () => {
    const plan = planIndent({
      blockId: BLOCK_A,
      placement: { parentId: PAGE, previousSiblingId: null, nextSiblingId: BLOCK_B },
      previousSiblingId: null,
    });
    expect(noopReason(plan)).toBe("no-previous-sibling");
  });

  it("outdent (direct) moves to the grandparent after the parent", () => {
    const plan = planOutdent({
      blockId: CHILD_1,
      placement: { parentId: BLOCK_A, previousSiblingId: null, nextSiblingId: CHILD_2 },
      grandParentId: PAGE,
      followerIds: [CHILD_2],
      mode: "direct",
    });
    expect(opsOf(plan)).toEqual([{ kind: "move", id: CHILD_1, parentId: PAGE, afterId: BLOCK_A }]);
  });

  it("outdent (logical) drags the followers under the outdented block", async () => {
    const plan = planOutdent({
      blockId: CHILD_1,
      placement: { parentId: BLOCK_A, previousSiblingId: null, nextSiblingId: CHILD_2 },
      grandParentId: PAGE,
      followerIds: [CHILD_2],
      mode: "logical",
    });
    expect(opsOf(plan)).toEqual([
      { kind: "move", id: CHILD_1, parentId: PAGE, afterId: BLOCK_A },
      { kind: "move", id: CHILD_2, parentId: CHILD_1 },
    ]);
    await expectRoundTrip(
      [
        { id: BLOCK_A, ast: text("parent") },
        { id: CHILD_1, parentId: BLOCK_A, ast: text("outdent-me") },
        { id: CHILD_2, parentId: BLOCK_A, ast: text("follower") },
      ],
      plan,
      (tree) => {
        expect(tree.map((t) => t.id)).toEqual([BLOCK_A, CHILD_1]);
        expect(tree[1]!.children.map((t) => t.id)).toEqual([CHILD_2]);
      },
    );
  });

  it("outdent at the top level is a page-level-edge noop", () => {
    const plan = planOutdent({
      blockId: BLOCK_A,
      placement: { parentId: PAGE, previousSiblingId: null, nextSiblingId: null },
      grandParentId: null,
      followerIds: [],
      mode: "logical",
    });
    expect(noopReason(plan)).toBe("page-level-edge");
  });
});

describe("date-chain lock", () => {
  const dayId = chainNodeIds("2026-12-02").day;

  it("move gestures on a date node are typed noops (SCHEMA.md Datetime)", () => {
    expect(
      noopReason(
        planIndent({
          blockId: dayId,
          placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: null },
          previousSiblingId: BLOCK_A,
        }),
      ),
    ).toBe("date-chain-locked");
    expect(
      noopReason(
        planOutdent({
          blockId: dayId,
          placement: { parentId: PAGE, previousSiblingId: null, nextSiblingId: null },
          grandParentId: BLOCK_A,
          followerIds: [],
          mode: "logical",
        }),
      ),
    ).toBe("date-chain-locked");
    expect(
      noopReason(
        planReorder({
          blockId: dayId,
          placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: BLOCK_B },
          direction: "up",
        }),
      ),
    ).toBe("date-chain-locked");
  });
});

describe("planReorder", () => {
  it("up anchors beforeId on the previous sibling; down afterId on the next", () => {
    const up = planReorder({
      blockId: BLOCK_B,
      placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: BLOCK_C },
      direction: "up",
    });
    expect(opsOf(up)).toEqual([{ kind: "move", id: BLOCK_B, parentId: PAGE, beforeId: BLOCK_A }]);
    const down = planReorder({
      blockId: BLOCK_B,
      placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: BLOCK_C },
      direction: "down",
    });
    expect(opsOf(down)).toEqual([{ kind: "move", id: BLOCK_B, parentId: PAGE, afterId: BLOCK_C }]);
  });

  it("edges are typed noops", () => {
    expect(
      noopReason(
        planReorder({
          blockId: BLOCK_A,
          placement: { parentId: PAGE, previousSiblingId: null, nextSiblingId: BLOCK_B },
          direction: "up",
        }),
      ),
    ).toBe("no-previous-sibling");
    expect(
      noopReason(
        planReorder({
          blockId: BLOCK_B,
          placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: null },
          direction: "down",
        }),
      ),
    ).toBe("no-next-sibling");
  });

  it("the inverse restores the previous sibling position as a new move op", async () => {
    const plan = planReorder({
      blockId: BLOCK_B,
      placement: { parentId: PAGE, previousSiblingId: BLOCK_A, nextSiblingId: BLOCK_C },
      direction: "up",
    });
    await expectRoundTrip(
      [{ id: BLOCK_A, ast: text("a") }, { id: BLOCK_B, ast: text("b") }, { id: BLOCK_C, ast: text("c") }],
      plan,
      (tree) => {
        expect(tree.map((t) => t.id)).toEqual([BLOCK_B, BLOCK_A, BLOCK_C]);
      },
    );
  });
});
