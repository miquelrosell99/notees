/**
 * Calendar feeds — the OUTBOUND half of calendar interop: an owner/admin
 * mints a READ-ONLY public ICS capability over the workspace's event
 * collection (the `event` class family — event + everything extending it —
 * with an authored eventDate), and any calendar client holding the URL
 * subscribes to `GET /cal/<token>.ics`. The inverse of
 * calendar-subscriptions.ts (inbound one-way iCal).
 *
 * The capability (the shares precedent, hardened):
 *  - the raw token is 24 random bytes (base64url), revealed ONCE at mint /
 *    rotate — the table stores only its SHA-256 digest, so a relay.db read
 *    alone cannot reconstruct a live feed URL (unlike share tokens, whose
 *    threat note accepts plaintext storage; a feed URL is long-lived and
 *    subscription-grade, so it gets the digest treatment);
 *  - revocable (effective on the next request), rotatable (the old token
 *    dies the moment the new one mints), optionally expiring; unknown,
 *    revoked, and expired tokens answer the SAME 404 (no enumeration
 *    oracle); no directory listing;
 *  - the public route is rate-limited per presented token (the in-memory
 *    fixed-window limiter — unknown tokens charge the same window, so the
 *    limiter itself is no oracle) and answers with privacy-sane headers
 *    (no-store, nosniff, no-referrer);
 *  - lifecycle events are the audit trail: the row keeps created_by /
 *    created_at / rotated_at / revoked_at / expires_at — never the token,
 *    never event content;
 *  - E2EE workspaces: minting and rotating refuse (409 e2ee_required — the
 *    server holds no plaintext channel into a keyed store), and the public
 *    route serves a feed whose workspace has SINCE been keyed as the same
 *    404 (no plaintext endpoint exists for a keyed workspace).
 *
 * The serialization contract (the interop corpus in test/ics-corpus.ts pins
 * the round-trip through the independent RFC 5545 reader):
 *  - only the event collection's TITLES, date/time/range, recurrence, and
 *    supported exception data leave the server — never notes, backlinks,
 *    other properties, or descendants;
 *  - all-day values emit DTSTART;VALUE=DATE with an EXCLUSIVE DTEND (a
 *    single all-day day gets DTEND = the next day); the Notees range end is
 *    INCLUSIVE, so an all-day range's DTEND steps one day past it;
 *  - timed values emit DTSTART;TZID in the feed's configured workspace
 *    timezone with a generated VTIMEZONE (explicit STANDARD/DAYLIGHT
 *    observances over the covered years, derived from the runtime tzdata);
 *    a timed point has no DTEND (the RFC zero-duration form — Notees never
 *    invents an end);
 *  - RR5 rules map to RRULE only when the mapping is lossless: BYDAY on a
 *    non-weekly rule or BYMONTHDAY on a non-monthly rule would CHANGE
 *    meaning in ICS (RR5 ignores them there), a COUNT combined with a
 *    series end is inexpressible, and a corrupt stored rule fails loud —
 *    each skips the event with an explicit X-NOTEES-DIAGNOSTIC line (the
 *    event's UID + the reason, never its title), never a changed rule;
 *  - RR5 exdates emit EXDATE (VALUE=DATE for all-day series, TZID wall
 *    times for timed ones); the effective UNTIL is the earlier of the
 *    rule's own UNTIL and the metadata series end, emitted as YYYYMMDD for
 *    all-day series and as a UTC datetime (the inclusive day's last second
 *    in the feed zone) for timed ones. Completion metadata
 *    (completedOccurrences) is NEVER exported — per-occurrence completion
 *    is not recurrence data;
 *  - Notees' native detached exception — an ordinary standalone event plus
 *    the original day in the series' exdates — serializes as exactly that:
 *    the series carries the EXDATE and the exception exports as its own
 *    VEVENT with its own stable UID. A RECURRENCE-ID is never GUESSED: the
 *    model stores no exception→series link, and inventing one could merge
 *    unrelated events in the consumer;
 *  - UIDs are stable (`urn:uuid:<nodeId>`), DTSTAMP/LAST-MODIFIED derive
 *    from the node's updated_at (fallback created_at, then render time),
 *    and SEQUENCE is always 0 — Notees keeps no per-event revision counter,
 *    so LAST-MODIFIED is the change signal consumers should key on;
 *  - lines fold at 75 octets (UTF-8 safe) and TEXT escapes per RFC 5545.
 *
 * Feed rows are server COORDINATION state (the shares/prefs ruling — never
 * op-log), stored in relay.db beside the account tables.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import {
  exdatesOf,
  parseDateNodeId,
  parseRecurrenceRule,
  plainTextExcerpt,
  spanEndOf,
  untilOf,
  isValidTimeOfDay,
  occurrenceIsosOf,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  type RecurrenceRule,
} from "@notees/domain";
import type { ContentAst } from "@notees/protocol";

import type { ServerContext } from "./context.js";
import { isValidTimeZone, wallClockInZone, zonedWallToUtcMs } from "./calendar-subscriptions.js";

// --- storage -----------------------------------------------------------------

export interface CalendarFeedRow {
  id: string;
  workspaceId: string;
  name: string;
  /** The workspace timezone the feed serializes timed values in (IANA). */
  timezone: string;
  /** Inclusive ISO day bounds on the exported collection; null = unbounded. */
  fromDate: string | null;
  toDate: string | null;
  /** SHA-256 hex of the raw token — the raw token is never stored. */
  tokenDigest: string;
  createdBy: string | null;
  createdAt: number;
  /** Epoch millis of the last rotation; null = the mint token is live. */
  rotatedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

