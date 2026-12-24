/**
 * Dates & daily-notes feature tests (day-page branch, bucketed
 * tasks, date bars, Ctrl+Shift+T, calendar breadth):
 *
 *  - pure helpers: weekDaysOfIso, isoOfDateParts, scheduledIsoOf.
 *  - openTodayKeyHandler: the Ctrl/Cmd+Shift+T chord (text-field guard).
 *  - PageView day branch: the DayPageHeader (weekday line above the title,
 *    the Today pill when the day is today, the Week-N flag after the
 *    dateFormat-formatted title; the ±1-day date bar is gone), the three
 *    lazy sections (hidden when empty, rows only after expand, the
 *    done-toggle write), embedded suppression.
 *  - The Tasks hub's master–detail surface over HubView nav=tasks: the
 *    section panel (Overdue/Today/Upcoming/Unscheduled — closed tasks
 *    excluded by every section's filter), the section ASTs (the
 *    driving-day rule), the status-icon close, the device-local panel toggle.
 *  - CalendarView breadth: event blocks mark the days that carry them.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { newEnvelope, type Envelope } from "@notees/protocol";
import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  dayNodeId,
  parseDateNodeId,
} from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { keyedMemoryRelay } from "./keyed-relay.js";
import { PageView } from "../src/ui/PageView.js";
import { HubView } from "../src/ui/app/HubView.js";
import { openTodayKeyHandler } from "../src/ui/app/keymap.js";
import { CalendarView } from "../src/features/calendar/CalendarView.js";
import {
  addDaysIso,
  isoOfDateParts,
  scheduledIsoOf,
  todayIsoLocal,
  weekDaysOfIso,
  weekdayLabel,
} from "../src/features/calendar/calendarViewUtils.js";
import { DayStepper } from "../src/features/calendar/DayPageHeader.js";
import { ensureTaskFamily } from "../src/features/classview/taskFamily.js";

const WS = "0192a000-0000-7000-8000-0000000000d1";
const ACTOR = "0192a000-0000-7000-8000-0000000000d2";
const DEVICE = "test-device";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  // jsdom lacks ResizeObserver; CalendarView's Tabs.List uses it.
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
});

/** Flush the microtasks an async client write runs on. */
async function flushWrites(): Promise<void> {
  await act(async () => {});
}

/** Server-style seed op the relay holds before the client bootstraps. */
type SeedPayload = { [key: string]: unknown };

