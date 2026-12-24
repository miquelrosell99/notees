/**
 * Metadata pickers (ported popup controls) — web level, jsdom over the
 * in-process WorkspaceClient:
 *
 *  - the "Add class" pill popup is the ported node-selector picker: it lists
 *    classes, filters by search text, picks assign (class.add), and the
 *    "Create" row creates + assigns a new class;
 *  - right-clicking a class pill opens the color-swatch menu; a swatch writes
 *    object.update color, and the "No color" entry is a no-op (the protocol
 *    has no null color);
 *  - select schemas WITH options render the ported options control (pills +
 *    picker writing option ids); select schemas WITHOUT options keep the
 *    minimal text editor;
 *  - boolean schemas render the checkbox toggle writing true/false;
 *  - the object picker's search/create rows find and create pages (created
 *    pages carry the schema's target classes); a single-value node property
 *    renders the selection dropdown — the selected node shows as a read-only
 *    block row with a clear affordance — while multi-value pills ride the
 *    shared NodePill element tinted with the linked node's effective color.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { deriveDisplayName } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import type { ClientNode } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { ColorButton } from "../src/components/ui/kit/ColorButton.js";
import { IconPickerPopup } from "../src/features/icon-picker/IconPickerPopup.js";
import { NodeResultItem } from "../src/features/pickers/NodeResultItem.js";
import { NodeSelector } from "../src/features/pickers/NodeSelector.js";
import { createNodeWithClasses } from "../src/features/modals/quickCreate.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

// jsdom has no PointerEvent: dnd-kit's PointerSensor activator rejects events
// without isPrimary — a minimal polyfill makes pointer events first-class
// (the same harness idiom as workspace-dnd.test.tsx).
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

const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
  // Synthetic layout for the multi-select selection pills (jsdom has none):
  // stacked 32px apart in document order so the dnd collision math has real
  // centers to compare.
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    if (this instanceof HTMLElement && this.classList.contains("node-selector__selection-pill")) {
      const pills = Array.from(document.querySelectorAll(".node-selector__selection-pill"));
      const index = Math.max(0, pills.indexOf(this));
      const top = index * 32;
      return {
        x: 0,
        y: top,
        left: 0,
        top,
        width: 120,
        height: 24,
        right: 120,
        bottom: top + 24,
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

const clients: WorkspaceClient[] = [];

afterEach(async () => {
  // dnd-kit's pointer sensor detaches its document listeners on a 50ms timer
  // (a capture-phase click stopPropagation among them) — settle past it so
  // the NEXT test's clicks aren't swallowed.
  await new Promise((resolve) => setTimeout(resolve, 60));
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

/** Expand the page's "Properties" section (collapsed by default in the note layout). */
function expandProperties(): void {
  const header = screen.queryByRole("button", { name: /^Properties/ });
  if (header !== null && header.getAttribute("aria-expanded") === "false") {
    fireEvent.click(header);
  }
}

/** WORKAROUND(store applier): class.create's contentAst never lands in the
 * class node's content (the upsert's LWW update loses against the row its own
 * INSERT wrote). object.update's later-HLC path does persist — seed titles
 * through it; remove once the applier is fixed. */
async function createTitledClass(client: WorkspaceClient, title: string): Promise<string> {
  const id = await client.createClass(title);
  await client.updateObject(id, { contentAst: [{ type: "text", text: title }] });
  return id;
}

