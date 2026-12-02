/**
 * The golden ICS interop corpus — the pinned fixtures every calendar interop
 * suite shares. Each case is a full iCalendar stream plus its expected
 * semantic projection (read by the INDEPENDENT parser in rfc5545.ts) and the
 * repo parser's expected view (`parseIcsEvents`), so the two implementations
 * are compared over the supported subset on identical bytes.
 *
 * Coverage (the interop contract):
 *  - all-day single + multi-day ranges (exclusive DTEND), timed events in
 *    TZID / Zulu / floating forms, a multi-day timed range;
 *  - the RR5-mappable RRULEs (daily/weekly/monthly/yearly + INTERVAL, BYDAY,
 *    BYMONTHDAY, COUNT, UNTIL) and the out-of-subset rules that must map to
 *    null (HOURLY, BYSETPOS, BYWEEKNO) — never a changed rule;
 *  - EXDATEs (comma-joined and per-line, timed and all-day) and a detached
 *    exception (RECURRENCE-ID — parsed and flagged, skipped at ingest);
 *  - TEXT escaping (\, \; \\ \n), line folding (space continuation), quoted
 *    parameter values, non-ASCII summaries, a urn:uuid UID (the exporter's
 *    stable form), a VTIMEZONE-carrying feed, an empty feed, and malformed
 *    VEVENTs (skip-and-count, never feed-fatal).
 */

import type { SemanticEvent } from "./rfc5545.js";

export interface GoldenCase {
  name: string;
  /** Full iCalendar stream (CRLF line endings). */
  ics: string;
  /** The independent parser's expected VEVENT projection. */
  expected: SemanticEvent[];
  /** VEVENTs missing UID/DTSTART (parsed, not projectable). */
  expectedInvalid?: number;
  /** The repo parser's view: yielded events / skipped malformed VEVENTs. */
  server: { events: number; skipped: number };
  /** Per-UID RR5 mapping expectation (icsRruleToCanonical): canonical or null. */
  rr5?: Record<string, string | null>;
  /** The stream carries a VTIMEZONE component. */
  vtimezone?: boolean;
}

function cal(...lines: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//corpus//EN", ...lines, "END:VCALENDAR"].join(
    "\r\n",
  );
}

const MADRID = "Europe/Madrid";

function dt(dayIso: string, time: string, tzid: string | null, zulu = false) {
  return { kind: "datetime" as const, dayIso, time, zulu, tzid };
}

function day(dayIso: string) {
  return { kind: "date" as const, dayIso, time: null, zulu: false, tzid: null };
}

