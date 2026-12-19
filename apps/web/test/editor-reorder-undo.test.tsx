/**
 * Slice-3 tests: anchored reorder + the undo contract.
 *
 * The drop-indicator → anchor mapping and the invalid-target guards are
 * pinned in block-dnd.test.tsx; this suite pins the OTHER half of the
 * slice-3 gate: undo after a reorder restores the previous sibling position
 * as a NEW op through the ordinary write path (the session journal composes
 * object.move inverses from the pre-move placement — never a history
 * rewrite), for both the pointer drag and the keyboard chord. The exact
 * anchor vocabulary of the keyboard chord (beforeId up / afterId down) is
 * pinned here too — the intent engine's planReorder contract.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { WorkspaceDndHost } from "../src/ui/useWorkspaceDnd.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

const clients: WorkspaceClient[] = [];

const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;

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
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    const row = this.closest("[data-block-id]");
    if (row !== null) {
      const rows = Array.from(document.querySelectorAll("[data-block-id]"));
      const index = Math.max(0, rows.indexOf(row));
      const top = index * 40;
      return {
        x: 0, y: top, left: 0, top, width: 400, height: 32, right: 400, bottom: top + 32,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return originalGetBoundingClientRect.call(this);
  };
  Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? (() => undefined);
  window.scrollBy = window.scrollBy ?? (() => undefined);
});

afterAll(() => {
  Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
});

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

async function seedThreeBlocks(client: WorkspaceClient): Promise<{ pageId: string; ids: [string, string, string] }> {
  const pageId = await client.createObject({ isEmbedded: false, name: "Reorder" });
  const one = await client.createObject({ parentId: pageId, contentAst: [{ type: "text", text: "one" }] });
  const two = await client.createObject({ parentId: pageId, contentAst: [{ type: "text", text: "two" }] });
  const three = await client.createObject({ parentId: pageId, contentAst: [{ type: "text", text: "three" }] });
  return { pageId, ids: [one, two, three] };
}

function rootOrder(client: WorkspaceClient, pageId: string): string[] {
  return client.getBlockTree(pageId).map((t) => t.node.id);
}

function rowEl(container: HTMLElement, blockId: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-block-id="${blockId}"]`);
  if (el === null) throw new Error(`no row rendered for ${blockId}`);
  return el;
}

async function flushMoves(): Promise<void> {
  await act(async () => {});
}

/** Drag fromId's grip onto the lower half of targetId (the below-line drop). */
function dragBelow(container: HTMLElement, fromId: string, targetId: string): void {
  const fromRect = rowEl(container, fromId).getBoundingClientRect();
  const grip = rowEl(container, fromId).querySelector<HTMLElement>(".nt-block-grip")!;
  fireEvent.pointerDown(grip, {
    clientX: fromRect.left + 200,
    clientY: fromRect.top + 16,
    button: 0,
    pointerId: 1,
  });
  fireEvent.pointerMove(document, {
    clientX: fromRect.left + 210,
    clientY: fromRect.top + 16,
    buttons: 1,
    pointerId: 1,
  });
  const target = rowEl(container, targetId).getBoundingClientRect();
  const x = target.left + 4;
  const y = target.top + 24;
  for (let i = 0; i < 3; i += 1) {
    fireEvent.pointerMove(document, { clientX: x, clientY: y + i, buttons: 1, pointerId: 1 });
  }
  fireEvent.pointerUp(document, { clientX: x, clientY: y + 2, button: 0, pointerId: 1 });
}

describe("reorder undo contract", () => {
  it("undo after a drag reorder restores the previous sibling position as a NEW move op", async () => {
    const client = await seedClient();
    const { pageId, ids } = await seedThreeBlocks(client);
    const [one, two, three] = ids;
    const { container } = render(
      <WorkspaceDndHost>
        <PageView client={client} pageId={pageId} />
      </WorkspaceDndHost>,
    );

    // Drag "one" below "three": [two, three, one].
    dragBelow(container, one, three);
    await flushMoves();
    expect(rootOrder(client, pageId)).toEqual([two, three, one]);

    // Undo: the journal composes a NEW object.move back to the captured
    // prior placement and applies it through the ordinary write path (the
    // enqueueLocal seam — never a history rewrite); the redo side then
    // labels the restored gesture "Redo move".
    const undone = await client.undo();
    expect(undone).toBe(true);
    await flushMoves();
    expect(rootOrder(client, pageId)).toEqual([one, two, three]);
    // The journal labels the opposite stack after the restored gesture.
    const state = await client.undoState();
    expect(state.redoLabel).toBe("Redo move");
  });

  it("undo after a keyboard reorder restores the position the same way", async () => {
    const client = await seedClient();
    const { pageId, ids } = await seedThreeBlocks(client);
    const [one, two, three] = ids;
    const { container } = render(
      <WorkspaceDndHost>
        <PageView client={client} pageId={pageId} />
      </WorkspaceDndHost>,
    );

    // Alt+Shift+↓ on "one": [two, one, three].
    const contents = container.querySelectorAll<HTMLElement>(".nt-block-content");
    fireEvent.click(contents[0]!);
    const editor = contents[0]!.querySelector<HTMLElement>(".nt-block-text")!;
    fireEvent.keyDown(editor, { key: "ArrowDown", altKey: true, shiftKey: true });
    await flushMoves();
    expect(rootOrder(client, pageId)).toEqual([two, one, three]);

    const undone = await client.undo();
    expect(undone).toBe(true);
    await flushMoves();
    expect(rootOrder(client, pageId)).toEqual([one, two, three]);
    const state = await client.undoState();
    expect(state.redoLabel).toBe("Redo move");
  });
});

describe("keyboard reorder anchors (planReorder wiring)", () => {
  it("up issues beforeId on the previous sibling; down issues afterId on the next", async () => {
    const client = await seedClient();
    const { pageId, ids } = await seedThreeBlocks(client);
    const [one, two, three] = ids;
    const { container } = render(
      <WorkspaceDndHost>
        <PageView client={client} pageId={pageId} />
      </WorkspaceDndHost>,
    );
    const applySpy = vi.spyOn(client, "applyOps");

    const contents = container.querySelectorAll<HTMLElement>(".nt-block-content");
    fireEvent.click(contents[1]!); // "two"
    const editor = contents[1]!.querySelector<HTMLElement>(".nt-block-text")!;

    fireEvent.keyDown(editor, { key: "ArrowUp", altKey: true, shiftKey: true });
    await flushMoves();
    expect(applySpy.mock.calls[0]![0]).toEqual([
      { kind: "move", id: two, parentId: pageId, afterId: undefined, beforeId: one },
    ]);

    fireEvent.keyDown(editor, { key: "ArrowDown", altKey: true, shiftKey: true });
    await flushMoves();
    // After the up move "two" sits first — its next sibling is now "one".
    expect(applySpy.mock.calls[1]![0]).toEqual([
      { kind: "move", id: two, parentId: pageId, afterId: one, beforeId: undefined },
    ]);
    expect(rootOrder(client, pageId)).toEqual([one, two, three]);
  });
});