function seedEnvelope(
  opType: string,
  payload: SeedPayload,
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

function seedClass(classId: string, name: string): Envelope {
  return seedEnvelope(
    "class.create",
    { classId, contentAst: [{ type: "text", text: name }] },
    [classId],
  );
}

/** A real workspace is server-seeded: task + date-chain system classes. */
function seededRelay(): Promise<MemoryRelay> {
  return keyedMemoryRelay([
    seedClass(SYSTEM_CLASS_UUIDS.task, "task"),
    seedClass(SYSTEM_CLASS_UUIDS.day, "day"),
    seedClass(SYSTEM_CLASS_UUIDS.month, "month"),
    seedClass(SYSTEM_CLASS_UUIDS.year, "year"),
  ]);
}

async function seedClient(relay?: MemoryRelay): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(relay ?? (await seededRelay())),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

/** The authored status schema + option-id resolver (after ensureTaskFamily). */
async function taskStatus(client: WorkspaceClient) {
  await ensureTaskFamily(client);
  const status = client
    .listPropertySchemas()
    .find((schema) => schema.id === SYSTEM_PROPERTY_UUIDS.taskStatus)!;
  return {
    schema: status,
    optionId: (label: string) => status.options!.find((option) => option.label === label)!.id,
  };
}

/** A task-classed page named `name`, optionally scheduled/deadlined/done. */
async function createTask(
  client: WorkspaceClient,
  name: string,
  opts: { scheduled?: string; deadline?: string; done?: boolean; priority?: string } = {},
): Promise<string> {
  const id = await client.createObject({
    isEmbedded: false,
    name,
    classIds: [SYSTEM_CLASS_UUIDS.task],
  });
  if (opts.scheduled !== undefined) {
    await client.setDatetimeProperty(id, SYSTEM_PROPERTY_UUIDS.taskScheduled, { iso: opts.scheduled });
  }
  if (opts.deadline !== undefined) {
    await client.setDatetimeProperty(id, SYSTEM_PROPERTY_UUIDS.taskDeadline, { iso: opts.deadline });
  }
  if (opts.priority !== undefined) {
    const priority = client
      .listPropertySchemas()
      .find((schema) => schema.id === SYSTEM_PROPERTY_UUIDS.taskPriority)!;
    await client.setProperty(
      id,
      priority.id,
      priority.options!.find((option) => option.label === opts.priority)!.id,
    );
  }
  if (opts.done === true) {
    const { schema, optionId } = await taskStatus(client);
    await client.setProperty(id, schema.id, optionId("Done"));
  }
  return id;
}

/** A titled class with a date-typed binding, and one instance dated `iso`. */
async function createDatedMeeting(
  client: WorkspaceClient,
  name: string,
  iso: string,
): Promise<string> {
  const schemaId = await client.createPropertySchema({ name: "When", type: "datetime" });
  const classId = await client.createClass("meeting");
  await client.updateObject(classId, { contentAst: [{ type: "text", text: "meeting" }] });
  // The event family: the calendar's events element lists event-family
  // nodes. The event root may be absent from this spec's seed — author it
  // at its reserved id first (the ensureTaskFamily precedent).
  if (client.getNodeRaw(SYSTEM_CLASS_UUIDS.event) === undefined) {
    await client.createClass("event", { id: SYSTEM_CLASS_UUIDS.event });
  }
  await client.setClassExtends(classId, [SYSTEM_CLASS_UUIDS.event]);
  await client.setClassProperty(classId, schemaId, {});
  const id = await client.createObject({ isEmbedded: false, name, classIds: [classId] });
  await client.setDatetimeProperty(id, schemaId, { iso });
  return id;
}

/** The grid CELL (background click selects) for the given day of month —
    the day-NUMBER is the open-page affordance, not the selection. */
function dayCell(container: HTMLElement, dayNumber: string): HTMLElement {
  const suffix = `-${dayNumber.padStart(2, "0")}`;
  const matches = Array.from(
    container.querySelectorAll(`.cal-grid__cell[data-day$="${suffix}"]`),
  );
  const cell =
    matches.find((el) => !el.classList.contains("cal-grid__cell--outside")) ?? matches[0];
  expect(cell, `day cell ${dayNumber}`).toBeDefined();
  return cell as HTMLElement;
}

/**
 * The day-page aggregation sections wrapper — section queries scope to it:
 * the page footer's Created/Updated stamps also match loose name regexes.
 */
function daySections(): HTMLElement {
  const el = document.querySelector(".day-page-sections");
  expect(el, "day-page sections wrapper").not.toBeNull();
  return el as HTMLElement;
}

// --- pure helpers --------------------------------------------------------------

describe("calendarViewUtils day helpers", () => {
  it("isoOfDateParts round-trips with the deterministic id parse", () => {
    const iso = "2026-06-15";
    const parsed = parseDateNodeId(dayNodeId(iso));
    expect(parsed).not.toBeNull();
    expect(isoOfDateParts(parsed!)).toBe(iso);
  });

  it("scheduledIsoOf resolves day-precision refs only", () => {
    expect(scheduledIsoOf({ nodeId: dayNodeId("2026-06-15") })).toBe("2026-06-15");
    expect(
      scheduledIsoOf({ nodeId: "00000000-0000-0000-00aa-202606000000" }),
    ).toBeNull();
    expect(scheduledIsoOf({ nodeId: "not-a-date" })).toBeNull();
    expect(scheduledIsoOf("2026-06-15")).toBeNull();
    expect(scheduledIsoOf(undefined)).toBeNull();
  });

  it("weekDaysOfIso returns the containing week, honoring the first day", () => {
    // is a Sunday.
    const monFirst = weekDaysOfIso("2026-10-04", 1);
    expect(monFirst).toEqual([
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
      "2026-10-01",
      "2026-10-02",
      "2026-10-03",
      "2026-10-04",
    ]);
    const sunFirst = weekDaysOfIso("2026-10-04", 0);
    expect(sunFirst[0]).toBe("2026-10-04");
    expect(sunFirst).toHaveLength(7);
  });

});

// --- #8 Ctrl+Shift+T -------------------------------------------------------------

describe("openTodayKeyHandler (Ctrl/Cmd+Shift+T)", () => {
  function press(init: KeyboardEventInit & { key: string }) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    document.dispatchEvent(event);
    return event;
  }

  it("opens today's day page via the ensure-chain read", async () => {
    const ensureDateChain = vi.fn(async (iso: string) => {
      expect(iso).toBe(todayIsoLocal());
      return { year: "y", month: "m", day: dayNodeId(iso) };
    });
    const openPage = vi.fn();
    const handler = openTodayKeyHandler({
      client: () => ({ ensureDateChain }) as never,
      openPage,
    });
    document.addEventListener("keydown", handler);
    try {
      const event = press({ key: "T", ctrlKey: true, shiftKey: true });
      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => expect(openPage).toHaveBeenCalledWith(dayNodeId(todayIsoLocal())));
    } finally {
      document.removeEventListener("keydown", handler);
    }
  });

  it("ignores the keystroke inside text fields and without the chord", async () => {
    const ensureDateChain = vi.fn();
    const openPage = vi.fn();
    const handler = openTodayKeyHandler({
      client: () => ({ ensureDateChain }) as never,
      openPage,
    });
    document.addEventListener("keydown", handler);
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      // The full chord aimed at a text field: kept for the editor.
      const fieldEvent = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "T",
        ctrlKey: true,
        shiftKey: true,
      });
      input.dispatchEvent(fieldEvent);
      expect(fieldEvent.defaultPrevented).toBe(false);
      // Plain "t" (no modifiers) on the document: not the chord.
      press({ key: "t" });
      press({ key: "t", shiftKey: true });
      await flushWrites();
      expect(ensureDateChain).not.toHaveBeenCalled();
      expect(openPage).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", handler);
      input.remove();
    }
  });
});

