/**
 * Render-cascade tests (Revision 11): NodeView routes by the isClass /
 * isEmbedded booleans — a class node renders the Class View, a parented
 * node with the render bit unset renders the focused block view (inline
 * body + block chrome), and everything else (parentless or present-as-main)
 * renders the Page View with document chrome. Plus the context-menu zone
 * gestures: "Move to Pages" / "Move to content" issue the isEmbedded
 * toggle through updateObject (one undoable object.update). jsdom
 * environment over the in-process WorkspaceClient + MemoryRelay.
 */

import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { WorkspaceClient, type ClientNode } from "../src/core/workspace-client/index.js";
import type { ClientWriteOp } from "../src/core/workspace-client/index.js";
import type { CloneWriteSurface } from "../src/core/clone.js";
import { NodeView } from "../src/ui/App.js";
import { NodeContextMenu } from "../src/features/node-menu/NodeContextMenu.js";
import { writeViewModePref } from "../src/ui/viewPrefs.js";
import { DEVICE_SETTINGS_PREFIX } from "../src/features/settings/deviceSettings.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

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

describe("NodeView render cascade (Revision 11)", () => {
  it("parentless node → PageView (document chrome by the second cascade branch)", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Root Document" });

    const { container } = render(<NodeView client={client} nodeId={pageId} onOpenNode={() => {}} />);

    expect(screen.getByRole("heading", { name: "Root Document" })).not.toBeNull();
    expect(container.querySelector(".nt-page")).not.toBeNull();
    expect(container.querySelector(".nt-focused-block")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Extends" })).toBeNull();
  });

  it("parented present-as-main node → PageView (the parent's main-children zone)", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const childId = await client.createObject({
      isEmbedded: false,
      parentId,
      name: "Main Child",
    });

    const { container } = render(<NodeView client={client} nodeId={childId} onOpenNode={() => {}} />);

    expect(screen.getByRole("heading", { name: "Main Child" })).not.toBeNull();
    expect(container.querySelector(".nt-page")).not.toBeNull();
    expect(container.querySelector(".nt-focused-block")).toBeNull();
  });

  it("parented inline node → FocusedBlockView (block chrome, no page header)", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "inline body block" }],
    });

    const { container } = render(<NodeView client={client} nodeId={blockId} onOpenNode={() => {}} />);

    // The focused-block shell renders the block itself; the page header
    // (an <h1> title editor) never mounts.
    expect(container.querySelector(".nt-focused-block")).not.toBeNull();
    expect(screen.getByText("inline body block")).not.toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("the focused block view trails ONE ghost at the CHILD level (never a sibling of the focused block)", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "focused" }],
    });
    const childId = await client.createObject({
      parentId: blockId,
      contentAst: [{ type: "text", text: "existing child" }],
    });

    const { container } = render(<NodeView client={client} nodeId={blockId} onOpenNode={() => {}} />);

    // Exactly one ghost, mounted INSIDE the focused block's children
    // container (the child indent level) — not beside the focused block.
    const ghosts = container.querySelectorAll<HTMLElement>("[data-ghost]");
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]!.dataset.ghost).toBe(`__ghost-${blockId}`);
    const rootChildren = container.querySelector<HTMLElement>(
      `[data-block-id="${blockId}"] > .nt-block-children`,
    );
    expect(rootChildren).not.toBeNull();
    expect(rootChildren!.querySelector("[data-ghost]")).toBe(ghosts[0]!);
    // The ghost rides AFTER the last real child, inside the children list.
    expect(rootChildren!.textContent).toContain("existing child");

    // The click realizes the ghost into a real empty child and focuses it.
    await waitFor(async () => {
      fireEvent.click(within(ghosts[0]!).getByRole("button", { name: "Add block" }));
    });
    const children = client.getChildren(blockId);
    expect(children).toHaveLength(2);
    expect(children[0]!.id).toBe(childId);
    const created = children[1]!;
    expect(created.contentAst).toEqual([]);
    const createdRow = container.querySelector<HTMLElement>(`[data-block-id="${created.id}"]`);
    expect(createdRow?.classList.contains("nt-block--editing")).toBe(true);
    expect(document.activeElement).toBe(createdRow?.querySelector(".nt-block-text"));
    // The ghost itself survives the realize — the affordance is always-on.
    expect(container.querySelectorAll("[data-ghost]")).toHaveLength(1);
  });

  it("the focused view's prose ghost drops its bullet like every prose bullet", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "focused" }],
    });

    const { container } = render(<NodeView client={client} nodeId={blockId} onOpenNode={() => {}} />);
    const ghost = () => container.querySelector<HTMLElement>("[data-ghost]");
    // Outline: the affordance wears the row register (gutter + bullet).
    expect(ghost()).not.toBeNull();
    expect(ghost()!.classList.contains("nt-ghost-row--prose")).toBe(false);

    // Prose: the prose modifier mounts (GhostRow.css drops the gutter under
    // it — the bullet would read as a stray dot among the paragraphs); the
    // affordance itself stays — exactly one.
    act(() => writeViewModePref(`nodeBlocks.${blockId}`, "prose"));
    expect(container.querySelectorAll("[data-ghost]")).toHaveLength(1);
    expect(ghost()!.classList.contains("nt-ghost-row--prose")).toBe(true);
  });

  it("class node → the class page variant regardless of placement facts", async () => {
    const client = await seedClient();
    const classId = await client.createClass("Cascade Class");
    await client.updateObject(classId, { contentAst: [{ type: "text", text: "Cascade Class" }] });

    const { container } = render(<NodeView client={client} nodeId={classId} onOpenNode={() => {}} />);

    // The class page renders the page chrome with the class variant data:
    // class root, the extends corner's class-only add affordance, and
    // the Class properties row (renamed from "Property definitions" in the
    // class-page naming sweep — the class node has its own standard
    // Properties section, the definitions carry the distinct name).
    expect(screen.getByRole("button", { name: "Add class extension" })).not.toBeNull();
    expect(screen.getByRole("button", { name: /class properties/i })).not.toBeNull();
    expect(container.querySelector(".nt-class")).not.toBeNull();
    expect(container.querySelector(".nt-focused-block")).toBeNull();
  });
});

