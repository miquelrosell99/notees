/**
 * Editor gesture characterization — the golden "gesture → op batch →
 * replayed tree" record (slice 0 of the editor kernel extraction).
 *
 * Every case drives the REAL editor (PageView over an in-process
 * WorkspaceClient + MemoryRelay, jsdom) through one keyboard gesture,
 * records the exact write batch the gesture issued, asserts the batch
 * against the golden record, then REPLAYS the batch op-by-op onto a second
 * freshly-seeded client and asserts both clients converge to the same
 * block tree. The replay is the convergence half of the contract: the ops
 * a gesture emits, applied through the real write path, reproduce the tree
 * the gesture produced.
 *
 * A red test here after a refactor means the refactor changed the gesture
 * contract — the op vocabulary, the anchors, or the resulting tree.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import type { ContentAst } from "@notees/protocol";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import type { CreateObjectInput, UpdateObjectInput } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { SAVE_DEBOUNCE_MS } from "../src/features/block-editor/index.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PAGE = "0192c000-0000-7000-8000-000000000010";
const BLOCK_A = "0192c000-0000-7000-8000-0000000000a1";
const BLOCK_B = "0192c000-0000-7000-8000-0000000000b2";
const BLOCK_C = "0192c000-0000-7000-8000-0000000000c3";
const CHILD_1 = "0192c000-0000-7000-8000-0000000000d4";
const CHILD_2 = "0192c000-0000-7000-8000-0000000000e5";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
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

// --- op recording ------------------------------------------------------------

type RecordedOp =
  | { op: "create"; input: CreateObjectInput; resultId: string }
  | { op: "update"; id: string; fields: UpdateObjectInput }
  | { op: "merge"; id: string; ast: ContentAst }
  | { op: "move"; id: string; parentId: string | null; afterId?: string; beforeId?: string }
  | { op: "delete"; id: string };

/** Spy the client's write surface, recording every op WITH create results. */
function recordOps(client: WorkspaceClient): RecordedOp[] {
  const ops: RecordedOp[] = [];
  const create = client.createObject.bind(client);
  vi.spyOn(client, "createObject").mockImplementation(async (input: CreateObjectInput) => {
    const resultId = await create(input);
    ops.push({ op: "create", input, resultId });
    return resultId;
  });
  const update = client.updateObject.bind(client);
  vi.spyOn(client, "updateObject").mockImplementation(async (id: string, fields: UpdateObjectInput) => {
    ops.push({ op: "update", id, fields });
    return update(id, fields);
  });
  const merge = client.mergeObjectText.bind(client);
  vi.spyOn(client, "mergeObjectText").mockImplementation(async (id: string, ast: ContentAst) => {
    ops.push({ op: "merge", id, ast });
    return merge(id, ast);
  });
  const move = client.moveObject.bind(client);
  vi.spyOn(client, "moveObject").mockImplementation(
    async (id: string, parentId: string | null, afterId?: string, beforeId?: string) => {
      ops.push({
        op: "move",
        id,
        parentId,
        ...(afterId !== undefined ? { afterId } : {}),
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      return move(id, parentId, afterId, beforeId);
    },
  );
  const del = client.deleteObject.bind(client);
  vi.spyOn(client, "deleteObject").mockImplementation(async (id: string) => {
    ops.push({ op: "delete", id });
    return del(id);
  });
  const apply = client.applyOps.bind(client);
  vi.spyOn(client, "applyOps").mockImplementation(async (batch, opts) => {
    const results = await apply(batch, opts);
    batch.forEach((op, index) => {
      switch (op.kind) {
        case "create":
          ops.push({ op: "create", input: op.input, resultId: results[index]! });
          break;
        case "update":
          ops.push({ op: "update", id: op.id, fields: op.fields });
          break;
        case "move":
          ops.push({
            op: "move", id: op.id, parentId: op.parentId,
            ...(op.afterId !== undefined ? { afterId: op.afterId } : {}),
            ...(op.beforeId !== undefined ? { beforeId: op.beforeId } : {}),
          });
          break;
        case "delete":
          ops.push({ op: "delete", id: op.id });
          break;
      }
    });
    return results;
  });
  return ops;
}

/** Replay a recorded batch onto a fresh client through the same write path. */
async function replayOps(client: WorkspaceClient, ops: readonly RecordedOp[]): Promise<void> {
  for (const recorded of ops) {
    switch (recorded.op) {
      case "create":
        // The recorded result id pins identity across the replay.
        await client.createObject({ ...recorded.input, id: recorded.resultId });
        break;
      case "update":
        await client.updateObject(recorded.id, recorded.fields);
        break;
      case "merge":
        await client.mergeObjectText(recorded.id, recorded.ast);
        break;
      case "move":
        await client.moveObject(recorded.id, recorded.parentId, recorded.afterId, recorded.beforeId);
        break;
      case "delete":
        await client.deleteObject(recorded.id);
        break;
    }
  }
}

interface TreeShape {
  id: string;
  contentAst: ContentAst;
  children: TreeShape[];
}

function treeShape(client: WorkspaceClient, pageId: string): TreeShape[] {
  const map = (nodes: ReturnType<WorkspaceClient["getBlockTree"]>): TreeShape[] =>
    nodes.map((entry) => ({
      id: entry.node.id,
      contentAst: entry.node.contentAst,
      children: map(entry.children),
    }));
  return map(client.getBlockTree(pageId));
}

/** The write ops a gesture issued, minus focus/navigation side effects. */
function opSignatures(ops: readonly RecordedOp[]): unknown[] {
  return ops.map((recorded) => {
    switch (recorded.op) {
      case "create":
        return { op: "create", input: recorded.input };
      case "update":
        return { op: "update", id: recorded.id, fields: recorded.fields };
      case "merge":
        return { op: "merge", id: recorded.id, ast: recorded.ast };
      case "move":
        return {
          op: "move",
          id: recorded.id,
          parentId: recorded.parentId,
          ...(recorded.afterId !== undefined ? { afterId: recorded.afterId } : {}),
          ...(recorded.beforeId !== undefined ? { beforeId: recorded.beforeId } : {}),
        };
      case "delete":
        return { op: "delete", id: recorded.id };
    }
  });
}

// --- editor driving helpers (the outliner-editor harness idiom) ---------------

function clickIntoBlock(container: HTMLElement, index: number): HTMLElement {
  const contents = container.querySelectorAll<HTMLElement>(".nt-block-content");
  const target = contents[index];
  if (target === undefined) throw new Error(`no .nt-block-content at index ${index}`);
  fireEvent.click(target);
  const editor = target.querySelector<HTMLElement>(".nt-block-text");
  if (editor === null) throw new Error("editor did not mount after click");
  return editor;
}

function typeInto(editor: HTMLElement, text: string): void {
  editor.textContent = text;
  fireEvent.input(editor);
}

function setProseCaret(editor: HTMLElement, proseOffset: number): void {
  let acc = 0;
  let target: Node | null = null;
  let inner = 0;
  for (const child of Array.from(editor.childNodes)) {
    const len = child.textContent?.length ?? 0;
    if (acc + len >= proseOffset) {
      target = child;
      inner = Math.max(0, proseOffset - acc);
      break;
    }
    acc += len;
  }
  const range = document.createRange();
  if (target === null) {
    range.selectNodeContents(editor);
    range.collapse(false);
  } else {
    const textNode = target instanceof HTMLElement ? (target.firstChild ?? target) : target;
    const max = (textNode.textContent ?? "").length;
    range.setStart(textNode, Math.min(inner, max));
    range.collapse(true);
  }
  const selection = window.getSelection();
  if (selection === null) throw new Error("no selection");
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

async function flushWrites(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

// --- fixtures ------------------------------------------------------------------

const text = (value: string): ContentAst => [{ type: "text", text: value }];

async function seedPage(
  client: WorkspaceClient,
  blocks: Array<{ id: string; text: string; children?: Array<{ id: string; text: string }> }>,
): Promise<void> {
  await client.createObject({ id: PAGE, isEmbedded: false, name: "Golden" });
  for (const block of blocks) {
    await client.createObject({ id: block.id, parentId: PAGE, contentAst: text(block.text) });
    for (const child of block.children ?? []) {
      await client.createObject({ id: child.id, parentId: block.id, contentAst: text(child.text) });
    }
  }
}

interface GestureRun {
  client: WorkspaceClient;
  ops: RecordedOp[];
  tree: TreeShape[];
}

/** Seed, render, gesture, record — the shared harness. */
async function runGesture(
  blocks: Array<{ id: string; text: string; children?: Array<{ id: string; text: string }> }>,
  gesture: (container: HTMLElement, client: WorkspaceClient) => Promise<void>,
): Promise<GestureRun> {
  const client = await seedClient();
  await seedPage(client, blocks);
  const { container } = render(<PageView client={client} pageId={PAGE} />);
  const ops = recordOps(client);
  await gesture(container, client);
  await flushWrites();
  return { client, ops, tree: treeShape(client, PAGE) };
}

/** Replay the recorded batch onto a fresh identically-seeded client. */
async function replay(
  blocks: Array<{ id: string; text: string; children?: Array<{ id: string; text: string }> }>,
  ops: readonly RecordedOp[],
): Promise<TreeShape[]> {
  const client = await seedClient();
  await seedPage(client, blocks);
  await replayOps(client, ops);
  return treeShape(client, PAGE);
}

// --- the golden gesture matrix ---------------------------------------------------

describe("Enter", () => {
  it("at the start: a new empty block BEFORE this one (beforeId anchor)", async () => {
    const blocks = [
      { id: BLOCK_A, text: "first" },
      { id: BLOCK_B, text: "second" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 0);
      setProseCaret(editor, 0);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Enter" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "create", input: { id: (run.ops[0] as Extract<RecordedOp, { op: "create" }>).resultId, parentId: PAGE, contentAst: [], beforeId: BLOCK_A } },
    ]);
    expect(run.tree.map((t) => t.id)).toHaveLength(3);
    expect(run.tree[0]!.contentAst).toEqual([]);
    expect(run.tree[1]!.id).toBe(BLOCK_A);
    // Replay converges.
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });

  it("mid-text: the head stays, the tail moves to a sibling right after (afterId anchor)", async () => {
    const blocks = [
      { id: BLOCK_A, text: "hello world" },
      { id: BLOCK_B, text: "next" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 0);
      setProseCaret(editor, 6);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Enter" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "update", id: BLOCK_A, fields: { contentAst: text("hello ") } },
      {
        op: "create",
        input: { id: (run.ops[1] as Extract<RecordedOp, { op: "create" }>).resultId, parentId: PAGE, contentAst: text("world"), afterId: BLOCK_A },
      },
    ]);
    expect(run.tree.map((t) => t.contentAst)).toEqual([text("hello "), text("world"), text("next")]);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });

  it("mid-text: the update and create ride ONE applyOps batch", async () => {
    const client = await seedClient();
    await seedPage(client, [{ id: BLOCK_A, text: "hello world" }]);
    const applySpy = vi.spyOn(client, "applyOps");
    const { container } = render(<PageView client={client} pageId={PAGE} />);
    const editor = clickIntoBlock(container, 0);
    setProseCaret(editor, 6);

    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(applySpy.mock.calls[0]![0].map((op) => op.kind)).toEqual(["update", "create"]);
  });

  it("at the end: an empty sibling right after", async () => {
    const blocks = [{ id: BLOCK_A, text: "only" }];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 0);
      setProseCaret(editor, 4);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Enter" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "create", input: { id: (run.ops[0] as Extract<RecordedOp, { op: "create" }>).resultId, parentId: PAGE, contentAst: [], afterId: BLOCK_A } },
    ]);
    expect(run.tree).toHaveLength(2);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });

  it("at the end of a block WITH children: the new block is the FIRST child", async () => {
    const blocks = [{ id: BLOCK_A, text: "parent", children: [{ id: CHILD_1, text: "kid" }] }];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 0);
      setProseCaret(editor, 6);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Enter" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "create", input: { id: (run.ops[0] as Extract<RecordedOp, { op: "create" }>).resultId, parentId: BLOCK_A, contentAst: [], beforeId: CHILD_1 } },
    ]);
    expect(run.tree[0]!.children).toHaveLength(2);
    expect(run.tree[0]!.children[1]!.id).toBe(CHILD_1);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });
});

