/**
 * Properties panel tests (SCHEMA.md "Class properties"): Page/Block views
 * render the effective-properties panel — derived defaults dimmed with a
 * "default" hint, editing a default writes an authored property.set that
 * shadows it, multi-class conflicts show the first-applied winner, and
 * clearing the authored value lets the default resurface.
 * jsdom over the in-process WorkspaceClient.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { PropertiesSidebar } from "../src/features/metadata/PropertiesSidebar.js";
import { SelectionPropertyControl } from "../src/features/pickers/SelectionPropertyControl.js";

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

/** Flush the microtasks a fireEvent-triggered async write runs on. */
async function flushWrites(): Promise<void> {
  await act(async () => {});
}

/**
 * The panelled main layout (the default) renders the properties OPEN in the
 * left side panel — there is no in-flow "Metadata N" section to expand.
 * Kept as a seam for compact layouts (sidebar peeks, embedded renders),
 * where the collapsible section still hosts the table.
 */
function expandProperties(): void {
  const header = screen.queryByRole("button", { name: /^Properties/ });
  if (header !== null && header.getAttribute("aria-expanded") === "false") {
    fireEvent.click(header);
  }
}

/** Seed priority-bound Task + Project classes (Task applied first by callers). */
async function seedPriorityClasses(client: WorkspaceClient) {
  // An email-typed schema: a string-typed SCALAR row (select-without-options
  // used to render here, but a select default must now name one of the
  // schema's options — the read-side option-membership rule — and optioned
  // selects render the chips control). The tests exercise the
  // effective-values read model (derived default, shadowing, unassign
  // survival) through the scalar editor; select-control mechanics have
  // their own coverage.
  const schemaId = await client.createPropertySchema({ name: "priority", type: "email" });
  const taskId = await client.createClass("Task");
  const projectId = await client.createClass("Project");
  // WORKAROUND(store applier): class.create's contentAst never lands in the
  // class node's content (the upsert's LWW update loses against the row its
  // own INSERT wrote); object.update's later-HLC path persists. Remove once
  // the applier is fixed.
  await client.updateObject(taskId, { contentAst: [{ type: "text", text: "Task" }] });
  await client.updateObject(projectId, { contentAst: [{ type: "text", text: "Project" }] });
  await client.setClassProperty(taskId, schemaId, {});
  await client.setClassProperty(projectId, schemaId, {});
  // The default is SCHEMA-level.
  await client.updatePropertySchema(schemaId, { defaultValue: "medium@example.com" });
  return { schemaId, taskId, projectId };
}