interface RawRow {
  id: string;
  workspace_id: string;
  name: string;
  timezone: string;
  from_date: string | null;
  to_date: string | null;
  token_digest: string;
  created_by: string | null;
  created_at: number;
  rotated_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS calendar_feed (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    timezone TEXT NOT NULL,
    from_date TEXT,
    to_date TEXT,
    token_digest TEXT NOT NULL UNIQUE,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    rotated_at INTEGER,
    expires_at INTEGER,
    revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_calendar_feed_workspace ON calendar_feed (workspace_id);
`;

function toRow(raw: RawRow): CalendarFeedRow {
  return {
    id: raw.id,
    workspaceId: raw.workspace_id,
    name: raw.name,
    timezone: raw.timezone,
    fromDate: raw.from_date,
    toDate: raw.to_date,
    tokenDigest: raw.token_digest,
    createdBy: raw.created_by,
    createdAt: raw.created_at,
    rotatedAt: raw.rotated_at,
    expiresAt: raw.expires_at,
    revokedAt: raw.revoked_at,
  };
}

/** The digest the table stores: SHA-256 hex of the raw token. */
export function feedTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** A fresh raw token: 24 random bytes, base64url (≥ 24 bytes of entropy). */
function mintToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Live = not revoked and not past its expiry (absent expiry never lapses). */
export function feedIsLive(row: CalendarFeedRow, now = Date.now()): boolean {
  return row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);
}

/** The calendar feed store rides relay.db (the shares precedent). */
export class CalendarFeedStorage {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(DDL);
  }

  close(): void {
    this.db.close();
  }

  /** Mint a feed; returns the row plus the ONE-TIME raw token. */
  create(input: {
    id: string;
    workspaceId: string;
    name: string;
    timezone: string;
    fromDate: string | null;
    toDate: string | null;
    createdBy: string | null;
    expiresAt: number | null;
  }): { row: CalendarFeedRow; token: string } {
    const token = mintToken();
    this.db
      .prepare(
        `INSERT INTO calendar_feed
           (id, workspace_id, name, timezone, from_date, to_date, token_digest,
            created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.name,
        input.timezone,
        input.fromDate,
        input.toDate,
        feedTokenDigest(token),
        input.createdBy,
        Date.now(),
        input.expiresAt,
      );
    return { row: this.get(input.id)!, token };
  }

  get(id: string): CalendarFeedRow | undefined {
    const raw = this.db.prepare("SELECT * FROM calendar_feed WHERE id = ?").get(id) as
      | RawRow
      | undefined;
    return raw === undefined ? undefined : toRow(raw);
  }

  /** The public-route lookup: by the presented token's digest. */
  getByToken(token: string): CalendarFeedRow | undefined {
    const raw = this.db
      .prepare("SELECT * FROM calendar_feed WHERE token_digest = ?")
      .get(feedTokenDigest(token)) as RawRow | undefined;
    return raw === undefined ? undefined : toRow(raw);
  }

