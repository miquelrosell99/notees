/**
 * Slice-2 tests: IME composition, the trigger registry, HTML paste
 * sanitization, and shift-selection across atomic pills.
 *
 * Composition contract: intermediate composition text NEVER reaches the op
 * log (no debounced save while composing), composition keys never trigger
 * editor gestures, and compositionend commits through the ordinary input
 * path. Paste contract: a text/html payload is sanitized to honest plain
 * text (no markup, no script/style content, nothing executes); plain-text
 * payloads keep the browser default. Registry contract: one char, one
 * trigger, one boundary rule, availability gates (the date-chain class
 * lock) — pure, in editor/triggers.ts.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render } from "@testing-library/react";

import { chainNodeIds } from "@notees/domain";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { SAVE_DEBOUNCE_MS } from "../src/features/block-editor/index.js";
import { htmlToPlainText } from "../src/editor/paste.js";
import { resolveTrigger, TRIGGER_REGISTRY, triggerForChar } from "../src/editor/triggers.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PAGE = "0192c000-0000-7000-8000-000000000010";
const BLOCK_A = "0192c000-0000-7000-8000-0000000000a1";
const BLOCK_B = "0192c000-0000-7000-8000-0000000000b2";
const NODE_ALPHA = "0192c000-0000-7000-8000-0000000000f6";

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

/** Paste through the editor's real handler (a dispatched ClipboardEvent). */
function pasteInto(editor: HTMLElement, data: { "text/plain"?: string; "text/html"?: string }): boolean {
  const dt = {
    getData: (type: string) => (data as Record<string, string>)[type] ?? "",
  } as unknown as DataTransfer;
  const event = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: dt });
  return fireEvent(editor, event);
}

async function flushWrites(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

describe("IME composition", () => {
  it("never saves intermediate composition text; compositionend commits", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "IME" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "hello " }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    vi.useFakeTimers();
    const editor = clickIntoBlock(container, 0);
    fireEvent.compositionStart(editor);
    // The DOM shows the composing text and input events fire — no save may
    // be scheduled.
    typeInto(editor, "hello にほん");
    act(() => {
      vi.advanceTimersByTime(SAVE_DEBOUNCE_MS * 3);
    });
    expect(client.getNode(BLOCK_A)?.contentAst).toEqual([{ type: "text", text: "hello " }]);

    // Commit: compositionend resumes the ordinary input path.
    fireEvent.compositionEnd(editor);
    act(() => {
      vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
    });
    expect(client.getNode(BLOCK_A)?.contentAst).toEqual([{ type: "text", text: "hello にほん" }]);
    vi.useRealTimers();
  });

  it("a composition keydown never triggers structural gestures", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "IME keys" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "abc" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    fireEvent.compositionStart(editor);
    // Enter/Backspace/Tab during composition belong to the IME.
    const enter = fireEvent.keyDown(editor, { key: "Enter", isComposing: true });
    const backspace = fireEvent.keyDown(editor, { key: "Backspace", isComposing: true });
    const tab = fireEvent.keyDown(editor, { key: "Tab", isComposing: true });
    await flushWrites();
    // Not prevented (the IME owns them) and no structural writes happened.
    expect(enter).toBe(true);
    expect(backspace).toBe(true);
    expect(tab).toBe(true);
    const tree = client.getBlockTree(PAGE);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.node.contentAst).toEqual([{ type: "text", text: "abc" }]);
    fireEvent.compositionEnd(editor);
  });

  it("a remote update during composition does not clobber the composing DOM", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "IME remote" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "local" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    fireEvent.compositionStart(editor);
    typeInto(editor, "local にほん");
    // A sync landing mid-composition (the write arrives through the client;
    // the rehydration effect must stand down).
    await act(async () => {
      await client.updateObject(BLOCK_A, { contentAst: [{ type: "text", text: "remote" }] });
    });
    expect(editor.textContent).toBe("local にほん");
    // The composition commits over the remote value (later clock wins — the
    // sanctioned LWW outcome), never below it silently.
    vi.useFakeTimers();
    fireEvent.compositionEnd(editor);
    act(() => {
      vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
    });
    vi.useRealTimers();
    expect(client.getNode(BLOCK_A)?.contentAst).toEqual([{ type: "text", text: "local にほん" }]);
  });
});

describe("trigger registry", () => {
  it("maps every sigil to its capture kind", () => {
    expect(triggerForChar("@")?.kind).toBe("mention");
    expect(triggerForChar("#")?.kind).toBe("tag");
    expect(triggerForChar("+")?.kind).toBe("class");
    expect(triggerForChar("/")?.kind).toBe("slash");
    expect(triggerForChar("x")).toBeNull();
  });

  it("one char, one trigger — the registry has no duplicates", () => {
    const chars = TRIGGER_REGISTRY.map((spec) => spec.char);
    expect(new Set(chars).size).toBe(chars.length);
  });

  it("the boundary rule is shared: mid-word sigils stay plain text", () => {
    const ctx = { blockId: BLOCK_A };
    expect(resolveTrigger("@", "a", ctx)).toBeNull(); // user@host
    expect(resolveTrigger("@", " ", ctx)?.kind).toBe("mention");
    expect(resolveTrigger("@", undefined, ctx)?.kind).toBe("mention");
    expect(resolveTrigger("/", "(", ctx)?.kind).toBe("slash");
    expect(resolveTrigger("#", "x", ctx)).toBeNull();
  });

  it("the + trigger is unavailable on a date-chain node (class lock)", () => {
    const dayId = chainNodeIds("2026-12-02").day;
    expect(resolveTrigger("+", " ", { blockId: dayId })).toBeNull();
    expect(resolveTrigger("+", " ", { blockId: BLOCK_A })?.kind).toBe("class");
    // The other triggers stay available on date nodes.
    expect(resolveTrigger("@", " ", { blockId: dayId })?.kind).toBe("mention");
  });
});

