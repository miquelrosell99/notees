/**
 * Block-level metadata tests (layout): classes ride the block
 * row's right-hand column, tags a dedicated row below (only when set — the
 * focused block view's root row excepted: it stays mounted even empty so
 * the zoomed block's Add-tag affordance is always reachable), and
 * properties the collapsed "Metadata N" section (hidden when empty). A
 * plain block shows none of the below-row chrome.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { FocusedBlockView } from "../src/ui/FocusedBlockView.js";
import { PageView } from "../src/ui/PageView.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
});

async function seedClient(relay: MemoryRelay = new MemoryRelay()): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(relay),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

/** The block's own metadata section element (null when absent). */
function blockMetadata(container: HTMLElement, blockId: string): HTMLElement | null {
  const block = container.querySelector(`[data-block-id="${blockId}"]`);
  expect(block).not.toBeNull();
  return block!.querySelector(":scope > .node-metadata-section");
}

describe("BlockRow metadata section", () => {
  it("shows no metadata section on a plain block", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain" });
    const plainId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "nothing to see" }],
    });

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expect(blockMetadata(container, plainId)).toBeNull();
  });

  it("shows the metadata section when the block has a class", async () => {
    const client = await seedClient();
    const classId = await client.createClass("Highlight");
    const pageId = await client.createObject({ isEmbedded: false, name: "Blocks" });
    const classedId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "carry me" }],
    });
    const plainId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "plain sibling" }],
    });
    await client.assignClass(classedId, classId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    // Classes render in the row's right-hand column, not a metadata section.
    const block = container.querySelector(`[data-block-id="${classedId}"]`)!;
    expect(block.querySelector(":scope > .node-metadata-section")).toBeNull();
    expect(block.querySelector(".nt-block-classes")!.textContent).toContain("Highlight");
    // The plain sibling still shows nothing below its row.
    expect(blockMetadata(container, plainId)).toBeNull();
  });

  it("shows the metadata section when the block has an authored property", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "status", type: "text" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Props" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "propped" }],
    });
    await client.setProperty(blockId, schemaId, "done", 0);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const section = blockMetadata(container, blockId);
    expect(section).not.toBeNull();
    // The collapsed "Properties" section expands on click.
    expect(section!.textContent).toContain("Properties");
    const header = section!.querySelector(".node-view-section__header") as HTMLButtonElement;
    expect(header.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(header);
    expect(section!.textContent).toContain("status");
    // A legacy bare-string value renders AS A BLOCK ROW now (the same
    // bullet + content shape the carrier rows ride — mint-on-edit: the
    // first click converts the string to a carrier block) — no boxed input.
    const scalar = section!.querySelector(".nt-property-scalar-block");
    expect(scalar?.textContent).toContain("done");
    expect(scalar?.querySelector(".nt-bullet-dot")).not.toBeNull();
    expect(section!.querySelector("input")).toBeNull();
  });

  it("shows the metadata section when the block has a tag", async () => {
    // Tags are valid on blocks: assignTag attaches any page.
    const client = await seedClient();
    const tagId = await client.createObject({ isEmbedded: false, name: "review-later" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Tagged" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "tagged block" }],
    });
    await client.assignTag(blockId, tagId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    // Tags render in the dedicated row below the block row (no section).
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    expect(block.querySelector(":scope > .node-metadata-section")).toBeNull();
    expect(block.querySelector(".nt-block-tags")!.textContent).toContain("review-later");
  });

  it("the page-level properties render on their own (side panel in the default layout, in-flow section in compact)", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Solo" });
    await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "block without metadata" }],
    });

    // Default (panelled) layout: the page properties ride the left side
    // panel; no in-flow metadata section, none for the plain block either.
    const panelled = render(<PageView client={client} pageId={pageId} />);
    expect(panelled.container.querySelector(".nt-page-side-panel")).not.toBeNull();
    expect(panelled.container.querySelectorAll(".node-metadata-section")).toHaveLength(0);
    panelled.unmount();

    // Compact layout: the in-flow "Metadata" section renders under the
    // header (exactly one — the page's; the block carries nothing).
    const compact = render(<PageView client={client} pageId={pageId} layout="compact" />);
    const sections = compact.container.querySelectorAll(".node-metadata-section");
    expect(sections).toHaveLength(1);
    compact.unmount();
  });

  it("embedded renders (journal feed entries) hide the empty in-flow section, divider included", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Daily" });
    await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "dear diary" }],
    });

    const { container } = render(<PageView client={client} pageId={pageId} embedded />);
    expect(container.querySelector(".node-metadata-section")).toBeNull();
    expect(container.querySelector(".nt-metadata-divider")).toBeNull();
  });

  it("embedded renders keep the in-flow section once the page carries a property", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "mood", type: "text" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Daily" });
    await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "dear diary" }],
    });
    await client.setProperty(pageId, schemaId, "good", 0);

    const { container } = render(<PageView client={client} pageId={pageId} embedded />);
    expect(container.querySelector(".node-metadata-section")).not.toBeNull();
    expect(container.querySelector(".nt-metadata-divider")).not.toBeNull();
  });
});