  /** Newest first; includes revoked rows (the lifecycle audit trail). */
  list(workspaceId: string): CalendarFeedRow[] {
    return (
      this.db
        .prepare("SELECT * FROM calendar_feed WHERE workspace_id = ? ORDER BY created_at DESC")
        .all(workspaceId) as RawRow[]
    ).map(toRow);
  }

  /** Rotation: the old token dies NOW; returns the new one-time raw token. */
  rotate(id: string): { row: CalendarFeedRow; token: string } | undefined {
    const token = mintToken();
    const changed = this.db
      .prepare(
        "UPDATE calendar_feed SET token_digest = ?, rotated_at = ? WHERE id = ? AND revoked_at IS NULL",
      )
      .run(feedTokenDigest(token), Date.now(), id).changes;
    if (changed === 0) return undefined;
    return { row: this.get(id)!, token };
  }

  /** Immediate revocation: the row keeps revoked_at; the public route 404s. */
  revoke(id: string): boolean {
    return (
      this.db
        .prepare("UPDATE calendar_feed SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(Date.now(), id).changes > 0
    );
  }
}

// --- the event collection read ---------------------------------------------------

/** One normalized slot of a datetime value: a day node id + optional "HH:MM". */
interface DateSlot {
  nodeId: string;
  time: string | null;
}

function slotOf(value: unknown): DateSlot | null {
  if (typeof value === "string") return { nodeId: value, time: null };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const nodeId = (value as { nodeId?: unknown }).nodeId;
  if (typeof nodeId !== "string") return null;
  const time = (value as { time?: unknown }).time;
  return { nodeId, time: typeof time === "string" ? time : null };
}

/** The `{start, end}` view of a RANGE datetime value (either side open). */
function rangeOf(value: unknown): { start: DateSlot | null; end: DateSlot | null } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (!("start" in value) && !("end" in value)) return null;
  const raw = value as { start?: unknown; end?: unknown };
  return { start: slotOf(raw.start), end: slotOf(raw.end) };
}

/** A day-node reference → its ISO day; null when the id is not a day node. */
function dayIsoOfNodeId(nodeId: string): string | null {
  const parsed = parseDateNodeId(nodeId);
  if (parsed === null || parsed.precision !== "day") return null;
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  return `${pad(parsed.year, 4)}-${pad(parsed.month, 2)}-${pad(parsed.day, 2)}`;
}

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d! + days));
  return date.toISOString().slice(0, 10);
}

