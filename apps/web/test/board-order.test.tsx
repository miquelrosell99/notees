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
import { compareBoardCards, finiteRankOf, BOARD_RANK_STEP } from "../src/features/collection/boardRank.js";
import { writeDeviceSetting } from "../src/features/settings/deviceSettings.js";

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
function renderBoard(client: WorkspaceClient, ids: string[], schemaId: string, persistKey?: string) {
  const items = ids.map((id) => ({ node: client.getNode(id)! }));
  return render(
    <CollectionHub
      client={client}
      title="Board"
      items={items}
      modes={["cards"]}
      defaultMode="cards"
      groupByProperty={schemaId}
      {...(persistKey !== undefined ? { persistKey } : {})}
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

/* ------------------------------------------------------------------------ */
/* Slice 1 — persisted order and batch writes                                */
/* ------------------------------------------------------------------------ */

/** A number schema for the board's ranks (the runtime-created order property). */
async function seedRankSchema(client: WorkspaceClient): Promise<string> {
  return client.createPropertySchema({ name: "Board rank", type: "number" });
}

/** The card's stored rank (the defensive read — null when missing/invalid). */
function rankOf(client: WorkspaceClient, nodeId: string, schemaId: string): number | null {
  return finiteRankOf(
    client.getPropertyRowShells(nodeId).find((row) => row.propertySchemaId === schemaId)?.value,
  );
}

/** The card's column value for the board property (single-select). */
function columnValueOf(client: WorkspaceClient, nodeId: string, schemaId: string): unknown {
  return client.getPropertyRowShells(nodeId).find((row) => row.propertySchemaId === schemaId)?.value ?? null;
}

describe("moveBoardCard — the ranked drop write", () => {
  it("a cross-column drop writes column and rank as ONE undo entry; one undo restores both", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const mover = await seedCard(client, "Mover");
    const anchor = await seedCard(client, "Anchor");
    await client.setProperty(mover, statusId, OPTION_A, 0);
    await client.setProperty(anchor, statusId, OPTION_B, 0);
    await client.setProperty(anchor, rankId, BOARD_RANK_STEP, 0);

    const depthBefore = client.undoDepth().undo;
    const result = await client.moveBoardCard({
      nodeId: mover,
      columnSchemaId: statusId,
      orderSchemaId: rankId,
      targetOptionId: OPTION_B,
      multi: false,
      columnNodeIds: [anchor],
      afterNodeId: anchor,
    });
    expect(result.status).toBe("moved");
    expect(client.undoDepth().undo).toBe(depthBefore + 1);
    expect(columnValueOf(client, mover, statusId)).toBe(OPTION_B);
    // Lands after the anchor: the step off its rank.
    expect(rankOf(client, mover, rankId)).toBe(2 * BOARD_RANK_STEP);

    expect(await client.undo()).toBe(true);
    expect(columnValueOf(client, mover, statusId)).toBe(OPTION_A);
    expect(rankOf(client, mover, rankId)).toBeNull();
  });

  it("a same-column drag writes only the rank — one undo entry, the column value untouched", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const first = await seedCard(client, "First");
    const second = await seedCard(client, "Second");
    for (const id of [first, second]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(first, rankId, BOARD_RANK_STEP, 0);
    await client.setProperty(second, rankId, 2 * BOARD_RANK_STEP, 0);

    const depthBefore = client.undoDepth().undo;
    const result = await client.moveBoardCard({
      nodeId: first,
      columnSchemaId: statusId,
      orderSchemaId: rankId,
      targetOptionId: OPTION_A,
      multi: false,
      columnNodeIds: [second],
      afterNodeId: second,
    });
    expect(result.status).toBe("moved");
    expect(client.undoDepth().undo).toBe(depthBefore + 1);
    expect(columnValueOf(client, first, statusId)).toBe(OPTION_A);
    expect(rankOf(client, first, rankId)).toBe(3 * BOARD_RANK_STEP);

    expect(await client.undo()).toBe(true);
    expect(rankOf(client, first, rankId)).toBe(BOARD_RANK_STEP);
    expect(columnValueOf(client, first, statusId)).toBe(OPTION_A);
  });

  it("a drop on None clears the column AND the rank in one batch", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const card = await seedCard(client, "Card");
    await client.setProperty(card, statusId, OPTION_A, 0);
    await client.setProperty(card, rankId, BOARD_RANK_STEP, 0);

    const depthBefore = client.undoDepth().undo;
    const result = await client.moveBoardCard({
      nodeId: card,
      columnSchemaId: statusId,
      orderSchemaId: rankId,
      targetOptionId: null,
      multi: false,
      columnNodeIds: [],
      afterNodeId: null,
    });
    expect(result.status).toBe("moved");
    expect(client.undoDepth().undo).toBe(depthBefore + 1);
    expect(columnValueOf(client, card, statusId)).toBeNull();
    expect(rankOf(client, card, rankId)).toBeNull();

    expect(await client.undo()).toBe(true);
    expect(columnValueOf(client, card, statusId)).toBe(OPTION_A);
    expect(rankOf(client, card, rankId)).toBe(BOARD_RANK_STEP);
  });

  it("allocates the midpoint between ranked neighbors and the initial step at the ends", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "A");
    const b = await seedCard(client, "B");
    const c = await seedCard(client, "C");
    const d = await seedCard(client, "D");
    for (const id of [a, b, c, d]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(a, rankId, BOARD_RANK_STEP, 0);
    await client.setProperty(b, rankId, 2 * BOARD_RANK_STEP, 0);
    await client.setProperty(c, rankId, 3 * BOARD_RANK_STEP, 0);

    // Between A and B: the midpoint.
    await client.moveBoardCard({
      nodeId: d, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [a, b, c], afterNodeId: a,
    });
    expect(rankOf(client, d, rankId)).toBe(1.5 * BOARD_RANK_STEP);

    // At the top: the initial step below the first rank.
    await client.moveBoardCard({
      nodeId: d, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [a, b, c], afterNodeId: null,
    });
    expect(rankOf(client, d, rankId)).toBe(0);

    // At the end: the initial step above the last rank.
    await client.moveBoardCard({
      nodeId: d, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [a, b, c], afterNodeId: c,
    });
    expect(rankOf(client, d, rankId)).toBe(4 * BOARD_RANK_STEP);

    // An empty column: the documented initial step.
    await client.moveBoardCard({
      nodeId: d, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_B, multi: false, columnNodeIds: [], afterNodeId: null,
    });
    expect(rankOf(client, d, rankId)).toBe(BOARD_RANK_STEP);
  });

  it("precision exhaustion forces ONE balanced rewrite — finite distinct ranks, relative order preserved", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    // Two cards collide on the same rank (a concurrent-move artifact); the
    // deterministic key orders them by nodeId.
    const x = await seedCard(client, "X");
    const y = await seedCard(client, "Y");
    const mover = await seedCard(client, "Mover");
    for (const id of [x, y, mover]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(x, rankId, 2 * BOARD_RANK_STEP, 0);
    await client.setProperty(y, rankId, 2 * BOARD_RANK_STEP, 0);
    await client.setProperty(mover, rankId, 9 * BOARD_RANK_STEP, 0);
    const tiebreakFirst = [x, y].sort()[0]!;
    const tiebreakSecond = [x, y].sort()[1]!;

    const depthBefore = client.undoDepth().undo;
    // Drop the mover between the two equal-ranked cards: no distinct
    // midpoint exists — the whole column rebalances inside the same batch.
    const result = await client.moveBoardCard({
      nodeId: mover, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false,
      columnNodeIds: [tiebreakFirst, tiebreakSecond], afterNodeId: tiebreakFirst,
    });
    expect(result.status).toBe("moved");
    expect(result.rebalanced).toBe(true);
    expect(client.undoDepth().undo).toBe(depthBefore + 1);

    const ranks = [tiebreakFirst, mover, tiebreakSecond].map((id) => rankOf(client, id, rankId));
    // Evenly spaced, finite, distinct — and the mover sits between the two.
    expect(ranks).toEqual([BOARD_RANK_STEP, 1.5 * BOARD_RANK_STEP, 2 * BOARD_RANK_STEP]);
    // The pre-rebalance relative order (the nodeId tiebreak) is preserved.
    expect(rankOf(client, tiebreakFirst, rankId)!).toBeLessThan(rankOf(client, tiebreakSecond, rankId)!);
  });

  it("an unranked anchor rebalances the column so every card carries a rank", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const ranked = await seedCard(client, "Ranked");
    const unranked = await seedCard(client, "Unranked");
    const mover = await seedCard(client, "Mover");
    for (const id of [ranked, unranked, mover]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(ranked, rankId, 5 * BOARD_RANK_STEP, 0);

    const result = await client.moveBoardCard({
      nodeId: mover, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false,
      columnNodeIds: [ranked, unranked], afterNodeId: ranked,
    });
    expect(result.rebalanced).toBe(true);
    // The deterministic pre-rebalance order: the ranked card first, then the
    // unranked by (createdAt, nodeId); the mover lands between them.
    expect(rankOf(client, ranked, rankId)).toBe(BOARD_RANK_STEP);
    expect(rankOf(client, unranked, rankId)).toBe(2 * BOARD_RANK_STEP);
    expect(rankOf(client, mover, rankId)).toBe(1.5 * BOARD_RANK_STEP);
  });

  it("a stale anchor retries as an append against the fresh snapshot", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const stay = await seedCard(client, "Stay");
    const mover = await seedCard(client, "Mover");
    const gone = await seedCard(client, "Gone");
    for (const id of [stay, mover, gone]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(stay, rankId, BOARD_RANK_STEP, 0);
    // The anchor named a card that is no longer in the column.
    await client.setProperty(gone, statusId, OPTION_B, 0);

    const result = await client.moveBoardCard({
      nodeId: mover, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false,
      columnNodeIds: [stay, gone], afterNodeId: gone,
    });
    expect(result.status).toBe("moved");
    // Appended after the fresh column's last card, never a blind overwrite.
    expect(rankOf(client, mover, rankId)).toBe(2 * BOARD_RANK_STEP);
  });

  it("a no-change drop writes nothing and journals nothing", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "A");
    const b = await seedCard(client, "B");
    for (const id of [a, b]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(a, rankId, BOARD_RANK_STEP, 0);
    await client.setProperty(b, rankId, 2 * BOARD_RANK_STEP, 0);

    const depthBefore = client.undoDepth().undo;
    const result = await client.moveBoardCard({
      nodeId: b, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [a], afterNodeId: a,
    });
    expect(result.status).toBe("noop");
    expect(client.undoDepth().undo).toBe(depthBefore);
  });

  it("a missing or non-number order schema fails loud", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const card = await seedCard(client, "Card");
    await client.setProperty(card, statusId, OPTION_A, 0);
    await expect(
      client.moveBoardCard({
        nodeId: card, columnSchemaId: statusId,
        orderSchemaId: "00000000-0000-0000-0000-000000000000",
        targetOptionId: OPTION_A, multi: false, columnNodeIds: [], afterNodeId: null,
      }),
    ).rejects.toThrow(/order schema/);
    await expect(
      client.moveBoardCard({
        nodeId: card, columnSchemaId: statusId,
        orderSchemaId: statusId, // the select schema — not a number property
        targetOptionId: OPTION_A, multi: false, columnNodeIds: [], afterNodeId: null,
      }),
    ).rejects.toThrow(/not a number property/);
  });

  it("two boards with different order schemas reorder the same card independently", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankA = await seedRankSchema(client);
    const rankB = await client.createPropertySchema({ name: "Other board rank", type: "number" });
    const card = await seedCard(client, "Shared");
    const other = await seedCard(client, "Other");
    for (const id of [card, other]) await client.setProperty(id, statusId, OPTION_A, 0);

    // Board A: drop after "Other" (unranked under A — the column rebalance
    // ranks it first, then the card steps off it).
    await client.moveBoardCard({
      nodeId: card, columnSchemaId: statusId, orderSchemaId: rankA,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [other], afterNodeId: other,
    });
    expect(rankOf(client, other, rankA)).toBe(BOARD_RANK_STEP);
    expect(rankOf(client, card, rankA)).toBe(2 * BOARD_RANK_STEP);
    expect(rankOf(client, card, rankB)).toBeNull();

    // Board B: "Other" already carries a B rank, so dropping the card at the
    // top is a REAL move (the fallback order had it there unranked) — its
    // own schema, its own ranks.
    await client.setProperty(other, rankB, BOARD_RANK_STEP, 0);
    await client.moveBoardCard({
      nodeId: card, columnSchemaId: statusId, orderSchemaId: rankB,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [other], afterNodeId: null,
    });
    expect(rankOf(client, card, rankB)).toBe(0);
    // Board A's ranks are untouched by board B's reorder.
    expect(rankOf(client, card, rankA)).toBe(2 * BOARD_RANK_STEP);
    expect(rankOf(client, other, rankA)).toBe(BOARD_RANK_STEP);
  });
});

