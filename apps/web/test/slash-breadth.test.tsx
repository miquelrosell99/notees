/**
 * Slash breadth tests (`/query`, `/date`, `/template`) — the
 * three rows that widened the slash command list beyond
 * the block-type actions, through PageView over the in-process
 * WorkspaceClient + MemoryRelay (same harness as capture.test.tsx).
 *
 * - /query inserts a query content token at the caret and opens the builder
 *   popover when the block re-renders in read mode.
 * - /date parses the typed query (NL, same parser as the @-picker), ensures
 *   the journal chain, and links the day/month/year page; a bare /date (or
 *   an unparseable remainder) opens the calendar popup at the caret (the
 *   v1 behavior — the Date entry shows the calendar) and the picked day
 *   links on commit.
 * - /template opens the flat unfiltered template list (the amendment), and
 *   the pick instantiates a fresh page through the clone engine (provenance
 *   written), linking it at the caret; {{variables}} open the variable
 *   dialog first and substitute at apply time.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { chainNodeIds, SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";
import type { ContentAst } from "@notees/protocol";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";

const WS = "0192a000-0000-7000-8000-0000000000c9";
const ACTOR = "0192a000-0000-7000-8000-0000000000ca";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

const clients: WorkspaceClient[] = [];

// jsdom does not implement Range.getBoundingClientRect at all — tests that
// stub it restore the absent-method state here.
const ORIGINAL_RANGE_RECT = Range.prototype.getBoundingClientRect;

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
  window.localStorage.clear();
  if (ORIGINAL_RANGE_RECT === undefined) {
    delete (Range.prototype as Partial<Record<"getBoundingClientRect", unknown>>).getBoundingClientRect;
  } else {
    Range.prototype.getBoundingClientRect = ORIGINAL_RANGE_RECT;
  }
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

/** Enter edit mode on the first block and return its editor element. */
function clickIntoBlock(container: HTMLElement): HTMLElement {
  const content = container.querySelector<HTMLElement>(".nt-block-content");
  if (content === null) throw new Error("no .nt-block-content");
  fireEvent.click(content);
  const editor = content.querySelector<HTMLElement>(".nt-block-text");
  if (editor === null) throw new Error("editor did not mount after click");
  return editor;
}

/** Emulate typing with the caret at the end, firing input. */
function typeWithCaret(editor: HTMLElement, text: string, caret?: number): void {
  editor.textContent = text;
  const node = editor.firstChild;
  const offset = caret ?? text.length;
  if (node !== null) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  fireEvent.input(editor);
}

/**
 * Type a slash command the way keystrokes do: the trigger char first (the
 * capture opens on it), then the rest of the query in a second input.
 */
function typeSlashCommand(editor: HTMLElement, command: string, query = ""): void {
  typeWithCaret(editor, "/", 1);
  typeWithCaret(editor, `/${command}${query === "" ? "" : ` ${query}`}`);
}

const slashPopup = () => screen.queryByRole("listbox", { name: "/ Commands" });

async function setupPageWithBlock(): Promise<{
  client: WorkspaceClient;
  pageId: string;
  blockId: string;
  container: HTMLElement;
}> {
  const client = await seedClient();
  const pageId = await client.createObject({ isEmbedded: false, name: "Home" });
  const blockId = await client.createObject({ parentId: pageId, contentAst: [] });
  const { container } = render(<PageView client={client} pageId={pageId} />);
  return { client, pageId, blockId, container };
}

describe("slash /query", () => {
  it("inserts a query token at the caret and opens the builder below the row", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "query");
    expect(slashPopup()).not.toBeNull();

    fireEvent.keyDown(editor, { key: "Enter" });

    // The token landed with the builder-default AST and the block carries
    // the query system class (class = identity, token = payload)…
    await waitFor(() => {
      const node = client.getNode(blockId)!;
      const ast = node.contentAst as ContentAst;
      expect(ast).toHaveLength(1);
      expect(ast[0]).toMatchObject({
        type: "query",
        queryAst: {
          version: 2,
          scope: { type: "entire_workspace" },
          root: { type: "group", logic: "and", children: [] },
        },
      });
      expect(node.classIds).toContain(SYSTEM_CLASS_UUIDS.query);
    });
    // …and the toggleable builder section opened below the content row
    //.
    await waitFor(() => {
      expect(container.querySelector(".nt-query-node .nt-node-collection-toolbar__panel")).not.toBeNull();
    });
  });
});