describe("focused block view tags row", () => {
  /** Drain the microtasks the collection's child load runs on. */
  async function flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) await act(async () => {});
  }

  it("the zoomed block's root row keeps the tags row mounted even with zero tags; nested rows keep the only-when-set rule", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Zoom" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "zoomed block" }],
    });
    const childId = await client.createObject({
      parentId: blockId,
      contentAst: [{ type: "text", text: "child block" }],
    });
    const node = client.getNode(blockId);
    expect(node).toBeDefined();

    const { container } = render(
      <FocusedBlockView client={client} node={node!} viewMode="outline" />,
    );
    await flush();
    // The root row's tags row renders EMPTY — the "Tags: " cue plus the
    // dashed Add-tag affordance, no pills.
    const root = container.querySelector(`[data-block-id="${blockId}"]`)!;
    const tags = root.querySelector(":scope > .nt-block-tags");
    expect(tags).not.toBeNull();
    expect(tags!.textContent).toContain("Tags:");
    expect(tags!.querySelector(".pill--add")).not.toBeNull();
    // A nested child block keeps the only-when-set rule.
    const child = container.querySelector(`[data-block-id="${childId}"]`)!;
    expect(child.querySelector(":scope > .nt-block-tags")).toBeNull();
  });

  it("hideClassPills hides only the focused root row's class column, keeping child class pills and the control default", async () => {
    const client = await seedClient();
    const classId = await client.createClass("Mark");
    const rootId = await client.createObject({ isEmbedded: true, contentAst: [{ type: "text", text: "root block" }] });
    const childId = await client.createObject({ parentId: rootId, isEmbedded: true, contentAst: [{ type: "text", text: "child block" }] });
    await client.assignClass(rootId, classId);
    await client.assignClass(childId, classId);
    const node = client.getNode(rootId)!;

    const withClass = render(<FocusedBlockView client={client} node={node} viewMode="outline" panelled />);
    await act(async () => {});
    const rootWith = withClass.container.querySelector(`[data-block-id="${rootId}"]`)!;
    expect(rootWith.querySelector(":scope > .nt-block-row .nt-block-classes")).not.toBeNull();
    withClass.unmount();

    const hidden = render(<FocusedBlockView client={client} node={node} viewMode="outline" panelled hideClassPills />);
    await act(async () => {});
    const rootHidden = hidden.container.querySelector(`[data-block-id="${rootId}"]`)!;
    expect(rootHidden.querySelector(":scope > .nt-block-row .nt-block-classes")).toBeNull();
    const childBlock = hidden.container.querySelector(`[data-block-id="${childId}"]`)!;
    expect(childBlock.querySelector(":scope > .nt-block-row .nt-block-classes")?.textContent).toContain("Mark");
    hidden.unmount();
  });

  it("a read-only focused projection never shows the empty tags row", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "ZoomRO" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "zoomed block" }],
    });
    const node = client.getNode(blockId);
    expect(node).toBeDefined();

    const { container } = render(
      <FocusedBlockView client={client} node={node!} viewMode="outline" readOnly />,
    );
    await flush();
    expect(container.querySelector(`[data-block-id="${blockId}"]`)).not.toBeNull();
    expect(container.querySelector(".nt-block-tags")).toBeNull();
  });
});