function addYearsIso(iso: string, years: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const year = y! + years;
  // Feb 29 clamps to Feb 28 — the probe window's edge, never an occurrence.
  const day = m === 2 && d === 29 ? 28 : d!;
  return `${String(year).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The normalized export shape of one event's date. */
export type FeedEventDate =
  | { kind: "allday"; startIso: string; /** INCLUSIVE last day. */ endIso: string }
  | {
      kind: "timed";
      startIso: string;
      startTime: string;
      endIso: string | null;
      endTime: string | null;
    };

export interface FeedEvent {
  nodeId: string;
  title: string;
  /** Node updated_at ?? created_at as epoch millis; null = unknown. */
  modifiedMs: number | null;
  date: FeedEventDate;
  repeat: { rule: RecurrenceRule; exdates: string[]; until: string | null } | null;
}

/** A per-event skip: the event's stable UID plus the honest reason. */
export interface FeedDiagnostic {
  uid: string;
  reason: string;
}

export function feedEventUid(nodeId: string): string {
  return `urn:uuid:${nodeId}`;
}

/** A per-event build outcome: either the event or its skip diagnostic. */
type EventOutcome = { event: FeedEvent } | { diagnostic: FeedDiagnostic };

function flattenTitle(content: string): string {
  try {
    const ast = JSON.parse(content) as ContentAst;
    const text = plainTextExcerpt(ast).trim();
    return text === "" ? "Untitled" : text;
  } catch {
    return "Untitled";
  }
}

function parseMs(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Normalize one node's authored eventDate value (+ its metadata's legacy
 * endDate span) into the export shape. Returns a diagnostic string when the
 * value cannot serialize without inventing data (a non-day date reference,
 * an inverted range, a mixed-precision range).
 */
function normalizeDate(value: unknown, metadata: unknown): FeedEventDate | string {
  const range = rangeOf(value);
  if (range !== null) {
    const startSlot = range.start ?? range.end;
    if (startSlot === null) return "the date range carries no day reference";
    const startIso = dayIsoOfNodeId(startSlot.nodeId);
    if (startIso === null) return "the date references a node that is not a day";
    const endSlot = range.end ?? range.start;
    const endIso = endSlot === null ? startIso : dayIsoOfNodeId(endSlot.nodeId);
    if (endIso === null) return "the date range's end references a node that is not a day";
    if (endIso < startIso) return "the date range ends before it starts";
    const startTime = range.start?.time ?? null;
    if (startTime === null) {
      // A range without a start time is untimed (the UI's own law — an end
      // time on an untimed range is display noise, never data).
      return { kind: "allday", startIso, endIso };
    }
    if (!isValidTimeOfDay(startTime)) return `invalid start time ${JSON.stringify(startTime)}`;
    const endTime = range.end?.time ?? null;
    if (range.end !== null && endTime === null && endIso !== startIso) {
      return "a timed start with an untimed end day cannot serialize without inventing an end time";
    }
    if (endTime !== null && !isValidTimeOfDay(endTime)) {
      return `invalid end time ${JSON.stringify(endTime)}`;
    }
    if (endTime !== null && endIso === startIso && endTime < startTime) {
      return "the date range ends before it starts";
    }
    return {
      kind: "timed",
      startIso,
      startTime,
      endIso: range.end === null ? null : endIso,
      endTime,
    };
  }
  const point = slotOf(value);
  if (point === null) return "the date value is not a recognizable day reference";
  const startIso = dayIsoOfNodeId(point.nodeId);
  if (startIso === null) return "the date references a node that is not a day";
  const spanEnd = spanEndOf(metadata); // legacy endDate span (inclusive)
  if (point.time === null) {
    const endIso = spanEnd !== null && spanEnd > startIso ? spanEnd : startIso;
    return { kind: "allday", startIso, endIso };
  }
  if (!isValidTimeOfDay(point.time)) return `invalid time ${JSON.stringify(point.time)}`;
  if (spanEnd !== null && spanEnd !== startIso) {
    return "a timed point with a span end cannot serialize without inventing an end time";
  }
  return { kind: "timed", startIso, startTime: point.time, endIso: null, endTime: null };
}

interface RawEventNodeRow {
  id: string;
  content: string;
  class_ids: string;
  updated_at: string | null;
  created_at: string | null;
}

/**
 * Read the workspace's exportable event collection: every active non-class
 * node whose class set reaches the `event` family (extends-aware, the
 * class_hierarchy closure) and that carries an authored eventDate value.
 * Per-event failures come back as diagnostics, never as throws — one bad
 * event must not kill the feed.
 */
export async function readFeedEvents(
  ctx: ServerContext,
  feed: CalendarFeedRow,
): Promise<{ events: FeedEvent[]; diagnostics: FeedDiagnostic[] }> {
  const store = await ctx.workspaces.storeFor(feed.workspaceId);
  const db = store.database;
  const familyRows = db
    .prepare("SELECT class_id FROM class_hierarchy WHERE ancestor_id = ?")
    .all(SYSTEM_CLASS_UUIDS.event) as Array<{ class_id: string }>;
  const family = new Set(familyRows.map((row) => row.class_id));
  family.add(SYSTEM_CLASS_UUIDS.event);

  const nodes = db
    .prepare(
      "SELECT id, content, class_ids, updated_at, created_at FROM node WHERE is_active = 1 AND is_class = 0",
    )
    .all() as RawEventNodeRow[];

  const dateStmt = db.prepare(
    "SELECT value, metadata FROM property_value WHERE node_id = ? AND property_schema_id = ? ORDER BY idx LIMIT 1",
  );
  const events: FeedEvent[] = [];
  const diagnostics: FeedDiagnostic[] = [];

  for (const node of nodes) {
    let classIds: unknown;
    try {
      classIds = JSON.parse(node.class_ids);
    } catch {
      continue;
    }
    if (!Array.isArray(classIds) || !classIds.some((id) => typeof id === "string" && family.has(id))) {
      continue;
    }
    const dateRow = dateStmt.get(node.id, SYSTEM_PROPERTY_UUIDS.eventDate) as
      | { value: string; metadata: string | null }
      | undefined;
    if (dateRow === undefined) continue; // no date — not in the calendar collection

    const uid = feedEventUid(node.id);
    let metadata: unknown = null;
    try {
      metadata = dateRow.metadata === null ? null : JSON.parse(dateRow.metadata);
    } catch {
      diagnostics.push({ uid, reason: "the date value's metadata is not valid JSON" });
      continue;
    }
    let dateValue: unknown;
    try {
      dateValue = JSON.parse(dateRow.value);
    } catch {
      diagnostics.push({ uid, reason: "the date value is not valid JSON" });
      continue;
    }
    let date: FeedEventDate | string;
    try {
      date = normalizeDate(dateValue, metadata);
    } catch (error) {
      diagnostics.push({
        uid,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (typeof date === "string") {
      diagnostics.push({ uid, reason: date });
      continue;
    }

    // The Repeat property: value (a canonical RRULE string, or a {nodeId}
    // carrier resolved through the target node's text) + exception metadata.
    let repeat: FeedEvent["repeat"] = null;
    const repeatRow = dateStmt.get(node.id, SYSTEM_PROPERTY_UUIDS.repeat) as
      | { value: string; metadata: string | null }
      | undefined;
    if (repeatRow !== undefined) {
      try {
        const rawValue: unknown = JSON.parse(repeatRow.value);
        let ruleText: string | null = null;
        if (typeof rawValue === "string") {
          ruleText = rawValue;
        } else if (typeof rawValue === "object" && rawValue !== null && !Array.isArray(rawValue)) {
          const carrierId = (rawValue as { nodeId?: unknown }).nodeId;
          if (typeof carrierId === "string") {
            const carrier = db.prepare("SELECT content FROM node WHERE id = ?").get(carrierId) as
              | { content: string }
              | undefined;
            if (carrier !== undefined) ruleText = flattenTitle(carrier.content);
          }
        }
        if (ruleText !== null && ruleText.trim() !== "") {
          const rule = parseRecurrenceRule(ruleText.trim());
          const repeatMetadata: unknown =
            repeatRow.metadata === null ? null : JSON.parse(repeatRow.metadata);
          repeat = {
            rule,
            exdates: exdatesOf(repeatMetadata),
            until: untilOf(repeatMetadata),
          };
          // The series anchor is the driving date's own day.
          if (!withinFeedRange(date, repeat, feed)) continue;
        }
      } catch (error) {
        // A present-but-corrupt rule or exception metadata fails loud per
        // event: exporting the event WITHOUT its rule would be a silently
        // changed series.
        const reason = `the recurrence rule is not exportable: ${
          error instanceof Error ? error.message : String(error)
        }`;
        diagnostics.push({ uid, reason });
        continue;
      }
    }
    if (repeat === null && !withinFeedRange(date, null, feed)) continue;

    events.push({
      nodeId: node.id,
      title: flattenTitle(node.content),
      modifiedMs: parseMs(node.updated_at) ?? parseMs(node.created_at),
      date,
      repeat,
    });
  }
  return { events, diagnostics };
}

/**
 * The feed's date-range filter. Non-recurring events overlap-test their
 * [start, end] span; recurring series test for at least one occurrence
 * inside the range (a series with no feed bounds always qualifies — an
 * unbounded series has occurrences arbitrarily far out).
 */
function withinFeedRange(
  date: FeedEventDate,
  repeat: FeedEvent["repeat"],
  feed: CalendarFeedRow,
): boolean {
  const from = feed.fromDate;
  const to = feed.toDate;
  if (from === null && to === null) return true;
  if (repeat === null) {
    const startIso = date.startIso;
    const endIso = date.kind === "allday" ? date.endIso : (date.endIso ?? date.startIso);
    if (to !== null && startIso > to) return false;
    if (from !== null && endIso < from) return false;
    return true;
  }
  const anchorIso = date.startIso;
  const windowFrom = from !== null && from > anchorIso ? from : anchorIso;
  const bound = [repeat.until, repeat.rule.until].filter((u): u is string => u != null).sort()[0];
  const windowTo = to ?? bound ?? addYearsIso(windowFrom > anchorIso ? windowFrom : anchorIso, 1000);
  if (windowFrom > windowTo) return false;
  return (
    occurrenceIsosOf({ rule: repeat.rule, anchorIso, exdates: repeat.exdates, ...(repeat.until !== null ? { until: repeat.until } : {}) }, windowFrom, windowTo, 1).length > 0
  );
}

// --- RFC 5545 serialization ------------------------------------------------------

/** RFC 5545 TEXT escape (the inverse of the corpus parser's unescapeText). */
export function escapeIcsText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\n", "\\n");
}

/**
 * Fold one logical line to ≤ 75 octets per physical line (UTF-8 safe — a
 * multibyte code point never splits across the fold). Continuation lines
 * carry the single leading SPACE, counted inside their 75 octets.
 */
export function foldIcsLine(line: string): string[] {
  const encoder = new TextEncoder();
  const segments: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    if (currentBytes + bytes > limit) {
      segments.push(current);
      current = "";
      currentBytes = 0;
      limit = 74; // the continuation's leading space rides inside the 75
    }
    current += ch;
    currentBytes += bytes;
  }
  segments.push(current);
  return segments.map((segment, index) => (index === 0 ? segment : ` ${segment}`));
}

function icsUtc(ms: number): string {
  return new Date(ms).toISOString().replaceAll(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function icsLocal(dayIso: string, time: string): string {
  return `${dayIso.replaceAll("-", "")}T${time.replace(":", "")}00`;
}

function icsDate(dayIso: string): string {
  return dayIso.replaceAll("-", "");
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
}

// --- VTIMEZONE generation (Intl tzdata, no dependency) ---------------------------

interface ZoneTransition {
  atMs: number;
  fromOffsetMin: number;
  toOffsetMin: number;
  name: string;
}

/** The zone's offset (minutes east of UTC) at a minute-aligned instant. */
function offsetMinutesAt(ms: number, zone: string): number {
  const wall = wallClockInZone(ms, zone);
  const [y, mo, d] = wall.dayIso.split("-").map(Number);
  const [h, mi] = wall.time.split(":").map(Number);
  return (Date.UTC(y!, mo! - 1, d!, h!, mi!) - ms) / 60_000;
}

function zoneShortName(ms: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    timeZoneName: "short",
  }).formatToParts(new Date(ms));
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "UTC";
}

/**
 * The zone's offset transitions inside [fromYear, toYear] (UTC years),
 * bisected to the minute from day-noon samples. Explicit observances (no
 * RRULE) — precisely correct for the covered window, whatever the zone's
 * rule history.
 */
function zoneTransitions(zone: string, fromYear: number, toYear: number): ZoneTransition[] {
  const transitions: ZoneTransition[] = [];
  const DAY = 86_400_000;
  let dayMs = Date.UTC(fromYear, 0, 1, 12);
  const endMs = Date.UTC(toYear + 1, 0, 1, 12);
  let prevOffset = offsetMinutesAt(dayMs, zone);
  while (dayMs < endMs) {
    const nextMs = dayMs + DAY;
    const offset = offsetMinutesAt(nextMs, zone);
    if (offset !== prevOffset) {
      let lo = dayMs; // prevOffset here
      let hi = nextMs; // offset here
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
        if (offsetMinutesAt(mid, zone) === prevOffset) lo = mid;
        else hi = mid;
      }
      transitions.push({
        atMs: hi,
        fromOffsetMin: prevOffset,
        toOffsetMin: offset,
        name: zoneShortName(hi, zone),
      });
      prevOffset = offset;
    }
    dayMs = nextMs;
  }
  return transitions;
}

/** The VTIMEZONE block for the feed's zone over the years the feed covers. */
export function buildVTimezone(zone: string, fromYear: number, toYear: number): string[] {
  const lines: string[] = ["BEGIN:VTIMEZONE", `TZID:${zone}`];
  for (const transition of zoneTransitions(zone, fromYear, toYear)) {
    // DTSTART is the transition instant expressed in the FROM offset (the
    // RFC's observance-start convention, e.g. 02:00 local standard time).
    const local = new Date(transition.atMs + transition.fromOffsetMin * 60_000);
    const stamp = local.toISOString().slice(0, 19).replaceAll(/[-:]/g, "");
    lines.push(
      `BEGIN:${transition.toOffsetMin > transition.fromOffsetMin ? "DAYLIGHT" : "STANDARD"}`,
      `DTSTART:${stamp}`,
      `TZOFFSETFROM:${formatOffset(transition.fromOffsetMin)}`,
      `TZOFFSETTO:${formatOffset(transition.toOffsetMin)}`,
      `TZNAME:${transition.name}`,
      "END:" + (transition.toOffsetMin > transition.fromOffsetMin ? "DAYLIGHT" : "STANDARD"),
    );
  }
  lines.push("END:VTIMEZONE");
  return lines;
}

// --- the feed document -------------------------------------------------------------

export interface RenderedFeed {
  ics: string;
  diagnostics: FeedDiagnostic[];
}

/** The RRULE line for an RR5 rule, or a skip reason when the mapping would
 *  CHANGE the rule's meaning (the contract: never a changed rule). */
function rruleLineFor(
  repeat: NonNullable<FeedEvent["repeat"]>,
  date: FeedEventDate,
  zone: string,
): string | string[] {
  const { rule } = repeat;
  if (rule.byday !== undefined && rule.byday.length > 0 && rule.freq !== "weekly") {
    return "the recurrence rule's BYDAY on a non-weekly rule has no lossless ICS mapping";
  }
  if (rule.bymonthday !== undefined && rule.bymonthday.length > 0 && rule.freq !== "monthly") {
    return "the recurrence rule's BYMONTHDAY on a non-monthly rule has no lossless ICS mapping";
  }
  const effectiveUntil = [rule.until, repeat.until]
    .filter((u): u is string => u != null)
    .sort()[0];
  if (rule.count !== undefined && effectiveUntil !== undefined) {
    return "a recurrence rule with both COUNT and a series end has no ICS mapping";
  }
  const parts = [`FREQ=${rule.freq.toUpperCase()}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.byday !== undefined && rule.byday.length > 0) parts.push(`BYDAY=${rule.byday.join(",")}`);
  if (rule.bymonthday !== undefined && rule.bymonthday.length > 0) {
    parts.push(`BYMONTHDAY=${rule.bymonthday.join(",")}`);
  }
  if (rule.count !== undefined) {
    parts.push(`COUNT=${rule.count}`);
  } else if (effectiveUntil !== undefined) {
    if (date.kind === "allday") {
      parts.push(`UNTIL=${icsDate(effectiveUntil)}`);
    } else {
      // RR5's UNTIL is an inclusive DAY; ICS wants a UTC datetime for a
      // TZID-anchored series — the inclusive day's last second in the feed
      // zone keeps exactly the same occurrences in the set.
      const [y, m, d] = effectiveUntil.split("-").map(Number);
      const lastSecond = zonedWallToUtcMs(y!, m!, d!, 23, 59, zone) + 59_000;
      parts.push(`UNTIL=${icsUtc(lastSecond)}`);
    }
  }
  const lines = [`RRULE:${parts.join(";")}`];
  if (repeat.exdates.length > 0) {
    if (date.kind === "allday") {
      lines.push(`EXDATE;VALUE=DATE:${repeat.exdates.map(icsDate).join(",")}`);
    } else {
      lines.push(
        `EXDATE;TZID=${zone}:${repeat.exdates.map((day) => icsLocal(day, date.startTime)).join(",")}`,
      );
    }
  }
  return lines;
}