describe("slash /whiteboard", () => {
  it("creates an embedded whiteboard-classed sibling block after the current block with its canvas live in outline", async () => {
    const { client, pageId, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "whiteboard", "Ideas");
    expect(slashPopup()).not.toBeNull();

    fireEvent.keyDown(editor, { key: "Enter" });

    let boardId: string | undefined;
    await waitFor(() => {
      const siblings = client.getChildren(pageId);
      const index = siblings.findIndex((n) => n.id === blockId);
      const board = siblings[index + 1];
      expect(board).toBeDefined();
      expect(board!.classIds).toContain(SYSTEM_CLASS_UUIDS.whiteboard);
      expect(board!.isEmbedded).toBe(true);
      expect(board!.contentAst).toEqual([{ type: "text", text: "Ideas" }]);
      boardId = board!.id;
      // The trigger text was stripped from the source block.
      const sourceText = client.getNode(blockId)!.contentAst.map((t) => (t as { text?: string }).text ?? "").join("");
      expect(sourceText).not.toContain("/whiteboard");
    });
    await waitFor(() => {
      expect(container.querySelector(".nt-block-whiteboard .nt-wb-embedded")).not.toBeNull();
    });
    expect(boardId).toBeDefined();
  });
});

describe("slash /date", () => {
  it("links a typed date, creating the daily page on demand", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "date", "feb 14");
    fireEvent.keyDown(editor, { key: "Enter" });

    const iso = "2026-02-14"; // parseDate fills the current year
    const dayId = chainNodeIds(iso).day;
    await waitFor(() => {
      const ast = client.getNode(blockId)?.contentAst as ContentAst;
      expect(ast[0]).toMatchObject({ type: "mention", targetNodeId: dayId });
    });
    // The chain was ensured: the day page exists.
    expect(client.getNode(dayId)).toBeDefined();
  });

  it("a bare /date opens the calendar popup; the Today suggestion links today", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "date");
    fireEvent.keyDown(editor, { key: "Enter" });

    // The calendar popup opens at the caret (the v1 behavior) and the
    // trigger text is consumed.
    const pickerDialog = await screen.findByRole("dialog", { name: "Date picker" });
    expect(within(pickerDialog).getByRole("button", { name: "Today" })).not.toBeNull();
    expect(editor.textContent).toBe("");

    fireEvent.click(within(pickerDialog).getByRole("button", { name: "Today" }));
    const d = new Date();
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const dayId = chainNodeIds(iso).day;
    await waitFor(() => {
      const ast = client.getNode(blockId)?.contentAst as ContentAst;
      expect(ast[0]).toMatchObject({ type: "mention", targetNodeId: dayId });
    });
    // The calendar closed after the pick.
    expect(screen.queryByRole("dialog", { name: "Date picker" })).toBeNull();
  });

  it("anchors the calendar at the live caret — read before the trigger text is spliced out", async () => {
    const { container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);

    // jsdom caret rects are all zero, which hides the regression: make the
    // caret rect a function of the editor's CURRENT text length. A read after
    // the splice (the bug) sees the emptied editor (len 0 → top 116); the
    // contract read sees "/date" still live (len 5 → top 121). In a real
    // browser the post-splice read returns a zeroed rect instead, and the
    // popup lands at the viewport origin.
    Range.prototype.getBoundingClientRect = function (this: Range) {
      const host =
        this.startContainer instanceof Element
          ? this.startContainer
          : this.startContainer.parentElement;
      const len = host?.closest(".nt-block-text")?.textContent?.length ?? 0;
      return {
        x: 200 + len,
        y: 100 + len,
        width: 0,
        height: 16,
        top: 100 + len,
        right: 200 + len,
        bottom: 116 + len,
        left: 200 + len,
        toJSON: () => ({}),
      } as DOMRect;
    };

    typeSlashCommand(editor, "date");
    fireEvent.keyDown(editor, { key: "Enter" });

    const pickerDialog = await screen.findByRole("dialog", { name: "Date picker" });
    expect(pickerDialog).not.toBeNull();
    // The zero-size fixed anchor span carries the captured viewport anchor
    // verbatim — it must be the pre-splice "/date" caret, not the emptied one.
    const anchor = container.querySelector<HTMLElement>('span[style*="pointer-events: none"]');
    expect(anchor).not.toBeNull();
    expect(anchor!.style.position).toBe("fixed");
    expect(Number.parseFloat(anchor!.style.top)).toBe(116 + 5);
    expect(Number.parseFloat(anchor!.style.left)).toBe(200 + 5);
  });

  it("an unparseable remainder opens the calendar popup too; Escape hands focus back to the block", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "date", "blahblah");
    fireEvent.keyDown(editor, { key: "Enter" });

    // The trigger text is stripped and the calendar offers the pick…
    const pickerDialog = await screen.findByRole("dialog", { name: "Date picker" });
    expect(editor.textContent).toBe("");
    // …and Escape closes it and refocuses the block (no link written).
    fireEvent.keyDown(within(pickerDialog).getByRole("textbox"), { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Date picker" })).toBeNull();
    });
    expect(document.activeElement).toBe(editor);
    const ast = client.getNode(blockId)?.contentAst as ContentAst;
    expect(ast).toEqual([]);
  });
});

