/**
 * calendarRecurrence ops tests — the Google-calendar semantics: deleting/editing ONE occurrence of a recurring event per
 * the scope ("one" / "following" / "all"). The exception state (exdates /
 * until) is additive metadata on the node's Repeat property VALUE; the
 * calendar read model (eventRowsForDays) honors it, so the specs assert
 * through both the raw value + metadata and the read model.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { newEnvelope, type Envelope } from "@notees/protocol";
import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import {
  eventRowsForDays,
  recurringRowsOf,
  spannedRowsOf,
} from "../src/features/calendar/calendarRows.js";
import {
  deleteOccurrence,
  editOccurrence,
} from "../src/features/calendar/calendarRecurrence.js";
import { sealTestEnvelopes } from "./seal.js";

const WS = "0192a000-0000-7000-8000-0000000000e1";
const ACTOR = "0192a000-0000-7000-8000-0000000000e2";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
});

function seedEnvelope(
  opType: string,
  payload: Record<string, unknown>,
  affected: string[],
): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "test-device",
    client: "seed",
    hlc: { physical: 1, logical: 0 },
    affectedNodeIds: affected,
    opType,
    payload,
  });
}

async function seedClient(): Promise<WorkspaceClient> {
  const relay = new MemoryRelay();
  relay.ingest(await sealTestEnvelopes([
    seedEnvelope(
      "class.create",
      { classId: SYSTEM_CLASS_UUIDS.event, contentAst: [{ type: "text", text: "event" }] },
      [SYSTEM_CLASS_UUIDS.event],
    ),
  ]));
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(await relay),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

/** A weekly event anchored on the given day. */
async function createWeekly(
  client: WorkspaceClient,
  name: string,
  anchorIso: string,
): Promise<string> {
  const schemaId = await client.createPropertySchema({ name: "When", type: "datetime" });
  await client.setClassProperty(SYSTEM_CLASS_UUIDS.event, schemaId, {});
  const id = await client.createObject({
    isEmbedded: false,
    name,
    classIds: [SYSTEM_CLASS_UUIDS.event],
  });
  // The date value references the day node — the chain must exist first
  // (the date-ref contract property.set enforces). The rule itself lives on
  // the dedicated Repeat property (a canonical RRULE string).
  await client.ensureDateChain(anchorIso);
  await client.setProperty(id, schemaId, { nodeId: `00000000-0000-0000-00dd-${anchorIso.replace(/-/g, "")}0000` }, 0);
  await client.setProperty(id, SYSTEM_PROPERTY_UUIDS.repeat, "RRULE:FREQ=WEEKLY", 0);
  return id;
}

/** The driving date row of a node (the anchor carrier). */
function dateRowOf(client: WorkspaceClient, nodeId: string) {
  return client
    .getEffectiveProperties(nodeId)
    .find((prop) => prop.schema?.type === "datetime" && prop.source === "authored");
}

/** The node's authored Repeat row (the series' rule + exception metadata). */
function repeatRowOf(client: WorkspaceClient, nodeId: string) {
  return client
    .getEffectiveProperties(nodeId)
    .find((prop) => prop.propertySchemaId === SYSTEM_PROPERTY_UUIDS.repeat);
}

/** The event row ids for one scope day (recurring + span union included). */
function eventIdsOf(client: WorkspaceClient, iso: string): string[] {
  return eventRowsForDays(client, [iso], recurringRowsOf(client), spannedRowsOf(client)).map(
    (row) => row.node.id,
  );
}

describe("deleteOccurrence", () => {
  it("'one' exdates just that day; the node and the other occurrences live", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");
    const d2 = "2026-10-12";

    await deleteOccurrence(client, id, d2, "one");

    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, d2)).not.toContain(id);
    expect(eventIdsOf(client, "2026-10-19")).toContain(id);
    expect(client.getNode(id)).toBeDefined(); // trash never touched
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
    expect(repeatRowOf(client, id)?.metadata).toMatchObject({ exdates: [d2] });
  });

  it("'following' truncates at the previous occurrence; earlier ones live", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");
    const d3 = "2026-10-19";

    await deleteOccurrence(client, id, d3, "following");

    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, "2026-10-12")).toContain(id);
    expect(eventIdsOf(client, d3)).not.toContain(id);
    expect(eventIdsOf(client, "2026-10-26")).not.toContain(id);
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
    expect(repeatRowOf(client, id)?.metadata).toMatchObject({ until: "2026-10-12" });
  });

  it("'following' on the anchor degenerates to 'all' (the node trashes)", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    await deleteOccurrence(client, id, "2026-10-05", "following");

    expect(client.getNode(id)).toBeUndefined();
  });

  it("'all' trashes the node", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    await deleteOccurrence(client, id, "2026-10-12", "all");

    expect(client.getNode(id)).toBeUndefined();
    expect(eventIdsOf(client, "2026-10-05")).not.toContain(id);
  });
});