function eventLines(event: FeedEvent, zone: string, diagnostics: FeedDiagnostic[]): string[] | null {
  const uid = feedEventUid(event.nodeId);
  const lines: string[] = ["BEGIN:VEVENT", `UID:${uid}`];
  const stamp = icsUtc(event.modifiedMs ?? Date.now());
  lines.push(`DTSTAMP:${stamp}`, `LAST-MODIFIED:${stamp}`, "SEQUENCE:0");
  lines.push(`SUMMARY:${escapeIcsText(event.title)}`);

  const date = event.date;
  if (date.kind === "allday") {
    lines.push(`DTSTART;VALUE=DATE:${icsDate(date.startIso)}`);
    // DTEND is EXCLUSIVE per RFC — the inclusive Notees end steps one day.
    lines.push(`DTEND;VALUE=DATE:${icsDate(addDaysIso(date.endIso, 1))}`);
  } else {
    lines.push(`DTSTART;TZID=${zone}:${icsLocal(date.startIso, date.startTime)}`);
    if (date.endIso !== null && date.endTime !== null) {
      lines.push(`DTEND;TZID=${zone}:${icsLocal(date.endIso, date.endTime)}`);
    }
  }

  if (event.repeat !== null) {
    const ruleLines = rruleLineFor(event.repeat, date, zone);
    if (typeof ruleLines === "string") {
      diagnostics.push({ uid, reason: ruleLines });
      return null;
    }
    lines.push(...ruleLines);
  }
  lines.push("END:VEVENT");
  return lines;
}