describe("Backspace", () => {
  it("at the start of text: merges into the previous sibling (update + delete)", async () => {
    const blocks = [
      { id: BLOCK_A, text: "hello " },
      { id: BLOCK_B, text: "world" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 1);
      setProseCaret(editor, 0);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Backspace" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "update", id: BLOCK_A, fields: { contentAst: text("hello world") } },
      { op: "delete", id: BLOCK_B },
    ]);
    expect(run.tree).toHaveLength(1);
    expect(run.tree[0]!.contentAst).toEqual(text("hello world"));
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });

  it("on an empty block with children: promotes the children into its place, then deletes it", async () => {
    const blocks = [
      { id: BLOCK_A, text: "before" },
      { id: BLOCK_B, text: "", children: [{ id: CHILD_1, text: "one" }, { id: CHILD_2, text: "two" }] },
      { id: BLOCK_C, text: "after" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 1);
      expect(editor.textContent).toBe("");
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Backspace" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "move", id: CHILD_1, parentId: PAGE, afterId: BLOCK_B },
      { op: "move", id: CHILD_2, parentId: PAGE, afterId: CHILD_1 },
      { op: "delete", id: BLOCK_B },
    ]);
    expect(run.tree.map((t) => t.id)).toEqual([BLOCK_A, CHILD_1, CHILD_2, BLOCK_C]);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });

  it("on an empty childless block: deletes it, no content write", async () => {
    const blocks = [
      { id: BLOCK_A, text: "keep" },
      { id: BLOCK_B, text: "" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 1);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Backspace" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([{ op: "delete", id: BLOCK_B }]);
    expect(run.tree.map((t) => t.id)).toEqual([BLOCK_A]);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });
});