describe("metadata pickers (ported popups)", () => {
  it("the class picker lists classes, filters, picks, and creates (the multi-select variant)", async () => {
    const client = await seedClient();
    const fictionId = await createTitledClass(client, "Fiction");
    const poetryId = await createTitledClass(client, "Poetry");
    const pageId = await client.createObject({ isEmbedded: false, name: "Book" });
    await client.assignClass(pageId, poetryId);
    const { container } = render(<PageView client={client} pageId={pageId} />);

    // The assigned class renders as a pill; the "Add class" pill opens the picker.
    expect(screen.getByRole("button", { name: "Remove class Poetry" })).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add class" }));

    // The multi-select picker: the assigned Poetry rides the top selection
    // section; the results list only the unassigned classes.
    const dialog = screen.getByRole("dialog", { name: "Select node" });
    const search = within(dialog).getByLabelText("Search classes");
    expect(search.closest(".search-field")).toHaveClass("search-field--sm");
    // Browsing opens on the recents arm — the client-seeded classes ARE the
    // recents in a fresh workspace (whatever they are, the list is
    // non-empty); the unassigned Fiction surfaces through the filter below.
    expect((dialog.querySelector(".node-selector__options") as HTMLElement).textContent?.trim()).not.toBe("");
    expect(
      within(dialog.querySelector(".node-selector__selection") as HTMLElement).getByText("Poetry"),
    ).not.toBeNull();
    const optionsList = dialog.querySelector(".node-selector__options") as HTMLElement;
    expect(within(optionsList).queryByText("Poetry")).toBeNull(); // already assigned
    fireEvent.change(search, { target: { value: "fic" } });
    expect(within(dialog).getByText("Fiction")).not.toBeNull();
    expect(within(dialog).queryByText("No matches found")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Search classes"), { target: { value: "zz" } });
    // No class matches: the create row is the no-match affordance (legacy
    // ResultsList behavior — the create option replaces the empty state).
    expect(within(dialog).getByText('Create "zz"')).not.toBeNull();

    // Pick Fiction → assigned; the picker STAYS OPEN (the multi-select
    // contract) and the section lists both classes.
    fireEvent.change(within(dialog).getByLabelText("Search classes"), { target: { value: "fic" } });
    fireEvent.click(within(dialog).getByText("Fiction"));
    await flushWrites();
    const classIds = client.getNode(pageId)?.classIds ?? [];
    expect(classIds).toHaveLength(2);
    expect(classIds).toEqual(expect.arrayContaining([poetryId, fictionId]));
    expect(screen.getByRole("button", { name: "Remove class Fiction" })).not.toBeNull();
    expect(screen.getByRole("dialog", { name: "Select node" })).not.toBeNull();
    const sectionNow = dialog.querySelector(".node-selector__selection") as HTMLElement;
    expect(within(sectionNow).getByText("Fiction")).not.toBeNull();
    expect(within(sectionNow).getByText("Poetry")).not.toBeNull();
    expect(container.querySelectorAll(".nt-classes-row .pill:not(.pill--add)").length).toBe(2);

    // Escape closes the picker.
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Select node" })).toBeNull();

    // The "Create" row routes through the class-creation modal (#14): the
    // typed query carries in as the blank mode's name, and creating there
    // creates the class and assigns it like any pick.
    fireEvent.click(screen.getByRole("button", { name: "Add class" }));
    fireEvent.change(screen.getByLabelText("Search classes"), { target: { value: "Essays" } });
    fireEvent.click(screen.getByText('Create "Essays"'));
    const createDialog = screen.getByRole("dialog", { name: "New class" });
    expect(within(createDialog).getByLabelText("Name")).toHaveValue("Essays");
    fireEvent.click(within(createDialog).getByRole("button", { name: /create class/i }));
    await flushWrites();
    const essays = client.listClasses().find((c) => deriveDisplayName(c) === "Essays");
    expect(essays).not.toBeUndefined();
    expect(client.getNode(pageId)?.classIds).toContain(essays!.id);
  });

  it("an already-assigned class resurfaces on an exact query and toggles off on pick", async () => {
    const client = await seedClient();
    const poetryId = await createTitledClass(client, "Poetry");
    const pageId = await client.createObject({ isEmbedded: false, name: "Book" });
    await client.assignClass(pageId, poetryId);
    const { container } = render(<PageView client={client} pageId={pageId} />);

    fireEvent.click(screen.getByRole("button", { name: "Add class" }));
    const dialog = screen.getByRole("dialog", { name: "Select node" });

    // Browsing keeps the assigned class out of the RESULTS (the candidate set
    // is the UNASSIGNED pool) — it rides the top selection section instead…
    const optionsList = dialog.querySelector(".node-selector__options") as HTMLElement;
    expect(within(optionsList).queryByText("Poetry")).toBeNull();
    expect(
      within(dialog.querySelector(".node-selector__selection") as HTMLElement).getByText("Poetry"),
    ).not.toBeNull();

    // …but an exact search for it resurfaces the row, checkmark-marked —
    // picking it TOGGLES it off (the multi-select contract), it does not
    // dead-end into the create row (which routes to the create-class modal).
    fireEvent.change(within(dialog).getByLabelText("Search classes"), { target: { value: "Poetry" } });
    const row = within(optionsList).getByText("Poetry").closest(".node-result-item")!;
    expect(row.querySelector(".node-result-item__check")).not.toBeNull();

    fireEvent.keyDown(within(dialog).getByLabelText("Search classes"), { key: "Enter", ctrlKey: true });
    await flushWrites();

    // The toggle removed the class; the picker stays open.
    expect(client.getNode(pageId)?.classIds).toEqual([]);
    expect(screen.getByRole("dialog", { name: "Select node" })).not.toBeNull();
    expect(screen.queryByRole("dialog", { name: "New class" })).toBeNull();
    expect(container.querySelectorAll(".nt-classes-row .pill:not(.pill--add)").length).toBe(0);
  });

  it("right-clicking a class pill opens the node menu; Change color leads to the swatches", async () => {
    const client = await seedClient();
    const classId = await createTitledClass(client, "Genre");
    const pageId = await client.createObject({ isEmbedded: false, name: "Book" });
    await client.assignClass(pageId, classId);
    render(<PageView client={client} pageId={pageId} />);

    const pill = screen.getByRole("button", { name: "Remove class Genre" }).closest(".pill")!;
    fireEvent.contextMenu(pill);
    fireEvent.click(screen.getByRole("menuitem", { name: /change color/i }));

    const swatchGroup = screen.getByRole("group", { name: "Color options" });
    const swatches = swatchGroup.querySelectorAll(".context-menu-color-swatch");
    expect(swatches.length).toBe(12); // no-color + 11 preset colors (incl. mono)
    fireEvent.click(swatches[1]!); // red
    await flushWrites();
    expect(client.getNode(classId)?.color).toBe("red");
  });

  it("select schemas with options render the options control writing option ids", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "status",
      type: "select",
      options: [
        { id: "opt-1", label: "Backlog" },
        { id: "opt-2", label: "Doing" },
      ],
    });
    const classId = await client.createClass("Task");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Ship it" });
    await client.assignClass(pageId, classId);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    // Unvalued: the Empty cell opens the options picker.
    const row = screen.getByText("status").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    fireEvent.click(within(row).getByText("Empty"));
    // The picker rides in a body portal — query the screen.
    fireEvent.click(screen.getByText("Doing"));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: "opt-2", source: "authored" }),
    ]);

    // The pill renders with the option label; its remove affordance unsets.
    // (The row re-mounts when the value lands, so re-query the live row.)
    const rowAfter = screen.getByText("status").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    expect(within(rowAfter).getByText("Doing")).not.toBeNull();
    fireEvent.click(within(rowAfter).getByRole("button", { name: "Remove Doing" }));
    await flushWrites();
    // The value is gone; the bound-empty row persists (the class still
    // supplies the property — the virtual/realized ruling).
    expect(
      client.getEffectiveProperties(pageId).filter((r) => r.source === "authored"),
    ).toEqual([]);
  });

  it("multi_select schemas route to the selection control and write arrays", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "genres",
      type: "multi_select",
      options: [
        { id: "g1", label: "Fiction" },
        { id: "g2", label: "Mystery" },
      ],
    });
    const classId = await createTitledClass(client, "Shelf");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Novel" });
    await client.assignClass(pageId, classId);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    // Unvalued: the Empty cell opens the options picker; each pick appends
    // to the array value (the multi_select control, previously undispatched).
    const row = screen.getByText("genres").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    fireEvent.click(within(row).getByText("Empty"));
    fireEvent.click(screen.getByText("Fiction"));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: ["g1"], source: "authored" }),
    ]);

    // The multi picker stays open for consecutive picks; the pill shows the label.
    const rowAfter = screen.getByText("genres").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    expect(within(rowAfter).getByText("Fiction")).not.toBeNull();
    fireEvent.click(screen.getByText("Mystery"));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: ["g1", "g2"], source: "authored" }),
    ]);

    // Removing one option keeps the other (multi semantics).
    const rowFinal = screen.getByText("genres").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    fireEvent.click(within(rowFinal).getByRole("button", { name: "Remove Fiction" }));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: ["g2"], source: "authored" }),
    ]);
  });

  it("a valued single-select renders the dropdown cell — clicking the value re-opens the picker to change it", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "status",
      type: "select",
      options: [
        { id: "opt-1", label: "Backlog" },
        { id: "opt-2", label: "Doing" },
      ],
    });
    const pageId = await client.createObject({ isEmbedded: false, name: "Task" });
    await client.assignProperty(pageId, schemaId);
    await client.setProperty(pageId, schemaId, "opt-1", 0);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    const row = screen.getByText("status").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    // The value rides a full-width dropdown trigger (chevron + dialog popup) —
    // the change affordance the old chip-only row lacked: no remove-first
    // dance to switch the option.
    const trigger = within(row).getByRole("button", { name: "Choose status" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(within(row).getByText("Backlog")).not.toBeNull();

    // Clicking the VALUE opens the picker; picking another option replaces.
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: /Doing/ }));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: "opt-2", source: "authored" }),
    ]);
    const rowAfter = screen.getByText("status").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    expect(within(rowAfter).getByText("Doing")).not.toBeNull();
  });

  it("the multi-select picker lists every option behind a checkbox — clicking toggles membership and stays open", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "genres",
      type: "multi_select",
      options: [
        { id: "g1", label: "Fiction" },
        { id: "g2", label: "Mystery" },
      ],
    });
    const pageId = await client.createObject({ isEmbedded: false, name: "Novel" });
    await client.assignProperty(pageId, schemaId);
    await client.setProperty(pageId, schemaId, ["g1"], 0);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    const row = screen.getByText("genres").closest(".nt-props-sidebar__prop, .nt-property-select") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Choose genres" }));
    const listbox = screen.getByRole("listbox", { name: "Available options" });
    // The checkbox-selection list: BOTH options ride the list (the member
    // included), the member marked selected.
    expect(listbox.getAttribute("aria-multiselectable")).toBe("true");
    const fiction = within(listbox).getByRole("option", { name: /Fiction/ });
    const mystery = within(listbox).getByRole("option", { name: /Mystery/ });
    expect(fiction.getAttribute("aria-selected")).toBe("true");
    expect(mystery.getAttribute("aria-selected")).toBe("false");

    // Checking the unchecked option adds it; the picker stays open.
    fireEvent.click(mystery);
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: ["g1", "g2"], source: "authored" }),
    ]);
    expect(screen.getByRole("listbox", { name: "Available options" })).not.toBeNull();

    // Unchecking the checked option removes just it — still open (re-query
    // the rows: the write re-rendered the list).
    const listboxAfter = screen.getByRole("listbox", { name: "Available options" });
    expect(
      within(listboxAfter).getByRole("option", { name: /Fiction/ }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      within(listboxAfter).getByRole("option", { name: /Mystery/ }).getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.click(within(listboxAfter).getByRole("option", { name: /Fiction/ }));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: ["g2"], source: "authored" }),
    ]);
    expect(screen.getByRole("listbox", { name: "Available options" })).not.toBeNull();
  });

  it("creates an option from the value picker on an optionless select schema", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "priority", type: "select", options: [] });
    const pageId = await client.createObject({ isEmbedded: false, name: "Ticket" });
    await client.assignProperty(pageId, schemaId);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    fireEvent.click(screen.getByText("Empty"));
    const search = screen.getByRole("combobox", { name: "Search priority options" });
    fireEvent.change(search, { target: { value: "Urgent" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await flushWrites();
    await flushWrites();

    const schema = client.listPropertySchemas().find((entry) => entry.id === schemaId);
    expect(schema?.options).toHaveLength(1);
    expect(schema?.options?.[0]?.label).toBe("Urgent");
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ value: schema?.options?.[0]?.id, source: "authored" }),
    ]);
    expect(screen.getByText("Urgent")).not.toBeNull();
  });

  it("email scalars keep the text editor and gain the mailto affordance; a legacy bare-string text value renders inline linkified, with no click-to-open chip", async () => {
    const client = await seedClient();
    const textSchema = await client.createPropertySchema({ name: "homepage", type: "text" });
    const emailSchema = await client.createPropertySchema({ name: "contact", type: "email" });
    const pageId = await client.createObject({ isEmbedded: false, name: "Linked" });
    // The legacy url-type shape: a plain string on what is now a text schema.
    await client.setProperty(pageId, textSchema, "https://example.org", 0);
    await client.setProperty(pageId, emailSchema, "hi@example.org", 0);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();

    // Email: the mailto chip rides the scalar editor.
    const mail = screen.getByRole("link", { name: "Open contact" }) as HTMLAnchorElement;
    expect(mail.href).toBe("mailto:hi@example.org");
    // The retired-url value: no property link chip anywhere — the bare URL
    // linkifies through the markdownLinks grammar inside the inline text
    // (the only affordance).
    expect(screen.queryByRole("link", { name: "Open homepage" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit property homepage" }).textContent).toContain(
      "https://example.org",
    );
  });

  it("boolean schemas render the checkbox toggle writing true/false", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "archived", type: "boolean" });
    const classId = await client.createClass("Record");
    await client.setClassProperty(classId, schemaId, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "File" });
    await client.assignClass(pageId, classId);

    // Unvalued: the unchecked toggle writes true. (Each assertion renders
    // fresh — jsdom's synthetic checkbox click only registers the first
    // toggle on a mounted controlled input.)
    const first = render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const firstRow = screen.getByText("archived").closest(".nt-props-sidebar__prop, .nt-property-boolean") as HTMLElement;
    fireEvent.click(within(firstRow).getByLabelText("Property archived"));
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: true, source: "authored" }),
    ]);
    first.unmount();

    // Seeded true: the checked toggle writes false.
    await client.setProperty(pageId, schemaId, true, 0);
    render(<PageView client={client} pageId={pageId} />);
    expandProperties();
    const row = screen.getByText("archived").closest(".nt-props-sidebar__prop, .nt-property-boolean") as HTMLElement;
    const toggle = within(row).getByRole("checkbox", { name: "Property archived" });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    await flushWrites();
    expect(client.getEffectiveProperties(pageId)).toEqual([
      expect.objectContaining({ propertySchemaId: schemaId, value: false, source: "authored" }),
    ]);
  });

  it("the object picker offers a create row; the created page carries the target class", async () => {
    const client = await seedClient();
    const personClass = await client.createClass("person");
    const mentorSchema = await client.createPropertySchema({
      name: "mentor",
      type: "object",
      targetClassFilter: [personClass],
    });
    const teamClass = await client.createClass("Team");
    await client.setClassProperty(teamClass, mentorSchema, {});
    const teamId = await client.createObject({ isEmbedded: false, name: "Crew" });
    await client.assignClass(teamId, teamClass);
    render(<PageView client={client} pageId={teamId} />);
    expandProperties();

    // The single-value binding renders the "Select" placeholder trigger;
    // clicking it opens the picker (create row included).
    const row = screen.getByText("mentor").closest(".nt-props-sidebar__prop, .nt-property-object") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Set mentor" }));
    fireEvent.change(screen.getByLabelText("Search mentor"), { target: { value: "Ada" } });
    fireEvent.click(screen.getByText('Create "Ada"'));
    await flushWrites();

    // The created page is person-classed and linked at the property slot.
    const ada = client.listPages().find((n) => deriveDisplayName(n) === "Ada");
    expect(ada).not.toBeUndefined();
    expect(ada!.classIds).toContain(personClass);
    expect(client.getEffectiveProperties(teamId)).toEqual([
      expect.objectContaining({
        propertySchemaId: mentorSchema,
        value: { nodeId: ada!.id },
        source: "authored",
      }),
    ]);

    // The single-value cell renders the selection dropdown (like a select
    // option or a date value, never a pill chip): the selected node's name
    // rides the content area directly — never the node's subtree — and the
    // clear affordance unsets the slot.
    const rowAfter = screen.getByText("mentor").closest(".nt-props-sidebar__prop, .nt-property-object") as HTMLElement;
    const content = rowAfter.querySelector(".nt-property-select__content");
    expect(content).not.toBeNull();
    expect(content!.textContent).toContain("Ada");
    expect(rowAfter.querySelector(".nt-property-select .pill")).toBeNull();
    expect(rowAfter.querySelector(".nt-property-select .nt-refblock-tree")).toBeNull();
    expect(within(rowAfter).getByText("Ada")).not.toBeNull();
    fireEvent.click(within(rowAfter).getByRole("button", { name: "Clear mentor" }));
    await flushWrites();
    expect(
      client.getEffectiveProperties(teamId).filter((r) => r.source === "authored"),
    ).toEqual([]);
  });

  it("multi-value node property pills ride the shared NodePill element, tinted with the linked node's effective color", async () => {
    const client = await seedClient();
    const personClass = await createTitledClass(client, "person");
    const castSchema = await client.createPropertySchema({
      name: "cast",
      type: "object",
      multi: true,
      targetClassFilter: [personClass],
    });
    const filmClass = await client.createClass("Film");
    await client.setClassProperty(filmClass, castSchema, {});
    const filmId = await client.createObject({ isEmbedded: false, name: "Arrival" });
    await client.assignClass(filmId, filmClass);
    // Amy carries her OWN color; Bob is person-classed (the write-time filter)
    // but uncolored — the neutral pill.
    const amyId = await client.createObject({ isEmbedded: false, name: "Amy", classIds: [personClass] });
    await client.updateObject(amyId, { color: "red" });
    const bobId = await client.createObject({ isEmbedded: false, name: "Bob", classIds: [personClass] });
    await client.setProperty(filmId, castSchema, { nodeId: amyId }, 0);
    await client.setProperty(filmId, castSchema, { nodeId: bobId }, 1);

    const { container } = render(<PageView client={client} pageId={filmId} />);
    expandProperties();
    const pills = container.querySelectorAll<HTMLElement>(".nt-property-object .pill:not(.pill--add)");
    expect(pills.length).toBe(2);
    const amyPill = [...pills].find((pill) => pill.textContent?.includes("Amy"))!;
    const bobPill = [...pills].find((pill) => pill.textContent?.includes("Bob"))!;
    // The linked node's effective color tints the pill surface (the same
    // NodePill element the classes list renders); the uncolored node keeps
    // the neutral pill.
    expect(amyPill.style.background).not.toBe("");
    expect(bobPill.style.background).toBe("");
  });
});

