/**
 * task-vectors — the shared task-semantics golden vectors
 * (packages/domain/vectors/task-semantics.json, the SCHEMA.md "Task
 * management" contract) run against the TypeScript reference: the hub's
 * section ASTs (the driving-day rule, the closed-set exclusion), the
 * extracted Projects-group derivation, the reminder-moment derivation, the
 * one-tap postpone eligibility + write, and the shared close/reopen command
 * (status + Closed stamp in ONE undo batch, the checkbox and the direct
 * Status selection producing identical batches). The GTK suite consumes the
 * same bytes — a semantic change lands in the vectors first and both suites
 * stay green on them.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

// The shared golden vectors (the `?raw` import rides vite's raw-loader —
// node:fs is shimmed out of the web bundle, and the JSON must stay the
// single language-independent source both reference suites read).
import vectorsRaw from "../../../packages/domain/vectors/task-semantics.json?raw";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { newEnvelope, type Envelope } from "@notees/protocol";
import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  TASK_CLOSED_STATUSES,
  completedOccurrencesOf,
  dayNodeId,
} from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { keyedMemoryRelay } from "./keyed-relay.js";
import {
  postponeTaskToTomorrow,
  setTaskDone,
  taskPostponeTargetOf,
  taskStatusLabel,
} from "../src/features/calendar/calendarRows.js";
import { scheduledIsoOf } from "../src/features/calendar/calendarViewUtils.js";
import {
  taskReminderMomentOf,
  type TaskReminderFacts,
} from "../src/features/calendar/taskReminders.js";
import { repeatFactsOfNode } from "../src/features/calendar/repeatProperty.js";
import { ensureTaskFamily } from "../src/features/classview/taskFamily.js";
import { PROJECT_NONE_ID, taskProjectContexts } from "../src/features/classview/taskProjects.js";
import { TASK_SECTIONS } from "../src/features/classview/taskSections.js";

const WS = "0192a000-0000-7000-8000-0000000000f1";
const ACTOR = "0192a000-0000-7000-8000-0000000000f2";
const DEVICE = "test-device";

// --- the vector file ---------------------------------------------------------

interface VectorDateValue {
  date?: string;
  time?: string;
  start?: { date: string; time?: string };
  end?: { date: string; time?: string };
}

interface TaskVector {
  id: string;
  status: string | null;
  scheduled: VectorDateValue | null;
  deadline: VectorDateValue | null;
  repeat: string | null;
  repeatMetadata: Record<string, unknown> | null;
  projects: string[];
  rootPage: "page" | "project-page" | "date-chain" | null;
  expect: {
    closed: boolean;
    drivingDate: string | null;
    sections: string[];
    review: boolean;
    reminder: { kind: string; dayIso: string; time: string; allDay: boolean } | null;
    postpone: { eligible: boolean; time?: string | null; resultDate?: string };
    project: { kind: "explicit" | "rootPage" | "none" | "excluded"; id?: string };
  };
}

interface CloseReopenCase {
  name: string;
  priorStatus: string | null;
  priorStamp: boolean;
  gesture: { kind: "checkbox"; done: boolean } | { kind: "status"; target: string };
  expect: { status: string; stamp: "stamped" | "cleared" | "kept" | "absent" };
}

interface VectorFile {
  clock: { today: string; now: string };
  allDayReminderTime: string;
  tasks: TaskVector[];
  closeReopen: {
    stampClock: { date: string; time: string };
    priorStamp: { date: string; time: string };
    cases: CloseReopenCase[];
  };
}

const VECTORS = JSON.parse(vectorsRaw) as VectorFile;

const TODAY = VECTORS.clock.today;

// --- harness (the day-features/task-closed-date pattern) ---------------------

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.useRealTimers();
});

function seedEnvelope(
  opType: string,
  payload: Record<string, unknown>,
  affected: string[],
): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: DEVICE,
    client: "seed",
    hlc: { physical: 1, logical: 0 },
    affectedNodeIds: affected,
    opType,
    payload,
  });
}

function seededRelay(): Promise<MemoryRelay> {
  return keyedMemoryRelay([
    seedEnvelope(
      "class.create",
      { classId: SYSTEM_CLASS_UUIDS.task, contentAst: [{ type: "text", text: "task" }] },
      [SYSTEM_CLASS_UUIDS.task],
    ),
    seedEnvelope(
      "class.create",
      { classId: SYSTEM_CLASS_UUIDS.day, contentAst: [{ type: "text", text: "day" }] },
      [SYSTEM_CLASS_UUIDS.day],
    ),
    seedEnvelope(
      "class.create",
      { classId: SYSTEM_CLASS_UUIDS.month, contentAst: [{ type: "text", text: "month" }] },
      [SYSTEM_CLASS_UUIDS.month],
    ),
    seedEnvelope(
      "class.create",
      { classId: SYSTEM_CLASS_UUIDS.year, contentAst: [{ type: "text", text: "year" }] },
      [SYSTEM_CLASS_UUIDS.year],
    ),
    seedEnvelope(
      "class.create",
      { classId: SYSTEM_CLASS_UUIDS.project, contentAst: [{ type: "text", text: "project" }] },
      [SYSTEM_CLASS_UUIDS.project],
    ),
  ]);
}

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(await seededRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  await ensureTaskFamily(client);
  return client;
}

function statusSchemaOf(client: WorkspaceClient) {
  return client.listPropertySchemas().find((s) => s.id === SYSTEM_PROPERTY_UUIDS.taskStatus);
}

function statusOptionId(client: WorkspaceClient, label: string): string {
  const schema = statusSchemaOf(client)!;
  return schema.options!.find((option) => option.label === label)!.id;
}

function statusLabelOf(client: WorkspaceClient, id: string): string | null {
  return taskStatusLabel(
    statusSchemaOf(client),
    client
      .getPropertyRowShells(id)
      .find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskStatus)?.value,
  );
}

function closedValueOf(client: WorkspaceClient, id: string): unknown {
  return (
    client
      .getPropertyRowShells(id)
      .find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskClosedDate)?.value ?? null
  );
}

/** Materialize one vector date value through the client's datetime writer. */
async function writeDateValue(
  client: WorkspaceClient,
  id: string,
  schemaId: string,
  value: VectorDateValue,
): Promise<void> {
  if (value.start !== undefined || value.end !== undefined) {
    await client.setDatetimeProperty(id, schemaId, {
      start: value.start !== undefined ? { iso: value.start.date } : null,
      end: value.end !== undefined ? { iso: value.end.date } : null,
    });
    return;
  }
  await client.setDatetimeProperty(id, schemaId, {
    iso: value.date!,
    ...(value.time !== undefined ? { time: value.time } : {}),
  });
}