describe("slash /template", () => {
  /** A template with one child block; the template class is seeded by the flow's self-heal. */
  async function setupTemplate(client: WorkspaceClient, content = "Sync template") {
    const templateId = await client.createObject({
      isEmbedded: false,
      name: content,
      classIds: [SYSTEM_CLASS_UUIDS.template],
    });
    await client.createObject({
      parentId: templateId,
      contentAst: [{ type: "text", text: "Recurring agenda" }],
    });
    return templateId;
  }

  it("opens the flat template list; the pick instantiates at the caret and writes provenance", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const templateId = await setupTemplate(client);
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "template");
    fireEvent.keyDown(editor, { key: "Enter" });

    // The flat, unfiltered template list (its own search field, pre-filter empty).
    const list = await screen.findByRole("listbox", { name: "Templates" });
    expect(within(list).getByText("Sync template")).toBeInTheDocument();

    fireEvent.click(within(list).getByText("Sync template"));

    // A fresh root page instantiated from the template…
    await waitFor(() => {
      const ast = client.getNode(blockId)?.contentAst as ContentAst;
      expect(ast[0]).toMatchObject({ type: "mention" });
    });
    const mention = (client.getNode(blockId)?.contentAst as ContentAst)[0] as {
      targetNodeId: string;
    };
    const created = client.getNode(mention.targetNodeId);
    expect(created).toBeDefined();
    expect(created!.parentId).toBeNull();
    expect(created!.classIds).not.toContain(SYSTEM_CLASS_UUIDS.template);
    expect(created!.contentAst).toEqual([{ type: "text", text: "Sync template" }]);
    expect(client.getChildren(created!.id)).toHaveLength(1);
    // The template itself is untouched, and provenance was written (D1 amendment).
    expect(client.getChildren(templateId)).toHaveLength(1);
    const generatedFrom = client
      .getEffectiveProperties(created!.id)
      .find((entry) => entry.propertySchemaId === SYSTEM_PROPERTY_UUIDS.generatedFrom);
    expect(generatedFrom?.source).toBe("authored");
    expect(generatedFrom?.value).toEqual({ nodeId: templateId });
  });

  it("the typed remainder filters the flat list", async () => {
    const { client, container } = await setupPageWithBlock();
    await setupTemplate(client, "Meeting template");
    await setupTemplate(client, "Reading template");
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "template", "meeting");
    fireEvent.keyDown(editor, { key: "Enter" });

    const list = await screen.findByRole("listbox", { name: "Templates" });
    // Pre-filtered by the remainder.
    expect(within(list).getByText("Meeting template")).toBeInTheDocument();
    expect(within(list).queryByText("Reading template")).toBeNull();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Filter templates" }), { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Templates" })).toBeNull();
  });

  it("{{variables}} open the apply-time dialog and substitute into the instance", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const templateId = await client.createObject({
      isEmbedded: false,
      name: "Notes for {{topic}}",
      classIds: [SYSTEM_CLASS_UUIDS.template],
    });
    await client.createObject({
      parentId: templateId,
      contentAst: [{ type: "text", text: "Drafted on {{today}} by {{author}}" }],
    });
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "template");
    fireEvent.keyDown(editor, { key: "Enter" });

    const list = await screen.findByRole("listbox", { name: "Templates" });
    fireEvent.click(within(list).getByText(/Notes for/));

    // The apply-time dialog: editable static rows + a readonly dynamic row.
    const dialog = await screen.findByRole("dialog", { name: /Use "Notes for/ });
    const authorInput = within(dialog).getByLabelText("author");
    fireEvent.change(authorInput, { target: { value: "Ada" } });
    // The dynamic row is computed, not editable.
    expect(within(dialog).getByText("today")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("today")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => {
      const ast = client.getNode(blockId)?.contentAst as ContentAst;
      expect(ast[0]).toMatchObject({ type: "mention" });
    });
    const mention = (client.getNode(blockId)?.contentAst as ContentAst)[0] as {
      targetNodeId: string;
    };
    const created = client.getNode(mention.targetNodeId)!;
    // {{topic}} unfilled substitutes empty (deliberate, never silent): the
    // stored content keeps the faithful "Notes for " run — content writes no
    // longer re-flatten a page's own content — while display-name derivation
    // still trims (the label read is unchanged).
    expect(created.contentAst).toEqual([{ type: "text", text: "Notes for " }]);
    expect(client.getDisplayName(created.id)).toBe("Notes for");
    const child = client.getChildren(created.id)[0]!;
    const todayIso = new Date();
    const today = `${todayIso.getFullYear()}-${String(todayIso.getMonth() + 1).padStart(2, "0")}-${String(todayIso.getDate()).padStart(2, "0")}`;
    expect(child.contentAst).toEqual([
      { type: "text", text: `Drafted on ${today} by Ada` },
    ]);
    expect(created.id).not.toBe(templateId);
  });
});

