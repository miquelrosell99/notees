/**
 * ContactsHub tests (contacts-management slice 2) — the /contacts surface:
 * the agent family listed with email/phone previews + qualifiers, the
 * quick-add bar creating a person from a bare title (the kind toggle
 * retired — organizations arrive through import/worksAt/the class picker),
 * the shared NodeCollectionToolbar in the top bar (quick text over title +
 * channel, the structured query-builder draft through the run seam), the
 * inline channel editor (add / edit / qualify / remove), and the empty /
 * no-match / read-only / failed-write / long-name states. Routing:
 * /contacts owns its URL and its tab title (law 9 — the tab-title pin lives
 * in tab-title.test.ts).
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { ContactsHub } from "../src/features/contacts/ContactsHub.js";
import { ensureContactFamily } from "../src/features/contacts/contactFamily.js";
import {
  channelKindOf,
  contactKindOf,
  filterContactRows,
  listContactRows,
} from "../src/features/contacts/contactsModel.js";
import { notificationStore } from "../src/components/ui/kit/notificationStore.js";
import { navFromPath, pathForNav } from "../src/ui/app/routing.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  notificationStore.clearAll();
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

/** Flush the microtasks an async client write runs on. */
async function flushWrites(): Promise<void> {
  await act(async () => {});
}

/** The hub's SurfaceTopBar. */
function hubBar(): HTMLElement {
  const bar = document.querySelector(".nt-contacts-hub .surface-topbar");
  if (bar === null) throw new Error("no hub bar");
  return bar as HTMLElement;
}

/** The rendered contact row titles, in order. */
function rowTitles(): string[] {
  return [...document.querySelectorAll(".nt-contact-row__title")].map(
    (el) => el.textContent ?? "",
  );
}

/**
 * The quick search COLLAPSES by default (the magnifier toggle) — expand it
 * before typing into it, and hand back the field.
 */
function openQuickSearch(scope: HTMLElement): HTMLElement {
  if (within(scope).queryByLabelText("Filter by text") === null) {
    fireEvent.click(within(scope).getByRole("button", { name: "Search rows" }));
  }
  return within(scope).getByLabelText("Filter by text") as HTMLElement;
}

/** WORKAROUND(store applier): class.create's contentAst never lands — seed
 * the title through object.update instead. */
async function seedClass(client: WorkspaceClient, title: string): Promise<string> {
  const classId = await client.createClass(title);
  await client.updateObject(classId, { contentAst: [{ type: "text", text: title }] });
  return classId;
}

describe("the contacts route (law 9)", () => {
  it("/contacts owns its URL", () => {
    expect(pathForNav("contacts")).toBe("/contacts");
    expect(navFromPath("/contacts")).toBe("contacts");
  });
});

describe("contactsModel", () => {
  it("lists the agent family (persons + organizations) with channel previews and qualifiers", async () => {
    const client = await seedClient();
    await ensureContactFamily(client);
    const personId = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    const orgId = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.organization],
      name: "Analytical Engines Ltd",
    });
    await client.setProperty(personId, SYSTEM_PROPERTY_UUIDS.email, "ada@example.com", 0, {
      kind: "work",
    });
    await client.setProperty(personId, SYSTEM_PROPERTY_UUIDS.phone, "+44 20 7946 0000", 0);
    await client.setProperty(orgId, SYSTEM_PROPERTY_UUIDS.email, "hello@engines.example", 0);
    await flushWrites();

    const rows = listContactRows(client);
    expect(rows.map((row) => row.title)).toEqual(["Ada Lovelace", "Analytical Engines Ltd"]);
    const ada = rows[0]!;
    expect(ada.kind).toBe("person");
    expect(ada.emails).toHaveLength(1);
    expect(ada.emails[0]).toMatchObject({ text: "ada@example.com", kind: "work" });
    expect(ada.phones[0]).toMatchObject({ text: "+44 20 7946 0000", kind: null });
    const org = rows[1]!;
    expect(org.kind).toBe("organization");
    expect(org.emails[0]).toMatchObject({ text: "hello@engines.example", kind: null });
  });

  it("filters by title and by channel text, case-insensitively", async () => {
    const client = await seedClient();
    await ensureContactFamily(client);
    const a = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Grace Hopper",
    });
    await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Alan Turing",
    });
    await client.setProperty(a, SYSTEM_PROPERTY_UUIDS.email, "grace@navy.example", 0);
    await flushWrites();

    const rows = listContactRows(client);
    expect(filterContactRows(rows, "grace").map((row) => row.title)).toEqual(["Grace Hopper"]);
    expect(filterContactRows(rows, "NAVY.example").map((row) => row.title)).toEqual(["Grace Hopper"]);
    expect(filterContactRows(rows, "")).toHaveLength(2);
    expect(filterContactRows(rows, "zzz")).toHaveLength(0);
  });

  it("reads the qualifier off value metadata (blank/absent = unqualified)", () => {
    expect(channelKindOf(null)).toBeNull();
    expect(channelKindOf({})).toBeNull();
    expect(channelKindOf({ kind: "  " })).toBeNull();
    expect(channelKindOf({ kind: "work" })).toBe("work");
    expect(channelKindOf({ kind: "x-custom" })).toBe("x-custom");
  });

  it("classifies rows person / organization / bare agent", () => {
    expect(contactKindOf([SYSTEM_CLASS_UUIDS.person])).toBe("person");
    expect(contactKindOf([SYSTEM_CLASS_UUIDS.organization])).toBe("organization");
    expect(contactKindOf([SYSTEM_CLASS_UUIDS.agent])).toBe("agent");
  });
});