describe("Properties panel (effective values)", () => {
  it("shows a derived default dimmed with the class badge", async () => {
    const client = await seedClient();
    const { schemaId, taskId } = await seedPriorityClasses(client);
    const pageId = await client.createObject({ isEmbedded: false, name: "Ship it" });
    await client.assignClass(pageId, taskId);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    // The panelled main layout rides the left properties sidebar: the name
    // row carries the class badge, the scalar value cell the editor.
    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const nameRow = sidebar.querySelector(`[data-property-schema-id="${schemaId}"]`)!;
    expect(nameRow.textContent).toBe("priority");
    expect(nameRow.querySelector(".nt-property-origin-hint")?.getAttribute("title")).toBe("From a class");
    const input = sidebar.querySelector(`input[aria-label="Property priority"]`) as HTMLInputElement;
    expect(input.value).toBe("medium@example.com");
    // The read model agrees: derived, bound by Task, no authored row.
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: "medium@example.com", source: "default", boundBy: taskId }),
    ]);
  });

  it("still renders the properties chrome when the node has no effective properties (always-visible metadata)", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain" });
    const { container } = render(<PageView client={client} pageId={pageId} />);
    // The panelled main layout rides the left side panel (PropertiesSidebar,
    // name row + value row per property) — always rendered, even with zero
    // properties.
    const panel = container.querySelector(".nt-page-side-panel");
    expect(panel).not.toBeNull();
    expect(panel!.querySelector(".nt-props-sidebar")).not.toBeNull();
    // The column names itself: the collapsible section header (dotted-list
    // icon + "Properties"), expanded by default — no header count anywhere
    //. A plain node carries no property rows — the
    // retired aliasOf carrier is gone (node aliases ride the aliasedNodeId
    // wire field, never a property row).
    const header = within(panel as HTMLElement).getByRole("button", { name: /^Properties/ });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(header.textContent).toContain("Properties");
    const rowCount = panel!.querySelectorAll(".nt-props-sidebar__prop").length;
    // No property rows AND no attribution tail — the Created / Last edited
    // pair was retired from the panel (owner ruling: the unclaimed-actor
    // uuid prefix was chrome noise; the derived columns stay in the data
    // model, just not rendered).
    expect(rowCount).toBe(0);
    // The empty panel still hosts the "Add property" affordance.
    expect(screen.getByRole("button", { name: /Add property/ })).not.toBeNull();
  });

  it("editing a default writes an authored value that shadows it", async () => {
    const client = await seedClient();
    const { schemaId, taskId } = await seedPriorityClasses(client);
    const pageId = await client.createObject({ isEmbedded: false, name: "Ship it" });
    await client.assignClass(pageId, taskId);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const input = sidebar.querySelector(`input[aria-label="Property priority"]`) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "urgent@example.com" } });
    fireEvent.blur(input);
    await flushWrites();

    const effective = client.getEffectiveProperties(pageId);
    expect(effective).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: "urgent@example.com", source: "authored", boundBy: taskId }),
    ]);
    // The name row loses the "default" hint once the authored value wins.
    const nameRow = sidebar.querySelector(`[data-property-schema-id="${schemaId}"]`)!;
    expect(nameRow.textContent).not.toContain("default");

    // Clearing the authored value lets the derived default resurface.
    await act(async () => {
      await client.unsetProperty(pageId, schemaId);
    });
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ value: "medium@example.com", source: "default", boundBy: taskId }),
    ]);
  });

  it("the schema's single global default derives whichever class binds first", async () => {
    const client = await seedClient();
    const { schemaId, taskId, projectId } = await seedPriorityClasses(client);
    const pageId = await client.createObject({ isEmbedded: false, name: "Ship it" });
    // Task is assigned first: it wins boundBy; the VALUE is the schema's one
    // global default.
    await client.assignClass(pageId, taskId);
    await client.assignClass(pageId, projectId);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const input = sidebar.querySelector(`input[aria-label="Property priority"]`) as HTMLInputElement;
    expect(input.value).toBe("medium@example.com");
    // The name row carries the class badge (the value is class-sourced,
    // the class-origin icon carries provenance (not a separate default tag).
    expect(sidebar.querySelector(`[data-property-schema-id="${schemaId}"] .nt-property-origin-hint`)).not.toBeNull();

    // On a page where Project was applied first, Project wins boundBy — the
    // default value is the same global one.
    const otherId = await client.createObject({ isEmbedded: false, name: "Other" });
    await client.assignClass(otherId, projectId);
    await client.assignClass(otherId, taskId);
    expect(client.getEffectiveProperties(otherId)).toEqual([
      expect.objectContaining({ value: "medium@example.com", source: "default", boundBy: projectId }),
    ]);
  });

  it("renders the node's classes as chips; the × unassigns — the default drops, an authored value survives unbound", async () => {
    const client = await seedClient();
    const { schemaId, taskId, projectId } = await seedPriorityClasses(client);
    // 'effort' is bound ONLY on Task: its authored value must survive the
    // unassign with boundBy null (no remaining class binds it).
    const effortSchemaId = await client.createPropertySchema({ name: "effort", type: "text" });
    await client.setClassProperty(taskId, effortSchemaId, {});

    const pageId = await client.createObject({ isEmbedded: false, name: "Ship it" });
    await client.assignClass(pageId, taskId);
    await client.assignClass(pageId, projectId);
    await client.setProperty(pageId, effortSchemaId, "authored", 0);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    // Both classes render as pills, each with a remove affordance.
    expect(container.querySelectorAll(".nt-classes-row .pill:not(.pill--add)").length).toBe(2);
    expect(screen.getByRole("button", { name: "Remove class Task" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Remove class Project" })).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove class Task" }));
    await flushWrites();

    // class.unassign: membership tombstoned, class_ids recomputed.
    expect(client.getNode(pageId)?.classIds).toEqual([projectId]);
    // The panel re-renders: Task's pill is gone.
    expect(container.querySelectorAll(".nt-classes-row .pill:not(.pill--add)").length).toBe(1);
    expect(screen.queryByRole("button", { name: "Remove class Task" })).toBeNull();

    // The read model: Task's derived defaults are gone; the schema's single
    // global 'medium' still derives via Project (still bound), and the
    // authored effort value survives marked unbound (boundBy null).
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: "medium@example.com", source: "default", boundBy: projectId }),
      expect.objectContaining({ propertySchemaId: effortSchemaId, value: "authored", source: "authored", boundBy: null }),
    ]);
    // Manual (unbound) properties carry NO badge under
    // scheme — only class-sourced ones get the origin icon. Project's priority
    // default survives the unassign still class-sourced: its badge stays.
    expect(screen.queryByText("unbound")).toBeNull();
    expect(container.querySelector(`[data-property-schema-id="${effortSchemaId}"] .nt-property-hint`)).toBeNull();
    expect(container.querySelector(`[data-property-schema-id="${schemaId}"] .nt-property-origin-hint`)).not.toBeNull();
  });
});

