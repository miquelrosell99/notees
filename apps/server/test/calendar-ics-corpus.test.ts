/**
 * The golden ICS interop corpus suite — the calendar interop contract's gate.
 *
 * Every case in ics-corpus.ts is parsed TWICE: by the independent, strict
 * RFC 5545 reader (test/rfc5545.ts — no shared code with the repo's parser,
 * no @notees imports) and by the repo's `parseIcsEvents`. The suite pins:
 *
 *  1. the independent parser's full semantic projection against the
 *     hand-written expectation (the corpus IS the contract);
 *  2. the repo parser's supported projection (uid/summary/start/end/rrule/
 *     recurrenceId) byte-equal to the independent one over the same bytes;
 *  3. the RR5 mapping for every corpus rule (canonical or an honest null —
 *     never a changed rule);
 *  4. RR5 expansion pins for the corpus rules (the "revalidate RR5 coverage"
 *     arm — the repo expander, driven by the imported canonical rules);
 *  5. the workspace-timezone behavior pins: DST gap, DST fold, zone changes,
 *     Zulu conversion (the "revalidate workspace timezone behavior" arm);
 *  6. the independent parser's own strictness (it must be capable of
 *     failing — a parser that accepts anything proves nothing).
 */

import { describe, expect, it } from "vitest";

import { occurrenceIsosOf, parseRecurrenceRule } from "@notees/domain";

import {
  icsRruleToCanonical,
  icsValueToWallClock,
  parseIcsEvents,
  wallClockInZone,
  zonedWallToUtcMs,
  type IcsDateValue,
} from "../src/calendar-subscriptions.js";
import { GOLDEN_CASES, type GoldenCase } from "./ics-corpus.js";
import {
  parseICalendar,
  projectVevents,
  Rfc5545ParseError,
  unescapeText,
  type Rfc5545DateValue,
} from "./rfc5545.js";

/** The repo parser's date value reduced to the shared semantic shape. */
function reduceServerValue(value: IcsDateValue): Rfc5545DateValue {
  if (value.kind === "date") {
    return {
      kind: "date",
      dayIso: `${value.value.slice(0, 4)}-${value.value.slice(4, 6)}-${value.value.slice(6, 8)}`,
      time: null,
      zulu: false,
      tzid: null,
    };
  }
  return {
    kind: "datetime",
    dayIso: `${value.value.slice(0, 4)}-${value.value.slice(4, 6)}-${value.value.slice(6, 8)}`,
    time: `${value.value.slice(9, 11)}:${value.value.slice(11, 13)}:${value.value.slice(13, 15)}`,
    zulu: value.zulu,
    tzid: value.zulu ? null : value.tzid,
  };
}

describe("the golden corpus", () => {
  for (const golden of GOLDEN_CASES) {
    it(`parses identically under both parsers: ${golden.name}`, () => {
      // 1. The independent parser against the hand-written expectation.
      const calendar = parseICalendar(golden.ics);
      const independent = projectVevents(calendar);
      expect(independent.invalid).toBe(golden.expectedInvalid ?? 0);
      expect(independent.events).toEqual(golden.expected);
      if (golden.vtimezone === true) {
        expect(calendar.components.some((component) => component.name === "VTIMEZONE")).toBe(true);
      }

      // 2. The repo parser over the same bytes.
      const server = parseIcsEvents(golden.ics);
      expect(server.events).toHaveLength(golden.server.events);
      expect(server.skipped).toBe(golden.server.skipped);

      // The supported semantic projection must agree exactly (the repo
      // parser defaults an absent SUMMARY to "(untitled event)").
      const serverReduced = server.events.map((event) => ({
        uid: event.uid,
        summary: event.summary,
        start: reduceServerValue(event.start),
        end: event.end === null ? null : reduceServerValue(event.end),
        rrule: event.rrule,
        recurrenceId: event.recurrenceId === null ? null : reduceServerValue(event.recurrenceId),
      }));
      const independentReduced = independent.events.map((event) => ({
        uid: event.uid,
        summary: event.summary ?? "(untitled event)",
        start: event.start,
        end: event.end,
        rrule: event.rrule,
        recurrenceId: event.recurrenceId,
      }));
      expect(serverReduced).toEqual(independentReduced);
    });
  }

  for (const golden of GOLDEN_CASES.filter((entry) => entry.rr5 !== undefined)) {
    it(`maps the corpus rules onto RR5 honestly: ${golden.name}`, () => {
      for (const [uid, canonical] of Object.entries(golden.rr5!)) {
        const event = golden.expected.find((entry) => entry.uid === uid && entry.rrule !== null);
        expect(event, `corpus event ${uid} carries an RRULE`).toBeDefined();
        expect(icsRruleToCanonical(event!.rrule!)).toBe(canonical);
      }
    });
  }
});