describe("the focused block view's panelled chrome (the main surface)", () => {
  it("the main surface renders the page view's panelled composition: the SAME nodeview top bar and BOTH panel columns for the focused node", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "focused body" }],
    });
    // A heading child so the focused node's Table of content renders.
    await client.createObject({
      parentId: blockId,
      contentAst: [{ type: "heading", children: [{ type: "text", text: "Background" }] }],
    });

    const { container } = render(
      <NodeView client={client} nodeId={blockId} onOpenNode={() => {}} cornerMenu />,
    );

    // The page view's panelled registers…
    expect(container.querySelector(".nt-node-view--panelled")).not.toBeNull();
    expect(container.querySelector(".nt-focused-block--panelled")).not.toBeNull();
    const topBar = container.querySelector(".nt-node-topbar") as HTMLElement;
    expect(topBar).not.toBeNull();
    // …the SAME bar composition: both panel toggles (each above its
    // column), the focused view's outline/prose switcher, and the "…" node
    // menu.
    expect(
      within(topBar).getByRole("button", { name: "Hide context panel" }),
    ).not.toBeNull();
    expect(
      within(topBar).getByRole("button", { name: "Hide properties panel" }),
    ).not.toBeNull();
    expect(within(topBar).getByRole("group", { name: "Blocks view" })).not.toBeNull();
    expect(within(topBar).getByRole("button", { name: "Node actions" })).not.toBeNull();

    // Both panel columns carry the FOCUSED node's info + metadata: the
    // context column rides the page view's widget stack (graph/TOC/
    // Activity/Version history/Comments)…
    const context = container.querySelector(".nt-page-context") as HTMLElement;
    expect(context).not.toBeNull();
    expect(within(context).getByRole("button", { name: /Local graph/ })).not.toBeNull();
    expect(within(context).getByRole("button", { name: /Table of content/ })).not.toBeNull();
    expect(within(context).getByRole("button", { name: /^Activity/ })).not.toBeNull();
    expect(within(context).getByRole("button", { name: /Version history/ })).not.toBeNull();
    expect(within(context).getByRole("button", { name: /^Comments/ })).not.toBeNull();
    // …and the right panel rides the properties sidebar.
    expect(container.querySelector(".nt-page-side-panel")).not.toBeNull();
  });

  it("the focused view's panel toggles ride the same app-wide device prefs as the page view's", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "focused body" }],
    });

    const { container, unmount } = render(
      <NodeView client={client} nodeId={blockId} onOpenNode={() => {}} cornerMenu />,
    );
    expect(container.querySelector(".nt-page-side-panel")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Hide properties panel" }));
    expect(container.querySelector(".nt-page-side-panel")).toBeNull();
    expect(container.querySelector(".nt-page-context")).not.toBeNull();
    expect(localStorage.getItem(`${DEVICE_SETTINGS_PREFIX}pageSidePanelCollapsed`)).toBe(
      "true",
    );
    unmount();

    // The pref persists — the app-wide panel state, not per view.
    const second = render(
      <NodeView client={client} nodeId={blockId} onOpenNode={() => {}} cornerMenu />,
    );
    expect(second.container.querySelector(".nt-page-side-panel")).toBeNull();
  });

  it("the focused root row's inline Properties section hides while the properties side panel shows them, and returns when the panel hides", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "focused body" }],
    });
    // One property so the root row's inline section has a row to show.
    const schemaId = await client.createPropertySchema({
      name: "status",
      type: "select",
      options: [{ id: "opt-1", label: "Pending" }],
    });
    await client.assignProperty(blockId, schemaId);

    const { container } = render(
      <NodeView client={client} nodeId={blockId} onOpenNode={() => {}} cornerMenu />,
    );

    // Panel open: the side panel owns the focused node's properties — the
    // root row's own inline "Properties" section steps aside.
    expect(container.querySelector(".nt-page-side-panel")).not.toBeNull();
    expect(container.querySelector(".nt-props-sidebar")).not.toBeNull();
    expect(container.querySelector(".nt-properties-panel")).toBeNull();

    // Hiding the panel brings the root row's inline section back (its count
    // probe sees the assigned property).
    fireEvent.click(screen.getByRole("button", { name: "Hide properties panel" }));
    expect(container.querySelector(".nt-page-side-panel")).toBeNull();
    expect(container.querySelector(".nt-properties-panel")).not.toBeNull();
  });

  it("the compact (sections-layout) register renders no bar and no panels — the chrome rides the absolute corner", async () => {
    const client = await seedClient();
    const parentId = await client.createObject({ isEmbedded: false, name: "Parent" });
    const blockId = await client.createObject({
      parentId,
      contentAst: [{ type: "text", text: "focused body" }],
    });

    const { container } = render(
      <NodeView
        client={client}
        nodeId={blockId}
        onOpenNode={() => {}}
        cornerMenu
        sectionsLayout
      />,
    );

    expect(container.querySelector(".nt-node-view--panelled")).toBeNull();
    expect(container.querySelector(".nt-focused-block--panelled")).toBeNull();
    expect(container.querySelector(".nt-node-topbar")).toBeNull();
    expect(container.querySelector(".nt-page-context")).toBeNull();
    expect(container.querySelector(".nt-page-side-panel")).toBeNull();
    const corner = container.querySelector(".nt-node-view__corner") as HTMLElement;
    expect(corner).not.toBeNull();
    expect(within(corner).getByRole("group", { name: "Blocks view" })).not.toBeNull();
    expect(within(corner).getByRole("button", { name: "Node actions" })).not.toBeNull();
  });
});