describe("scalar property editors", () => {
  it("rejects a number beyond the schema maximum inline and preserves the stored value", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Score", type: "number" });
    await client.updatePropertySchema(schemaId, {
      numberDecimals: 2,
      validationRules: { max: 10 },
    });
    const pageId = await client.createObject({ isEmbedded: false, name: "Numbers" });
    await client.assignProperty(pageId, schemaId);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Property Score"]')!;
    expect(input.type).toBe("number");

    fireEvent.change(input, { target: { value: "42" } });
    fireEvent.blur(input);
    await flushWrites();

    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector(".nt-property-value__error")?.textContent).toBe("Must be 10 or less.");
    expect(client.getEffectiveProperties(pageId).filter((row) => row.source === "authored")).toHaveLength(0);

    fireEvent.change(input, { target: { value: "7.25" } });
    fireEvent.blur(input);
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ value: 7.25, source: "authored" }),
    ]);
    expect(container.querySelector(".nt-property-value__error")).toBeNull();
  });

  it("formats a committed number without changing its stored precision", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Ratio", type: "number" });
    await client.updatePropertySchema(schemaId, { numberDecimals: 2 });
    const pageId = await client.createObject({ isEmbedded: false, name: "Numbers" });
    await client.setProperty(pageId, schemaId, 2, 0);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Property Ratio"]')!;

    fireEvent.change(input, { target: { value: "7.125" } });
    fireEvent.blur(input);
    await flushWrites();

    expect(client.getEffectiveProperties(pageId)[0]?.value).toBe(7.125);
    expect(input.value).toBe("7.13");
  });

  it("rejects an invalid email inline and links a valid committed address", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Contact", type: "email" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Person" });
    await client.assignProperty(pageId, schemaId);
    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Property Contact"]')!;
    expect(input.type).toBe("email");

    fireEvent.change(input, { target: { value: "not-an-email" } });
    fireEvent.blur(input);
    await flushWrites();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).not.toBeNull();
    expect(client.getEffectiveProperties(pageId).filter((row) => row.source === "authored")).toHaveLength(0);

    fireEvent.change(input, { target: { value: "person@example.com" } });
    fireEvent.blur(input);
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ value: "person@example.com", source: "authored" }),
    ]);
    expect(container.querySelector(".nt-property-value__error")).toBeNull();
    expect(container.querySelector(".nt-property-link")?.getAttribute("href")).toBe("mailto:person@example.com");
  });
});

describe("the from-class origin badge", () => {
  it("an EMPTY class-bound grouped property carries the badge — the class supplies the row even with no value", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "abstract", type: "text" });
    const classId = await client.createClass("Book");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Biocompatibility" });
    await client.assignClass(pageId, classId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const nameRow = sidebar.querySelector(`[data-property-schema-id="${schemaId}"]`)!;
    expect(nameRow.textContent).toContain("abstract");
    expect(nameRow.querySelector(".nt-property-origin-hint")?.getAttribute("title")).toBe("From a class");
    // The read model: a bound-but-empty row, boundBy naming the class.
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: null, source: "bound", boundBy: classId }),
    ]);
  });

  it("a realized (assigned) property on a bound schema keeps the badge — the class still supplies it", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "abstract", type: "text" });
    const classId = await client.createClass("Book");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Biocompatibility" });
    await client.assignClass(pageId, classId);
    await client.assignProperty(pageId, schemaId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const nameRow = sidebar.querySelector(`[data-property-schema-id="${schemaId}"]`)!;
    expect(nameRow.querySelector(".nt-property-origin-hint")?.getAttribute("title")).toBe("From a class");
    // The pin is the node's own; boundBy still names the binder.
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: null, source: "assigned", boundBy: classId }),
    ]);
  });

  it("a node-added property on an UNBOUND schema carries no badge", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain" });
    await client.assignProperty(pageId, schemaId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const nameRow = sidebar.querySelector(`[data-property-schema-id="${schemaId}"]`)!;
    expect(nameRow.textContent).toBe("notes");
    expect(nameRow.querySelector(".nt-property-origin-hint")).toBeNull();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: null, source: "assigned", boundBy: null }),
    ]);
  });
});