/** The years the VTIMEZONE must cover: every exported timed value, the
 *  current year, and the horizon of any unbounded timed series. */
function vtimezoneYears(events: FeedEvent[], now: Date): { fromYear: number; toYear: number } {
  let fromYear = now.getUTCFullYear() - 1;
  let toYear = now.getUTCFullYear() + 2;
  for (const event of events) {
    if (event.date.kind !== "timed") continue;
    const years = [event.date.startIso, event.date.endIso ?? event.date.startIso].map((iso) =>
      Number(iso.slice(0, 4)),
    );
    if (event.repeat !== null) {
      const bound = [event.repeat.until, event.repeat.rule.until]
        .filter((u): u is string => u != null)
        .sort()[0];
      years.push(bound !== undefined ? Number(bound.slice(0, 4)) : Number(event.date.startIso.slice(0, 4)) + 5);
      for (const exdate of event.repeat.exdates) years.push(Number(exdate.slice(0, 4)));
    }
    fromYear = Math.min(fromYear, ...years) - 1;
    toYear = Math.max(toYear, ...years) + 1;
  }
  return { fromYear, toYear };
}

/**
 * Render the feed's ICS document: the selected event collection's VEVENTs,
 * the VTIMEZONE for the feed's timezone when any timed value needs it, and
 * the per-event diagnostics as X-NOTEES-DIAGNOSTIC properties (the event's
 * UID + reason — never its title). Deterministic ordering (events by start
 * day then UID) so conditional-GET-style diffing stays sane.
 */