/** The reminder facts off the client's sync reads (the useTaskReminders builder). */
function reminderFactsOf(client: WorkspaceClient, id: string): TaskReminderFacts {
  const facts = repeatFactsOfNode(client, id);
  const props = client.getPropertyRowShells(id);
  const scheduledValue =
    props.find((prop) => prop.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskScheduled)?.value ?? null;
  const deadlineValue =
    props.find((prop) => prop.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskDeadline)?.value ?? null;
  const statusLabel = statusLabelOf(client, id);
  return {
    taskId: id,
    closed: statusLabel !== null && TASK_CLOSED_STATUSES.has(statusLabel as "Done" | "Cancelled"),
    scheduledValue,
    deadlineValue,
    scheduledIso: scheduledIsoOf(scheduledValue),
    deadlineIso: scheduledIsoOf(deadlineValue),
    repeat: facts?.rule ?? null,
    completedOccurrences: facts === null ? [] : completedOccurrencesOf(facts.row.metadata),
  };
}

// --- the section/reminder/postpone/project vectors ---------------------------

describe("task-semantics vectors (the hub reference)", () => {
  it("every fixture task lands in the expected sections and follows the display/reminder/postpone/project contract", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${VECTORS.clock.now}:00`));
    const client = await seedClient();

    // The named project + root pages the fixtures reference.
    const projectIds = new Map<string, string>();
    for (const name of new Set(VECTORS.tasks.flatMap((task) => task.projects))) {
      projectIds.set(
        name,
        await client.createObject({ isEmbedded: false, name, classIds: [SYSTEM_CLASS_UUIDS.project] }),
      );
    }
    await client.ensureDateChain(TODAY);

    const taskIds = new Map<string, string>();
    const rootPageIds = new Map<string, string>();
    for (const vector of VECTORS.tasks) {
      let parentId: string | undefined;
      if (vector.rootPage === "page" || vector.rootPage === "project-page") {
        let pageId = rootPageIds.get(vector.id);
        if (pageId === undefined) {
          pageId = await client.createObject({
            isEmbedded: false,
            name: `Root of ${vector.id}`,
            // Only a root carrying the project class is a project context;
            // a plain page root names no project (SCHEMA.md "Task
            // management" — the Projects group lists project-classed
            // nodes only).
            ...(vector.rootPage === "project-page"
              ? { classIds: [SYSTEM_CLASS_UUIDS.project] }
              : {}),
          });
          rootPageIds.set(vector.id, pageId);
        }
        parentId = pageId;
      } else if (vector.rootPage === "date-chain") {
        parentId = dayNodeId(TODAY);
      }
      const id = await client.createObject({
        isEmbedded: parentId !== undefined,
        name: vector.id,
        classIds: [SYSTEM_CLASS_UUIDS.task],
        ...(parentId !== undefined ? { parentId } : {}),
      });
      taskIds.set(vector.id, id);
      if (vector.status !== null) {
        await client.setProperty(id, SYSTEM_PROPERTY_UUIDS.taskStatus, statusOptionId(client, vector.status), 0);
      }
      if (vector.scheduled !== null) {
        await writeDateValue(client, id, SYSTEM_PROPERTY_UUIDS.taskScheduled, vector.scheduled);
      }
      if (vector.deadline !== null) {
        await writeDateValue(client, id, SYSTEM_PROPERTY_UUIDS.taskDeadline, vector.deadline);
      }
      if (vector.repeat !== null) {
        await client.setProperty(
          id,
          SYSTEM_PROPERTY_UUIDS.repeat,
          vector.repeat,
          0,
          vector.repeatMetadata ?? undefined,
        );
      }
      for (const project of vector.projects) {
        await client.setProperty(id, SYSTEM_PROPERTY_UUIDS.project, { nodeId: projectIds.get(project)! }, 0);
      }
    }

    // The five section ASTs, run ONCE over the fixture set with the injected
    // clock (the `{today}` placeholders resolve against it).
    const sectionIdSets = new Map<string, Set<string>>();
    for (const def of TASK_SECTIONS) {
      const result = client.runQueryAst(def.ast, { now: new Date(`${VECTORS.clock.now}:00`) });
      sectionIdSets.set(def.id, new Set(result.ids));
    }

    // The Projects-group derivation (the extracted hub read).
    const memberItems = client.getClassMembers(SYSTEM_CLASS_UUIDS.task).map((node) => ({ node }));
    const { byProject } = taskProjectContexts(client, memberItems);

    for (const vector of VECTORS.tasks) {
      const id = taskIds.get(vector.id)!;

      // Closed set + driving day (the earliest of the two date days).
      expect(statusLabelOf(client, id) !== null && TASK_CLOSED_STATUSES.has(statusLabelOf(client, id) as "Done"), vector.id).toBe(
        vector.expect.closed,
      );
      const props = client.getPropertyRowShells(id);
      const days = [
        scheduledIsoOf(props.find((p) => p.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskScheduled)?.value),
        scheduledIsoOf(props.find((p) => p.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskDeadline)?.value),
      ].filter((day): day is string => day !== null);
      const driving = days.length === 0 ? null : days.sort()[0]!;
      expect(driving, vector.id).toBe(vector.expect.drivingDate);

      // Section membership — the exact fixture-node sets.
      const actualSections = TASK_SECTIONS.filter((def) => sectionIdSets.get(def.id)!.has(id)).map(
        (def) => def.id,
      );
      expect(actualSections.sort(), vector.id).toEqual([...vector.expect.sections].sort());

      // The Review queue: open ∧ non-recurring ∧ driving day past.
      const inReview = sectionIdSets.get("overdue")!.has(id) && repeatFactsOfNode(client, id) === null;
      expect(inReview, vector.id).toBe(vector.expect.review);

      // The reminder moment.
      const moment = taskReminderMomentOf(reminderFactsOf(client, id), TODAY, VECTORS.allDayReminderTime);
      if (vector.expect.reminder === null) {
        expect(moment, vector.id).toBeNull();
      } else {
        expect(moment, vector.id).toMatchObject(vector.expect.reminder);
      }

      // The Projects bucket.
      const buckets = [...byProject.entries()].filter(([, ids]) => ids.has(id)).map(([project]) => project);
      if (vector.expect.project.kind === "excluded") {
        expect(buckets, vector.id).toEqual([]);
      } else if (vector.expect.project.kind === "explicit") {
        expect(buckets, vector.id).toEqual([projectIds.get(vector.expect.project.id!)!]);
      } else if (vector.expect.project.kind === "rootPage") {
        expect(buckets, vector.id).toEqual([rootPageIds.get(vector.id)!]);
      } else {
        expect(buckets, vector.id).toEqual([PROJECT_NONE_ID]);
      }

      // Postpone: the eligibility read, then the write (LAST — it mutates).
      const target = taskPostponeTargetOf(client, id);
      if (!vector.expect.postpone.eligible) {
        expect(target, vector.id).toBeNull();
      } else {
        expect(target, vector.id).toEqual({ time: vector.expect.postpone.time ?? null });
        expect(await postponeTaskToTomorrow(client, id), vector.id).toBe(true);
        const scheduled = client
          .getPropertyRowShells(id)
          .find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskScheduled)?.value;
        expect(scheduledIsoOf(scheduled), vector.id).toBe(vector.expect.postpone.resultDate);
        const time =
          typeof scheduled === "object" && scheduled !== null
            ? ((scheduled as { time?: string }).time ?? null)
            : null;
        expect(time, vector.id).toBe(vector.expect.postpone.time ?? null);
      }
    }
  });
});

// --- the close/reopen vectors -------------------------------------------------

describe("close/reopen vectors (the shared command)", () => {
  it("every gesture writes the expected status + Closed stamp as ONE undo batch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { stampClock, priorStamp } = VECTORS.closeReopen;
    const stampValue = { nodeId: dayNodeId(stampClock.date), time: stampClock.time };
    const priorStampValue = { nodeId: dayNodeId(priorStamp.date), time: priorStamp.time };

    for (const vector of VECTORS.closeReopen.cases) {
      vi.setSystemTime(new Date(`${stampClock.date}T${stampClock.time}:00`));
      const client = await seedClient();
      const id = await client.createObject({
        isEmbedded: false,
        name: vector.name,
        classIds: [SYSTEM_CLASS_UUIDS.task],
      });

      // The prior state: an authored status, and for priorStamp cases the
      // Closed stamp as an EARLIER transition would have left it.
      if (vector.priorStamp) {
        vi.setSystemTime(new Date(`${priorStamp.date}T${priorStamp.time}:00`));
        await client.setProperty(
          id,
          SYSTEM_PROPERTY_UUIDS.taskStatus,
          statusOptionId(client, vector.priorStatus ?? "Done"),
          0,
        );
        vi.setSystemTime(new Date(`${stampClock.date}T${stampClock.time}:00`));
      } else if (vector.priorStatus !== null) {
        await client.setProperty(
          id,
          SYSTEM_PROPERTY_UUIDS.taskStatus,
          statusOptionId(client, vector.priorStatus),
          0,
        );
      }

      // The gesture — the checkbox and the direct Status selection ride the
      // SAME write seam (the client's taskStatus write auto-maintains Closed).
      if (vector.gesture.kind === "checkbox") {
        await setTaskDone(client, statusSchemaOf(client), id, vector.gesture.done);
      } else {
        const row = client
          .getPropertyRowShells(id)
          .find((entry) => entry.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskStatus);
        await client.setProperty(
          id,
          SYSTEM_PROPERTY_UUIDS.taskStatus,
          statusOptionId(client, vector.gesture.target),
          row?.idx ?? 0,
        );
      }

      // The batch outcome.
      expect(statusLabelOf(client, id), vector.name).toBe(vector.expect.status);
      if (vector.expect.stamp === "stamped") {
        expect(closedValueOf(client, id), vector.name).toEqual(stampValue);
      } else if (vector.expect.stamp === "kept") {
        expect(closedValueOf(client, id), vector.name).toEqual(priorStampValue);
      } else {
        expect(closedValueOf(client, id), vector.name).toBeNull();
      }

      // ONE undo entry reverts the gesture whole: the status returns to the
      // prior state and the stamp to the prior stamp.
      expect(await client.undo(), vector.name).toBe(true);
      expect(statusLabelOf(client, id), vector.name).toBe(vector.priorStatus ?? "Pending");
      expect(closedValueOf(client, id), vector.name).toEqual(
        vector.priorStamp ? priorStampValue : null,
      );
    }
  });
});