describe("property header icons", () => {
  it("a property without a stored icon renders the type fallback to the left of the header", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "abstract", type: "text" });
    const classId = await client.createClass("Book");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Biocompatibility" });
    await client.assignClass(pageId, classId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const icon = sidebar.querySelector(
      `[data-property-schema-id="${schemaId}"] .nt-property-name__icon use`,
    );
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute("href")).toBe("/mdi-sprite.svg#mdi-format-text");
  });

  it("a stored schema icon replaces the type fallback", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "abstract", type: "text" });
    await client.updatePropertySchema(schemaId, { icon: "mdi-star" });
    const classId = await client.createClass("Book");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Biocompatibility" });
    await client.assignClass(pageId, classId);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const sidebar = container.querySelector(".nt-props-sidebar")!;
    const icon = sidebar.querySelector(
      `[data-property-schema-id="${schemaId}"] .nt-property-name__icon use`,
    );
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute("href")).toBe("/mdi-sprite.svg#mdi-star");
  });
});

describe("carrier blocks vs the child block list", () => {
  it("getBlockTree excludes blocks referenced as property values (no duplicate)", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "object" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "Carrier text" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    const tree = client.getBlockTree(owner);
    expect(tree.map((entry) => entry.node.id)).not.toContain(carrier);
    // The block still exists and resolves (the property cell renders it).
    expect(client.getNode(carrier)?.contentAst).toEqual([{ type: "text", text: "Carrier text" }]);
  });

  it("text properties whose scalar value IS a carrier block uuid are excluded too", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notas", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "Scalar carrier" }],
    });
    await client.setProperty(owner, schemaId, carrier, 0);
    expect(client.getBlockTree(owner).map((entry) => entry.node.id)).not.toContain(carrier);
  });
});

describe("PB3: per-subtree carrier exclusion", () => {
  it("a nested block's own carrier is excluded from the NESTED body", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const outer = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "outer block" }],
    });
    const nestedCarrier = await client.createObject({
      parentId: outer,
      contentAst: [{ type: "text", text: "nested carrier" }],
    });
    await client.setProperty(outer, schemaId, { nodeId: nestedCarrier }, 0);
    // The outer block renders; its body excludes its own carrier (the
    // pre-fix page-level set leaked it back into the body at depth).
    const tree = client.getBlockTree(owner);
    expect(tree.map((entry) => entry.node.id)).toEqual([outer]);
    expect(tree[0]!.children.map((entry) => entry.node.id)).toEqual([]);
    // The carrier itself is untouched and resolves.
    expect(client.getNode(nestedCarrier)?.contentAst).toEqual([{ type: "text", text: "nested carrier" }]);
  });

  it("an excluded carrier's subtree is pruned with it", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "carrier" }],
    });
    const carrierChild = await client.createObject({
      parentId: carrier,
      contentAst: [{ type: "text", text: "carrier child" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    const ids = (entries: ReturnType<WorkspaceClient["getBlockTree"]>): string[] =>
      entries.flatMap((entry) => [entry.node.id, ...ids(entry.children)]);
    expect(ids(client.getBlockTree(owner))).not.toContain(carrier);
    expect(ids(client.getBlockTree(owner))).not.toContain(carrierChild);
  });

  it("carriers of different owners only exclude under their own subtree", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text" });
    const ownerA = await client.createObject({ isEmbedded: false, name: "A" });
    const ownerB = await client.createObject({ isEmbedded: false, name: "B" });
    const carrierA = await client.createObject({ parentId: ownerA, contentAst: [{ type: "text", text: "carrier A" }] });
    const carrierB = await client.createObject({ parentId: ownerB, contentAst: [{ type: "text", text: "carrier B" }] });
    await client.setProperty(ownerA, schemaId, { nodeId: carrierA }, 0);
    await client.setProperty(ownerB, schemaId, { nodeId: carrierB }, 0);
    expect(client.getBlockTree(ownerA).map((entry) => entry.node.id)).not.toContain(carrierA);
    expect(client.getBlockTree(ownerB).map((entry) => entry.node.id)).not.toContain(carrierB);
  });
});