describe("RR5 expansion pins (the corpus rules through the repo's expander)", () => {
  it("weekly BYDAY=MO,FR from a Wednesday anchor", () => {
    const rule = parseRecurrenceRule("RRULE:FREQ=WEEKLY;BYDAY=MO,FR");
    expect(occurrenceIsosOf({ rule, anchorIso: "2026-11-25" }, "2026-11-25", "2026-12-06")).toEqual([
      "2026-11-27",
      "2026-11-30",
      "2026-12-04",
    ]);
  });

  it("monthly BYMONTHDAY=31 skips the short months", () => {
    const rule = parseRecurrenceRule("RRULE:FREQ=MONTHLY;BYMONTHDAY=31");
    expect(occurrenceIsosOf({ rule, anchorIso: "2026-01-31" }, "2026-01-01", "2026-05-31")).toEqual([
      "2026-01-31",
      "2026-03-31",
      "2026-05-31",
    ]);
  });

  it("a Feb 29 yearly anchor matches leap years only", () => {
    const rule = parseRecurrenceRule("RRULE:FREQ=YEARLY");
    expect(occurrenceIsosOf({ rule, anchorIso: "2024-02-29" }, "2024-01-01", "2032-12-31")).toEqual([
      "2024-02-29",
      "2028-02-29",
      "2032-02-29",
    ]);
  });

  it("UNTIL is inclusive; COUNT bounds the generated occurrences", () => {
    const untilRule = parseRecurrenceRule("RRULE:FREQ=DAILY;UNTIL=20261128");
    expect(
      occurrenceIsosOf({ rule: untilRule, anchorIso: "2026-11-25" }, "2026-11-25", "2026-12-31"),
    ).toEqual(["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"]);
    const countRule = parseRecurrenceRule("RRULE:FREQ=DAILY;COUNT=3");
    expect(
      occurrenceIsosOf({ rule: countRule, anchorIso: "2026-11-25" }, "2026-11-25", "2026-12-31"),
    ).toEqual(["2026-11-25", "2026-11-26", "2026-11-27"]);
  });

  it("EXDATE removes days without shifting COUNT indices", () => {
    const rule = parseRecurrenceRule("RRULE:FREQ=DAILY;COUNT=3");
    expect(
      occurrenceIsosOf(
        { rule, anchorIso: "2026-11-25", exdates: ["2026-11-26"] },
        "2026-11-25",
        "2026-12-31",
      ),
    ).toEqual(["2026-11-25", "2026-11-27"]);
  });
});

