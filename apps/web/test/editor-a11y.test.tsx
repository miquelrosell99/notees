/**
 * Slice-4 tests: editing-surface accessibility + draft survival across
 * row unmounts.
 *
 * The editable outliner tree is deliberately NOT windowed (a window could
 * hide a just-created block — the recorded owner decision,
 * windowing.test.tsx); the virtualization contract the proposal gates on is
 * therefore pinned as SURVIVAL machinery: a row leaving the render tree for
 * ANY reason (page unmount, a parent fold) flushes its draft synchronously
 * before it goes, and the content is whole when the row returns. Focus /
 * selection / IME survival inside the live tree rides the composition guard
 * (slice 2) and the durable pending-edit intent (the Tab remount tests).
 *
 * Accessibility acceptance: the editor's textbox semantics, the drag grip's
 * accessible name + keyboard operability, and the global reduced-motion
 * rule.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";

// node:fs resolves to the browser shim under the vite alias — the builtin
// comes through getBuiltinModule (the css-token-drift pattern).
const fs_ = (process as unknown as { getBuiltinModule(name: string): typeof import("node:fs") }).getBuiltinModule("node:fs");

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PAGE = "0192c000-0000-7000-8000-000000000010";
const BLOCK_A = "0192c000-0000-7000-8000-0000000000a1";
const BLOCK_B = "0192c000-0000-7000-8000-0000000000b2";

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

async function flushWrites(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

describe("editor accessibility semantics", () => {
  it("the editor is a labeled multiline textbox out of the tab order", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "A11y" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "x" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    expect(editor.getAttribute("role")).toBe("textbox");
    expect(editor.getAttribute("aria-label")).toBe("Block content");
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    // Script-focusable without entering tab order (arrow navigation owns
    // cross-block movement).
    expect(editor.getAttribute("tabindex")).toBe("-1");
  });

  it("the drag grip has an accessible name and keyboard-operable button semantics", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "A11y grip" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "x" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const grip = container.querySelector<HTMLElement>(".nt-block-grip");
    expect(grip).not.toBeNull();
    expect(grip!.getAttribute("aria-label")).toBe("Drag to move");
    // dnd-kit's attributes: a focusable button the keyboard sensor drives
    // (the keyboard-drag suite proves the Space/arrow operation).
    expect(grip!.getAttribute("role")).toBe("button");
    expect(grip!.getAttribute("tabindex")).toBe("0");
  });

  it("the global reduced-motion rule covers every transition and animation", () => {
    const appCss = fs_.readFileSync(`${process.cwd()}/src/ui/app.css`, "utf8");
    const block = appCss.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/);
    expect(block).not.toBeNull();
    expect(block![0]).toContain("animation-duration");
    expect(block![0]).toContain("transition-duration");
    expect(block![0]).toContain("scroll-behavior: auto");
  });
});

describe("draft survival across row unmounts", () => {
  it("unmounting the page mid-draft flushes synchronously", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Unmount" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "draft" }] });
    const { container, unmount } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    typeInto(editor, "draft survives unmount");
    expect(client.getNode(BLOCK_A)?.contentAst).toEqual([{ type: "text", text: "draft" }]);

    unmount();
    // The unmount flush wrote before the row went away — no debounce wait.
    expect(client.getNode(BLOCK_A)?.contentAst).toEqual([{ type: "text", text: "draft survives unmount" }]);
  });

  it("a parent fold mid-draft flushes the row's draft; the content is whole on return", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Fold" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "parent" }] });
    await client.createObject({ id: BLOCK_B, parentId: BLOCK_A, contentAst: [{ type: "text", text: "child" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 1);
    typeInto(editor, "child draft");

    // Fold the parent: the edited row leaves the render tree.
    const chevron = container.querySelector<HTMLElement>("[data-block-id='" + BLOCK_A + "'] .nt-block-chevron");
    if (chevron === null) throw new Error("no chevron on the parent row");
    fireEvent.click(chevron);
    await flushWrites();
    expect(client.getNode(BLOCK_B)?.contentAst).toEqual([{ type: "text", text: "child draft" }]);
    // The row is gone from the render tree.
    expect(container.querySelector(`[data-block-id="${BLOCK_B}"]`)).toBeNull();

    // Unfold: the content is whole (read mode renders the flushed draft).
    fireEvent.click(chevron);
    await flushWrites();
    const row = container.querySelector<HTMLElement>(`[data-block-id="${BLOCK_B}"]`);
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("child draft");
  });
});