describe("PB2: carrier lifecycle at the client level", () => {
  it("unsetting a node-backed text property trashes the carrier", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "carrier prose" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    await client.unsetProperty(owner, schemaId, 0);
    expect(client.getEffectiveProperties(owner)).toEqual([]);
    // Trash + retention (SCHEMA.md): soft-deleted, recoverable via restore.
    expect(client.getNodeRaw(carrier)?.isActive).toBe(false);
    expect(client.getBlockTree(owner).map((entry) => entry.node.id)).not.toContain(carrier);
  });

  it("promotePropertyCarrier detaches the value and surfaces the carrier in the body", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "promote me" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    expect(client.getBlockTree(owner).map((entry) => entry.node.id)).not.toContain(carrier);
    await client.promotePropertyCarrier(owner, schemaId, 0);
    // Value detached, carrier alive, and now rendering in the body.
    expect(client.getEffectiveProperties(owner)).toEqual([]);
    expect(client.getNode(carrier)?.isActive).toBe(true);
    expect(client.getBlockTree(owner).map((entry) => entry.node.id)).toContain(carrier);
  });

  it("promotePropertyCarrier fails loud on scalar values and empty slots", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "citekey", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    await client.setProperty(owner, schemaId, "kuhn1962", 0);
    await expect(client.promotePropertyCarrier(owner, schemaId, 0)).rejects.toThrow(
      /not a node-backed carrier reference/,
    );
    await expect(client.promotePropertyCarrier(owner, schemaId, 3)).rejects.toThrow(
      /no authored value/,
    );
    // The scalar value survived the failed promotes.
    expect(client.getEffectiveProperties(owner)).toEqual([
      expect.objectContaining({ value: "kuhn1962", source: "authored" }),
    ]);
  });

  it("promote with a second slot still referencing the carrier keeps it excluded", async () => {
    const client = await seedClient();
    // PG6 cardinality: a second slot needs a multi schema.
    const schemaId = await client.createPropertySchema({ name: "notes", type: "text", multi: true });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "shared carrier" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 1);
    await client.promotePropertyCarrier(owner, schemaId, 0);
    // idx 0 detached; idx 1 still holds the carrier — it stays excluded.
    expect(client.getNode(carrier)?.isActive).toBe(true);
    expect(client.getBlockTree(owner).map((entry) => entry.node.id)).not.toContain(carrier);
    await client.promotePropertyCarrier(owner, schemaId, 1);
    expect(client.getBlockTree(owner).map((entry) => entry.node.id)).toContain(carrier);
  });
});

describe("dead carrier in the value cell", () => {
  it("a text property whose carrier was deleted auto-unsets — the slot returns to empty, never the raw uuid", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Pp Description Probe", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Inmunocal" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "described" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    // Delete the carrier block (the value-cell content), like the owner did.
    await client.deleteObject(carrier);
    await flushWrites();

    const { container } = render(<PageView client={client} pageId={owner} />);
    expandProperties();
    await flushWrites();
    await flushWrites();

    // The dangling value is unset by the panel's auto-unset pass — the slot
    // returns to EMPTY (the declared row may render an honest empty input;
    // the pin is the dead value's absence), and the raw uuid never surfaces.
    expect(client.getEffectiveProperties(owner)).toEqual([]);
    expect(container.textContent).not.toContain(carrier);
    const emptyInput = screen.queryByLabelText("Property Pp Description Probe");
    expect(emptyInput === null || (emptyInput as HTMLInputElement).value === "").toBe(true);
  });

  it("a dead value whose trashed carrier still held content also auto-unsets (the old dead cell never surfaced the content anyway)", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Pp Description Probe", type: "text" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const carrier = await client.createObject({
      parentId: owner,
      contentAst: [{ type: "text", text: "gone" }],
    });
    await client.setProperty(owner, schemaId, { nodeId: carrier }, 0);
    await client.deleteObject(carrier);
    await flushWrites();

    render(<PageView client={client} pageId={owner} />);
    expandProperties();
    await flushWrites();
    await flushWrites();
    expect(client.getEffectiveProperties(owner)).toEqual([]);
    const deadInput = screen.queryByLabelText("Property Pp Description Probe");
    expect(deadInput === null || (deadInput as HTMLInputElement).value === "").toBe(true);
  });

  it("a bound-but-empty text property renders the ghost row (the panel integration)", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Blurb", type: "text" });
    const classId = await client.createClass("Thing");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Note" });
    await client.assignClass(pageId, classId);

    render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    // The empty value cell wears the platform ghost row (the same muted
    // "+ Add text" affordance the outliner trails) — scoped to the text
    // property row (the page body trails its own ghost). The realize WRITE
    // rides the same mint path the text-property-blocks suite covers — the
    // PageView host's block editor opens in an overlay, so focus leaves the
    // row and the auto-unset pass reclaims an untyped carrier by design.
    const ghost = document.querySelector<HTMLButtonElement>(
      ".nt-property-text .nt-ghost-row__add",
    );
    expect(ghost).not.toBeNull();
    expect(ghost!.textContent).toContain("Add text");
  });
});