describe("icon picker color section", () => {
  it("the section stays hidden when no onColorChange is provided", async () => {
    const client = await seedClient();
    render(
      <IconPickerPopup value="" onSelect={() => {}} onClose={() => {}} anchorEl={null} />,
    );
    expect(screen.getByRole("dialog", { name: "Icon picker" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Icon color" })).toBeNull();
  });

  it("with onColorChange the header swatch opens the palette; a swatch emits its token", async () => {
    const client = await seedClient();
    const colors: Array<string | null> = [];
    render(
      <IconPickerPopup
        value=""
        onSelect={() => {}}
        onClose={() => {}}
        anchorEl={null}
        color="red"
        onColorChange={(color) => colors.push(color)}
      />,
    );
    // The icon popup stays open (the picker's presses don't dismiss it)…
    fireEvent.click(screen.getByRole("button", { name: "Icon color" }));
    const picker = screen.getByRole("dialog", { name: "Color picker" });
    fireEvent.click(within(picker).getByRole("button", { name: "Blue" }));
    expect(colors).toEqual(["blue"]);
    expect(screen.getByRole("dialog", { name: "Icon picker" })).not.toBeNull();
  });

  it("the no-color entry emits null", async () => {
    const client = await seedClient();
    const colors: Array<string | null> = [];
    render(
      <IconPickerPopup
        value=""
        onSelect={() => {}}
        onClose={() => {}}
        anchorEl={null}
        color="sky"
        onColorChange={(color) => colors.push(color)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Icon color" }));
    const picker = screen.getByRole("dialog", { name: "Color picker" });
    fireEvent.click(within(picker).getByRole("button", { name: "No color" }));
    expect(colors).toEqual([null]);
  });

  it("an unset color renders the visible no-color placeholder (the button never disappears)", () => {
    render(
      <ColorButton color="" aria-label="Icon color" showPicker showNoneOption onColorChange={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "Icon color" }).className).toContain(
      "color-btn--empty",
    );
  });

  it("a set color renders the plain swatch, no placeholder", () => {
    render(<ColorButton color="red" aria-label="Icon color" />);
    expect(screen.getByRole("button", { name: "Icon color" }).className).not.toContain(
      "color-btn--empty",
    );
  });
});

describe("NodeSelector empty-query recents", () => {
  /** A mention of `target` from a fresh source page — a link into the edge index. */
  async function linkTo(client: WorkspaceClient, target: string): Promise<void> {
    const source = await client.createObject({ isEmbedded: false, name: "Source" });
    // Title-is-content: the mention rides AFTER the title text so the source
    // page keeps "Source" as its display name.
    await client.updateObject(source, {
      contentAst: [{ type: "text", text: "Source " }, { type: "mention", targetNodeId: target }],
    });
  }

  it("opens to the recency sections — created first (createdAt order), a claimed link target rides the created section once; typing replaces them with search hits", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    const beta = await client.createObject({ isEmbedded: false, name: "Beta" });
    // Alpha lands in the device recents (it was OPENED) but is never linked
    // or re-created — opening must not promote it in the picker.
    localStorage.setItem("notees.recents", JSON.stringify([alpha]));
    await linkTo(client, beta);
    await client.createObject({ isEmbedded: false, name: "Delta" });
    render(
      <NodeSelector client={client} trigger="inline" searchPlaceholder="Search pages" onAdd={() => {}} />,
    );

    // The created section: the chrome pool by createdAt, newest first. The
    // linked section is EMPTY here — Beta (the mention target) is claimed
    // by the created arm, so it appears exactly once, under "Recently
    // created", never under "Recently linked".
    expect(screen.getByText("Recently created")).not.toBeNull();
    expect(screen.queryByText("Recently linked")).toBeNull();
    const dialogRows = document.querySelector(".node-selector__options")!;
    const names = [...dialogRows.querySelectorAll(".node-result-item")].map((el) => el.textContent);
    expect(names[0]).toContain("Delta");
    expect(names[1]).toContain("Source");
    expect(names[2]).toContain("Beta");
    expect(names[3]).toContain("Alpha");
    // Beta appears exactly once as a ROW (Source's own row legitimately
    // mentions Beta in its flattened title — row text is not unique).
    expect(names.filter((n) => n?.trim() === "Beta").length).toBe(1);

    // The first keystroke replaces the recents with search hits.
    fireEvent.change(screen.getByLabelText("Search pages"), { target: { value: "alp" } });
    expect(screen.queryByText("Recently created")).toBeNull();
    expect(screen.getByText("Alpha")).not.toBeNull();
    expect(screen.queryByText("Delta")).toBeNull();
  });

  it("the linked section surfaces targets the created arm didn't claim — a linked inline block rides it (all + blocks modes)", async () => {
    const client = await seedClient();
    const host = await client.createObject({ isEmbedded: false, name: "Host page" });
    const block = await client.createObject({ isEmbedded: true, name: "Inline bit", parentId: host });
    await linkTo(client, block);
    render(
      <NodeSelector client={client} trigger="inline" searchMode="all" searchPlaceholder="Search all" onAdd={() => {}} />,
    );
    // Both sections: the source + host pages under "Recently created"
    // (newest first), the linked block under "Recently linked".
    expect(screen.getByText("Recently created")).not.toBeNull();
    expect(screen.getByText("Recently linked")).not.toBeNull();
    const dialogRows = document.querySelector(".node-selector__options")!;
    const names = [...dialogRows.querySelectorAll(".node-result-item")]
      .map((el) => el.textContent)
      // The seeded Inbox rides the recents in every test workspace.
      .filter((text) => !(text ?? "").includes("Inbox"));
    expect(names[0]).toContain("Source");
    expect(names[1]).toContain("Host page");
    expect(names[2]).toContain("Inline bit");

    // Blocks mode: the created section is empty there (created blocks are
    // not enumerable) — only the linked block remains, under its caption.
    render(
      <NodeSelector client={client} trigger="inline" searchMode="blocks" searchPlaceholder="Search blocks" onAdd={() => {}} />,
    );
    const allPickers = document.querySelectorAll(".node-selector--inline");
    const blocksPicker = allPickers[allPickers.length - 1] as HTMLElement;
    expect(within(blocksPicker).getByText("Recently linked")).not.toBeNull();
    expect(within(blocksPicker).queryByText("Recently created")).toBeNull();
    const blockRows = blocksPicker.querySelectorAll(".node-result-item");
    expect(blockRows.length).toBe(1);
    expect(within(blocksPicker).getByText("Inline bit")).not.toBeNull();
  });

  it("the unscoped picker lists the seeded Inbox under Recently created; class-scoped pickers keep their member listing", async () => {
    const client = await seedClient();
    render(
      <NodeSelector client={client} trigger="inline" searchPlaceholder="Search pages" onAdd={() => {}} />,
    );
    // The seeded world is never page-empty — the Inbox is permanent
    // scaffolding (the delete lock) — so the honest empty-query state lists
    // it under Recently created rather than the old "Start typing" void.
    const unscopedRoots = document.querySelectorAll(".node-selector--inline");
    const unscoped = unscopedRoots[unscopedRoots.length - 1] as HTMLElement;
    expect(within(unscoped).getByText("Recently created")).not.toBeNull();
    expect(within(unscoped).getByText("Inbox")).not.toBeNull();
    expect(within(unscoped).queryByText("Recently linked")).toBeNull();

    // A class-scoped picker lists members on the empty query (unchanged).
    const cls = await createTitledClass(client, "Fiction");
    const member = await client.createObject({ isEmbedded: false, name: "Novel" });
    await client.assignClass(member, cls);
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="pages"
        classFilters={[cls]}
        searchPlaceholder="Search members"
        onAdd={() => {}}
      />,
    );
    // The unscoped picker above also lists Novel in its recents (it
    // re-rendered on the create notify) — assert on the CLASS-SCOPED picker's
    // own root: the member listing, no recents caption.
    const scopedRoots = document.querySelectorAll(".node-selector--inline");
    const scoped = scopedRoots[scopedRoots.length - 1] as HTMLElement;
    expect(within(scoped).getByText("Novel")).not.toBeNull();
    expect(scoped.querySelector(".node-selector__recent-caption")).toBeNull();
  });

  it("opened-only blocks and pages stay out — blocks mode is honestly empty until a block is LINKED", async () => {
    const client = await seedClient();
    const page = await client.createObject({ isEmbedded: false, name: "Host page" });
    const block = await client.createObject({ isEmbedded: true, name: "Inline bit", parentId: page });
    // Opened-only recents (the device list) must not feed blocks mode.
    localStorage.setItem("notees.recents", JSON.stringify([block, page]));
    render(
      <NodeSelector client={client} trigger="inline" searchMode="blocks" searchPlaceholder="Search blocks" onAdd={() => {}} />,
    );
    expect(screen.queryByText("Recently created")).toBeNull();
    expect(screen.queryByText("Recently linked")).toBeNull();
    expect(screen.getByText("Start typing to search")).not.toBeNull();
  });

  it("the classes picker is unaffected (lists classes, no recents caption)", async () => {
    const client = await seedClient();
    await createTitledClass(client, "Palette Fiction Probe");
    await client.createObject({ isEmbedded: false, name: "Alpha" });
    render(
      <NodeSelector client={client} trigger="inline" searchMode="classes" searchPlaceholder="Search classes" onAdd={() => {}} />,
    );
    // The seeded classes list on the empty query (the empty state is a
    // pre-seed concept) — and the test's own class surfaces through the
    // filter (the seeded roster floods the browse).
    expect(
      (document.querySelector(".node-selector__options") as HTMLElement).textContent?.trim(),
    ).not.toBe("");
    expect(document.querySelector(".node-selector__recent-caption")).toBeNull();
    fireEvent.change(screen.getByLabelText("Search classes"), { target: { value: "palette fiction" } });
    expect(await screen.findByText("Palette Fiction Probe")).not.toBeNull();
  });
});

describe("New-node class picker — the multi-select variant", () => {
  it("an empty class list creates one standalone class-less page (the no-class create)", async () => {
    const client = await seedClient();
    const id = await createNodeWithClasses(client, []);
    const page = client.getNode(id);
    expect(page).not.toBeUndefined();
    expect(page!.isEmbedded).toBe(false);
    expect(page!.classIds).toEqual([]);
  });

  it("picks append to the selection and the picker stays open; the selection renders as pills above the results", async () => {
    const client = await seedClient();
    const fictionId = await createTitledClass(client, "Fiction");
    const poetryId = await createTitledClass(client, "Poetry");
    const selected: string[][] = [];
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="classes"
        searchPlaceholder="Search classes"
        multiSelect
        onChange={(next) => selected.push(Array.isArray(next) ? next : [])}
        onContinue={() => {}}
      />,
    );

    // Pick Fiction: the picker stays open, the pill section shows the pick.
    // (Browsing lists the seeded classes first — filter to the pick.)
    fireEvent.change(screen.getByLabelText("Search classes"), { target: { value: "fict" } });
    fireEvent.click(screen.getByText("Fiction"));
    expect(selected).toEqual([[fictionId]]);
    const sectionText = () =>
      document.querySelector(".node-selector__selection")?.textContent ?? "";
    expect(sectionText()).toContain("Fiction");

    // The query cleared: Poetry is listed again (filter anew — the seeded
    // classes flood the empty-query browse).
    fireEvent.change(screen.getByLabelText("Search classes"), { target: { value: "poet" } });
    fireEvent.click(screen.getByText("Poetry"));
    expect(selected[1]).toEqual([fictionId, poetryId]);
    expect(sectionText()).toContain("Poetry");
  });

  it("a checkmarked row pick toggles the entry off", async () => {
    const client = await seedClient();
    const fictionId = await createTitledClass(client, "Fiction");
    const selected: string[][] = [];
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="classes"
        searchPlaceholder="Search classes"
        multiSelect
        value={[fictionId]}
        onChange={(next) => selected.push(Array.isArray(next) ? next : [])}
        onContinue={() => {}}
      />,
    );
    // The assigned class renders as the section pill…
    expect(
      within(document.querySelector(".node-selector__selection") as HTMLElement).getByText("Fiction"),
    ).not.toBeNull();
    // …and as a checkmarked row; clicking the row removes it (the toggle).
    fireEvent.change(screen.getByLabelText("Search classes"), { target: { value: "Fic" } });
    const options = document.querySelector(".node-selector__options") as HTMLElement;
    fireEvent.click(within(options).getByText("Fiction"));
    expect(selected).toEqual([[]]);
  });

  it("the pill's × removes the entry from the selection", async () => {
    const client = await seedClient();
    const fictionId = await createTitledClass(client, "Fiction");
    const selected: string[][] = [];
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="classes"
        searchPlaceholder="Search classes"
        multiSelect
        value={[fictionId]}
        onChange={(next) => selected.push(Array.isArray(next) ? next : [])}
        onContinue={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove Fiction" }));
    expect(selected).toEqual([[]]);
  });

  it("the continue arrow reports the selection ids; an empty selection reads No class", async () => {
    const client = await seedClient();
    const fictionId = await createTitledClass(client, "Fiction");
    const continued: string[][] = [];
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="classes"
        searchPlaceholder="Search classes"
        multiSelect
        value={[fictionId]}
        onContinue={(ids) => continued.push(ids)}
      />,
    );
    expect(screen.getByText("1 selected")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(continued).toEqual([[fictionId]]);
  });

  it("an empty selection's continue reads No class", async () => {
    const client = await seedClient();
    await createTitledClass(client, "Fiction");
    const continued: string[][] = [];
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="classes"
        searchPlaceholder="Search classes"
        multiSelect
        value={[]}
        onContinue={(ids) => continued.push(ids)}
      />,
    );
    expect(screen.getByText("No class")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(continued).toEqual([[]]);
  });

  it("a drag reorder in the selection section commits the reordered ids", async () => {
    const client = await seedClient();
    const fictionId = await createTitledClass(client, "Fiction");
    const poetryId = await createTitledClass(client, "Poetry");
    const reorders: string[][] = [];
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchMode="classes"
        searchPlaceholder="Search classes"
        multiSelect
        value={[fictionId, poetryId]}
        onChange={() => {}}
        onReorder={(ids) => reorders.push(ids)}
        onContinue={() => {}}
      />,
    );
    const pillOf = (label: string): HTMLElement => {
      const pill = Array.from(
        document.querySelectorAll<HTMLElement>(".node-selector__selection-pill"),
      ).find((el) => el.textContent?.includes(label));
      if (pill === undefined) throw new Error(`no selection pill for ${label}`);
      return pill;
    };
    // A pointer drag of the Fiction pill onto Poetry's slot (the rects ride
    // the getBoundingClientRect mock: 32px apart, Poetry's center at y=44).
    fireEvent.pointerDown(pillOf("Fiction"), {
      clientX: 40,
      clientY: 12,
      button: 0,
      pointerId: 1,
    });
    // First move beyond the 4px activation distance so the drag starts…
    fireEvent.pointerMove(document, { clientX: 42, clientY: 16, buttons: 1, pointerId: 1 });
    // …then stream over Poetry's center (dnd-kit's over state trails the
    // collision by one event, so each position is sent repeatedly).
    for (let i = 0; i < 3; i += 1) {
      fireEvent.pointerMove(document, { clientX: 40, clientY: 44 + i, buttons: 1, pointerId: 1 });
    }
    fireEvent.pointerUp(document, { clientX: 40, clientY: 46, button: 0, pointerId: 1 });
    await waitFor(() => expect(reorders.length).toBeGreaterThan(0));
    expect(reorders[0]).toEqual([poetryId, fictionId]);
  });
});