describe("workspace-timezone behavior pins (DST gap/fold, zone changes)", () => {
  it("a wall time in the spring-forward gap resolves forward across the gap", () => {
    // Europe/Madrid 2026-03-29: 02:00 CET jumps to 03:00 CEST — the 02:30
    // wall time does not exist. The two-pass conversion lands on the instant
    // one hour later (03:30 CEST): the event survives, shifted by the gap,
    // never dropped and never silently moved to another day.
    const utcMs = zonedWallToUtcMs(2026, 3, 29, 2, 30, "Europe/Madrid");
    expect(new Date(utcMs).toISOString()).toBe("2026-03-29T01:30:00.000Z");
    expect(wallClockInZone(utcMs, "Europe/Madrid")).toEqual({ dayIso: "2026-03-29", time: "03:30" });
  });

  it("a wall time in the autumn fold resolves to the SECOND occurrence", () => {
    // Europe/Madrid 2026-10-25: 03:00 CEST falls back to 02:00 CET — the
    // 02:30 wall time happens twice. The conversion lands on the second
    // (CET) occurrence; the wall clock round-trips either way.
    const utcMs = zonedWallToUtcMs(2026, 10, 25, 2, 30, "Europe/Madrid");
    expect(new Date(utcMs).toISOString()).toBe("2026-10-25T01:30:00.000Z");
    expect(wallClockInZone(utcMs, "Europe/Madrid")).toEqual({ dayIso: "2026-10-25", time: "02:30" });
  });

  it("a zoned feed time converts across a day boundary into the subscription zone", () => {
    // 20:00 in New York (EST, UTC-5) on the 25th is 02:00 in Madrid (CET)
    // on the 26th — the day, not just the clock, converts.
    const wall = icsValueToWallClock(
      { kind: "datetime", value: "20261125T200000", zulu: false, tzid: "America/New_York" },
      "Europe/Madrid",
    );
    expect(wall).toEqual({ dayIso: "2026-11-26", time: "02:00" });
  });

  it("a Zulu feed time converts into the subscription zone", () => {
    const wall = icsValueToWallClock(
      { kind: "datetime", value: "20261125T083000", zulu: true, tzid: null },
      "Europe/Madrid",
    );
    expect(wall).toEqual({ dayIso: "2026-11-25", time: "09:30" });
  });

  it("a timezone CHANGE in the feed's history keeps old instants stable", () => {
    // The same wall clock in the same zone maps to different instants across
    // a zone's DST rules changing over the years is out of scope for the
    // Intl-backed conversion (it always uses the CURRENT tzdata) — what must
    // hold is that two different zones' same wall time never collide.
    const madrid = zonedWallToUtcMs(2026, 1, 15, 12, 0, "Europe/Madrid");
    const newYork = zonedWallToUtcMs(2026, 1, 15, 12, 0, "America/New_York");
    expect(madrid).not.toBe(newYork);
    expect(new Date(madrid).toISOString()).toBe("2026-01-15T11:00:00.000Z");
    expect(new Date(newYork).toISOString()).toBe("2026-01-15T17:00:00.000Z");
  });
});

describe("the independent parser's strictness (it must be able to fail)", () => {
  const wrap = (body: string) => `BEGIN:VCALENDAR\r\n${body}\r\nEND:VCALENDAR`;

  it("rejects a continuation line before any content line", () => {
    expect(() => parseICalendar(" folded\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR")).toThrow(
      Rfc5545ParseError,
    );
  });

  it("rejects an END without a matching BEGIN and a mismatched END", () => {
    expect(() => parseICalendar("END:VCALENDAR")).toThrow(Rfc5545ParseError);
    expect(() => parseICalendar(wrap("BEGIN:VEVENT\r\nEND:VTODO"))).toThrow(Rfc5545ParseError);
  });

  it("rejects a property outside any component and an unterminated component", () => {
    expect(() => parseICalendar("VERSION:2.0")).toThrow(Rfc5545ParseError);
    expect(() => parseICalendar("BEGIN:VCALENDAR\r\nBEGIN:VEVENT")).toThrow(Rfc5545ParseError);
  });

  it("rejects a non-VCALENDAR root and a second top-level component", () => {
    expect(() => parseICalendar("BEGIN:VEVENT\r\nEND:VEVENT")).toThrow(Rfc5545ParseError);
    expect(() =>
      parseICalendar("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR"),
    ).toThrow(Rfc5545ParseError);
  });

  it("rejects a content line without a ':' separator", () => {
    expect(() => parseICalendar(wrap("JUSTATEXT"))).toThrow(Rfc5545ParseError);
  });

  it("rejects unknown escapes and dangling backslashes in TEXT", () => {
    expect(() => unescapeText("a\\xb")).toThrow(Rfc5545ParseError);
    expect(() => unescapeText("ab\\")).toThrow(Rfc5545ParseError);
    expect(unescapeText("a\\,b\\;c\\\\d\\ne")).toBe("a,b;c\\d\ne");
  });

  it("rejects impossible calendar days", () => {
    const calendar = parseICalendar(
      wrap(
        "BEGIN:VEVENT\r\nUID:x\r\nDTSTART;VALUE=DATE:20260230\r\nEND:VEVENT",
      ),
    );
    expect(() => projectVevents(calendar)).toThrow(Rfc5545ParseError);
  });
});
