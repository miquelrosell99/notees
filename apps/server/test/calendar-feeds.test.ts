/**
 * Calendar feed tests — the outbound ICS capability slice:
 *
 *  - the capability: mint reveals the raw token ONCE and stores only its
 *    SHA-256 digest; the list is the lifecycle audit trail (never tokens);
 *    revoke/rotate/expiry/unknown all answer the SAME 404 on the public
 *    route; rotation kills the old URL immediately; the public route is
 *    rate-limited per presented token with unknown tokens charging the same
 *    window (no oracle);
 *  - E2EE: minting refuses a keyed workspace (409 e2ee_required) and a feed
 *    whose workspace is keyed AFTER the mint serves the same 404 — no
 *    plaintext endpoint exists;
 *  - the serialization contract, verified by parsing the feed with the
 *    INDEPENDENT RFC 5545 reader (test/rfc5545.ts): all-day (exclusive
 *    DTEND), timed points/ranges in the feed timezone with a generated
 *    VTIMEZONE, RR5 rules to RRULE, EXDATEs, the effective UNTIL, stable
 *    urn:uuid UIDs, DTSTAMP/LAST-MODIFIED/SEQUENCE, escaping + 75-octet
 *    folding, and the detached-exception register (EXDATE + standalone
 *    VEVENT — never a guessed RECURRENCE-ID);
 *  - honesty: unsupported rules and corrupt data skip their event with an
 *    explicit X-NOTEES-DIAGNOSTIC line (UID + reason, never the title);
 *  - the date-range option bounds the exported collection.
 */

import { createHash } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import {
  chainNodeIds,
  dateNodeLabel,
  parseIsoDate,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
} from "@notees/domain";

import { escapeIcsText, feedTokenDigest } from "../src/calendar-feeds.js";
import { closeTestServer, makeTestServer, seedSystem, type TestServer } from "./helpers";
import { parseICalendar, projectVevents, type SemanticEvent } from "./rfc5545.js";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

const WS = () => server!.ctx.defaultWorkspace;

async function makeServer(): Promise<TestServer> {
  server = await makeTestServer();
  await seedSystem(server, server.ctx.defaultWorkspace);
  return server;
}

async function ensureDay(s: TestServer, dayIso: string): Promise<void> {
  const chain = chainNodeIds(dayIso);
  const store = await s.ctx.workspaces.storeFor(s.ctx.defaultWorkspace);
  const exists = (id: string): boolean =>
    store.database.prepare("SELECT 1 FROM node WHERE id = ?").get(id) !== undefined;
  const parts = parseIsoDate(dayIso);
  const levels = [
    { id: chain.year, parentId: null, classId: SYSTEM_CLASS_UUIDS.year, precision: "year" as const },
    { id: chain.month, parentId: chain.year, classId: SYSTEM_CLASS_UUIDS.month, precision: "month" as const },
    { id: chain.day, parentId: chain.month, classId: SYSTEM_CLASS_UUIDS.day, precision: "day" as const },
  ];
  for (const level of levels) {
    if (exists(level.id)) continue;
    await s.ctx.submit({
      workspaceId: s.ctx.defaultWorkspace,
      opType: "object.create",
      payload: {
        objectId: level.id,
        parentId: level.parentId,
        isEmbedded: false,
        classIds: [level.classId],
        contentAst: [{ type: "text", text: dateNodeLabel(parts, level.precision) }],
      },
      affectedNodeIds: [level.id],
      client: "test",
    });
  }
}

function dayRef(dayIso: string): { nodeId: string } {
  return { nodeId: chainNodeIds(dayIso).day };
}