describe("NodeSelector noCreate", () => {
  it("search-without-match shows the honest empty state instead of a create row", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "Existing" });
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        noCreate
        searchPlaceholder="Search pages"
        onAdd={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText("Search pages"), { target: { value: "zz" } });
    expect(screen.getByText("No matches found")).not.toBeNull();
    expect(screen.queryByText('Create "zz"')).toBeNull();
  });

  it("the default keeps the create-from-query affordance", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "Existing" });
    render(
      <NodeSelector
        client={client}
        trigger="inline"
        searchPlaceholder="Search pages"
        onAdd={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText("Search pages"), { target: { value: "zz" } });
    expect(screen.getByText('Create "zz"')).not.toBeNull();
  });
});

describe("NodeSelector create-row ordering (partial-exact anchor)", () => {
  it("no prefix/boundary match: the create row rides ABOVE the approximate hits (no scrolling to create)", async () => {
    const client = await seedClient();
    // "gmi" hits the title only mid-word (a literal, approximate match) —
    // nothing IS titled exactly the query.
    await client.createObject({ isEmbedded: false, name: "Bogmire agenda" });
    render(
      <NodeSelector client={client} trigger="inline" searchPlaceholder="Search pages" onAdd={() => {}} />,
    );
    fireEvent.change(screen.getByLabelText("Search pages"), { target: { value: "gmi" } });
    const rows = [...document.querySelectorAll(".node-selector__options .node-result-item")];
    expect(rows[0]?.textContent).toContain('Create "gmi"');
    expect(rows[1]?.textContent).toContain("Bogmire agenda");
  });

  it("prefix matches anchor the create row BELOW them (\"gmi\" → \"GMI Dental\")", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "GMI Dental" });
    await client.createObject({ isEmbedded: false, name: "GMI Chile" });
    render(
      <NodeSelector client={client} trigger="inline" searchPlaceholder="Search pages" onAdd={() => {}} />,
    );
    fireEvent.change(screen.getByLabelText("Search pages"), { target: { value: "gmi" } });
    const rows = [...document.querySelectorAll(".node-selector__options .node-result-item")];
    // Both pages START with the query (the ranked tier may order them
    // either way); the create row rides right after them.
    const firstTwo = [rows[0]?.textContent ?? "", rows[1]?.textContent ?? ""].join(" ");
    expect(firstTwo).toContain("GMI Dental");
    expect(firstTwo).toContain("GMI Chile");
    expect(rows[2]?.textContent).toContain('Create "gmi"');
  });

  it("the exact/prefix matches anchor the create row below them, ABOVE the approximate hits", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "gmi" });
    await client.createObject({ isEmbedded: false, name: "GMI Dental" });
    // An approximate hit: the query appears only in a child block's text.
    const sync = await client.createObject({ isEmbedded: false, name: "Weekly Sync" });
    await client.createObject({
      isEmbedded: true,
      parentId: sync,
      contentAst: [{ type: "text", text: "minutes about the gmi rollout" }],
    });
    render(
      <NodeSelector client={client} trigger="inline" searchMode="all" searchPlaceholder="Search pages" onAdd={() => {}} />,
    );
    fireEvent.change(screen.getByLabelText("Search pages"), { target: { value: "gmi" } });
    const rows = [...document.querySelectorAll(".node-selector__options .node-result-item")];
    // Ranked order: the exact title hit and the prefix hit (the anchor
    // tier), the create row right after them, then the approximate hit.
    expect(rows[0]?.textContent).toContain("gmi");
    expect(rows[0]?.textContent).not.toContain("Create");
    expect(rows[1]?.textContent).toContain("GMI Dental");
    expect(rows[2]?.textContent).toContain('Create "gmi"');
    // The approximate hit is the content match, labeled by its block text.
    expect(rows[3]?.textContent).toContain("gmi rollout");
  });

  it("the hoisted create row owns index 0: Enter creates without arrowing down", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "Bogmire agenda" });
    const onAdd = vi.fn();
    render(
      <NodeSelector client={client} trigger="inline" searchPlaceholder="Search pages" onAdd={onAdd} />,
    );
    const search = screen.getByLabelText("Search pages");
    fireEvent.change(search, { target: { value: "gmi" } });
    fireEvent.keyDown(search, { key: "Enter" });
    // Enter picked the hoisted create row: the pick reports immediately
    // (the optimistic create), and the write lands a real "gmi" page
    // (title-is-content: the title reads back from the contentAst).
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    const picked = onAdd.mock.calls[0]![0] as { id: string; name: string };
    expect(picked.name).toBe("gmi");
    await waitFor(() => expect(client.getNode(picked.id)).not.toBeUndefined());
    expect(deriveDisplayName(client.getNode(picked.id)!)).toBe("gmi");
  });
});