describe("moveBoardCard — convergence", () => {
  async function seedPair(): Promise<{ clientA: WorkspaceClient; clientB: WorkspaceClient }> {
    const relay = new MemoryRelay();
    const clientA = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR,
      sqlJs: sqlModule,
    });
    clients.push(clientA);
    const clientB = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: "0192a000-0000-7000-8000-000000000099",
      sqlJs: sqlModule,
    });
    clients.push(clientB);
    await clientA.bootstrapWorkspace(WS);
    await clientB.bootstrapWorkspace(WS);
    return { clientA, clientB };
  }

  it("two devices with equal ranks converge to the same node order", async () => {
    const { clientA, clientB } = await seedPair();
    const statusId = await seedStatusSchema(clientA);
    const rankId = await seedRankSchema(clientA);
    const x = await seedCard(clientA, "X");
    const y = await seedCard(clientA, "Y");
    for (const id of [x, y]) {
      await clientA.setProperty(id, statusId, OPTION_A, 0);
      // A concurrent-move collision: both cards carry the same rank.
      await clientA.setProperty(id, rankId, 2 * BOARD_RANK_STEP, 0);
    }
    await clientA.sync();
    await clientB.sync();

    const orderOn = (client: WorkspaceClient): string[] =>
      [x, y]
        .map((id) => ({
          nodeId: id,
          rank: rankOf(client, id, rankId),
          createdAt: client.getNode(id)?.createdAt ?? null,
        }))
        .sort(compareBoardCards)
        .map((card) => card.nodeId);
    const expected = [x, y].sort();
    expect(orderOn(clientA)).toEqual(expected);
    expect(orderOn(clientB)).toEqual(expected);
  });

  it("concurrent moves of one card resolve by ordinary LWW — one converged value, no duplicate", async () => {
    const { clientA, clientB } = await seedPair();
    const statusId = await seedStatusSchema(clientA);
    const rankId = await seedRankSchema(clientA);
    const card = await seedCard(clientA, "Contested");
    await clientA.setProperty(card, statusId, OPTION_A, 0);
    await clientA.sync();
    await clientB.sync();

    // Both devices move the same card concurrently (no sync between).
    await clientA.moveBoardCard({
      nodeId: card, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_B, multi: false, columnNodeIds: [], afterNodeId: null,
    });
    await clientB.moveBoardCard({
      nodeId: card, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_C, multi: false, columnNodeIds: [], afterNodeId: null,
    });
    await clientA.sync();
    await clientB.sync();
    await clientA.sync();
    await clientB.sync();

    const valueA = columnValueOf(clientA, card, statusId);
    const valueB = columnValueOf(clientB, card, statusId);
    // LWW: both devices read the SAME single value — never a duplicate.
    expect(valueA).toBe(valueB);
    expect([OPTION_B, OPTION_C]).toContain(valueA);
    expect(rankOf(clientA, card, rankId)).toBe(rankOf(clientB, card, rankId));
  });
});

