/**
 * link-visits overlay (SCHEMA.md "Link analytics", decided 2026-12-02):
 * device-local navigation state — per-link counts, last navigation, and the
 * capped append-only visit history. Never semantic, never synced; clearing
 * it never touches links.
 */

import { beforeEach, describe, expect, it } from "vitest";

import {
  clearLinkVisits,
  configureLinkVisits,
  getLinkVisitStats,
  recordLinkVisit,
  subscribeLinkVisits,
  VISIT_CAP,
} from "../src/core/link-visits.js";

const WS = "01933f6a-0000-7000-8000-0000000000aa";
const OTHER_WS = "01933f6a-0000-7000-8000-0000000000bb";
const LINK = "01933f6a-0000-7000-8000-000000000001";

beforeEach(() => {
  localStorage.clear();
  configureLinkVisits(null);
});

describe("link-visits overlay", () => {
  it("records nothing while unconfigured (no active workspace)", () => {
    recordLinkVisit(LINK);
    expect(localStorage.length).toBe(0);
    expect(getLinkVisitStats(LINK)).toBeNull();
  });

  it("counts visits and stamps the last navigation", () => {
    configureLinkVisits(WS);
    recordLinkVisit(LINK, new Date("2026-12-01T10:00:00Z"));
    recordLinkVisit(LINK, new Date("2026-12-02T11:00:00Z"));
    const stats = getLinkVisitStats(LINK);
    expect(stats?.count).toBe(2);
    expect(stats?.lastAt).toBe("2026-12-02T11:00:00.000Z");
    expect(stats?.visits).toEqual([
      "2026-12-01T10:00:00.000Z",
      "2026-12-02T11:00:00.000Z",
    ]);
  });

  it("an anonymous mention (empty linkId) never records", () => {
    configureLinkVisits(WS);
    recordLinkVisit("");
    expect(getLinkVisitStats("")).toBeNull();
    expect(localStorage.getItem(`notees.linkVisits.v1.${WS}`)).toBeNull();
  });

  it("caps the visit history at VISIT_CAP while the count keeps counting", () => {
    configureLinkVisits(WS);
    for (let i = 0; i < VISIT_CAP + 10; i += 1) {
      recordLinkVisit(LINK, new Date(Date.UTC(2026, 0, 1, 0, i)));
    }
    const stats = getLinkVisitStats(LINK);
    expect(stats?.count).toBe(VISIT_CAP + 10);
    expect(stats?.visits.length).toBe(VISIT_CAP);
    // The retained window is the NEWEST visits, oldest first.
    expect(stats?.visits.at(-1)).toBe(new Date(Date.UTC(2026, 0, 1, 0, VISIT_CAP + 9)).toISOString());
  });

  it("isolates workspaces: switching workspaces switches the overlay", () => {
    configureLinkVisits(WS);
    recordLinkVisit(LINK);
    configureLinkVisits(OTHER_WS);
    expect(getLinkVisitStats(LINK)).toBeNull();
    configureLinkVisits(WS);
    expect(getLinkVisitStats(LINK)?.count).toBe(1);
  });

  it("payloads are timestamps only — no titles, prose, or content keys", () => {
    configureLinkVisits(WS);
    recordLinkVisit(LINK);
    const raw = localStorage.getItem(`notees.linkVisits.v1.${WS}`) ?? "";
    const parsed = JSON.parse(raw) as Record<string, Record<string, unknown>>;
    expect(Object.keys(parsed[LINK] ?? {}).sort()).toEqual(["count", "lastAt", "visits"]);
  });

  it("clearLinkVisits drops the overlay without touching anything else", () => {
    configureLinkVisits(WS);
    localStorage.setItem("notees.workspaces", "[]");
    recordLinkVisit(LINK);
    clearLinkVisits();
    expect(getLinkVisitStats(LINK)).toBeNull();
    expect(localStorage.getItem("notees.workspaces")).toBe("[]");
  });

  it("notifies subscribers on record, clear, and reconfigure", () => {
    let calls = 0;
    const unsubscribe = subscribeLinkVisits(() => {
      calls += 1;
    });
    configureLinkVisits(WS);
    recordLinkVisit(LINK);
    clearLinkVisits();
    expect(calls).toBe(3);
    unsubscribe();
    recordLinkVisit(LINK);
    expect(calls).toBe(3);
  });

  it("survives corrupt storage by reading as empty", () => {
    configureLinkVisits(WS);
    localStorage.setItem(`notees.linkVisits.v1.${WS}`, "{not json");
    expect(getLinkVisitStats(LINK)).toBeNull();
    recordLinkVisit(LINK);
    expect(getLinkVisitStats(LINK)?.count).toBe(1);
  });
});