describe("BlockRow value-display buttons", () => {
  /** A block whose class binds a select schema at the given display
   *  position (display is property-level — set on the schema). */
  async function seedDisplayBlock(display: "bullet" | "inline" | "panel" | "pill") {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "status",
      type: "select",
      options: [{ id: "opt-1", label: "Doing", icon: "mdiCircleHalfFull", color: "orange" }],
    });
    const classId = await client.createClass("Taskish");
    await client.setClassProperty(classId, schemaId, {});
    if (display !== "panel") {
      await client.updatePropertySchema(schemaId, { display });
    }
    const pageId = await client.createObject({ isEmbedded: false, name: "Tasks" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "task" }],
    });
    await client.assignClass(blockId, classId);
    return { client, pageId, blockId, schemaId };
  }

  it("the row chrome reads property shells (the light bulk read), never the full read", async () => {
    const { client, pageId, blockId, schemaId } = await seedDisplayBlock("bullet");
    // A valued select: the pill renders from the shells read's light value.
    await client.setProperty(blockId, schemaId, "opt-1", 0);
    const shellsSpy = vi.spyOn(client, "getPropertyRowShells");
    const fullSpy = vi.spyOn(client, "getEffectiveProperties");

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    // The valued pill renders (the option icon)…
    expect(
      block.querySelector(":scope > .nt-block-row > .nt-block-bullet-props .nt-propicon"),
    ).not.toBeNull();
    // …the chrome consulted the shells read for the block…
    expect(shellsSpy).toHaveBeenCalledWith(blockId);
    // …and the full read is not consulted for the block row.
    expect(fullSpy.mock.calls.some((call) => call[0] === blockId)).toBe(false);
  });

  it("a bullet-displayed binding renders the icon button and omits the properties section", async () => {
    const { client, pageId, blockId } = await seedDisplayBlock("bullet");

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    // The button rides the row between the grip and the content — a sibling
    // after .nt-block-grip, never inside .nt-block-content.
    const bulletProps = block.querySelector(":scope > .nt-block-row > .nt-block-bullet-props");
    expect(bulletProps).not.toBeNull();
    const row = block.querySelector(":scope > .nt-block-row")!;
    const grip = row.querySelector(":scope > .nt-block-grip")!;
    const content = row.querySelector(":scope > .nt-block-content")!;
    expect(grip.compareDocumentPosition(bulletProps!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bulletProps!.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(content.querySelector(".nt-propicon")).toBeNull();
    // The value is set from the unset button, so the collapsed panel would
    // duplicate nothing — it is omitted entirely here (no other properties).
    expect(block.querySelector(":scope > .node-metadata-section")).toBeNull();
  });

  it("an inline-displayed binding renders in the inline group before the content", async () => {
    const { client, pageId, blockId } = await seedDisplayBlock("inline");

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    const inlineProps = block.querySelector(":scope > .nt-block-row > .nt-block-inline-props");
    expect(inlineProps).not.toBeNull();
    expect(inlineProps!.querySelector(".nt-propicon")).not.toBeNull();
    expect(block.querySelector(":scope > .node-metadata-section")).toBeNull();
  });

  it("a pill-displayed binding renders the pills row under the block — the empty pill is the add affordance", async () => {
    const { client, pageId, blockId, schemaId } = await seedDisplayBlock("pill");

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    // The pills row rides under the block, after the row chrome — never
    // inside the content.
    const pills = block.querySelector(":scope > .nt-block-pills");
    expect(pills).not.toBeNull();
    expect(pills!.querySelector(".nt-block-content")).toBeNull();
    // The unvalued pill reads the dim add affordance.
    const pill = pills!.querySelector(".nt-prop-pill") as HTMLElement;
    expect(pill).not.toBeNull();
    expect(pill.classList.contains("nt-prop-pill--empty")).toBe(true);
    expect(pill.textContent).toContain("+ status");
    // The value is set from the pill, so the collapsed panel duplicates
    // nothing — it is omitted entirely (no other properties).
    expect(block.querySelector(":scope > .node-metadata-section")).toBeNull();

    // Value the property: the pill reads the value and sheds the empty state.
    await client.setProperty(blockId, schemaId, "opt-1", 0);
    const { container: container2 } = render(<PageView client={client} pageId={pageId} />);
    const pill2 = container2.querySelector(`[data-block-id="${blockId}"] .nt-prop-pill`) as HTMLElement;
    expect(pill2.textContent).toContain("Doing");
    expect(pill2.classList.contains("nt-prop-pill--empty")).toBe(false);
  });

  it("clicking a pill opens the shared value editor in its panel", async () => {
    const { client, pageId, blockId } = await seedDisplayBlock("pill");

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const pill = container.querySelector(`[data-block-id="${blockId}"] .nt-prop-pill`) as HTMLElement;
    fireEvent.click(pill);
    // The panel mounts the shared per-type editor (the GroupedPropertyRow
    // machinery) — the option control surfaces the schema's option.
    const panel = await screen.findByRole("dialog");
    expect(within(panel).getByText("status")).not.toBeNull();
    expect(panel.querySelector("input, select, button")).not.toBeNull();
  });

  it("a panel-displayed (default) binding renders no button and keeps the section", async () => {
    const { client, pageId, blockId } = await seedDisplayBlock("panel");

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    expect(block.querySelector(".nt-propicon")).toBeNull();
    // The panel still carries the bound property's add affordance.
    const section = blockMetadata(container, blockId);
    expect(section).not.toBeNull();
    fireEvent.click(section!.querySelector(".node-view-section__header") as HTMLElement);
    expect(section!.textContent).toContain("status");
  });

  it("a bullet-displayed boolean binding renders the button and omits the section", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "reviewed", type: "boolean" });
    const classId = await client.createClass("Reviewable");
    await client.setClassProperty(classId, schemaId, {});
    await client.updatePropertySchema(schemaId, { display: "bullet" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Review" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "check me" }],
    });
    await client.assignClass(blockId, classId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const block = container.querySelector(`[data-block-id="${blockId}"]`)!;
    // The unset affordance renders for the bound-but-empty boolean…
    const button = block.querySelector(
      ":scope > .nt-block-row > .nt-block-bullet-props .nt-propicon",
    );
    expect(button).not.toBeNull();
    expect(button!.getAttribute("title")).toBe("reviewed: none");
    // …and the panel omits the row-positioned property.
    expect(block.querySelector(":scope > .node-metadata-section")).toBeNull();
  });
});