describe("cards board persisted order (the rank binding)", () => {
  it("a bound board renders the persisted rank order; missing ranks trail by createdAt", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const first = await seedCard(client, "Ranked first");
    const second = await seedCard(client, "Ranked second");
    const unranked = await seedCard(client, "Unranked trailer");
    for (const id of [first, second, unranked]) await client.setProperty(id, statusId, OPTION_A, 0);
    // Input order is [first, second, unranked]; the ranks invert the first two.
    await client.setProperty(first, rankId, 2 * BOARD_RANK_STEP, 0);
    await client.setProperty(second, rankId, BOARD_RANK_STEP, 0);
    writeDeviceSetting("board.order.board-ui", rankId);

    renderBoard(client, [first, second, unranked], statusId, "board-ui");
    const text = column(OPTION_A).textContent ?? "";
    expect(text.indexOf("Ranked second")).toBeLessThan(text.indexOf("Ranked first"));
    expect(text.indexOf("Ranked first")).toBeLessThan(text.indexOf("Unranked trailer"));
  });

  it("non-finite ranks are rejected at write; an empty rank row reads as missing", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const ranked = await seedCard(client, "Ranked");
    const empty = await seedCard(client, "Empty rank");
    for (const id of [ranked, empty]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(ranked, rankId, 5 * BOARD_RANK_STEP, 0);
    // The write-time rejection is store-enforced for every number schema:
    // NaN/infinity/non-numbers never reach the log.
    await expect(client.setProperty(empty, rankId, "not-a-number", 0)).rejects.toThrow(/finite number/);
    await expect(client.setProperty(empty, rankId, Number.POSITIVE_INFINITY, 0)).rejects.toThrow(/finite number/);
    // An assigned-but-empty rank row (value null) reads as missing — the
    // card trails with the unranked.
    await client.assignProperty(empty, rankId);
    writeDeviceSetting("board.order.board-ui-2", rankId);

    renderBoard(client, [empty, ranked], statusId, "board-ui-2");
    const text = column(OPTION_A).textContent ?? "";
    expect(text.indexOf("Ranked")).toBeLessThan(text.indexOf("Empty rank"));
  });

  it("a stale binding (the schema retired) falls back to the unbound board", async () => {
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const first = await seedCard(client, "First");
    const second = await seedCard(client, "Second");
    for (const id of [first, second]) await client.setProperty(id, statusId, OPTION_A, 0);
    // The binding names a schema that does not exist.
    writeDeviceSetting("board.order.board-ui-3", "00000000-0000-0000-0000-000000000000");

    renderBoard(client, [first, second], statusId, "board-ui-3");
    // The fallback order stands (the container's input order).
    const text = column(OPTION_A).textContent ?? "";
    expect(text.indexOf("First")).toBeLessThan(text.indexOf("Second"));
  });
});

