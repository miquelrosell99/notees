/**
 * batch — web level (jsdom over the in-process
 * WorkspaceClient):
 *
 *  - PB1 broken-target rendering: a node-typed value whose target was
 *    deleted keeps the value and renders the raw id honestly (the
 *    broken-mention policy) — dashed pill--broken chip on multi-value rows,
 *    the selection cell's broken state on single-value rows;
 *  - PG10 aliases: ensureAliasProperty authors the seeded schema
 *    idempotently, alias values resolve by name (resolveNodeByName), and
 *    unlinked references match alias text as name-equivalents;
 *  - PG16 option colors: a select option's color tints the pill in
 *    the selection control, and the settings modal carries a per-option
 *    ColorButton dot;
 *  - PG3 conversion: the settings modal's Convert… runs the blessed
 *    delete+recreate flow — a value-free schema converts (bindings
 *    re-point), and R6 blocks the modal with an
 *    explanation when any value exists (the plan/drop-confirm UI is
 *    unreachable);
 *  - PG13 history: the context-menu "Value history…" opens the modal,
 *    honestly degraded to the device-local note when the operations feed
 *    is unreachable (the jsdom client has no REST config).
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { aliasValuesOf, ensureAliasProperty } from "../src/features/metadata/aliasProperty.js";
import { convertValueForType } from "../src/features/metadata/PropertyConvertModal.js";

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
  const { act } = await import("@testing-library/react");
  await act(async () => {});
}

function expandProperties(): void {
  const header = screen.queryByRole("button", { name: /^Properties/ });
  if (header !== null && header.getAttribute("aria-expanded") === "false") {
    fireEvent.click(header);
  }
}

describe("PB1: broken-target rendering (keep-value + render-broken)", () => {
  it("a deleted target renders the raw id in a pill--broken chip; the value survives", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "ref", type: "object" });
    const owner = await client.createObject({ isEmbedded: false, name: "Owner" });
    const target = await client.createObject({ isEmbedded: false, name: "Doomed" });
    await client.setProperty(owner, schemaId, { nodeId: target }, 0);
    await client.deleteObject(target, { permanent: true });

    const { container } = render(<PageView client={client} pageId={owner} />);
    expandProperties();
    await flushWrites();
    // The value row survives… — the single-value selection cell renders the
    // broken state honestly (PB1: the raw id, never a silent void).
    const broken = container.querySelector(".nt-property-select__broken");
    expect(broken).not.toBeNull();
    // …and renders the raw id honestly (the broken-mention policy).
    expect(broken!.textContent).toContain(target);
    expect(broken!.getAttribute("title")).toContain("Broken reference");
  });
});

describe("PG10: aliases (seeded schema + name-equivalence)", () => {
  it("ensureAliasProperty converges the seeded schema idempotently at global scope", async () => {
    const client = await seedClient();
    // The client-seeded manifest already carries the alias schema — the
    // ensure converges on it, authoring nothing.
    expect(client.listPropertySchemas().some((s) => s.id === SYSTEM_PROPERTY_UUIDS.alias)).toBe(true);
    await ensureAliasProperty(client);
    const schema = client.listPropertySchemas().find((s) => s.id === SYSTEM_PROPERTY_UUIDS.alias);
    expect(schema).toMatchObject({ id: SYSTEM_PROPERTY_UUIDS.alias, name: "Aliases", type: "text", multi: true, scopeClassIds: null });
    await ensureAliasProperty(client);
    expect(client.listPropertySchemas().filter((s) => s.id === SYSTEM_PROPERTY_UUIDS.alias)).toHaveLength(1);
  });

  it("alias values are name-equivalents in resolve and unlinked references", async () => {
    const client = await seedClient();
    await ensureAliasProperty(client);
    const page = await client.createObject({ isEmbedded: false, name: "The Republic" });
    await client.setProperty(page, SYSTEM_PROPERTY_UUIDS.alias, "Politeia", 0);
    // Name resolution: exact case-insensitive alias hit.
    expect(client.resolveNodeByName("politeia")).toBe(page);
    expect(client.resolveNodeByName("the republic")).toBe(page);
    // Unlinked references: literal alias text in another page surfaces the
    // mention candidate (minus the page itself).
    const mentioner = await client.createObject({ isEmbedded: false, name: "Mentioner" });
    const block = await client.createObject({
      parentId: mentioner,
      contentAst: [{ type: "text", text: "I read Politeia yesterday" }],
    });
    const unlinked = client.getUnlinkedReferences(page).map((entry) => entry.source.id);
    expect(unlinked).toContain(block);
    expect(aliasValuesOf(client, page)).toEqual(["Politeia"]);
  });
});

describe("PG16: select option colors", () => {
  it("an option's color tints the selection pill and shows a dot in the picker", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "State",
      type: "select",
      options: [
        { id: "opt-1", label: "Open", color: "sky" },
        { id: "opt-2", label: "Shut" },
      ],
    });
    const page = await client.createObject({ isEmbedded: false, name: "Ticket" });
    await client.setProperty(page, schemaId, "opt-1", 0);

    const { container } = render(<PageView client={client} pageId={page} />);
    expandProperties();
    await flushWrites();
    const pill = container.querySelector(".nt-property-select .pill") as HTMLElement;
    expect(pill).not.toBeNull();
    expect(pill.style.backgroundColor).toContain("--md-sys-color-preset-sky");
    expect(pill.style.backgroundColor).toContain("color-mix(");
    expect(pill.style.color).toContain("--md-sys-color-on-surface");
    // The uncolored option renders no tint.
    await client.setProperty(page, schemaId, "opt-2", 0);
    await flushWrites();
    const plain = container.querySelector(".nt-property-select .pill") as HTMLElement;
    expect(plain.style.backgroundColor).toBe("");
  });

  it("the settings modal carries a per-option ColorButton dot", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({
      name: "State",
      type: "select",
      options: [{ id: "opt-1", label: "Open" }],
    });
    const page = await client.createObject({ isEmbedded: false, name: "Ticket" });
    await client.setProperty(page, schemaId, "opt-1", 0);

    render(<PageView client={client} pageId={page} />);
    expandProperties();
    await flushWrites();
    // Click the property label → settings modal (the sibling modals hand-roll
    // their headers, so the dialog carries no accessible name — query the
    // heading text).
    fireEvent.click(screen.getByText("State"));
    await flushWrites();
    await screen.findByText("Property settings");
    const dialog = document.querySelector(".nt-property-settings") as HTMLElement;
    expect(within(dialog).getByRole("button", { name: "Color for Open" })).not.toBeNull();
  });
});

describe("PG3: conversion via blessed delete+recreate", () => {
  it("convertValueForType maps same shapes and lists the rest", () => {
    expect(convertValueForType("abc", "text", "email", null)).toEqual({ ok: true, value: "abc" });
    expect(convertValueForType(42, "number", "text", null)).toEqual({ ok: true, value: "42" });
    expect(convertValueForType("1757427533728", "text", "number", null)).toEqual({ ok: true, value: 1757427533728 });
    expect(convertValueForType({ nodeId: "n1" }, "object", "datetime", null)).toEqual({ ok: true, value: { nodeId: "n1" } });
    expect(convertValueForType({ nodeId: "n1" }, "object", "text", null).ok).toBe(false);
    expect(convertValueForType(true, "boolean", "email", null).ok).toBe(false);
    expect(convertValueForType("opt-1", "select", "select", [{ id: "opt-1", label: "One" }])).toEqual({ ok: true, value: "opt-1" });
    expect(convertValueForType("opt-9", "select", "select", [{ id: "opt-1", label: "One" }]).ok).toBe(false);
  });

  it("a value-free schema converts freely: bindings re-point, the old schema deletes", async () => {
    const client = await seedClient();
    // A boolean (a grouped type) so the bound-but-empty row renders and its
    // label opens the settings modal — the schema stays value-free.
    const schemaId = await client.createPropertySchema({ name: "Flag", type: "boolean" });
    const classId = await client.createClass("Graded");
    await client.updateObject(classId, { contentAst: [{ type: "text", text: "Graded" }] });
    await client.setClassProperty(classId, schemaId, {});
    const page = await client.createObject({ isEmbedded: false, name: "Exam", classIds: [classId] });

    render(<PageView client={client} pageId={page} />);
    expandProperties();
    await flushWrites();
    fireEvent.click(screen.getByText("Flag"));
    await screen.findByText("Property settings");
    const dialog = document.querySelector(".nt-property-settings") as HTMLElement;
    fireEvent.click(within(dialog).getByRole("button", { name: "Convert…" }));
    await screen.findByText('Convert “Flag”');
    const convert = document.querySelector(".nt-property-convert") as HTMLElement;
    // Choose text: nothing to copy (R6 gate passed — the schema is value-free).
    fireEvent.change(within(convert).getByRole("combobox", { name: "New property type" }), {
      target: { value: "text" },
    });
    await flushWrites();
    expect(within(convert).getByText(/will copy to the new schema/)).not.toBeNull();
    fireEvent.click(within(convert).getByRole("button", { name: "Convert" }));
    await flushWrites();

    // The old schema soft-deleted; a new text schema carries the binding.
    const schemas = client.listPropertySchemas();
    expect(schemas.find((s) => s.id === schemaId)).toBeUndefined();
    const created = schemas.find((s) => s.name === "Flag" && s.type === "text");
    expect(created).toBeDefined();
    // The class binding re-pointed at the new schema.
    expect(
      client.getClassBindings(classId).some((b) => b.propertySchemaId === created!.id),
    ).toBe(true);
    expect(client.getClassBindings(classId).some((b) => b.propertySchemaId === schemaId)).toBe(false);
  });

  it("R6: a value anywhere blocks the conversion — the plan/convert UI is unreachable", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Link", type: "object" });
    const page = await client.createObject({ isEmbedded: false, name: "Holder" });
    const target = await client.createObject({ isEmbedded: false, name: "Target" });
    await client.setProperty(page, schemaId, { nodeId: target }, 0);

    render(<PageView client={client} pageId={page} />);
    expandProperties();
    await flushWrites();
    fireEvent.click(screen.getByText("Link"));
    await screen.findByText("Property settings");
    const dialog = document.querySelector(".nt-property-settings") as HTMLElement;
    fireEvent.click(within(dialog).getByRole("button", { name: "Convert…" }));
    await screen.findByText('Convert “Link”');
    const convert = document.querySelector(".nt-property-convert") as HTMLElement;
    // The blocked state: the explanation names the node count; the type
    // picker, the plan, the Convert button, and the drop-confirm checkbox
    // are gone.
    expect(within(convert).getByText(/has values on 1 node, so its type can’t change/)).not.toBeNull();
    expect(within(convert).queryByRole("combobox", { name: "New property type" })).toBeNull();
    expect(within(convert).queryByRole("button", { name: "Convert" })).toBeNull();
    expect(within(convert).queryByRole("checkbox", { name: "Confirm dropping unmappable values" })).toBeNull();
    // The schema is untouched.
    expect(client.listPropertySchemas().some((s) => s.id === schemaId)).toBe(true);
  });
});

describe("PG13: value-history modal", () => {
  it("opens from the property context menu and degrades honestly without the feed", async () => {
    const client = await seedClient();
    const schemaId = await client.createPropertySchema({ name: "Note", type: "text" });
    const page = await client.createObject({ isEmbedded: false, name: "Journal" });
    await client.setProperty(page, schemaId, "first", 0);

    const { container } = render(<PageView client={client} pageId={page} />);
    expandProperties();
    await flushWrites();
    // Right-click the property label → context menu → Value history….
    const label = container.querySelector(".nt-property-name") as HTMLElement;
    fireEvent.contextMenu(label);
    await flushWrites();
    fireEvent.click(await screen.findByText("Value history…"));
    const history = await screen.findByText("Value history — Note");
    expect(history).not.toBeNull();
    const historyDialog = document.querySelector(".nt-property-history") as HTMLElement;
    // The jsdom client has no REST config → the feed is unreachable → the
    // honest device-local note, never a silent empty state.
    expect(within(historyDialog).getByRole("alert").textContent).toContain("History is unavailable");
  });
});