describe("NodeContextMenu zone gestures (Convert to page / Move to content)", () => {
  function menuNode(partial: Partial<ClientNode> & { id: string }): ClientNode {
    return {
      workspaceId: WS,
      isClass: false,
      isEmbedded: true,
      parentId: null,
      classIds: [],
      tagIds: [],
      name: null,
      contentAst: [{ type: "text", text: "Gesture Node" }],
      icon: null,
      coverAssetId: null,
      bannerAssetId: null,
      listStyle: null,
      aliasedNodeId: null,
    parentlessRole: "page",
      description: null,
      color: null,
      isActive: true,
      createdAt: null,
      updatedAt: null,
      createdBy: null,
      updatedBy: null,
      ...partial,
    };
  }

  function stubClient() {
    const calls: Array<{ id: string; fields: Record<string, unknown> }> = [];
    return {
      calls,
      client: {
        unassignClass: async () => {},
        assignClass: async () => {},
        deleteObject: async () => {},
        updateObject: async (id: string, fields: Record<string, unknown>) => {
          calls.push({ id, fields });
        },
        // Clone + clipboard surfaces these specs never reach (the Copy ›
        // markdown shapes and "Duplicate" compose through them).
        getNode: () => undefined,
        getChildren: () => [],
        getChildrenFresh: async () => [],
        getNodeFresh: async () => undefined,
        getEffectivePropertiesFresh: async () => [],
        listPropertySchemasFresh: async () => [],
        getEffectiveProperties: () => [],
        createObject: async () => "unused",
        setProperty: async () => {},
        assignProperty: async () => {},
        moveObject: async () => {},
        listPropertySchemas: () => [],
        effectiveClassColor: () => null,
        effectiveClassIcons: () => new Map(),
        effectiveClassParentlessBlock: () => false,
        getDisplayName: () => null,
        // The batch primitive the clone submit path uses: apply in order
        // through this same stub (clone-bearing specs use the real client).
        async applyOps(this: CloneWriteSurface, ops: ClientWriteOp[]) {
          for (const op of ops) {
            if (op.kind === "create") await this.createObject(op.input);
            else if (op.kind === "update") await this.updateObject(op.id, op.fields);
            else if (op.kind === "setProperty")
              await this.setProperty(
                op.objectId,
                op.propertySchemaId,
                op.value,
                op.idx,
                op.metadata,
              );
            else if (op.kind === "assignProperty")
              await this.assignProperty(op.objectId, op.propertySchemaId);
            else throw new Error(`applyOps: unsupported op kind ${(op as { kind: string }).kind}`);
          }
          return ops.map(() => undefined);
        },
      },
    };
  }

  function renderMenu(node: ClientNode, client: ReturnType<typeof stubClient>["client"]) {
    return render(
      <NodeContextMenu
        state={{ x: 0, y: 0, node, isPage: false }}
        client={client}
        onClose={() => {}}
        onOpenNode={() => {}}
      />,
    );
  }

  it("a parented inline node offers 'Convert to page'; keeping it under the parent toggles the bit on", () => {
    const { client, calls } = stubClient();
    const node = menuNode({ id: "n1", parentId: "p1", isEmbedded: true });
    const { queryByText, getByText } = renderMenu(node, client);

    expect(queryByText("Move to content")).toBeNull();
    fireEvent.click(getByText("Convert to page"));
    // The stub cannot resolve the parent name — the fallback reads "parent".
    fireEvent.click(getByText('Keep under "parent"'));
    expect(calls).toEqual([{ id: "n1", fields: { isEmbedded: false } }]);
  });

  it("a parented main child offers 'Move to content' and toggles the bit off", () => {
    const { client, calls } = stubClient();
    const node = menuNode({ id: "n2", parentId: "p1", isEmbedded: false });
    const { queryByText, getByText } = renderMenu(node, client);

    expect(queryByText("Convert to page")).toBeNull();
    fireEvent.click(getByText("Move to content"));
    expect(calls).toEqual([{ id: "n2", fields: { isEmbedded: true } }]);
  });

  it("a parentless node gets neither gesture (it already has document chrome)", () => {
    const { client, calls } = stubClient();
    const node = menuNode({ id: "n3", parentId: null, isEmbedded: false });
    const { queryByText } = renderMenu(node, client);

    expect(queryByText("Convert to page")).toBeNull();
    expect(queryByText("Move to content")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("converting a block with rich tokens asks first, naming what will flatten (BC4 guard)", () => {
    const { client, calls } = stubClient();
    const node = menuNode({
      id: "n4",
      parentId: "p1",
      isEmbedded: true,
      contentAst: [
        { type: "text", text: "check " },
        { type: "mention", targetNodeId: "t1" },
        { type: "asset_ref", assetId: "a1" },
      ],
    });
    const { getByText, queryByText, getByRole } = renderMenu(node, client);

    fireEvent.click(getByText("Convert to page"));
    fireEvent.click(getByText('Keep under "parent"'));
    // The confirmation names the flattening token families; the write has
    // NOT happened yet. The modal latches its node and renders above the
    // (now-closed) menu — in production the host nulls the menu state on
    // close, and the modal must outlive it.
    const dialog = within(getByRole("dialog"));
    expect(dialog.getByText(/flattens its rich content to plain text/)).not.toBeNull();
    expect(dialog.getByText(/mentions, asset attachments/)).not.toBeNull();
    expect(calls).toEqual([]);

    fireEvent.click(dialog.getByText("Cancel"));
    expect(calls).toEqual([]);
    expect(queryByText(/flattens its rich content/)).toBeNull();

    // The flyout is still open (the test's onClose is a no-op, so the
    // submenu state lingers) — click straight back into the keep-under
    // row; the confirm button now reads "Convert to page" like the menu
    // item that spawned the gesture.
    fireEvent.click(getByText('Keep under "parent"'));
    fireEvent.click(within(getByRole("dialog")).getByText("Convert to page"));
    expect(calls).toEqual([{ id: "n4", fields: { isEmbedded: false } }]);
  });

  it("Duplicate clones the subtree through the clone engine, provenance-free, after the source", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Source" });
    await client.createObject({ parentId: pageId, contentAst: [{ type: "text", text: "body" }] });
    const node = client.getNode(pageId)!;
    const onDuplicated = vi.fn();
    const { getByText } = render(
      <NodeContextMenu
        state={{ x: 0, y: 0, node, isPage: true }}
        client={client}
        onClose={() => {}}
        onOpenNode={() => {}}
        onDuplicated={onDuplicated}
      />,
    );

    fireEvent.click(getByText("Duplicate"));
    await waitFor(() => expect(onDuplicated).toHaveBeenCalledTimes(1));
    const freshId = onDuplicated.mock.calls[0]![0] as string;
    const fresh = client.getNode(freshId)!;
    expect(freshId).not.toBe(pageId);
    expect(fresh.parentId).toBeNull();
    expect(fresh.isEmbedded).toBe(false);
    expect(fresh.contentAst).toEqual([{ type: "text", text: "Source" }]);
    expect(client.getChildren(freshId)).toHaveLength(1);
    expect(client.getChildren(freshId)[0]!.contentAst).toEqual([{ type: "text", text: "body" }]);
    // Provenance-free: the generic duplicate gesture never writes generatedFrom.
    expect(
      client
        .getEffectiveProperties(freshId)
        .some((entry) => entry.propertySchemaId === SYSTEM_PROPERTY_UUIDS.generatedFrom),
    ).toBe(false);
  });

  it("the confirmations survive the menu close: a nulling host unmounts the menu, not the modal", async () => {    // Realistic host: onClose nulls the menu state (BlockRow/PageView
    // pattern). The modal latches its node and must still appear — before
    // the latch, the confirmation unmounted with the menu in every host.
    const { client, calls } = stubClient();
    function Host({ node }: { node: ClientNode }) {
      const [menu, setMenu] = useState<{ x: number; y: number } | null>({ x: 0, y: 0 });
      return (
        <>
          <span>{menu === null ? "menu-closed" : "menu-open"}</span>
          <NodeContextMenu
            state={menu === null ? null : { ...menu, node, isPage: false }}
            client={client}
            onClose={() => setMenu(null)}
            onOpenNode={() => {}}
          />
        </>
      );
    }
    const richNode = menuNode({
      id: "n6",
      parentId: "p1",
      isEmbedded: true,
      contentAst: [
        { type: "text", text: "see " },
        { type: "mention", targetNodeId: "t1" },
      ],
    });
    const { getByText, getByRole, queryByRole } = render(<Host node={richNode} />);

    fireEvent.click(getByText("Convert to page"));
    fireEvent.click(getByText('Keep under "parent"'));
    expect(getByText("menu-closed")).not.toBeNull();
    const dialog = within(getByRole("dialog"));
    expect(dialog.getByText(/flattens its rich content/)).not.toBeNull();
    fireEvent.click(dialog.getByText("Convert to page"));
    await waitFor(() => expect(queryByRole("dialog")).toBeNull());
    expect(calls).toEqual([{ id: "n6", fields: { isEmbedded: false } }]);
  });

  it("the delete confirmation rides the same latch (menu closes, modal survives)", async () => {
    function Host({ node }: { node: ClientNode }) {
      const [menu, setMenu] = useState<{ x: number; y: number } | null>({ x: 0, y: 0 });
      const { client, calls } = stubClient();
      return (
        <>
          <NodeContextMenu
            state={menu === null ? null : { ...menu, node, isPage: true }}
            client={client}
            onClose={() => setMenu(null)}
            onOpenNode={() => {}}
          />
          <span data-testid="calls">{JSON.stringify(calls)}</span>
        </>
      );
    }
    const pageNode = menuNode({ id: "n7", parentId: null, isEmbedded: false });
    const { getByText, getByRole, queryByRole } = render(<Host node={pageNode} />);

    fireEvent.click(getByText("Delete"));
    const dialog = within(getByRole("dialog"));
    expect(dialog.getByText(/This will delete/)).not.toBeNull();
    // Confirm awaits the delete and closes the dialog (the stub records no
    // call — the survival of the modal through the menu close is the pin).
    fireEvent.click(dialog.getByText("Delete"));
    await waitFor(() => expect(queryByRole("dialog")).toBeNull());
  });

  it("promoting a block whose rich widgets survive does not ask (whiteboard/query pass through)", () => {
    const { client, calls } = stubClient();
    const node = menuNode({
      id: "n5",
      parentId: "p1",
      isEmbedded: true,
      contentAst: [
        { type: "text", text: "board" },
        { type: "whiteboard", layout: {} },
        { type: "query", queryAst: { all: true } },
      ],
    });
    const { getByText, queryByText } = renderMenu(node, client);

    fireEvent.click(getByText("Convert to page"));
    fireEvent.click(getByText('Keep under "parent"'));
    expect(queryByText(/flattens its rich content/)).toBeNull();
    expect(calls).toEqual([{ id: "n5", fields: { isEmbedded: false } }]);
  });
});