/* ------------------------------------------------------------------------ */
/* Slice 2 — the registry board view + the ranking opt-in                    */
/* ------------------------------------------------------------------------ */

describe("the registry board view", () => {
  it("registers the board as a first-class view mode reusing the cards board", async () => {
    const { getViewDefinition } = await import("../src/features/collection/index.js");
    const entry = getViewDefinition("board");
    expect(entry).toBeDefined();
    expect(entry!.label).toBe("Board");
    expect(entry!.capabilities.groupBy).toBe(true);
    expect(entry!.capabilities.coverLayout).toBe(true);
  });

  it("the tasks hub offers the Board mode explicitly (its URL and title stay the hub's)", async () => {
    const { HubView } = await import("../src/ui/app/HubView.js");
    const client = await seedClient();
    const { ensureTaskFamily } = await import("../src/features/classview/taskFamily.js");
    await ensureTaskFamily(client);
    const task = await seedCard(client, "Hub task");
    const { SYSTEM_CLASS_UUIDS } = await import("@notees/domain");
    await client.assignClass(task, SYSTEM_CLASS_UUIDS.task);

    render(<HubView client={client} nav="tasks" onOpenNode={() => {}} />);
    const { fireEvent, screen } = await import("@testing-library/react");
    fireEvent.click(
      within(screen.getByLabelText("Task sections")).getByRole("button", { name: /^All tasks/ }),
    );
    const bar = within(document.querySelector(".nt-hub__surface-bar") as HTMLElement);
    fireEvent.click(bar.getByRole("radio", { name: "Board" }));
    expect(document.querySelector(".board")).not.toBeNull();
    // The board groups by the hub's default axis (the task status schema).
    expect(within(column("__none__")).queryByText("Hub task")).toBeNull();
  });

  it("a board mode without a usable select group-by renders the honest empty state", async () => {
    const { NodeCollection } = await import("../src/features/collection/index.js");
    const client = await seedClient();
    const card = await seedCard(client, "Loose card");
    render(
      <NodeCollection
        viewMode="board"
        client={client}
        items={[{ node: client.getNode(card)! }]}
      />,
    );
    expect(within(document.body).getByText("The board needs a select property")).not.toBeNull();
  });
});