export async function renderCalendarFeed(ctx: ServerContext, feed: CalendarFeedRow): Promise<RenderedFeed> {
  if (!isValidTimeZone(feed.timezone)) {
    // The zone was validated at mint; a tzdata change since then fails loud
    // rather than emitting wrong times.
    throw new Error(`the feed's timezone ${JSON.stringify(feed.timezone)} is not a known IANA zone`);
  }
  const { events, diagnostics } = await readFeedEvents(ctx, feed);
  const zone = feed.timezone;
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Notees//Calendar Feed//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(feed.name)}`,
    `X-WR-TIMEZONE:${zone}`,
  ];

  const timed = events.some((event) => event.date.kind === "timed");
  if (timed) {
    const { fromYear, toYear } = vtimezoneYears(events, new Date());
    lines.push(...buildVTimezone(zone, fromYear, toYear));
  }

  const eventBodies: Array<{ sortKey: string; lines: string[] }> = [];
  for (const event of events) {
    const body = eventLines(event, zone, diagnostics);
    if (body === null) continue;
    eventBodies.push({ sortKey: `${event.date.startIso}${feedEventUid(event.nodeId)}`, lines: body });
  }
  eventBodies.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

  for (const diagnostic of diagnostics) {
    lines.push(`X-NOTEES-DIAGNOSTIC:${escapeIcsText(`${diagnostic.uid}: ${diagnostic.reason}`)}`);
  }
  for (const body of eventBodies) lines.push(...body.lines);
  lines.push("END:VCALENDAR");

  const folded = lines.flatMap((line) => foldIcsLine(line));
  return { ics: folded.join("\r\n") + "\r\n", diagnostics };
}