async function createEvent(
  s: TestServer,
  input: {
    title: string;
    date: unknown;
    dateMetadata?: Record<string, unknown>;
    repeat?: string;
    repeatMetadata?: Record<string, unknown>;
    classIds?: string[];
  },
): Promise<string> {
  const id = crypto.randomUUID();
  await s.ctx.submit({
    workspaceId: s.ctx.defaultWorkspace,
    opType: "object.create",
    payload: {
      objectId: id,
      parentId: null,
      isEmbedded: false,
      classIds: input.classIds ?? [SYSTEM_CLASS_UUIDS.event],
      contentAst: [{ type: "text", text: input.title }],
    },
    affectedNodeIds: [id],
    client: "test",
  });
  await s.ctx.submit({
    workspaceId: s.ctx.defaultWorkspace,
    opType: "property.set",
    payload: {
      objectId: id,
      propertySchemaId: SYSTEM_PROPERTY_UUIDS.eventDate,
      value: input.date,
      ...(input.dateMetadata !== undefined ? { metadata: input.dateMetadata } : {}),
    },
    affectedNodeIds: [id],
    client: "test",
  });
  if (input.repeat !== undefined) {
    await s.ctx.submit({
      workspaceId: s.ctx.defaultWorkspace,
      opType: "property.set",
      payload: {
        objectId: id,
        propertySchemaId: SYSTEM_PROPERTY_UUIDS.repeat,
        value: input.repeat,
        ...(input.repeatMetadata !== undefined ? { metadata: input.repeatMetadata } : {}),
      },
      affectedNodeIds: [id],
      client: "test",
    });
  }
  return id;
}

/**
 * The feed capability is RETIRED with the E2EE-only removal: minting and
 * rotating refuse UNCONDITIONALLY (409 e2ee_required — the route held a
 * plaintext channel into the workspace) and the public render route answers
 * the same 404 for every token, live row or not. The ICS SERIALIZATION
 * contract survives — renderCalendarFeed is a pure function over the
 * server's projection and the pins below drive it directly (the legacy
 * keyless shape the serializer still serves).
 */
interface MintedFeed {
  feed: { id: string; name: string; timezone: string; rotatedAt: number | null; revokedAt: number | null };
  token: string;
  urlPath: string;
}

/** The storage seam: the row + its one-reveal token (minting is retired). */
async function mintFeed(s: TestServer, body: Record<string, unknown> = {}): Promise<MintedFeed> {
  const { row, token } = s.ctx.calendarFeeds.create({
    id: crypto.randomUUID(),
    workspaceId: s.ctx.defaultWorkspace,
    name: (body.name as string | undefined) ?? "Team events",
    timezone: (body.timezone as string | undefined) ?? "Europe/Madrid",
    fromDate: (body.fromDate as string | null | undefined) ?? null,
    toDate: (body.toDate as string | null | undefined) ?? null,
    createdBy: null,
    expiresAt: (body.expiresAt as number | null | undefined) ?? null,
  });
  return { feed: row, token, urlPath: `/cal/${token}.ics` };
}

async function getFeed(s: TestServer, urlPath: string) {
  return s.app.inject({ method: "GET", url: urlPath });
}

/** The serialization pins' vehicle: render the feed's ICS directly. */
async function renderFeed(s: TestServer, feedId: string): Promise<string> {
  const { renderCalendarFeed } = await import("../src/calendar-feeds.js");
  const row = s.ctx.calendarFeeds.get(feedId);
  if (row === undefined) throw new Error("feed row missing");
  return (await renderCalendarFeed(s.ctx, row)).ics;
}

function day(dayIso: string) {
  return { kind: "date" as const, dayIso, time: null, zulu: false, tzid: null };
}

function dt(dayIso: string, time: string, tzid: string | null, zulu = false) {
  return { kind: "datetime" as const, dayIso, time, zulu, tzid };
}

function semantic(partial: Partial<SemanticEvent> & Pick<SemanticEvent, "uid" | "start">): SemanticEvent {
  return {
    summary: null,
    end: null,
    rrule: null,
    exdates: [],
    recurrenceId: null,
    ...partial,
  };
}

// --- the capability ---------------------------------------------------------------