describe("the ranking opt-in", () => {
  it("Ranked creates the board's own number schema and binds it; Automatic unbinds and keeps the ranks", async () => {
    const { fireEvent, screen } = await import("@testing-library/react");
    const { readDeviceSetting } = await import("../src/features/settings/deviceSettings.js");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const card = await seedCard(client, "Card");
    await client.setProperty(card, statusId, OPTION_A, 0);

    renderBoard(client, [card], statusId, "board-optin");
    // Unbound by default: the toggle reads Automatic.
    const rankRadio = (name: string) => screen.getByRole("radio", { name });
    expect(rankRadio("Automatic").getAttribute("aria-checked")).toBe("true");

    fireEvent.click(rankRadio("Ranked"));
    await flushWrites();
    const bound = readDeviceSetting<string | null>("board.order.board-optin", null);
    expect(bound).not.toBeNull();
    const schema = client.listPropertySchemas().find((entry) => entry.id === bound);
    expect(schema).toBeDefined();
    expect(schema!.type).toBe("number");
    expect(schema!.name).toBe("Board rank");
    // Global scope, no options — an ordinary user-space schema.
    expect(schema!.scopeClassIds).toBeNull();

    fireEvent.click(rankRadio("Automatic"));
    await flushWrites();
    expect(readDeviceSetting<string | null>("board.order.board-optin", null)).toBeNull();
    // The schema (and any ranks) survive the unbind — deletion is a separate
    // confirmed data operation.
    expect(client.listPropertySchemas().some((entry) => entry.id === bound)).toBe(true);
  });

  it("a hosted board derives its persistence identity from the (node, section) address", async () => {
    const { NodeView } = await import("../src/ui/App.js");
    const { fireEvent, screen } = await import("@testing-library/react");
    const client = await seedClient();
    const classId = await client.createClass("project");
    await client.updateObject(classId, { contentAst: [{ type: "text", text: "project" }] });
    const statusId = await seedStatusSchema(client);
    await client.setClassProperty(classId, statusId, {});
    const member = await seedCard(client, "Member");
    await client.assignClass(member, classId);

    render(<NodeView client={client} nodeId={classId} onOpenNode={() => {}} />);
    const header = screen.getByRole("button", { name: /classed nodes/i });
    if (header.getAttribute("aria-expanded") === "false") {
      fireEvent.click(header);
      await flushWrites();
    }
    fireEvent.click(screen.getByRole("radio", { name: "Cards" }));
    // The hosted section's board carries the ranking toggle (its boardKey
    // derives from the hosted (node, section) address).
    expect(screen.getByRole("radio", { name: "Ranked" })).not.toBeNull();
    expect(screen.getByRole("radio", { name: "Automatic" })).not.toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Slice 3 — chrome: column reorder, WIP limits, keyboard, read-only, a11y   */
/* ------------------------------------------------------------------------ */

describe("board chrome", () => {
  it("column reorder writes the schema option order — one undo entry, synced like any schema edit", async () => {
    const { fireEvent, screen } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const card = await seedCard(client, "Card");
    await client.setProperty(card, statusId, OPTION_A, 0);

    renderBoard(client, [card], statusId, "board-reorder");
    const titles = () =>
      [...document.querySelectorAll(".board-column__title")].map((el) => el.textContent);
    expect(titles()).toEqual(["Backlog", "Doing", "Done", "None"]);

    const depthBefore = client.undoDepth().undo;
    const doing = column(OPTION_B);
    fireEvent.click(within(doing).getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move column left" }));
    await flushWrites();

    expect(
      client.listPropertySchemas().find((s) => s.id === statusId)!.options!.map((o) => o.label),
    ).toEqual(["Doing", "Backlog", "Done"]);
    expect(titles()).toEqual(["Doing", "Backlog", "Done", "None"]);
    expect(client.undoDepth().undo).toBe(depthBefore + 1);
    // The None column never reorders: no move actions on its header.
    expect(within(column("__none__")).queryByRole("menuitem", { name: /Move column/ })).toBeNull();

    expect(await client.undo()).toBe(true);
    expect(
      client.listPropertySchemas().find((s) => s.id === statusId)!.options!.map((o) => o.label),
    ).toEqual(["Backlog", "Doing", "Done"]);
  });

  it("collapse persists device-locally per surface", async () => {
    const { fireEvent, screen, cleanup } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const card = await seedCard(client, "Card");
    await client.setProperty(card, statusId, OPTION_A, 0);

    const view = renderBoard(client, [card], statusId, "board-collapse");
    fireEvent.click(screen.getByRole("button", { name: "Collapse column Backlog" }));
    expect(screen.getByRole("button", { name: "Expand column Backlog" })).not.toBeNull();
    view.unmount();
    cleanup();

    renderBoard(client, [card], statusId, "board-collapse");
    // The collapsed state survived the remount (device-local, never an op).
    expect(screen.getByRole("button", { name: "Expand column Backlog" })).not.toBeNull();
    expect(within(column(OPTION_A)).queryByText("Card")).toBeNull();
  });

  it("a WIP excess is visible but never blocks a move", async () => {
    const { fireEvent, screen } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "A");
    const b = await seedCard(client, "B");
    for (const id of [a, b]) await client.setProperty(id, statusId, OPTION_A, 0);
    writeDeviceSetting("board.order.board-wip", rankId);

    renderBoard(client, [a, b], statusId, "board-wip");
    // Set a WIP limit of 1 on Backlog through the header's inline editor.
    fireEvent.click(within(column(OPTION_A)).getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Set WIP limit…" }));
    const input = screen.getByRole("spinbutton", { name: "WIP limit for column Backlog" });
    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flushWrites();

    // Two cards over a limit of 1: the badge warns (2/1, warning variant)…
    const badge = within(column(OPTION_A)).getByText("2/1");
    expect(badge.className).toContain("board-column__count--over");

    // …and the excess never blocks: a move within the column still lands.
    const result = await client.moveBoardCard({
      nodeId: b, columnSchemaId: statusId, orderSchemaId: rankId,
      targetOptionId: OPTION_A, multi: false, columnNodeIds: [a], afterNodeId: null,
    });
    expect(result.status).toBe("moved");
    expect(rankOf(client, b, rankId)).toBe(0);
  });

  it("keyboard move-before/move-after reorders within the column (bound board)", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "Alpha");
    const b = await seedCard(client, "Beta");
    for (const id of [a, b]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(a, rankId, BOARD_RANK_STEP, 0);
    await client.setProperty(b, rankId, 2 * BOARD_RANK_STEP, 0);
    writeDeviceSetting("board.order.board-kbd", rankId);

    renderBoard(client, [a, b], statusId, "board-kbd");
    const cardEl = (title: string) =>
      within(column(OPTION_A)).getByText(title).closest(".board-card") as HTMLElement;

    // Alt+ArrowDown: Alpha moves after Beta — a rank write, one undo entry.
    const depthBefore = client.undoDepth().undo;
    fireEvent.keyDown(cardEl("Alpha"), { key: "ArrowDown", altKey: true });
    await flushWrites();
    expect(rankOf(client, a, rankId)).toBe(3 * BOARD_RANK_STEP);
    expect(client.undoDepth().undo).toBe(depthBefore + 1);
    const announcer = document.querySelector(".board-announcer")!;
    expect(announcer.textContent).toContain("Moved Alpha to Backlog, position 2 of 2");

    // Alt+ArrowUp: Alpha returns to the top (the initial step below Beta).
    fireEvent.keyDown(cardEl("Alpha"), { key: "ArrowUp", altKey: true });
    await flushWrites();
    expect(rankOf(client, a, rankId)).toBe(BOARD_RANK_STEP);
    expect(announcer.textContent).toContain("position 1 of 2");
  });

  it("Alt+ArrowRight moves the card to the adjacent column", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "Alpha");
    await client.setProperty(a, statusId, OPTION_A, 0);
    writeDeviceSetting("board.order.board-kbd-x", rankId);

    renderBoard(client, [a], statusId, "board-kbd-x");
    const cardEl = within(column(OPTION_A)).getByText("Alpha").closest(".board-card") as HTMLElement;
    fireEvent.keyDown(cardEl, { key: "ArrowRight", altKey: true });
    await flushWrites();
    expect(columnValueOf(client, a, statusId)).toBe(OPTION_B);
    expect(rankOf(client, a, rankId)).toBe(BOARD_RANK_STEP);
    expect(document.querySelector(".board-announcer")!.textContent).toContain("Moved Alpha to Doing");
  });

  it("keyboard reorder on an unbound board is an honest no-op with an explanation", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const a = await seedCard(client, "Alpha");
    const b = await seedCard(client, "Beta");
    for (const id of [a, b]) await client.setProperty(id, statusId, OPTION_A, 0);

    renderBoard(client, [a, b], statusId, "board-kbd-unbound");
    const depthBefore = client.undoDepth().undo;
    const cardEl = within(column(OPTION_A)).getByText("Alpha").closest(".board-card") as HTMLElement;
    fireEvent.keyDown(cardEl, { key: "ArrowDown", altKey: true });
    await flushWrites();
    expect(client.undoDepth().undo).toBe(depthBefore);
    expect(document.querySelector(".board-announcer")!.textContent).toContain("has no order property");
  });

  it("a card in the None column has no ranked order — the keyboard says so", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "Floater");
    writeDeviceSetting("board.order.board-kbd-none", rankId);

    renderBoard(client, [a], statusId, "board-kbd-none");
    const cardEl = within(column("__none__")).getByText("Floater").closest(".board-card") as HTMLElement;
    fireEvent.keyDown(cardEl, { key: "ArrowDown", altKey: true });
    await flushWrites();
    expect(document.querySelector(".board-announcer")!.textContent).toContain("no column to order");
  });

  it("read-only boards render every row but no mutation chrome", async () => {
    const { NodeCollection } = await import("../src/features/collection/index.js");
    const { screen } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "Alpha");
    await client.setProperty(a, statusId, OPTION_A, 0);
    writeDeviceSetting("board.order.board-ro", rankId);

    render(
      <NodeCollection
        viewMode="board"
        client={client}
        items={[{ node: client.getNode(a)! }]}
        groupBy={{ kind: "property", schemaId: statusId }}
        boardKey="board-ro"
        readOnly
      />,
    );
    // The card renders; the ranking toggle and the column actions do not.
    expect(within(column(OPTION_A)).getByText("Alpha")).not.toBeNull();
    expect(screen.queryByRole("radio", { name: "Ranked" })).toBeNull();
    expect(within(column(OPTION_A)).queryByRole("button", { name: "More actions" })).toBeNull();
    // The card carries no drag affordance.
    expect(within(column(OPTION_A)).getByText("Alpha").closest(".board-card")!.className).toContain(
      "board-card--readonly",
    );
  });

  it("a failed write announces itself and leaves the card where it was", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const client = await seedClient();
    const statusId = await seedStatusSchema(client);
    const rankId = await seedRankSchema(client);
    const a = await seedCard(client, "Alpha");
    const b = await seedCard(client, "Beta");
    for (const id of [a, b]) await client.setProperty(id, statusId, OPTION_A, 0);
    await client.setProperty(a, rankId, BOARD_RANK_STEP, 0);
    await client.setProperty(b, rankId, 2 * BOARD_RANK_STEP, 0);
    writeDeviceSetting("board.order.board-fail", rankId);

    const failing = new Proxy(client, {
      get: (target, key, receiver) => {
        if (key === "moveBoardCard") return () => Promise.reject(new Error("disk full"));
        return Reflect.get(target, key, receiver);
      },
    }) as WorkspaceClient;
    renderBoard(failing, [a, b], statusId, "board-fail");
    const cardEl = within(column(OPTION_A)).getByText("Alpha").closest(".board-card") as HTMLElement;
    fireEvent.keyDown(cardEl, { key: "ArrowDown", altKey: true });
    await flushWrites();
    expect(document.querySelector(".board-announcer")!.textContent).toContain("couldn't be moved");
    // Nothing was written — the ranks stand.
    expect(rankOf(client, a, rankId)).toBe(BOARD_RANK_STEP);
  });
});