describe("HTML paste sanitization", () => {
  it("htmlToPlainText: block boundaries become newlines; script/style content drops", () => {
    expect(htmlToPlainText("<p>one</p><p>two</p>")).toBe("one\ntwo");
    expect(htmlToPlainText("<div>a<br>b</div>")).toBe("a\nb");
    expect(htmlToPlainText("<p>safe</p><script>alert(1)</script><style>.x{color:red}</style>")).toBe("safe");
    expect(htmlToPlainText("<ul><li>one</li><li>two</li></ul>")).toBe("one\ntwo");
    expect(htmlToPlainText("<p>   </p>")).toBe("");
  });

  it("single-line HTML decodes supported formatting without pasting foreign markup or styles", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Paste" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "start " }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    const prevented = pasteInto(editor, {
      "text/html": '<b style="color:red">bold</b>',
      "text/plain": "bold",
    }) === false;
    expect(prevented).toBe(true);
    await flushWrites();
    expect(client.getNode(BLOCK_A)?.contentAst).toEqual([
      { type: "text", text: "start " },
      { type: "text", text: "bold", marks: ["bold"] },
    ]);
    // No foreign markup or inline style entered the editable.
    expect(editor.querySelector("b")).toBeNull();
    expect(editor.innerHTML).not.toContain("color:red");
  });

  it("multi-block HTML splits into blocks like multi-line plain text", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Paste blocks" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "base" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    pasteInto(editor, {
      "text/html": "<p>l1</p><p>l2</p><script>alert(1)</script>",
      "text/plain": "l1\nl2",
    });
    await flushWrites();
    const tree = client.getBlockTree(PAGE);
    expect(tree.map((t) => t.node.contentAst)).toEqual([
      [{ type: "text", text: "basel1" }],
      [{ type: "text", text: "l2" }],
    ]);
  });

  it("plain single-line text keeps the browser default (no interception)", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Paste plain" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "x" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    const notPrevented = pasteInto(editor, { "text/plain": "plain" });
    expect(notPrevented).toBe(true); // the default runs
  });

  it("HTML <a> and markdown link text paste as semantic link marks", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Paste md" });
    await client.createObject({ id: BLOCK_A, parentId: PAGE, contentAst: [{ type: "text", text: "" }] });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    pasteInto(editor, {
      "text/html": '<a href="https://example.com">x</a>',
      "text/plain": "[x](https://example.com)",
    });
    await flushWrites();
    const ast = client.getNode(BLOCK_A)?.contentAst;
    expect(ast).toEqual([
      { type: "text", text: "x", marks: [{ type: "link", href: "https://example.com" }] },
    ]);
  });

  it("the title row never splits on a multi-line HTML paste", async () => {
    const client = await seedClient();
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Title Page" });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const title = container.querySelector<HTMLElement>(".nt-title-content");
    if (title === null) throw new Error("no title row");
    fireEvent.click(title);
    const editor = title.querySelector<HTMLElement>(".nt-block-text");
    if (editor === null) throw new Error("title editor did not mount");
    pasteInto(editor, { "text/html": "<p>one</p><p>two</p>", "text/plain": "one\ntwo" });
    await flushWrites();
    // No new nodes — the page count is unchanged.
    expect(client.getBlockTree(PAGE)).toHaveLength(0);
  });
});

describe("shift-selection across atomic pills", () => {
  it("Shift+Arrow extends the text selection across a mention instead of selecting the pill", async () => {
    const client = await seedClient();
    await client.createObject({ id: NODE_ALPHA, isEmbedded: false, name: "Alpha" });
    await client.createObject({ id: PAGE, isEmbedded: false, name: "Sel" });
    await client.createObject({
      id: BLOCK_A,
      parentId: PAGE,
      contentAst: [
        { type: "text", text: "see " },
        { type: "mention", targetNodeId: NODE_ALPHA, linkId: "0192c000-0000-7000-8000-00000000aa01" },
        { type: "text", text: " tail" },
      ],
    });
    const { container } = render(<PageView client={client} pageId={PAGE} />);

    const editor = clickIntoBlock(container, 0);
    // Caret at the pill's start (offset 4).
    const range = document.createRange();
    const firstText = editor.firstChild!;
    range.setStart(firstText, 4);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });

    const shiftRight = fireEvent.keyDown(editor, { key: "ArrowRight", shiftKey: true });
    // Not intercepted: no preventDefault, no pill selection flash.
    expect(shiftRight).toBe(true);
    expect(editor.querySelector(".nt-atom--selected")).toBeNull();

    // A collapsed-caret arrow still selects the pill (the atom gesture).
    const plainRight = fireEvent.keyDown(editor, { key: "ArrowRight" });
    expect(plainRight).toBe(false);
    expect(editor.querySelector(".nt-atom--selected")).not.toBeNull();
  });
});