// --- #4/#7/#15 the day-page branch ------------------------------------------------

describe("PageView day branch", () => {
  it("renders the DayPageHeader: weekday flag above the date title, the Week flag after it — the stepping lives in the top bar now", async () => {
    const client = await seedClient();
    const iso = "2026-06-15";
    const { day } = await client.ensureDateChain(iso);
    await flushWrites();

    const { container } = render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} />);

    // The ‹ / › stepping moved to the MAIN TOP BAR (DayStepper); the header
    // stays the date's own chrome.
    expect(screen.queryByRole("button", { name: "Previous day" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next day" })).toBeNull();

    // The header IS the date header: the weekday flag rides a small line
    // above the title; the title is the user's dateFormat-formatted date
    // with the ISO week flag after it.
    const header = container.querySelector(".day-page-header") as HTMLElement;
    expect(header).not.toBeNull();
    expect(within(header).getByText(weekdayLabel(iso))).not.toBeNull();
    const heading = within(header).getByRole("heading", { level: 1 });
    expect(heading.textContent).toContain("2026-06-15"); // default YYYY-MM-DD
    expect(within(heading).getByText("Week 25")).not.toBeNull();
    // The "Today" PILL rides the flags line only when the day IS today
    // (the stepping bar's Today BUTTON is separate chrome).
    expect(header.querySelector(".day-page-header__today")).toBeNull();
  });

  it("renders the Today pill on today's day page", async () => {
    const client = await seedClient();
    const { day } = await client.ensureDateChain(todayIsoLocal());
    await flushWrites();

    const { container } = render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} />);
    const header = container.querySelector(".day-page-header") as HTMLElement;
    expect(header).not.toBeNull();
    // The Today PILL rides the flags; the Today BUTTON hides on today itself.
    expect(within(header).getByText("Today")).not.toBeNull();
    expect(within(header).queryByRole("button", { name: "Jump to today" })).toBeNull();
  });

  it("the DayStepper: chevrons around the bordered Today, stepping one day either side", async () => {
    const onNavigate = vi.fn();
    render(<DayStepper iso="2026-06-15" onNavigateDay={onNavigate} />);

    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(onNavigate).toHaveBeenLastCalledWith("2026-06-14");
    fireEvent.click(screen.getByRole("button", { name: "Next day" }));
    expect(onNavigate).toHaveBeenLastCalledWith("2026-06-16");
    fireEvent.click(screen.getByRole("button", { name: "Jump to today" }));
    expect(onNavigate).toHaveBeenLastCalledWith(todayIsoLocal());
    // Today is the BORDERED variant between the ghost chevrons — and stays
    // visible on today itself (the calendar navigator's register).
    const today = within(screen.getByRole("group", { name: "Day navigation" }));
    const todayButton = today.getByRole("button", { name: "Jump to today" });
    expect(todayButton.className).toContain("btn--outline");
    render(<DayStepper iso={todayIsoLocal()} onNavigateDay={vi.fn()} />);
    expect(screen.getAllByRole("button", { name: "Jump to today" }).length).toBeGreaterThan(0);
  });

  it("hides all three sections on an empty day page", async () => {
    const client = await seedClient();
    const { day } = await client.ensureDateChain("2026-06-15");
    await flushWrites();

    render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} />);
    await flushWrites();
    const sections = within(daySections());
    expect(sections.queryByRole("button", { name: /^tasks( \d+)?$/i })).toBeNull();
    expect(sections.queryByRole("button", { name: /dated/i })).toBeNull();
    expect(sections.queryByRole("button", { name: /created/i })).toBeNull();
    // The day header still renders (it is chrome, not an aggregation)…
    expect(screen.getByText(weekdayLabel("2026-06-15"))).toBeDefined();
    // …and the deleted date bar's stepping buttons stay gone.
    // The stepping lives in the main top bar (DayStepper) — not in the
    // page chrome.
    expect(screen.queryByRole("button", { name: "Previous day" })).toBeNull();
  });

  it("shows the Tasks section lazily and the done-toggle writes the status", async () => {
    const client = await seedClient();
    const iso = "2026-06-15";
    const { day } = await client.ensureDateChain(iso);
    const { schema, optionId } = await taskStatus(client);
    const taskId = await createTask(client, "Water the plants", { scheduled: iso });
    await flushWrites();

    render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} />);
    const toggle = within(daySections()).getByRole("button", { name: /^tasks( \d+)?$/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Lazy: no rows while collapsed. (Scope to the day sections: the
    // page-level backlinks strip loads on mount and lists the task too —
    // its scheduled date backlinks the day page.)
    expect(within(daySections()).queryByText("Water the plants")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(within(daySections()).getByText("Water the plants")).toBeDefined(),
    );

    fireEvent.click(within(daySections()).getByRole("checkbox", { name: "Mark task done" }));
    await flushWrites();
    await waitFor(() => {
      const value = client
        .getEffectiveProperties(taskId)
        .find((entry) => entry.propertySchemaId === schema.id)?.value;
      expect(value).toBe(optionId("Done"));
    });
    // The row leaves the open partition after the write lands (the backlinks
    // strip still lists it — the scheduled date edge is untouched by the
    // status write).
    await waitFor(() =>
      expect(within(daySections()).queryByText("Water the plants")).toBeNull(),
    );
  });

  it("lists overdue tasks on today's Tasks section only — past and future day pages carry no Overdue bucket", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    const { day: todayDay } = await client.ensureDateChain(today);
    const { day: futureDay } = await client.ensureDateChain(addDaysIso(today, 4));
    const { day: pastDay } = await client.ensureDateChain(addDaysIso(today, -4));
    await taskStatus(client);
    await createTask(client, "Slipped task", { scheduled: addDaysIso(today, -1) });
    await flushWrites();

    // Today: the Tasks section exists and, expanded, lists the slipped task
    // under Overdue.
    const todayView = render(<PageView client={client} pageId={todayDay} onOpenPage={vi.fn()} />);
    fireEvent.click(within(daySections()).getByRole("button", { name: /^tasks( \d+)?$/i }));
    await waitFor(() => expect(within(daySections()).getByText("Slipped task")).toBeDefined());
    todayView.unmount();

    // A FUTURE day page (the journal-feed bug): the overdue bucket must not
    // repeat — with nothing scheduled on that day the Tasks section hides
    // entirely.
    const futureView = render(<PageView client={client} pageId={futureDay} onOpenPage={vi.fn()} />);
    await flushWrites();
    expect(within(daySections()).queryByRole("button", { name: /^tasks( \d+)?$/i })).toBeNull();
    futureView.unmount();

    // A PAST day page: same — overdue is today's register, not history's.
    render(<PageView client={client} pageId={pastDay} onOpenPage={vi.fn()} />);
    await flushWrites();
    expect(within(daySections()).queryByRole("button", { name: /^tasks( \d+)?$/i })).toBeNull();
  });

  it("shows the Dated section from the backlink set, tasks excluded", async () => {
    const client = await seedClient();
    const iso = "2026-06-15";
    const { day } = await client.ensureDateChain(iso);
    await createDatedMeeting(client, "Sync with Ada", iso);
    await createTask(client, "Task dated same day", { scheduled: iso });
    await flushWrites();

    render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} />);
    const toggle = within(daySections()).getByRole("button", { name: /dated/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    // Scope to the opened Dated section: the mount-loaded backlinks strip
    // lists both rows too (the dated objects backlink the day page).
    const dated = toggle.closest("section") as HTMLElement;
    await waitFor(() => expect(within(dated).getByText("Sync with Ada")).toBeDefined());
    // Tasks carry their own section — never a Dated row.
    expect(within(dated).queryByText("Task dated same day")).toBeNull();
  });

  it("shows the Created section for today, chain nodes excluded", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "Fresh today" });
    const { day } = await client.ensureDateChain(todayIsoLocal());
    await flushWrites();

    render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} />);
    // The async count query lands, then the section appears.
    const toggle = await within(daySections()).findByRole(
      "button",
      { name: /created/i },
      { timeout: 3000 },
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByText("Fresh today")).toBeDefined());
  });

  it("renders the date header and the sections when embedded", async () => {
    const client = await seedClient();
    const iso = "2026-06-15";
    const { day } = await client.ensureDateChain(iso);
    await taskStatus(client);
    await createTask(client, "Embedded task", { scheduled: iso });
    await flushWrites();

    render(<PageView client={client} pageId={day} onOpenPage={vi.fn()} embedded />);
    await flushWrites();
    // Embedded day entries wear the date header too (the journal date-header
    // register: weekday, Today flag, ISO week on every day page) — and still
    // carry the day sections: the journal feed IS the day-page context.
    expect(document.querySelector(".day-page-header")).not.toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^tasks( \d+)?$/i })).not.toBeNull(),
    );
  });
});