describe("ContactsHub", () => {
  it("the empty workspace shows the empty state + the quick-add bar", async () => {
    const client = await seedClient();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();
    expect(screen.getByText("No contacts yet.")).not.toBeNull();
    expect(screen.getByLabelText("Contact name")).not.toBeNull();
    const bar = hubBar();
    expect(within(bar).getByRole("button", { name: "Structured filters" })).not.toBeNull();
    expect(within(bar).getByRole("button", { name: "Search rows" })).not.toBeNull();
  });

  it("quick-add creates a person from a bare title — no name split required", async () => {
    const client = await seedClient();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();

    fireEvent.change(screen.getByLabelText("Contact name"), {
      target: { value: "Marie Curie" },
    });
    fireEvent.click(screen.getByLabelText("Add contact"));
    await flushWrites();

    const rows = listContactRows(client);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Marie Curie", kind: "person" });
    // The field clears for rapid entry; the row renders in the list.
    expect((screen.getByLabelText("Contact name") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Marie Curie")).not.toBeNull();
  });

  it("quick-add always creates a person — the kind toggle retired", async () => {
    const client = await seedClient();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();

    // No Person/Organization picker rides the quick-add bar.
    expect(screen.queryByLabelText("Contact kind")).toBeNull();

    fireEvent.change(screen.getByLabelText("Contact name"), {
      target: { value: "Warsaw Academy of Sciences" },
    });
    fireEvent.click(screen.getByLabelText("Add contact"));
    await flushWrites();

    const rows = listContactRows(client);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Warsaw Academy of Sciences", kind: "person" });
  });

  it("quick search narrows the list; a no-match search says so", async () => {
    const client = await seedClient();
    await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Alan Turing",
    });
    await flushWrites();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();
    const bar = hubBar();

    fireEvent.change(openQuickSearch(bar), { target: { value: "ada" } });
    expect(rowTitles()).toEqual(["Ada Lovelace"]);
    expect(within(bar).getByText("1 of 2")).not.toBeNull();

    fireEvent.change(openQuickSearch(bar), { target: { value: "zzz" } });
    expect(screen.getByText("No matching contacts.")).not.toBeNull();
    expect(within(bar).getByText("0 of 2")).not.toBeNull();
  });

  it("the structured query-builder draft narrows the rows through the run seam", async () => {
    const client = await seedClient();
    await ensureContactFamily(client);
    const vipId = await seedClass(client, "VIP");
    await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person, vipId],
      name: "Ada Lovelace",
    });
    await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Alan Turing",
    });
    await flushWrites();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();
    const bar = hubBar();
    expect(rowTitles()).toHaveLength(2);

    fireEvent.click(within(bar).getByRole("button", { name: "Structured filters" }));
    // The panel portals into the full-width seat beneath the bar.
    const panel = document.querySelector(".nt-node-collection-toolbar__panel") as HTMLElement;
    expect(panel).not.toBeNull();
    const host = document.querySelector(".nt-contacts-hub__bar-panel-host");
    expect(host).not.toBeNull();
    expect(host!.contains(panel)).toBe(true);

    fireEvent.click(within(panel).getByRole("button", { name: "Add condition" }));
    fireEvent.click(
      within(document.querySelector(".btn-panel") as HTMLElement).getByRole("menuitem", {
        name: /^Class/,
      }),
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Add class" }));
    fireEvent.change(screen.getByLabelText("Search..."), { target: { value: "VIP" } });
    fireEvent.click(
      document.querySelector(
        ".node-result-item:not(.node-result-item--create):not(.node-result-item--date)",
      )!,
    );
    // The run executes through the query-run seam — flush it.
    await flushWrites();

    expect(rowTitles()).toEqual(["Ada Lovelace"]);
    expect(within(bar).getByText("1 of 2")).not.toBeNull();
  });

  it("the row previews channels with qualifier chips and opens the node from the title", async () => {
    const client = await seedClient();
    const id = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    await client.setProperty(id, SYSTEM_PROPERTY_UUIDS.email, "ada@example.com", 0, {
      kind: "work",
    });
    await flushWrites();
    const opened: string[] = [];
    render(<ContactsHub client={client} title="Contacts" onOpenNode={(nodeId) => opened.push(nodeId)} />);
    await flushWrites();

    expect(screen.getByText("ada@example.com")).not.toBeNull();
    expect(screen.getByText("Work")).not.toBeNull();
    fireEvent.click(screen.getByText("Ada Lovelace"));
    expect(opened).toEqual([id]);
  });

  it("the editor adds a channel with a qualifier, edits it, and removes it", async () => {
    const client = await seedClient();
    const id = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    await flushWrites();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();

    // Expand the row's editor.
    fireEvent.click(screen.getByLabelText("Edit channels for Ada Lovelace"));
    expect(screen.getByText("No email addresses yet.")).not.toBeNull();

    // Add an email: the draft commits on Enter.
    fireEvent.click(screen.getByLabelText("Add email for Ada Lovelace"));
    const draft = screen.getByLabelText("email address");
    fireEvent.change(draft, { target: { value: "ada@example.com" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    await flushWrites();
    let emails = listContactRows(client)[0]!.emails;
    expect(emails.map((email) => email.text)).toEqual(["ada@example.com"]);
    expect(emails[0]!.kind).toBeNull();

    // Qualify it (work) through the dropdown — commits immediately.
    fireEvent.click(screen.getByLabelText("email label"));
    fireEvent.click(await screen.findByText("Work"));
    await flushWrites();
    emails = listContactRows(client)[0]!.emails;
    expect(emails[0]!.kind).toBe("work");

    // Edit the address in place (commits on blur).
    const valueInput = screen.getByLabelText("email address");
    fireEvent.change(valueInput, { target: { value: "ada@lovelace.example" } });
    fireEvent.blur(valueInput);
    await flushWrites();
    emails = listContactRows(client)[0]!.emails;
    expect(emails.map((email) => email.text)).toEqual(["ada@lovelace.example"]);
    expect(emails[0]!.kind).toBe("work");

    // Remove it.
    fireEvent.click(screen.getByLabelText("Remove email ada@lovelace.example"));
    await flushWrites();
    expect(listContactRows(client)[0]!.emails).toHaveLength(0);
    expect(id).toBe(listContactRows(client)[0]!.id);
  });

  it("a failed write toasts and keeps the stored value", async () => {
    const client = await seedClient();
    const id = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    await client.setProperty(id, SYSTEM_PROPERTY_UUIDS.email, "ada@example.com", 0);
    await flushWrites();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();

    vi.spyOn(client, "setProperty").mockRejectedValue(new Error("disk full"));
    fireEvent.click(screen.getByLabelText("Edit channels for Ada Lovelace"));
    const valueInput = screen.getByLabelText("email address");
    fireEvent.change(valueInput, { target: { value: "ada@lovelace.example" } });
    fireEvent.blur(valueInput);
    await flushWrites();

    await vi.waitFor(() => {
      expect(
        notificationStore.notifications.some((n) => n.title === "Couldn't save the email"),
      ).toBe(true);
    });
    expect(listContactRows(client)[0]!.emails[0]!.text).toBe("ada@example.com");
  });

  it("the read-only state disables every editor with a notice", async () => {
    const client = await seedClient();
    await ensureContactFamily(client);
    const id = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    await client.setProperty(id, SYSTEM_PROPERTY_UUIDS.email, "ada@example.com", 0);
    await flushWrites();
    // The family ensure rejects on hub entry (a read-only projection) — the
    // hub flips to its read-only state instead of failing per keystroke.
    vi.spyOn(
      await import("../src/features/contacts/contactFamily.js"),
      "ensureContactFamily",
    ).mockRejectedValue(new Error("read-only projection"));
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();

    expect(await screen.findByText(/channels are\s+read-only/)).not.toBeNull();
    expect((screen.getByLabelText("Contact name") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText("ada@example.com")).not.toBeNull();
  });

  it("a long name truncates with the full title on the title attribute", async () => {
    const client = await seedClient();
    await ensureContactFamily(client);
    // Long but under the 80-char display-name cap — the CSS ellipsis owns
    // the truncation and the full title rides the title attribute.
    const longName = "Aurelia Konstantinopoulou-Maximilianus, Exceptionally Long-Named";
    await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: longName,
    });
    await flushWrites();
    render(<ContactsHub client={client} title="Contacts" onOpenNode={() => {}} />);
    await flushWrites();

    const titleButton = screen.getByText(longName);
    expect(titleButton.getAttribute("title")).toBe(longName);
    expect(titleButton.className).toContain("nt-contact-row__title");
  });
});