describe("default-mirror sweep on class removal", () => {
  it("unassigning a class removes authored values that merely mirror its defaults; differing values survive", async () => {
    const client = await seedClient();
    // A task-like class: status with a SCHEMA-level default "pending".
    const statusSchema = await client.createPropertySchema({
      name: "status",
      type: "select",
      options: [
        { id: "opt-pending", label: "Pending" },
        { id: "opt-done", label: "Done" },
      ],
    });
    const taskClass = await client.createClass("taskish");
    await client.setClassProperty(taskClass, statusSchema, {});
    await client.updatePropertySchema(statusSchema, { defaultValue: "opt-pending" });

    // Node A: authored value == the default (materialized legacy data).
    const nodeA = await client.createObject({ isEmbedded: false, name: "A" });
    await client.assignClass(nodeA, taskClass);
    await client.setProperty(nodeA, statusSchema, "opt-pending", 0);
    // Node B: the user actually chose Done.
    const nodeB = await client.createObject({ isEmbedded: false, name: "B" });
    await client.assignClass(nodeB, taskClass);
    await client.setProperty(nodeB, statusSchema, "opt-done", 0);

    await client.unassignClass(nodeA, taskClass);
    await client.unassignClass(nodeB, taskClass);
    await flushWrites();

    // A: the default-mirror is gone with the class (no dangling value).
    expect(client.getEffectiveProperties(nodeA)).toEqual([]);
    expect(client.getNode(nodeA)?.classIds).toEqual([]);
    // B: the authored non-default value survives, marked unbound.
    expect(client.getNode(nodeB)?.classIds).toEqual([]);
    expect(client.getEffectiveProperties(nodeB)).toEqual([
      expect.objectContaining({
        propertySchemaId: statusSchema,
        value: "opt-done",
        source: "authored",
        boundBy: null,
      }),
    ]);
  });

  it("bindings without a defaultValue never sweep", async () => {
    const client = await seedClient();
    const notes = await client.createPropertySchema({ name: "notes", type: "text" });
    const klass = await client.createClass("plainish");
    await client.setClassProperty(klass, notes, {});
    const node = await client.createObject({ isEmbedded: false, name: "N" });
    await client.assignClass(node, klass);
    await client.setProperty(node, notes, "user wrote this", 0);

    await client.unassignClass(node, klass);
    await flushWrites();

    expect(client.getEffectiveProperties(node)).toEqual([
      expect.objectContaining({ value: "user wrote this", source: "authored", boundBy: null }),
    ]);
  });
});

describe("the provenance flag", () => {
  it('"user"-provenance values survive even when they equal the default; "system" values sweep even when they differ', async () => {
    const client = await seedClient();
    const statusSchema = await client.createPropertySchema({
      name: "status",
      type: "select",
      options: [
        { id: "opt-pending", label: "Pending" },
        { id: "opt-done", label: "Done" },
      ],
    });
    const klass = await client.createClass("taskish");
    await client.setClassProperty(klass, statusSchema, {});
    await client.updatePropertySchema(statusSchema, { defaultValue: "opt-pending" });

    // Node U: the user EXPLICITLY chose the default — provenance "user" pins it.
    const nodeU = await client.createObject({ isEmbedded: false, name: "U" });
    await client.assignClass(nodeU, klass);
    await client.setProperty(nodeU, statusSchema, "opt-pending", 0, { provenance: "user" });
    // Node S: a system-materialized value that DIFFERS from the default.
    const nodeS = await client.createObject({ isEmbedded: false, name: "S" });
    await client.assignClass(nodeS, klass);
    await client.setProperty(nodeS, statusSchema, "opt-done", 0, { provenance: "system" });

    await client.unassignClass(nodeU, klass);
    await client.unassignClass(nodeS, klass);
    await flushWrites();

    // U keeps its explicit choice (unbound); S loses the system value.
    expect(client.getEffectiveProperties(nodeU)).toEqual([
      expect.objectContaining({ value: "opt-pending", source: "authored", boundBy: null }),
    ]);
    expect(client.getEffectiveProperties(nodeS)).toEqual([]);
  });
});