// --- #5 the bucketed tasks surface -------------------------------------------------

describe("Task sections (tasks hub)", () => {
  it("the section panel partitions the hub members — clicking a section scopes the collection, closed excluded everywhere", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    await taskStatus(client);
    await createTask(client, "Overdue task", { scheduled: addDaysIso(today, -1) });
    await createTask(client, "Today task", { scheduled: today });
    await createTask(client, "Future task", { scheduled: addDaysIso(today, 4) });
    await createTask(client, "Undated task");
    await createTask(client, "Done task", { scheduled: today, done: true });
    await flushWrites();

    render(<HubView client={client} nav="tasks" onOpenNode={vi.fn()} />);
    // The panel lists the unfiltered scope + the four date-based sweeps; a
    // fresh device opens on Today (the selected row is the panel's
    // aria-pressed button).
    const panel = within(await screen.findByLabelText("Task sections"));
    expect(panel.getByRole("button", { name: /^All tasks/ })).not.toBeNull();
    expect(panel.getByRole("button", { name: /^Today/ }).getAttribute("aria-pressed")).toBe("true");
    expect(panel.getByRole("button", { name: /^Overdue/ })).not.toBeNull();
    expect(panel.getByRole("button", { name: /^Upcoming/ })).not.toBeNull();
    expect(panel.getByRole("button", { name: /^Unscheduled/ })).not.toBeNull();
    // Today scoped: only the today task renders. The rows land with the
    // query run — findByText waits.
    expect(await screen.findByText("Today task")).toBeDefined();
    expect(screen.queryByText("Overdue task")).toBeNull();
    expect(screen.queryByText("Undated task")).toBeNull();
    // The closed task is excluded by every section's filter.
    expect(screen.queryByText("Done task")).toBeNull();

    fireEvent.click(panel.getByRole("button", { name: /^Overdue/ }));
    expect(await screen.findByText("Overdue task")).toBeDefined();
    expect(screen.queryByText("Today task")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: /^Upcoming/ }));
    expect(await screen.findByText("Future task")).toBeDefined();
    fireEvent.click(panel.getByRole("button", { name: /^Unscheduled/ }));
    expect(await screen.findByText("Undated task")).toBeDefined();
    // The All tasks scope is the hub's unfiltered reach — the closed task
    // lands there (the only section that lists it).
    fireEvent.click(panel.getByRole("button", { name: /^All tasks/ }));
    expect(await screen.findByText("Done task")).toBeDefined();
  });

  it("the section ASTs partition by the driving-day rule (earliest of scheduled/deadline), closed excluded", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    await taskStatus(client);
    const overdueScheduled = await createTask(client, "Overdue scheduled", { scheduled: addDaysIso(today, -1) });
    // The earliest-of rule: a FUTURE scheduled with a PAST deadline is overdue.
    const overdueDeadline = await createTask(client, "Overdue deadline", {
      scheduled: addDaysIso(today, 3),
      deadline: addDaysIso(today, -1),
    });
    const todayBoth = await createTask(client, "Today both", {
      scheduled: today,
      deadline: addDaysIso(today, 2),
    });
    const upcoming = await createTask(client, "Upcoming", { scheduled: addDaysIso(today, 2) });
    const unscheduled = await createTask(client, "Unscheduled");
    const done = await createTask(client, "Done", { scheduled: addDaysIso(today, -1), done: true });
    const cancelled = await createTask(client, "Cancelled", { scheduled: today });
    await client.setProperty(
      cancelled,
      SYSTEM_PROPERTY_UUIDS.taskStatus,
      client
        .listPropertySchemas()
        .find((schema) => schema.id === SYSTEM_PROPERTY_UUIDS.taskStatus)!
        .options!.find((option) => option.label === "Cancelled")!.id,
      0,
    );
    await flushWrites();

    const { TASK_SECTIONS } = await import("../src/features/classview/taskSections.js");
    const runSection = async (id: string): Promise<string[]> => {
      const def = TASK_SECTIONS.find((section) => section.id === id)!;
      const result = await client.runQueryAst(def.ast, { now: new Date(`${today}T12:00:00`) });
      return result.ids;
    };
    expect(await runSection("overdue")).toEqual(expect.arrayContaining([overdueScheduled, overdueDeadline]));
    expect(await runSection("today")).toEqual([todayBoth]);
    expect(await runSection("upcoming")).toEqual([upcoming]);
    expect(await runSection("unscheduled")).toEqual([unscheduled]);
    // Done AND Cancelled are excluded by every section's filter.
    for (const id of ["overdue", "today", "upcoming", "unscheduled"]) {
      expect(await runSection(id)).not.toContain(done);
      expect(await runSection(id)).not.toContain(cancelled);
    }
  });

  it("the status icon closes the task out of the section under your hands", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    const { schema, optionId } = await taskStatus(client);
    const id = await createTask(client, "Toggle me", { scheduled: today });
    await flushWrites();

    render(<HubView client={client} nav="tasks" onOpenNode={vi.fn()} />);
    // Today is the default scope — the row lands with the query run.
    expect(await screen.findByText("Toggle me")).toBeDefined();
    // The status bullet (the bullet display position) owns closing — the
    // done checkbox retired: open the status menu, pick Done.
    fireEvent.click(
      document.querySelector(`.nt-propicon[data-property-schema-id="${schema.id}"]`) as HTMLElement,
    );
    fireEvent.click(
      within(await screen.findByRole("menu", { name: "Status" })).getByRole("menuitem", { name: /Done/ }),
    );
    await flushWrites();
    await waitFor(() => {
      const value = client
        .getEffectiveProperties(id)
        .find((entry) => entry.propertySchemaId === schema.id)?.value;
      expect(value).toBe(optionId("Done"));
    });
    // The closed task leaves the sweep (the sections are the open-work
    // sweeps) — the row and the section badge converge on empty.
    await waitFor(() => {
      expect(screen.queryByText("Toggle me")).toBeNull();
    });
    expect(
      within(screen.getByLabelText("Task sections")).getByRole("button", { name: /^Today/ })
        .textContent,
    ).not.toContain("1");
  });

  it("the Projects group lists the tasks' project contexts — explicit property, project-classed root page, No project — and scopes the collection", async () => {
    const client = await seedClient();
    await taskStatus(client);
    // A task nested under a project-classed page (the containing-page
    // fallback counts only when the root carries the project class)…
    const alpha = await client.createObject({
      isEmbedded: false,
      name: "Alpha project",
      classIds: [SYSTEM_CLASS_UUIDS.project],
    });
    const nested = await client.createObject({
      isEmbedded: false,
      parentId: alpha,
      name: "Nested task",
      classIds: [SYSTEM_CLASS_UUIDS.task],
    });
    // …a task nested under a PLAIN page — outline placement, not membership:
    // it lands in "No project"…
    const note = await client.createObject({ isEmbedded: false, name: "Plain note" });
    await client.createObject({
      isEmbedded: false,
      parentId: note,
      name: "Buried task",
      classIds: [SYSTEM_CLASS_UUIDS.task],
    });
    // …a task linked through the explicit Project property (the property's
    // targetClassFilter demands a project-classed target)…
    const beta = await client.createObject({
      isEmbedded: false,
      name: "Beta project",
      classIds: [SYSTEM_CLASS_UUIDS.project],
    });
    const linked = await client.createObject({
      isEmbedded: false,
      name: "Linked task",
      classIds: [SYSTEM_CLASS_UUIDS.task],
    });
    await client.setProperty(linked, SYSTEM_PROPERTY_UUIDS.project, { nodeId: beta }, 0);
    // …and a task with no context at all.
    await client.createObject({
      isEmbedded: false,
      name: "Loose task",
      classIds: [SYSTEM_CLASS_UUIDS.task],
    });
    await flushWrites();

    render(<HubView client={client} nav="tasks" onOpenNode={vi.fn()} />);
    const panel = within(await screen.findByLabelText("Task sections"));
    // All three contexts list with their open-task counts.
    expect(panel.getByRole("button", { name: /^Alpha project/ })).not.toBeNull();
    expect(panel.getByRole("button", { name: /^Beta project/ })).not.toBeNull();
    expect(panel.getByRole("button", { name: /^No project/ })).not.toBeNull();

    // Clicking a project scopes the collection to its tasks alone.
    fireEvent.click(panel.getByRole("button", { name: /^Alpha project/ }));
    expect(await screen.findByText("Nested task")).toBeDefined();
    expect(screen.queryByText("Linked task")).toBeNull();
    expect(screen.queryByText("Loose task")).toBeNull();
    expect(screen.queryByText("Buried task")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: /^Beta project/ }));
    expect(await screen.findByText("Linked task")).toBeDefined();
    expect(screen.queryByText("Nested task")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: /^No project/ }));
    expect(await screen.findByText("Loose task")).toBeDefined();
    expect(await screen.findByText("Buried task")).toBeDefined();
    expect(screen.queryByText("Nested task")).toBeNull();

    // The sweeps keep working untouched beside the projects.
    fireEvent.click(panel.getByRole("button", { name: /^All tasks/ }));
    expect(await screen.findByText("Nested task")).toBeDefined();
    expect(await screen.findByText("Linked task")).toBeDefined();
    expect(await screen.findByText("Loose task")).toBeDefined();
  });

  it("the Projects group filters by title and collapses device-locally", async () => {
    const client = await seedClient();
    await taskStatus(client);
    for (const name of ["Alpaca venture", "Bamboo venture"]) {
      const page = await client.createObject({
        isEmbedded: false,
        name,
        classIds: [SYSTEM_CLASS_UUIDS.project],
      });
      await client.createObject({
        isEmbedded: false,
        parentId: page,
        name: `Task for ${name}`,
        classIds: [SYSTEM_CLASS_UUIDS.task],
      });
    }
    await flushWrites();

    render(<HubView client={client} nav="tasks" onOpenNode={vi.fn()} />);
    const panel = within(await screen.findByLabelText("Task sections"));
    fireEvent.change(panel.getByLabelText("Filter projects"), { target: { value: "alp" } });
    expect(panel.getByRole("button", { name: /^Alpaca venture/ })).not.toBeNull();
    expect(panel.queryByRole("button", { name: /^Bamboo venture/ })).toBeNull();
    fireEvent.change(panel.getByLabelText("Filter projects"), { target: { value: "" } });

    // Collapse hides the list and persists device-locally (never an op).
    fireEvent.click(panel.getByRole("button", { name: /^Projects/ }));
    expect(panel.queryByLabelText("Filter projects")).toBeNull();
    expect(window.localStorage.getItem("notees.settings.tasksHubProjectsCollapsed")).toBe(
      JSON.stringify(true),
    );
  });

  it("the section panel hides via the bar toggle, device-locally", async () => {
    const client = await seedClient();
    await taskStatus(client);
    await createTask(client, "Only task", { scheduled: todayIsoLocal() });
    await flushWrites();
    render(<HubView client={client} nav="tasks" onOpenNode={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: "Hide task sections" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("Task sections")).not.toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("Task sections")).toBeNull();
    expect(screen.getByRole("button", { name: "Show task sections" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    // The choice persists device-locally (never an op).
    expect(window.localStorage.getItem("notees.settings.tasksHubPanelCollapsed")).toBe(
      JSON.stringify(true),
    );
  });
});

// --- #5a the one-tap postpone -----------------------------------------------------

describe("postponeTaskToTomorrow (one-tap push)", () => {
  it("moves the scheduled point to tomorrow, preserving the clock time — one write", async () => {
    const { postponeTaskToTomorrow } = await import("../src/features/calendar/calendarRows.js");
    const { timeOfValue } = await import("../src/features/calendar/calendarViewUtils.js");
    const client = await seedClient();
    const today = todayIsoLocal();
    await taskStatus(client);
    const id = await createTask(client, "Timed", { scheduled: addDaysIso(today, -1) });
    await client.setDatetimeProperty(id, SYSTEM_PROPERTY_UUIDS.taskScheduled, {
      iso: addDaysIso(today, -1),
      time: "14:30",
    });
    await flushWrites();

    const moved = await postponeTaskToTomorrow(client, id);
    await flushWrites();
    expect(moved).toBe(true);
    const value = client
      .getPropertyRowShells(id)
      .find((prop) => prop.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskScheduled)?.value;
    expect(scheduledIsoOf(value)).toBe(addDaysIso(today, 1));
    expect(timeOfValue(value)).toBe("14:30");
  });

  it("refuses honestly: deadline-only, recurring, and range-scheduled tasks are not one-tap targets", async () => {
    const { postponeTaskToTomorrow, taskPostponeTargetOf } = await import(
      "../src/features/calendar/calendarRows.js"
    );
    const client = await seedClient();
    const today = todayIsoLocal();
    await taskStatus(client);

    const deadlineOnly = await createTask(client, "Deadline only", {
      deadline: addDaysIso(today, -1),
    });
    expect(taskPostponeTargetOf(client, deadlineOnly)).toBeNull();
    expect(await postponeTaskToTomorrow(client, deadlineOnly)).toBe(false);

    const ranged = await createTask(client, "Ranged", {});
    await client.setDatetimeProperty(ranged, SYSTEM_PROPERTY_UUIDS.taskScheduled, {
      start: { iso: addDaysIso(today, -2) },
      end: { iso: addDaysIso(today, -1) },
    });
    expect(taskPostponeTargetOf(client, ranged)).toBeNull();

    // A recurring task's series rolls forward — never a one-tap postpone.
    const recurring = await createTask(client, "Recurring", { scheduled: addDaysIso(today, -3) });
    await client.setProperty(recurring, SYSTEM_PROPERTY_UUIDS.repeat, "RRULE:FREQ=DAILY", 0);
    expect(taskPostponeTargetOf(client, recurring)).toBeNull();
  });

  it("the section row shows the hover postpone action and the click re-sections the task", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    await taskStatus(client);
    await createTask(client, "Slipped", { scheduled: addDaysIso(today, -1) });
    await createTask(client, "Deadline only", { deadline: addDaysIso(today, -1) });
    await flushWrites();

    render(<HubView client={client} nav="tasks" onOpenNode={vi.fn()} />);
    // The Overdue sweep scopes the content column.
    fireEvent.click(
      within(await screen.findByLabelText("Task sections")).getByRole("button", { name: /^Overdue/ }),
    );
    // Only the scheduled row carries the action (the deadline-driven row
    // never does). The rows land with the query run — findAllByRole waits.
    const actions = await screen.findAllByRole("button", { name: "Push to tomorrow" });
    expect(actions).toHaveLength(1);
    fireEvent.click(actions[0]!);
    await flushWrites();
    // Postponed out of the selected sweep…
    await waitFor(() => {
      expect(screen.queryByText("Slipped")).toBeNull();
    });
    // …and into Upcoming: the sweep click scopes it, the row is there.
    fireEvent.click(
      within(screen.getByLabelText("Task sections")).getByRole("button", { name: /^Upcoming/ }),
    );
    expect(await screen.findByText("Slipped")).toBeDefined();
    // The deadline-driven row stays overdue, still without the affordance.
    fireEvent.click(
      within(screen.getByLabelText("Task sections")).getByRole("button", { name: /^Overdue/ }),
    );
    expect(screen.getByText("Deadline only")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Push to tomorrow" })).toBeNull();
  });
});

describe("CalendarView breadth (dots, agenda)", () => {
  it("marks days with dated objects (range-aware dots)", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    const future = addDaysIso(today, 2);
    const bare = addDaysIso(today, 4); // chain only — nothing references it
    await createDatedMeeting(client, "Range meeting", future);
    const { day: bareDay } = await client.ensureDateChain(bare);
    expect(client.getNodeRaw(bareDay)).toBeDefined();
    const { day: _todayDay } = await client.ensureDateChain(today);
    await flushWrites();

    window.localStorage.setItem("notees.settings.calendarZoom", JSON.stringify("month"));
    const { container } = render(<CalendarView client={client} onOpenPage={vi.fn()} />);
    // Navigate the month grid when the targets land in the next month.
    if (future.slice(0, 7) !== today.slice(0, 7)) {
      fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    }
    // A day some object references blocks its event (the grid's mark
    // register — the retired dots' honest successor); the chain exists
    // too (setting the date auto-created it).
    const target = dayCell(container, String(Number(future.slice(8))));
    await waitFor(() => {
      expect(target.querySelector(".cal-block")).not.toBeNull();
    });
    // A bare chain day: a page exists but nothing references it — no block.
    if (bare.slice(0, 7) !== future.slice(0, 7)) {
      fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    }
    const bareCell = dayCell(container, String(Number(bare.slice(8))));
    expect(bareCell.querySelector(".cal-block")).toBeNull();
  });

  it("renders the dated meeting as a grid block around the selected day", async () => {
    const client = await seedClient();
    const today = todayIsoLocal();
    const future = addDaysIso(today, 2);
    await createDatedMeeting(client, "Agenda meeting", future);
    await flushWrites();

    window.localStorage.setItem("notees.settings.calendarZoom", JSON.stringify("month"));
    const { container } = render(<CalendarView client={client} onOpenPage={vi.fn()} />);
    const grid = await screen.findByLabelText("Calendar month view");
    // The block rides the same cell register as the selection.
    await waitFor(() => {
      expect(grid.textContent).toContain("Agenda meeting");
    });
    // Select the meeting's day: the grid's outlined selection follows.
    if (future.slice(0, 7) !== today.slice(0, 7)) {
      fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    }
    fireEvent.click(dayCell(container, String(Number(future.slice(8)))));
    expect(
      container.querySelector(".cal-grid__cell--selected")?.getAttribute("data-day"),
    ).toBe(future);
  });
});
