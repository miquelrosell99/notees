/**
 * Vanished-UID tests — the keep-forever-and-surface policy for subscribed
 * calendars:
 *
 *  - a UID counts as MISSING only after TWO consecutive successfully
 *    fetched AND fully-parsed feeds from the same subscription omit it —
 *    one omission is not a mark;
 *  - network errors, HTTP failures, truncated bodies, partial parses, and
 *    304s never advance the counter — and never reset it either (the two
 *    successes around an intervening failure are still consecutive
 *    successes);
 *  - a VALID empty feed may advance it; a truncated body is a distinct,
 *    failed refresh (the fixtures pin the difference);
 *  - the subscription status lists missing counts and affected events
 *    without trashing or editing them; a reappearing UID heals; removing
 *    the subscription keeps the imported events.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  calendarIntegrationKey,
  eventNodeId,
  refreshSubscription,
  type CalendarSubscriptionRow,
  type FetchOutcome,
} from "../src/calendar-subscriptions.js";
import { closeTestServer, makeTestServer, seedSystem, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

const FEED_URL = "https://calendar.example.com/team.ics";

const FEED_AB = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:uid-a@example.com",
  "SUMMARY:Event A",
  "DTSTART;VALUE=DATE:20261210",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:uid-b@example.com",
  "SUMMARY:Event B",
  "DTSTART;VALUE=DATE:20261211",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

const FEED_A = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:uid-a@example.com",
  "SUMMARY:Event A",
  "DTSTART;VALUE=DATE:20261210",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

const EMPTY_FEED = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "END:VCALENDAR"].join(
  "\r\n",
);

// A cut-off body: the tail event and the calendar close never arrive.
const TRUNCATED_FEED = FEED_AB.slice(0, FEED_AB.indexOf("UID:uid-b@example.com"));

// A fully-delimited feed with one malformed event (no UID): parseable but
// NOT fully parsed — the sweep must not run.
const PARTIAL_FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:uid-a@example.com",
  "SUMMARY:Event A",
  "DTSTART;VALUE=DATE:20261210",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "SUMMARY:Broken — no UID",
  "DTSTART;VALUE=DATE:20261212",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

function fetcherOf(...bodies: Array<string | null | Error>): typeof import("../src/calendar-subscriptions.js").fetchIcs {
  let call = 0;
  return async (_url, conditional): Promise<FetchOutcome> => {
    const body = bodies[Math.min(call, bodies.length - 1)]!;
    call += 1;
    if (body instanceof Error) throw body;
    if (body === null) {
      return { body: null, etag: conditional.etag, lastModified: conditional.lastModified };
    }
    return { body, etag: `"etag-${call}"`, lastModified: null };
  };
}

async function makeServerWithSubscription(): Promise<{
  s: TestServer;
  subscription: CalendarSubscriptionRow;
}> {
  server = await makeTestServer();
  const s = server;
  await seedSystem(s, s.ctx.defaultWorkspace);
  const subscription = s.ctx.calendars.create({
    id: crypto.randomUUID(),
    workspaceId: s.ctx.defaultWorkspace,
    url: FEED_URL,
    name: "team",
    timezone: "Europe/Madrid",
    refreshMinutes: 60,
  });
  return { s, subscription };
}

function missedCounts(s: TestServer): Map<string, number> {
  const rows = s.ctx.externalRefs.listByIntegration(
    s.ctx.defaultWorkspace,
    calendarIntegrationKey(FEED_URL),
  );
  return new Map(rows.map((row) => [row.externalId, row.missedCount]));
}

async function listMissingViaRoute(s: TestServer) {
  const response = await s.app.inject({
    method: "GET",
    url: `/api/calendars?workspaceId=${s.ctx.defaultWorkspace}`,
    headers: s.authHeaders,
  });
  expect(response.statusCode).toBe(200);
  const body = response.json() as {
    subscriptions: Array<{
      id: string;
      missingCount: number;
      missing: Array<{ uid: string; nodeId: string; title: string | null; missedCount: number }>;
    }>;
  };
  return body.subscriptions[0]!;
}

describe("the vanished-UID two-strike policy", () => {
  it("one omission does not mark a UID; two consecutive fully-parsed omissions do", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const fetcher = fetcherOf(FEED_AB, FEED_A, FEED_A);

    await refreshSubscription(s.ctx, subscription, fetcher);
    expect(missedCounts(s).get("uid-b@example.com")).toBe(0);

    const first = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(first).not.toContain("missing");
    expect(missedCounts(s).get("uid-b@example.com")).toBe(1);
    expect((await listMissingViaRoute(s)).missingCount).toBe(0);

    const second = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(second).toContain("1 missing from feed (kept)");
    expect(missedCounts(s).get("uid-b@example.com")).toBe(2);

    const listed = await listMissingViaRoute(s);
    expect(listed.missingCount).toBe(1);
    expect(listed.missing[0]).toMatchObject({
      uid: "uid-b@example.com",
      title: "Event B",
      missedCount: 2,
    });
    expect(listed.missing[0]!.nodeId).toBe(
      eventNodeId(s.ctx.defaultWorkspace, FEED_URL, "uid-b@example.com"),
    );

    // Keep-forever: the node is neither trashed nor edited.
    const store = await s.ctx.workspaces.storeFor(s.ctx.defaultWorkspace);
    const node = store.database
      .prepare("SELECT is_active, content FROM node WHERE id = ?")
      .get(listed.missing[0]!.nodeId) as { is_active: number; content: string };
    expect(node.is_active).toBe(1);
    expect(node.content).toContain("Event B");
  });

  it("failures never advance the counter and never reset it", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const fetcher = fetcherOf(
      FEED_AB, // both seen
      FEED_A, // miss 1
      new Error("feed answered HTTP 500"), // failure — no movement
      null, // 304 — no new observation, no movement
      TRUNCATED_FEED, // parse failure — no movement
      FEED_A, // miss 2 (the successes stay consecutive across failures)
    );

    await refreshSubscription(s.ctx, subscription, fetcher);
    await refreshSubscription(s.ctx, subscription, fetcher);
    expect(missedCounts(s).get("uid-b@example.com")).toBe(1);

    const httpFailure = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(httpFailure).toContain("error:");
    expect(missedCounts(s).get("uid-b@example.com")).toBe(1);

    const notModified = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(notModified).toBe("ok (not modified)");
    expect(missedCounts(s).get("uid-b@example.com")).toBe(1);

    const truncated = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(truncated).toContain("error:");
    expect(truncated).toContain("truncated");
    expect(missedCounts(s).get("uid-b@example.com")).toBe(1);

    const second = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(second).toContain("1 missing from feed (kept)");
    expect(missedCounts(s).get("uid-b@example.com")).toBe(2);
  });

  it("a valid empty feed advances the counter", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const emptyFetcher = fetcherOf(FEED_AB, EMPTY_FEED, EMPTY_FEED);
    await refreshSubscription(s.ctx, subscription, emptyFetcher);
    await refreshSubscription(s.ctx, subscription, emptyFetcher);
    expect(missedCounts(s).get("uid-a@example.com")).toBe(1);
    const second = await refreshSubscription(s.ctx, subscription, emptyFetcher);
    expect(second).toContain("2 missing from feed (kept)");
  });

  it("a truncated body is a distinct, failed refresh — it never advances", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const truncatedFetcher = fetcherOf(FEED_AB, TRUNCATED_FEED, TRUNCATED_FEED);
    await refreshSubscription(s.ctx, subscription, truncatedFetcher);
    const first = await refreshSubscription(s.ctx, subscription, truncatedFetcher);
    expect(first).toContain("error:");
    expect(first).toContain("truncated");
    expect(missedCounts(s).get("uid-a@example.com")).toBe(0);
    await refreshSubscription(s.ctx, subscription, truncatedFetcher);
    expect(missedCounts(s).get("uid-a@example.com")).toBe(0);
  });

  it("a partially-malformed feed is not fully parsed — the sweep does not run", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const fetcher = fetcherOf(FEED_AB, PARTIAL_FEED, PARTIAL_FEED);
    await refreshSubscription(s.ctx, subscription, fetcher);
    const status = await refreshSubscription(s.ctx, subscription, fetcher);
    expect(status).toContain("1 skipped (malformed)");
    expect(status).not.toContain("missing");
    // uid-b was omitted, but the malformed event means the feed cannot
    // prove which UIDs it carried — no advance.
    expect(missedCounts(s).get("uid-b@example.com")).toBe(0);
    await refreshSubscription(s.ctx, subscription, fetcher);
    expect(missedCounts(s).get("uid-b@example.com")).toBe(0);
  });

  it("a reappearing UID heals the marker", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const fetcher = fetcherOf(FEED_AB, FEED_A, FEED_A, FEED_AB);
    await refreshSubscription(s.ctx, subscription, fetcher);
    await refreshSubscription(s.ctx, subscription, fetcher);
    await refreshSubscription(s.ctx, subscription, fetcher);
    expect((await listMissingViaRoute(s)).missingCount).toBe(1);

    await refreshSubscription(s.ctx, subscription, fetcher);
    expect(missedCounts(s).get("uid-b@example.com")).toBe(0);
    expect((await listMissingViaRoute(s)).missingCount).toBe(0);
  });

  it("removing the subscription keeps the imported events and their mapping", async () => {
    const { s, subscription } = await makeServerWithSubscription();
    const fetcher = fetcherOf(FEED_AB, FEED_A, FEED_A);
    await refreshSubscription(s.ctx, subscription, fetcher);
    await refreshSubscription(s.ctx, subscription, fetcher);
    await refreshSubscription(s.ctx, subscription, fetcher);
    expect((await listMissingViaRoute(s)).missingCount).toBe(1);

    s.ctx.calendars.delete(subscription.id);
    const store = await s.ctx.workspaces.storeFor(s.ctx.defaultWorkspace);
    const nodeId = eventNodeId(s.ctx.defaultWorkspace, FEED_URL, "uid-b@example.com");
    expect(store.database.prepare("SELECT 1 FROM node WHERE id = ?").get(nodeId)).toBeDefined();
    expect(s.ctx.externalRefs.provenanceOf(nodeId)).toMatchObject({
      integration: calendarIntegrationKey(FEED_URL),
      externalId: "uid-b@example.com",
    });
  });
});