describe("slash /hr and /code (lockstep SHIPPED)", () => {
  it("/hr inserts a divider block whose content is exactly --- (display-time rule)", async () => {
    const { client, pageId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "hr");
    expect(slashPopup()).not.toBeNull();

    fireEvent.keyDown(editor, { key: "Enter" });
    // The menu no longer authors the inline hr token: the divider is an
    // ordinary sibling block with exactly "---" (the trigger is stripped
    // from the current block). BlockRow derives the <hr> at render time.
    await waitFor(() => {
      const children = client.getChildren(pageId);
      expect(children.map((child) => child.contentAst)).toEqual([
        [],
        [{ type: "text", text: "---" }],
      ]);
    });
  });

  it("/code python converts the block to a code_block token (language hint + the written text as the code)", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "code", "python print('hello')");
    expect(slashPopup()).not.toBeNull();

    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => {
      const ast = client.getNode(blockId)?.contentAst as ContentAst;
      expect(ast).toHaveLength(1);
      expect(ast[0]).toMatchObject({ type: "code_block", language: "python" });
      expect(String((ast[0] as { text?: unknown }).text)).toContain("print('hello')");
    });
  });

  it("/code without a language omits the hint", async () => {
    const { client, blockId, container } = await setupPageWithBlock();
    const editor = clickIntoBlock(container);
    typeSlashCommand(editor, "code");

    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => {
      const ast = client.getNode(blockId)?.contentAst as ContentAst;
      expect(ast[0]).toMatchObject({ type: "code_block" });
      expect("language" in (ast[0] as object)).toBe(false);
    });
  });
});