describe("the feed capability", () => {
  it("minting is RETIRED — the unconditional 409 creates no row; unauthenticated still 401s first", async () => {
    const s = await makeServer();
    const refused = await s.app.inject({
      method: "POST",
      url: "/api/calendar-feeds",
      headers: { "content-type": "application/json", ...s.authHeaders },
      payload: { workspaceId: s.ctx.defaultWorkspace },
    });
    expect(refused.statusCode).toBe(409);
    expect((refused.json() as { error: { code: string } }).error.code).toBe("e2ee_required");
    expect(s.ctx.calendarFeeds.list(s.ctx.defaultWorkspace)).toHaveLength(0);

    const unauthenticated = await s.app.inject({
      method: "POST",
      url: "/api/calendar-feeds",
      headers: { "content-type": "application/json" },
      payload: { workspaceId: s.ctx.defaultWorkspace },
    });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it("the storage seam reveals the raw token once and stores only its digest", async () => {
    const s = await makeServer();
    const minted = await mintFeed(s, { name: "Team events" });
    expect(minted.token).toMatch(/^[A-Za-z0-9_-]{32}$/); // 24 random bytes, base64url
    expect(minted.feed.name).toBe("Team events");
    // The management view never carries token material.
    expect(JSON.stringify(minted.feed)).not.toContain(minted.token);
    // The table stores the SHA-256 digest, never the raw token.
    const row = s.ctx.calendarFeeds.get(minted.feed.id)!;
    expect(row.tokenDigest).toBe(feedTokenDigest(minted.token));
    expect(row.tokenDigest).toBe(createHash("sha256").update(minted.token).digest("hex"));
    expect(row.tokenDigest).not.toBe(minted.token);

    const list = await s.app.inject({
      method: "GET",
      url: `/api/calendar-feeds?workspaceId=${s.ctx.defaultWorkspace}`,
      headers: s.authHeaders,
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { feeds: Array<Record<string, unknown>> };
    expect(body.feeds).toHaveLength(1);
    expect(JSON.stringify(body.feeds[0])).not.toContain(minted.token);
    expect(JSON.stringify(body.feeds[0])).not.toContain(row.tokenDigest);
  });

  it("unknown, revoked, expired tokens and rotated-away URLs all answer the same 404", async () => {
    const s = await makeServer();
    const minted = await mintFeed(s);

    const unknown = await getFeed(s, "/cal/does-not-exist.ics");
    expect(unknown.statusCode).toBe(404);

    // Rotate is RETIRED with minting (the same unconditional 409) — no new
    // token can ever be issued; the existing URL answers the same 404.
    const rotated = await s.app.inject({
      method: "POST",
      url: `/api/calendar-feeds/${minted.feed.id}/rotate`,
      headers: s.authHeaders,
    });
    expect(rotated.statusCode).toBe(409);
    expect((await getFeed(s, minted.urlPath)).statusCode).toBe(404);

    // Revoke: effective on the next request; the row stays as the audit record.
    const revoked = await s.app.inject({
      method: "DELETE",
      url: `/api/calendar-feeds/${minted.feed.id}`,
      headers: s.authHeaders,
    });
    expect(revoked.statusCode).toBe(200);
    expect((await getFeed(s, minted.urlPath)).statusCode).toBe(404);
    expect(s.ctx.calendarFeeds.get(minted.feed.id)!.revokedAt).not.toBeNull();
    // A revoked feed cannot be revoked again (404 — the row read dies) and
    // rotating is retired anyway (the unconditional 409 precedes it).
    expect(
      (
        await s.app.inject({
          method: "DELETE",
          url: `/api/calendar-feeds/${minted.feed.id}`,
          headers: s.authHeaders,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: `/api/calendar-feeds/${minted.feed.id}/rotate`,
          headers: s.authHeaders,
        })
      ).statusCode,
    ).toBe(409);

    // An expired token answers the same 404.
    const expired = s.ctx.calendarFeeds.create({
      id: crypto.randomUUID(),
      workspaceId: s.ctx.defaultWorkspace,
      name: "expired",
      timezone: "Europe/Madrid",
      fromDate: null,
      toDate: null,
      createdBy: null,
      expiresAt: Date.now() - 1_000,
    });
    const expiredResponse = await getFeed(s, `/cal/${expired.token}.ics`);
    expect(expiredResponse.statusCode).toBe(404);
    expect(expiredResponse.body).toBe(unknown.body); // indistinguishable
  });

  it("the public route rate-limits per presented token — 404s charge the same window", async () => {
    const s = await makeServer();
    const minted = await mintFeed(s);
    const first = await getFeed(s, minted.urlPath);
    expect(first.statusCode).toBe(404);

    // 60/min per presented token — the 61st request 429s.
    for (let i = 0; i < 59; i++) {
      expect((await getFeed(s, minted.urlPath)).statusCode).toBe(404);
    }
    expect((await getFeed(s, minted.urlPath)).statusCode).toBe(429);
    // Unknown tokens charge the same window: 60 404s, then a 429 — the
    // limiter itself distinguishes nothing.
    for (let i = 0; i < 60; i++) {
      expect((await getFeed(s, "/cal/probe-probe-probe.ics")).statusCode).toBe(404);
    }
    expect((await getFeed(s, "/cal/probe-probe-probe.ics")).statusCode).toBe(429);
  });

  it("the retirement is unconditional: a live feed row serves no plaintext, key row or not", async () => {
    const s = await makeServer();
    const minted = await mintFeed(s);
    // No key row on the default workspace: the render refuses regardless
    // (E2EE is the only mode — every workspace is keyed).
    expect((await getFeed(s, minted.urlPath)).statusCode).toBe(404);

    s.ctx.auth.putWorkspaceKey(s.ctx.defaultWorkspace, "wrapped-test-key");
    expect((await getFeed(s, minted.urlPath)).statusCode).toBe(404);
    // And no new feed can be minted.
    const refused = await s.app.inject({
      method: "POST",
      url: "/api/calendar-feeds",
      headers: { "content-type": "application/json", ...s.authHeaders },
      payload: { workspaceId: s.ctx.defaultWorkspace },
    });
    expect(refused.statusCode).toBe(409);
    expect((refused.json() as { error: { code: string } }).error.code).toBe("e2ee_required");
  });
});

// --- the serialization contract ---------------------------------------------------

describe("the ICS serialization", () => {
  it("round-trips all-day, timed, and ranged events through the independent parser", async () => {
    const s = await makeServer();
    for (const dayIso of ["2026-12-10", "2026-12-11", "2026-12-12", "2026-11-25"]) {
      await ensureDay(s, dayIso);
    }
    const alldaySingle = await createEvent(s, { title: "Conference day", date: dayRef("2026-12-10") });
    const alldayMulti = await createEvent(s, {
      title: "Team offsite",
      date: { start: dayRef("2026-12-10"), end: dayRef("2026-12-12") },
    });
    const legacySpan = await createEvent(s, {
      title: "Legacy span",
      date: dayRef("2026-12-10"),
      dateMetadata: { endDate: "2026-12-11" },
    });
    const timedPoint = await createEvent(s, {
      title: "Daily standup",
      date: { nodeId: chainNodeIds("2026-11-25").day, time: "09:30" },
    });
    const timedRange = await createEvent(s, {
      title: "Workshop",
      date: {
        start: { nodeId: chainNodeIds("2026-11-25").day, time: "14:30" },
        end: { nodeId: chainNodeIds("2026-11-25").day, time: "16:00" },
      },
    });

    const minted = await mintFeed(s);
    const ics = await renderFeed(s, minted.feed.id);
    const projection = projectVevents(parseICalendar(ics));
    expect(projection.invalid).toBe(0);
    const byUid = new Map(projection.events.map((event) => [event.uid, event]));
    expect(byUid.size).toBe(5);

    // All-day: exclusive DTEND (a single day steps one day; the Notees
    // INCLUSIVE range end steps one day past itself).
    expect(byUid.get(`urn:uuid:${alldaySingle}`)).toMatchObject({
      summary: "Conference day",
      start: day("2026-12-10"),
      end: day("2026-12-11"),
    });
    expect(byUid.get(`urn:uuid:${alldayMulti}`)).toMatchObject({
      start: day("2026-12-10"),
      end: day("2026-12-13"),
    });
    expect(byUid.get(`urn:uuid:${legacySpan}`)).toMatchObject({
      start: day("2026-12-10"),
      end: day("2026-12-12"),
    });
    // Timed values serialize in the feed's workspace timezone; a timed
    // point carries no DTEND (the RFC zero-duration form).
    expect(byUid.get(`urn:uuid:${timedPoint}`)).toMatchObject({
      start: dt("2026-11-25", "09:30:00", "Europe/Madrid"),
      end: null,
    });
    expect(byUid.get(`urn:uuid:${timedRange}`)).toMatchObject({
      start: dt("2026-11-25", "14:30:00", "Europe/Madrid"),
      end: dt("2026-11-25", "16:00:00", "Europe/Madrid"),
    });

    // The calendar-level props + the generated VTIMEZONE.
    expect(ics).toContain("VERSION:2.0");
    expect(ics).toContain("PRODID:-//Notees//Calendar Feed//EN");
    expect(ics).toContain("X-WR-TIMEZONE:Europe/Madrid");
    expect(ics).toContain("BEGIN:VTIMEZONE");
    expect(ics).toContain("TZID:Europe/Madrid");
    // Madrid's 2026 transitions, explicit observances.
    expect(ics).toContain("DTSTART:20260329T020000");
    expect(ics).toContain("TZOFFSETFROM:+0100");
    expect(ics).toContain("TZOFFSETTO:+0200");
    expect(ics).toContain("DTSTART:20261025T030000");
    // Every VEVENT carries a valid DTSTAMP, LAST-MODIFIED, and SEQUENCE:0.
    const veventCount = projection.events.length;
    expect(ics.match(/DTSTAMP:\d{8}T\d{6}Z/g)).toHaveLength(veventCount);
    expect(ics.match(/LAST-MODIFIED:\d{8}T\d{6}Z/g)).toHaveLength(veventCount);
    expect(ics.match(/SEQUENCE:0/g)).toHaveLength(veventCount);
    // RFC 5545 folding: no physical line exceeds 75 octets.
    const encoder = new TextEncoder();
    for (const line of ics.split("\r\n")) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }
  });

  it("round-trips recurrence, exdates, the effective UNTIL, and the detached register", async () => {
    const s = await makeServer();
    for (const dayIso of ["2026-11-25", "2026-11-27", "2026-12-02", "2027-01-15"]) {
      await ensureDay(s, dayIso);
    }
    const weekly = await createEvent(s, {
      title: "Gym",
      date: { nodeId: chainNodeIds("2026-11-25").day, time: "07:00" },
      repeat: "RRULE:FREQ=WEEKLY;BYDAY=MO,FR",
      repeatMetadata: { exdates: ["2026-12-02"] },
    });
    const monthly = await createEvent(s, {
      title: "Rent due",
      date: dayRef("2027-01-15"),
      repeat: "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;COUNT=6",
    });
    const bounded = await createEvent(s, {
      title: "Sprint review",
      date: { nodeId: chainNodeIds("2026-11-27").day, time: "15:00" },
      repeat: "RRULE:FREQ=WEEKLY",
      repeatMetadata: { until: "2026-12-31" },
    });
    // The detached register: the series carries the exdate; the exception is
    // an ordinary standalone event with its own stable UID.
    const series = await createEvent(s, {
      title: "Weekly review",
      date: { nodeId: chainNodeIds("2026-11-25").day, time: "09:30" },
      repeat: "RRULE:FREQ=WEEKLY",
      repeatMetadata: { exdates: ["2026-12-02"] },
    });
    const exception = await createEvent(s, {
      title: "Weekly review (moved)",
      date: { nodeId: chainNodeIds("2026-12-02").day, time: "10:00" },
    });

    const minted = await mintFeed(s);
    const ics = await renderFeed(s, minted.feed.id);
    const projection = projectVevents(parseICalendar(ics));
    const byUid = new Map(projection.events.map((event) => [event.uid, event]));

    expect(byUid.get(`urn:uuid:${weekly}`)).toMatchObject({
      rrule: "FREQ=WEEKLY;BYDAY=MO,FR",
      exdates: [dt("2026-12-02", "07:00:00", "Europe/Madrid")],
    });
    expect(byUid.get(`urn:uuid:${monthly}`)).toMatchObject({
      rrule: "FREQ=MONTHLY;BYMONTHDAY=15;COUNT=6",
    });
    // RR5's inclusive-day series end becomes a UTC UNTIL at the inclusive
    // day's last second in the feed zone (CET, UTC+1).
    expect(byUid.get(`urn:uuid:${bounded}`)?.rrule).toBe("FREQ=WEEKLY;UNTIL=20261231T225959Z");
    expect(byUid.get(`urn:uuid:${series}`)).toMatchObject({
      rrule: "FREQ=WEEKLY",
      exdates: [dt("2026-12-02", "09:30:00", "Europe/Madrid")],
    });
    expect(byUid.get(`urn:uuid:${exception}`)).toMatchObject({
      summary: "Weekly review (moved)",
      rrule: null,
      recurrenceId: null,
    });
    // A RECURRENCE-ID is never guessed — the model stores no exception link.
    expect(ics).not.toContain("RECURRENCE-ID");
  });

  it("escapes TEXT and folds long UTF-8 lines without losing a code point", async () => {
    const s = await makeServer();
    await ensureDay(s, "2026-12-10");
    const tricky = "Budget review, Q4; planning\\notes\nLine two — café ☕";
    const long = `Quarterly planning workshop with the whole product and engineering groups — ${"x".repeat(60)} ☕`;
    const trickyId = await createEvent(s, { title: tricky, date: dayRef("2026-12-10") });
    const longId = await createEvent(s, { title: long, date: dayRef("2026-12-10") });

    const minted = await mintFeed(s, { name: "Team, events; 2026" });
    const ics = await renderFeed(s, minted.feed.id);
    const projection = projectVevents(parseICalendar(ics));
    const byUid = new Map(projection.events.map((event) => [event.uid, event]));
    // The title rides the display-name derivation, which flattens newlines
    // to spaces — the escaped comma/semicolon/backslash round-trip exactly.
    expect(byUid.get(`urn:uuid:${trickyId}`)?.summary).toBe(
      "Budget review, Q4; planning\\notes Line two — café ☕",
    );
    expect(escapeIcsText("a\nb")).toBe("a\\nb"); // the \n arm, unit-level
    expect(byUid.get(`urn:uuid:${longId}`)?.summary).toBe(long);
    // The escaped calendar name survives too.
    expect(parseICalendar(ics).properties.find((p) => p.name === "X-WR-CALNAME")?.value).toBe(
      "Team\\, events\\; 2026",
    );
    const encoder = new TextEncoder();
    for (const line of ics.split("\r\n")) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }
  });

  it("unsupported rules and corrupt data skip their event with an explicit diagnostic", async () => {
    const s = await makeServer();
    for (const dayIso of ["2026-11-25", "2026-12-10"]) await ensureDay(s, dayIso);
    const bydayMonthly = await createEvent(s, {
      title: "Secret standup title",
      date: dayRef("2026-11-25"),
      repeat: "RRULE:FREQ=MONTHLY;BYDAY=MO", // RR5 ignores BYDAY here; ICS would not
    });
    const corrupt = await createEvent(s, {
      title: "Another secret title",
      date: dayRef("2026-11-25"),
      repeat: "not-a-rule",
    });
    const valid = await createEvent(s, { title: "Plain event", date: dayRef("2026-12-10") });

    const minted = await mintFeed(s);
    const ics = await renderFeed(s, minted.feed.id);
    const projection = projectVevents(parseICalendar(ics));
    expect(projection.events.map((event) => event.uid)).toEqual([`urn:uuid:${valid}`]);

    // The diagnostics name the UID + the reason — never the title.
    const diagnostics = parseICalendar(ics).properties.filter(
      (property) => property.name === "X-NOTEES-DIAGNOSTIC",
    );
    expect(diagnostics).toHaveLength(2);
    const bydayDiagnostic = diagnostics.find((property) => property.value.includes(bydayMonthly));
    const corruptDiagnostic = diagnostics.find((property) => property.value.includes(corrupt));
    expect(bydayDiagnostic?.value).toContain("BYDAY");
    expect(corruptDiagnostic?.value).toContain("not exportable");
    expect(ics).not.toContain("Secret standup title");
    expect(ics).not.toContain("Another secret title");
  });

  it("the date-range option bounds the exported collection (series included by occurrence)", async () => {
    const s = await makeServer();
    for (const dayIso of ["2026-01-10", "2026-01-15", "2026-06-15", "2026-06-18", "2027-01-10"]) {
      await ensureDay(s, dayIso);
    }
    await createEvent(s, { title: "Past event", date: dayRef("2026-01-10") });
    const inRange = await createEvent(s, { title: "In range", date: dayRef("2026-06-15") });
    await createEvent(s, { title: "Future event", date: dayRef("2027-01-10") });
    const recurring = await createEvent(s, {
      title: "Monthly sync",
      date: dayRef("2026-01-15"),
      repeat: "RRULE:FREQ=MONTHLY;BYMONTHDAY=15",
    });

    const minted = await mintFeed(s, { fromDate: "2026-06-01", toDate: "2026-06-30" });
    const ics = await renderFeed(s, minted.feed.id);
    const projection = projectVevents(parseICalendar(ics));
    const uids = projection.events.map((event) => event.uid).sort();
    expect(uids).toEqual([`urn:uuid:${inRange}`, `urn:uuid:${recurring}`].sort());
  });
});