describe("web_page extends source — inherited bindings + own-first resolution", () => {
  it("a web_page-classed node inherits the source family (unset fields stay hidden); the own url binding beats an inherited one", async () => {
    const { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } = await import("@notees/domain");
    const client = await seedClient();
    // The server-seed shape an existing workspace carries: the source root
    // with its family, the web_page class with its own url binding — plus
    // the extends edge this ruling adds (materialized on live workspaces
    // by the web self-heal, ensureWeblinkExtendsSource).
    await client.createClass("Source", { id: SYSTEM_CLASS_UUIDS.source });
    await client.createClass("Web link", { id: SYSTEM_CLASS_UUIDS.web_page });
    await client.createPropertySchema({
      id: SYSTEM_PROPERTY_UUIDS.doi,
      name: "DOI",
      type: "text",
      scopeClassIds: [SYSTEM_CLASS_UUIDS.source],
    });
    await client.createPropertySchema({
      id: SYSTEM_PROPERTY_UUIDS.url,
      name: "URL",
      type: "text",
      // Global (no scopeClassIds): this scenario sharpens the seeded reality
      // by binding url on BOTH classes — under the scope law a web_page-scoped url would make source's row dead config
      // (R5 rejects it), and the own-first resolution rule under test is
      // orthogonal to locality.
    });
    await client.setClassProperty(SYSTEM_CLASS_UUIDS.source, SYSTEM_PROPERTY_UUIDS.doi, {});
    await client.setClassProperty(SYSTEM_CLASS_UUIDS.web_page, SYSTEM_PROPERTY_UUIDS.url, {});
    await client.setClassExtends(SYSTEM_CLASS_UUIDS.web_page, [SYSTEM_CLASS_UUIDS.source]);
    await flushWrites();

    const weblinkId = SYSTEM_CLASS_UUIDS.web_page;
    const sourceId = SYSTEM_CLASS_UUIDS.source;

    // Sharpening of the seeded reality for the resolution rule: source
    // ALSO binds url — a web_page node's own url row must still win
    // (binding resolution is own-first: distance 0 beats distance 1).
    await client.setClassProperty(sourceId, SYSTEM_PROPERTY_UUIDS.url, {});

    const pageId = await client.createObject({ isEmbedded: false, name: "A bookmark" });
    await client.assignClass(pageId, weblinkId);
    await flushWrites();

    // Unset fields SHOW as bound-empty rows: the inherited DOI binding and
    // url both render empty, and url's boundBy is the class's OWN binding,
    // not source's (own-first resolution rides the empty rows too). The
    // seeded source family binds the full bibliographic roster — the pin
    // rides the doi/url rows, not the exclusive list.
    const emptyRows = client.getEffectiveProperties(pageId);
    expect(emptyRows.find((r) => r.propertySchemaId === SYSTEM_PROPERTY_UUIDS.doi)).toMatchObject({
      source: "bound",
      boundBy: sourceId,
      value: null,
    });
    expect(emptyRows.find((r) => r.propertySchemaId === SYSTEM_PROPERTY_UUIDS.url)).toMatchObject({
      source: "bound",
      boundBy: weblinkId,
      value: null,
    });

    // Authored values surface through the INHERITED source bindings…
    await client.setProperty(pageId, SYSTEM_PROPERTY_UUIDS.doi, "10.1000/example", 0);
    await client.setProperty(pageId, SYSTEM_PROPERTY_UUIDS.url, "https://example.com", 0);
    await flushWrites();
    const rows = client.getEffectiveProperties(pageId);
    expect(rows.find((r) => r.propertySchemaId === SYSTEM_PROPERTY_UUIDS.doi)).toMatchObject({
      source: "authored",
      boundBy: sourceId,
    });
    // …while the url winner is the class's OWN binding, not source's.
    expect(rows.find((r) => r.propertySchemaId === SYSTEM_PROPERTY_UUIDS.url)).toMatchObject({
      source: "authored",
      boundBy: weblinkId,
    });
  });
});

