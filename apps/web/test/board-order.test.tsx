/**
 * Board-order suites — the kanban/card-columns register.
 *
 * Slice 0 (characterization): pins the cards board's CURRENT drop and
 * ordering behavior before the persisted-rank slices land — option order,
 * the None column, multi-select membership, the missing-schema empty state,
 * the drop's undo shape, empty columns, and the session-only within-column
 * order. Later slices extend this file with the persisted-rank contract.
 *
 * jsdom over the in-process WorkspaceClient + MemoryRelay (the view-modes
 * suite's harness); localStorage clears per test.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, render, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { CollectionHub } from "../src/features/collection/CollectionHub.js";
import { applyCardGroupDrop } from "../src/features/collection/CardsBoard.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  localStorage.clear();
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

/** Flush the microtasks a gesture-triggered async write runs on. */
async function flushWrites(): Promise<void> {
  await act(async () => {});
}

const OPTION_A = "00000000-0000-0000-0005-0000000000a1";
const OPTION_B = "00000000-0000-0000-0005-0000000000b2";
const OPTION_C = "00000000-0000-0000-0005-0000000000c3";

/** A select schema with three options (A/B/C) — the board's dimension. */
async function seedStatusSchema(client: WorkspaceClient): Promise<string> {
  return client.createPropertySchema({
    name: "Status",
    type: "select",
    options: [
      { id: OPTION_A, label: "Backlog" },
      { id: OPTION_B, label: "Doing" },
      { id: OPTION_C, label: "Done" },
    ],
  });
}

async function seedCard(client: WorkspaceClient, title: string): Promise<string> {
  return client.createObject({ isEmbedded: false, name: title });
}

function column(id: string): HTMLElement {
  const el = document.querySelector(`.board-column[data-column-id="${id}"]`);
  if (el === null) throw new Error(`no column ${id}`);
  return el as HTMLElement;
}

/** The column's rendered card titles, top to bottom. */
function columnTitles(id: string): string[] {
  return [...column(id).querySelectorAll(".node-card__title, .board-card")]
    .map((el) => el.textContent ?? "")
    .filter((text) => text !== "");
}

/** Render the board over the given node ids through the shared hub. */
function renderBoard(client: WorkspaceClient, ids: string[], schemaId: string): void {
  const items = ids.map((id) => ({ node: client.getNode(id)! }));
  render(
    <CollectionHub
      client={client}
      title="Board"
      items={items}
      modes={["cards"]}
      defaultMode="cards"
      groupByProperty={schemaId}
      emptyTitle="No cards"
      onOpenNode={() => {}}
    />,
  );
}