describe("NodeSelector year create row", () => {
  it('a bare year outside the date window labels the create row \'Create year "…"\'; in-window years and non-years stay generic', async () => {
    const client = await seedClient();
    render(<NodeSelector client={client} trigger="inline" searchMode="all" onAdd={() => {}} />);
    const search = screen.getByLabelText("Search...");

    // 1711 is not a date-node year (the window is 1900..2200), but it is a
    // year: the create row reads as a year page, not a numbered page.
    fireEvent.change(search, { target: { value: "1711" } });
    expect(await screen.findByText('Create year "1711"')).not.toBeNull();

    // Inside the window the date suggestion row owns the year affordance —
    // the plain create row stays generic.
    fireEvent.change(search, { target: { value: "2026" } });
    expect(screen.queryByText('Create year "2026"')).toBeNull();
    expect(screen.getByText('Create "2026"')).not.toBeNull();

    // Not a bare year: the generic label.
    fireEvent.change(search, { target: { value: "17117" } });
    expect(screen.queryByText(/^Create year/)).toBeNull();
    expect(screen.getByText('Create "17117"')).not.toBeNull();
  });
});

describe("date-chain class lock (SCHEMA.md 'Datetime')", () => {
  it("a date page renders the Classes row read-only — no Add-class pill (the system-class pill is non-removable already)", async () => {
    const client = await seedClient();
    const chain = await client.ensureDateChain("2026-09-27");
    const { container, unmount } = render(<PageView client={client} pageId={chain.day} />);

    // The day class pill renders; the Add-class affordance does not.
    expect(container.querySelectorAll(".nt-classes-row .pill:not(.pill--add)").length).toBe(1);
    expect(screen.queryByRole("button", { name: "Add class" })).toBeNull();
    unmount();

    // An ordinary page still offers Add class (the lock keys on the date id).
    const pageId = await client.createObject({ isEmbedded: false, name: "Ordinary" });
    render(<PageView client={client} pageId={pageId} />);
    expect(screen.getByRole("button", { name: "Add class" })).not.toBeNull();
  });
});