describe("the retired url property type — legacy bare-string values", () => {
  it("a plain-string value on a text schema renders inline; the first edit mints the carrier and opens the editor", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "URL", type: "text" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Home" });
    // The legacy url-type shape: a plain string value (pre-carrier).
    await client.setProperty(pageId, schemaId, "https://example.org/paper", 0);

    const { container } = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    await flushWrites();

    // Inline plain text, no click-to-open chip (the bare URL linkifies
    // through the markdownLinks grammar inside the cell).
    const cell = screen.getByRole("button", { name: "Edit property URL" });
    expect(cell.textContent).toContain("https://example.org/paper");
    expect(screen.queryByRole("link", { name: "Open URL" })).toBeNull();

    // First edit: mints the carrier block carrying the string, wires the
    // value to it, and opens the block editor on the new block.
    fireEvent.click(cell);
    await flushWrites();
    await flushWrites();
    const rows = client.getEffectiveProperties(pageId).filter((r) => r.propertySchemaId === schemaId);
    expect(rows).toHaveLength(1);
    const ref = rows[0]!.value as { nodeId: string };
    expect(ref).toMatchObject({ nodeId: expect.any(String) });
    const carrier = client.getNode(ref.nodeId)!;
    expect(carrier.contentAst).toEqual([{ type: "text", text: "https://example.org/paper" }]);
    // The carrier mounted as the editable block row and the editor opened.
    await flushWrites();
    expect(container.querySelector(".nt-block--editing")).not.toBeNull();
  });
});

describe("PropertiesSidebar display-position dedup and option chip tones", () => {
  it("omits bullet/inline/pill rows only when the host opts in, and keeps them by default on pages", async () => {
    const client = await seedClient();
    const classId = await client.createClass("TaskLike");
    const pillSchema = await client.createPropertySchema({ name: "Due day", type: "datetime" });
    const textSchema = await client.createPropertySchema({ name: "Note text", type: "text" });
    await client.updatePropertySchema(pillSchema, { display: "pill" });
    await client.setClassProperty(classId, pillSchema, {});
    await client.setClassProperty(classId, textSchema, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Positioned host" });
    await client.assignClass(pageId, classId);

    const plain = render(<PropertiesSidebar client={client} nodeId={pageId} />);
    expect(plain.container.querySelector(`[data-property-schema-id="${pillSchema}"]`)).not.toBeNull();
    expect(plain.container.querySelector(`[data-property-schema-id="${textSchema}"]`)).not.toBeNull();
    plain.unmount();

    const omitted = render(<PropertiesSidebar client={client} nodeId={pageId} omitDisplayPositions={["bullet", "inline", "pill"]} />);
    expect(omitted.container.querySelector(`[data-property-schema-id="${pillSchema}"]`)).toBeNull();
    expect(omitted.container.querySelector(`[data-property-schema-id="${textSchema}"]`)).not.toBeNull();
    omitted.unmount();
  });

  it("renders no zero-count pill badge on an empty Properties header while keeping the Add property door", async () => {
    const client = await seedClient();
    const pageId = await client.createObject({ isEmbedded: false, name: "Empty properties" });
    const { container } = render(<PropertiesSidebar client={client} nodeId={pageId} />);
    expect(container.querySelector(".nt-props-sidebar .node-view-section__count")).toBeNull();
    expect(within(container).getByRole("button", { name: /Add property/i })).toBeTruthy();
  });

  it("renders selected option trigger chips as soft tonal washes with colored option cues rather than solid preset fill", () => {
    const { container } = render(
      <SelectionPropertyControl
        options={[{ id: "opt-doing", label: "Doing", color: "orange", icon: "mdi-circle-half-full" }]}
        values={["opt-doing"]}
        multi={false}
        label="Status"
        onAdd={() => {}}
        onRemove={() => {}}
      />,
    );
    const chip = container.querySelector(".property-select-option-pill") as HTMLElement;
    expect(chip).not.toBeNull();
    const style = chip.getAttribute("style") ?? "";
    expect(style).toContain("color-mix(");
    expect(style).toContain("var(--md-sys-color-preset-orange)");
    expect(style).toContain("var(--md-sys-color-on-surface)");
    expect(chip.querySelector(".pill__left-icon")).not.toBeNull();

    const { container: dotContainer } = render(
      <SelectionPropertyControl
        options={[{ id: "opt-red", label: "Red label", color: "red" }]}
        values={["opt-red"]}
        multi={false}
        label="Tag"
        onAdd={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(dotContainer.querySelector(".pill__option-dot")).not.toBeNull();
  });
});