describe("cards board characterization (the pre-rank register)", () => {
  it("columns follow the schema option order with None trailing; empty columns stay as drop targets", async () => {
    const client = await seedClient();
    const schemaId = await seedStatusSchema(client);
    const a = await seedCard(client, "Card A");
    await client.setProperty(a, schemaId, OPTION_A, 0);

    renderBoard(client, [a], schemaId);

    const titles = [...document.querySelectorAll(".board-column__title")].map((el) => el.textContent);
    expect(titles).toEqual(["Backlog", "Doing", "Done", "None"]);
    // Empty option columns render (count 0) — they are the drop targets.
    expect(within(column(OPTION_B)).getByText("0")).not.toBeNull();
    expect(within(column(OPTION_C)).getByText("0")).not.toBeNull();
    expect(within(column("__none__")).getByText("0")).not.toBeNull();
  });

  it("a card with no value lands in None; a drop on None clears the authored value", async () => {
    const client = await seedClient();
    const schemaId = await seedStatusSchema(client);
    const card = await seedCard(client, "Floater");

    renderBoard(client, [card], schemaId);
    expect(within(column("__none__")).getByText("Floater")).not.toBeNull();

    // Set, then clear through the drop write: the value is unset (no class
    // default here — the card leaves every option column).
    await applyCardGroupDrop(client, card, schemaId, OPTION_B, undefined);
    await flushWrites();
    expect(within(column(OPTION_B)).getByText("Floater")).not.toBeNull();
    await applyCardGroupDrop(client, card, schemaId, null, 0);
    await flushWrites();
    expect(within(column("__none__")).getByText("Floater")).not.toBeNull();
    expect(within(column(OPTION_B)).queryByText("Floater")).toBeNull();
  });

  it("multi-select membership: a card rides every carried column; a None drop clears every value", async () => {
    const client = await seedClient();
    const statusId = await client.createPropertySchema({
      name: "Status",
      type: "multi_select",
      multi: true,
      options: [
        { id: OPTION_A, label: "Backlog" },
        { id: OPTION_B, label: "Doing" },
      ],
    });
    const both = await seedCard(client, "Both");
    await client.setProperty(both, statusId, [OPTION_A, OPTION_B], 0);

    renderBoard(client, [both], statusId);
    expect(within(column(OPTION_A)).getByText("Both")).not.toBeNull();
    expect(within(column(OPTION_B)).getByText("Both")).not.toBeNull();

    // Drop on None clears ALL values (the multi arm of the drop write).
    await applyCardGroupDrop(client, both, statusId, null, 0, true);
    await flushWrites();
    expect(within(column("__none__")).getByText("Both")).not.toBeNull();
    expect(within(column(OPTION_A)).queryByText("Both")).toBeNull();
    expect(within(column(OPTION_B)).queryByText("Both")).toBeNull();
  });

  it("a missing group-by schema fails soft to the flat cards grid, never a broken board", async () => {
    const client = await seedClient();
    const card = await seedCard(client, "Orphan");
    renderBoard(client, [card], "00000000-0000-0000-0000-000000000000");
    // CardsView only dispatches to the board for a usable select schema —
    // a stale/hand-edited group-by id renders the flat grid instead.
    expect(document.querySelector(".board")).toBeNull();
    expect(document.querySelector(".cards-grid")).not.toBeNull();
    expect(within(document.body).getByText("Orphan")).not.toBeNull();
  });

  it("a cross-column drop is one property write and exactly one undo entry", async () => {
    const client = await seedClient();
    const schemaId = await seedStatusSchema(client);
    const card = await seedCard(client, "Mover");
    await client.setProperty(card, schemaId, OPTION_A, 0);

    renderBoard(client, [card], schemaId);
    const depthBefore = client.undoDepth().undo;
    await applyCardGroupDrop(client, card, schemaId, OPTION_B, 0);
    await flushWrites();
    expect(client.undoDepth().undo).toBe(depthBefore + 1);
    expect(
      client.getEffectiveProperties(card).find((p) => p.propertySchemaId === schemaId)?.value,
    ).toBe(OPTION_B);

    // One undo restores the prior column.
    expect(await client.undo()).toBe(true);
    await flushWrites();
    expect(
      client.getEffectiveProperties(card).find((p) => p.propertySchemaId === schemaId)?.value,
    ).toBe(OPTION_A);
    expect(within(column(OPTION_A)).getByText("Mover")).not.toBeNull();
  });

  it("within-column order is the container's input order — no rank property is written", async () => {
    const client = await seedClient();
    const schemaId = await seedStatusSchema(client);
    const first = await seedCard(client, "First");
    const second = await seedCard(client, "Second");
    await client.setProperty(first, schemaId, OPTION_A, 0);
    await client.setProperty(second, schemaId, OPTION_A, 0);

    renderBoard(client, [first, second], schemaId);
    // Input order stands inside the column (no persisted order exists).
    const texts = within(column(OPTION_A)).getByText("First");
    expect(texts).not.toBeNull();
    const columnText = column(OPTION_A).textContent ?? "";
    expect(columnText.indexOf("First")).toBeLessThan(columnText.indexOf("Second"));

    // The only authored property on a card is the group-by value — the
    // session reorder writes nothing (and survives no reload).
    const authored = client
      .getEffectiveProperties(first)
      .filter((row) => row.source === "authored" && row.value !== null);
    expect(authored.map((row) => row.propertySchemaId)).toEqual([schemaId]);
  });
});