describe("NodeResultItem fresh-title reads", () => {
  /** A pooled row as the structure-classed listings hand it over (only the
   *  fields the row render touches are populated). */
  function pooledNode(id: string, title: string): ClientNode {
    return {
      id,
      isClass: false,
      isEmbedded: false,
      parentId: null,
      classIds: [],
      tagIds: [],
      contentAst: [{ type: "text", text: title }],
      icon: null,
    } as unknown as ClientNode;
  }

  it("derives the row label and tooltip from the fresh per-node read, not the pooled row", () => {
    const pooled = pooledNode("node-1", "Stale title");
    const fresh = pooledNode("node-1", "Fresh title");
    render(<NodeResultItem node={pooled} client={{ getNode: () => fresh }} onClick={() => {}} />);

    expect(screen.getByText("Fresh title")).not.toBeNull();
    expect(screen.queryByText("Stale title")).toBeNull();
    // The hover tooltip rides the SAME fresh title.
    expect(screen.getByTitle("Fresh title")).not.toBeNull();
  });

  it("falls back to the pooled row when the fresh read misses (an archived node)", () => {
    const pooled = pooledNode("node-1", "Pooled title");
    render(
      <NodeResultItem node={pooled} client={{ getNode: () => undefined }} onClick={() => {}} />,
    );
    expect(screen.getByText("Pooled title")).not.toBeNull();
  });

  it("pseudo-rows ({ name }) render unchanged, no client read", () => {
    render(<NodeResultItem node={{ name: "Create row" }} onClick={() => {}} />);
    expect(screen.getByText("Create row")).not.toBeNull();
  });
});