describe("Delete at the end of text", () => {
  it("merges a childless next sibling into this block", async () => {
    const blocks = [
      { id: BLOCK_A, text: "hello " },
      { id: BLOCK_B, text: "world" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 0);
      setProseCaret(editor, 6);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Delete" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "merge", id: BLOCK_A, ast: text("hello world") },
      { op: "delete", id: BLOCK_B },
    ]);
    expect(run.tree).toHaveLength(1);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });
});

describe("Tab / Shift+Tab", () => {
  it("Tab indents under the previous sibling (append as last child)", async () => {
    const blocks = [
      { id: BLOCK_A, text: "parent" },
      { id: BLOCK_B, text: "child-to-be" },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 1);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Tab" });
      });
    });

    expect(opSignatures(run.ops)).toEqual([{ op: "move", id: BLOCK_B, parentId: BLOCK_A }]);
    expect(run.tree).toHaveLength(1);
    expect(run.tree[0]!.children.map((t) => t.id)).toEqual([BLOCK_B]);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });

  it("Shift+Tab outdents to the grandparent right after the parent; logical mode drags followers", async () => {
    const blocks = [
      { id: BLOCK_A, text: "parent", children: [{ id: CHILD_1, text: "outdent-me" }, { id: CHILD_2, text: "follower" }] },
    ];
    const run = await runGesture(blocks, async (container) => {
      const editor = clickIntoBlock(container, 1);
      await act(async () => {
        fireEvent.keyDown(editor, { key: "Tab", shiftKey: true });
      });
    });

    expect(opSignatures(run.ops)).toEqual([
      { op: "move", id: CHILD_1, parentId: PAGE, afterId: BLOCK_A },
      { op: "move", id: CHILD_2, parentId: CHILD_1 },
    ]);
    expect(run.tree.map((t) => t.id)).toEqual([BLOCK_A, CHILD_1]);
    expect(run.tree[1]!.children.map((t) => t.id)).toEqual([CHILD_2]);
    expect(await replay(blocks, run.ops)).toEqual(run.tree);
  });
});

describe("Shift+Enter", () => {
  it("stores the newline as hard_break tokens on the debounced flush", async () => {
    const blocks = [{ id: BLOCK_A, text: "old" }];
    const client = await seedClient();
    await seedPage(client, blocks);
    const { container } = render(<PageView client={client} pageId={PAGE} />);
    const ops = recordOps(client);

    vi.useFakeTimers();
    const editor = clickIntoBlock(container, 0);
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    typeInto(editor, "line1\nline2");
    act(() => {
      vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
    });
    vi.useRealTimers();

    expect(opSignatures(ops)).toEqual([
      {
        op: "merge",
        id: BLOCK_A,
        ast: [{ type: "text", text: "line1" }, { type: "hard_break" }, { type: "text", text: "line2" }],
      },
    ]);
    const tree = treeShape(client, PAGE);
    expect(await replay(blocks, ops)).toEqual(tree);
  });
});