describe("editOccurrence", () => {
  it("'all' moves the series anchor on the same node, rule preserved", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    const created = await editOccurrence(client, id, "2026-10-12", "all", { toIso: "2026-11-02" });

    expect(created).toBeNull();
    const row = dateRowOf(client, id);
    expect(row?.value).toEqual({ nodeId: "00000000-0000-0000-00dd-202611020000" });
    // The rule rides the Repeat property, untouched by the anchor move.
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
    // The series moved wholesale: the old anchor day no longer occurs.
    expect(eventIdsOf(client, "2026-10-05")).not.toContain(id);
    expect(eventIdsOf(client, "2026-11-02")).toContain(id);
    expect(eventIdsOf(client, "2026-11-09")).toContain(id);
  });

  it("'one' detaches an ordinary exception and exdates the original day", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    const exceptionId = (await editOccurrence(client, id, "2026-10-12", "one", {
      toIso: "2026-10-14",
    }))!;

    expect(exceptionId).not.toBe(id);
    const exception = client.getNode(exceptionId)!;
    expect(exception.classIds).toContain(SYSTEM_CLASS_UUIDS.event);
    // The exception is plain (no rule): no Repeat property at all, so its
    // own edits never re-open the dialog.
    expect(repeatRowOf(client, exceptionId)).toBeUndefined();
    expect(dateRowOf(client, exceptionId)?.metadata ?? null).toBeNull();
    expect(dateRowOf(client, exceptionId)?.value).toEqual({
      nodeId: "00000000-0000-0000-00dd-202610140000",
    });
    // The series skips the edited day and keeps the surrounding occurrences.
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
    expect(repeatRowOf(client, id)?.metadata).toMatchObject({
      exdates: ["2026-10-12"],
    });
    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, "2026-10-12")).toEqual([]); // the day joined exdates
    expect(eventIdsOf(client, "2026-10-14")).toContain(exceptionId);
    expect(eventIdsOf(client, "2026-10-19")).toContain(id);
  });

  it("'following' splits: the original truncates, the continuation carries the rule forward", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    const continuationId = (await editOccurrence(client, id, "2026-10-19", "following", {
      toIso: "2026-10-21",
    }))!;

    expect(continuationId).not.toBe(id);
    // Original: bounded at the last occurrence before the split day.
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
    expect(repeatRowOf(client, id)?.metadata).toMatchObject({ until: "2026-10-12" });
    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, "2026-10-19")).not.toContain(id);
    // Continuation: the rule re-minted canonically, new anchor, occurrences
    // from the new day.
    const continuationRepeat = repeatRowOf(client, continuationId);
    expect(continuationRepeat?.value).toBe("RRULE:FREQ=WEEKLY");
    expect("until" in (continuationRepeat?.metadata ?? {})).toBe(false);
    expect(dateRowOf(client, continuationId)?.value).toEqual({
      nodeId: "00000000-0000-0000-00dd-202610210000",
    });
    expect(eventIdsOf(client, "2026-10-19")).toEqual([]);
    expect(eventIdsOf(client, "2026-10-21")).toContain(continuationId);
    expect(eventIdsOf(client, "2026-10-28")).toContain(continuationId);
  });

  it("'following' on the anchor degenerates to 'all' (no split)", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    const created = await editOccurrence(client, id, "2026-10-05", "following", {
      toIso: "2026-10-06",
    });

    expect(created).toBeNull();
    const row = dateRowOf(client, id);
    expect(row?.value).toEqual({ nodeId: "00000000-0000-0000-00dd-202610060000" });
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
  });

  it("a single deleted occurrence and an edited exception compose on the read model", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Standup", "2026-10-05");

    await deleteOccurrence(client, id, "2026-10-12", "one");
    const exceptionId = (await editOccurrence(client, id, "2026-10-19", "one", {
      toIso: "2026-10-20",
    }))!;

    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, "2026-10-12")).toEqual([]);
    expect(eventIdsOf(client, "2026-10-19")).toEqual([]);
    expect(eventIdsOf(client, "2026-10-20")).toContain(exceptionId);
    expect(eventIdsOf(client, "2026-10-26")).toContain(id);
    expect(repeatRowOf(client, id)?.value).toBe("RRULE:FREQ=WEEKLY");
    expect(repeatRowOf(client, id)?.metadata).toMatchObject({
      exdates: ["2026-10-12", "2026-10-19"],
    });
  });
});

describe("multi-day spans (the datetime-range ruling)", () => {
  it("an endDate-carrying value covers every day of the span in the read model", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Offsite", "2026-10-05");
    // Turn the plain value into a span: start 10-05, end 10-08.
    const row = dateRowOf(client, id)!;
    await client.setProperty(id, row.propertySchemaId, row.value, row.idx ?? 0, {
      endDate: "2026-10-08",
    });

    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, "2026-10-06")).toContain(id);
    expect(eventIdsOf(client, "2026-10-07")).toContain(id);
    expect(eventIdsOf(client, "2026-10-08")).toContain(id);
    expect(eventIdsOf(client, "2026-10-09")).not.toContain(id);
  });

  it("a same-day or backwards endDate reads as a plain single-day value", async () => {
    const client = await seedClient();
    const id = await createWeekly(client, "Offsite", "2026-10-05");
    const row = dateRowOf(client, id)!;
    await client.setProperty(id, row.propertySchemaId, row.value, row.idx ?? 0, {
      endDate: "2026-10-05",
    });
    expect(spannedRowsOf(client)).toHaveLength(0);
    expect(eventIdsOf(client, "2026-10-05")).toContain(id);
    expect(eventIdsOf(client, "2026-10-06")).not.toContain(id);
  });
});