export const GOLDEN_CASES: GoldenCase[] = [
  {
    name: "all-day single (exclusive DTEND)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:allday-single@example.com",
      "SUMMARY:Conference day",
      "DTSTART;VALUE=DATE:20261210",
      "DTEND;VALUE=DATE:20261211",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "allday-single@example.com",
        summary: "Conference day",
        start: day("2026-12-10"),
        end: day("2026-12-11"),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "all-day multi-day range",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:allday-multi@example.com",
      "SUMMARY:Team offsite",
      "DTSTART;VALUE=DATE:20261210",
      "DTEND;VALUE=DATE:20261213",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "allday-multi@example.com",
        summary: "Team offsite",
        start: day("2026-12-10"),
        end: day("2026-12-13"),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "timed event in a named zone (TZID)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:timed-tzid@example.com",
      "SUMMARY:Daily standup",
      `DTSTART;TZID=${MADRID}:20261125T093000`,
      `DTEND;TZID=${MADRID}:20261125T094500`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "timed-tzid@example.com",
        summary: "Daily standup",
        start: dt("2026-11-25", "09:30:00", MADRID),
        end: dt("2026-11-25", "09:45:00", MADRID),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "timed event in UTC (Zulu)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:timed-zulu@example.com",
      "SUMMARY:Deploy window",
      "DTSTART:20261125T083000Z",
      "DTEND:20261125T091500Z",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "timed-zulu@example.com",
        summary: "Deploy window",
        start: dt("2026-11-25", "08:30:00", null, true),
        end: dt("2026-11-25", "09:15:00", null, true),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "floating timed event (no zone)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:timed-floating@example.com",
      "SUMMARY:Stretch break",
      "DTSTART:20261125T093000",
      "DTEND:20261125T100000",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "timed-floating@example.com",
        summary: "Stretch break",
        start: dt("2026-11-25", "09:30:00", null),
        end: dt("2026-11-25", "10:00:00", null),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "timed range across days",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:timed-multiday@example.com",
      "SUMMARY:Hackathon",
      `DTSTART;TZID=${MADRID}:20261125T200000`,
      `DTEND;TZID=${MADRID}:20261127T060000`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "timed-multiday@example.com",
        summary: "Hackathon",
        start: dt("2026-11-25", "20:00:00", MADRID),
        end: dt("2026-11-27", "06:00:00", MADRID),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "RR5 daily with interval",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:rec-daily@example.com",
      "SUMMARY:Water the plants",
      "DTSTART:20261125T080000Z",
      "RRULE:FREQ=DAILY;INTERVAL=2",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "rec-daily@example.com",
        summary: "Water the plants",
        start: dt("2026-11-25", "08:00:00", null, true),
        end: null,
        rrule: "FREQ=DAILY;INTERVAL=2",
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    rr5: { "rec-daily@example.com": "RRULE:FREQ=DAILY;INTERVAL=2" },
  },
  {
    name: "RR5 weekly with BYDAY",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:rec-weekly@example.com",
      "SUMMARY:Gym",
      "DTSTART:20261125T070000Z",
      "RRULE:FREQ=WEEKLY;BYDAY=MO,FR",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "rec-weekly@example.com",
        summary: "Gym",
        start: dt("2026-11-25", "07:00:00", null, true),
        end: null,
        rrule: "FREQ=WEEKLY;BYDAY=MO,FR",
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    rr5: { "rec-weekly@example.com": "RRULE:FREQ=WEEKLY;BYDAY=MO,FR" },
  },
  {
    name: "RR5 monthly with BYMONTHDAY and COUNT",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:rec-monthly@example.com",
      "SUMMARY:Rent due",
      "DTSTART;VALUE=DATE:20270115",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;COUNT=6",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "rec-monthly@example.com",
        summary: "Rent due",
        start: day("2027-01-15"),
        end: null,
        rrule: "FREQ=MONTHLY;BYMONTHDAY=15;COUNT=6",
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    rr5: { "rec-monthly@example.com": "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;COUNT=6" },
  },
  {
    name: "RR5 yearly with UNTIL",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:rec-yearly@example.com",
      "SUMMARY:Anniversary",
      "DTSTART;VALUE=DATE:20270120",
      "RRULE:FREQ=YEARLY;UNTIL=20301231T235959Z",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "rec-yearly@example.com",
        summary: "Anniversary",
        start: day("2027-01-20"),
        end: null,
        rrule: "FREQ=YEARLY;UNTIL=20301231T235959Z",
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    rr5: { "rec-yearly@example.com": "RRULE:FREQ=YEARLY;UNTIL=2030-12-31" },
  },
  {
    name: "timed series with comma-joined EXDATEs",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:exdates-timed@example.com",
      "SUMMARY:Standup",
      `DTSTART;TZID=${MADRID}:20261125T093000`,
      `DTEND;TZID=${MADRID}:20261125T094500`,
      "RRULE:FREQ=DAILY",
      `EXDATE;TZID=${MADRID}:20261202T093000,20261209T093000`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "exdates-timed@example.com",
        summary: "Standup",
        start: dt("2026-11-25", "09:30:00", MADRID),
        end: dt("2026-11-25", "09:45:00", MADRID),
        rrule: "FREQ=DAILY",
        exdates: [dt("2026-12-02", "09:30:00", MADRID), dt("2026-12-09", "09:30:00", MADRID)],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    rr5: { "exdates-timed@example.com": "RRULE:FREQ=DAILY" },
  },
  {
    name: "all-day series with per-line EXDATEs",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:exdates-allday@example.com",
      "SUMMARY:Weekend shift",
      "DTSTART;VALUE=DATE:20261205",
      "RRULE:FREQ=WEEKLY",
      "EXDATE;VALUE=DATE:20261219",
      "EXDATE;VALUE=DATE:20261226",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "exdates-allday@example.com",
        summary: "Weekend shift",
        start: day("2026-12-05"),
        end: null,
        rrule: "FREQ=WEEKLY",
        exdates: [day("2026-12-19"), day("2026-12-26")],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    rr5: { "exdates-allday@example.com": "RRULE:FREQ=WEEKLY" },
  },
  {
    name: "detached exception (RECURRENCE-ID)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:detached@example.com",
      "SUMMARY:Weekly review",
      `DTSTART;TZID=${MADRID}:20261125T093000`,
      `DTEND;TZID=${MADRID}:20261125T101500`,
      "RRULE:FREQ=WEEKLY",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:detached@example.com",
      "SUMMARY:Weekly review (moved)",
      `DTSTART;TZID=${MADRID}:20261202T100000`,
      `DTEND;TZID=${MADRID}:20261202T104500`,
      `RECURRENCE-ID;TZID=${MADRID}:20261202T093000`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "detached@example.com",
        summary: "Weekly review",
        start: dt("2026-11-25", "09:30:00", MADRID),
        end: dt("2026-11-25", "10:15:00", MADRID),
        rrule: "FREQ=WEEKLY",
        exdates: [],
        recurrenceId: null,
      },
      {
        uid: "detached@example.com",
        summary: "Weekly review (moved)",
        start: dt("2026-12-02", "10:00:00", MADRID),
        end: dt("2026-12-02", "10:45:00", MADRID),
        rrule: null,
        exdates: [],
        recurrenceId: dt("2026-12-02", "09:30:00", MADRID),
      },
    ],
    server: { events: 2, skipped: 0 },
    rr5: { "detached@example.com": "RRULE:FREQ=WEEKLY" },
  },
  {
    name: "TEXT escaping (\\, \\; \\\\ \\n)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:escaping@example.com",
      "SUMMARY:Budget review\\, Q4\\; planning\\\\notes\\nLine two",
      "DTSTART;VALUE=DATE:20261210",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "escaping@example.com",
        summary: "Budget review, Q4; planning\\notes\nLine two",
        start: day("2026-12-10"),
        end: null,
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "folded long line (space continuation)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:folding@example.com",
      "SUMMARY:Quarterly planning workshop with the whole product and engin",
      " eering groups",
      "DTSTART;VALUE=DATE:20261210",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "folding@example.com",
        summary: "Quarterly planning workshop with the whole product and engineering groups",
        start: day("2026-12-10"),
        end: null,
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "quoted parameter value",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:quoted-param@example.com",
      "SUMMARY:Review",
      `DTSTART;TZID="${MADRID}":20261125T093000`,
      `DTEND;TZID="${MADRID}":20261125T100000`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "quoted-param@example.com",
        summary: "Review",
        start: dt("2026-11-25", "09:30:00", MADRID),
        end: dt("2026-11-25", "10:00:00", MADRID),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "non-ASCII summary + urn:uuid UID (the exporter's stable form)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:urn:uuid:9f0e2c3a-7f4b-4a3d-9c2e-5b6a7d8e9f01",
      "SUMMARY:Reunión de diseño — café ☕",
      `DTSTART;TZID=${MADRID}:20261125T120000`,
      `DTEND;TZID=${MADRID}:20261125T130000`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "urn:uuid:9f0e2c3a-7f4b-4a3d-9c2e-5b6a7d8e9f01",
        summary: "Reunión de diseño — café ☕",
        start: dt("2026-11-25", "12:00:00", MADRID),
        end: dt("2026-11-25", "13:00:00", MADRID),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
  },
  {
    name: "feed carrying a VTIMEZONE",
    ics: cal(
      "BEGIN:VTIMEZONE",
      `TZID:${MADRID}`,
      "BEGIN:DAYLIGHT",
      "DTSTART:20260329T020000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0200",
      "TZNAME:CEST",
      "END:DAYLIGHT",
      "BEGIN:STANDARD",
      "DTSTART:20261025T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "TZNAME:CET",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:vtz@example.com",
      "SUMMARY:Lunch",
      `DTSTART;TZID=${MADRID}:20260701T120000`,
      `DTEND;TZID=${MADRID}:20260701T130000`,
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "vtz@example.com",
        summary: "Lunch",
        start: dt("2026-07-01", "12:00:00", MADRID),
        end: dt("2026-07-01", "13:00:00", MADRID),
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 1, skipped: 0 },
    vtimezone: true,
  },
  {
    name: "empty feed (no VEVENTs)",
    ics: cal(),
    expected: [],
    server: { events: 0, skipped: 0 },
  },
  {
    name: "malformed VEVENTs skip and count (no UID / no DTSTART)",
    ics: cal(
      "BEGIN:VEVENT",
      "SUMMARY:No uid, no date",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:no-dtstart@example.com",
      "SUMMARY:No date",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:valid@example.com",
      "SUMMARY:Valid",
      "DTSTART;VALUE=DATE:20261210",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "valid@example.com",
        summary: "Valid",
        start: day("2026-12-10"),
        end: null,
        rrule: null,
        exdates: [],
        recurrenceId: null,
      },
    ],
    expectedInvalid: 2,
    server: { events: 1, skipped: 2 },
  },
  {
    name: "rules outside the RR5 subset map to null (never a changed rule)",
    ics: cal(
      "BEGIN:VEVENT",
      "UID:unsupported-hourly@example.com",
      "SUMMARY:Every six hours",
      "DTSTART:20261125T080000Z",
      "RRULE:FREQ=HOURLY;INTERVAL=6",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:unsupported-bysetpos@example.com",
      "SUMMARY:Second Monday",
      "DTSTART;VALUE=DATE:20270111",
      "RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=2",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:unsupported-byweekno@example.com",
      "SUMMARY:Week twenty",
      "DTSTART;VALUE=DATE:20270517",
      "RRULE:FREQ=YEARLY;BYWEEKNO=20",
      "END:VEVENT",
    ),
    expected: [
      {
        uid: "unsupported-hourly@example.com",
        summary: "Every six hours",
        start: dt("2026-11-25", "08:00:00", null, true),
        end: null,
        rrule: "FREQ=HOURLY;INTERVAL=6",
        exdates: [],
        recurrenceId: null,
      },
      {
        uid: "unsupported-bysetpos@example.com",
        summary: "Second Monday",
        start: day("2027-01-11"),
        end: null,
        rrule: "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=2",
        exdates: [],
        recurrenceId: null,
      },
      {
        uid: "unsupported-byweekno@example.com",
        summary: "Week twenty",
        start: day("2027-05-17"),
        end: null,
        rrule: "FREQ=YEARLY;BYWEEKNO=20",
        exdates: [],
        recurrenceId: null,
      },
    ],
    server: { events: 3, skipped: 0 },
    rr5: {
      "unsupported-hourly@example.com": null,
      "unsupported-bysetpos@example.com": null,
      "unsupported-byweekno@example.com": null,
    },
  },
];
