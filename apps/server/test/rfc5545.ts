/**
 * An INDEPENDENT, strict RFC 5545 iCalendar reader — TEST-ONLY code.
 *
 * This parser exists so the calendar interop corpus (calendar-ics-corpus.test.ts)
 * and the feed round-trip suite (calendar-feeds.test.ts) can check the server's
 * ICS handling against a second, deliberately separate implementation: it shares
 * no code with `src/calendar-subscriptions.ts` / `src/calendar-feeds.ts` and
 * imports nothing from @notees/*, so a bug in the repo's parser/serializer cannot
 * cancel itself out in the comparison.
 *
 * Strictness (fail loud — Rfc5545ParseError, never a silent repair):
 *  - unfolding per RFC 5545 §3.1 (CRLF + single SPACE/HTAB continuation; a
 *    continuation before any content line, an empty line mid-stream, or an
 *    unterminated stream throws);
 *  - content lines parse as NAME[;PARAM=VALUE]*:VALUE with quoted-string
 *    parameter values (a quoted value may contain ':', ';', ','); a line
 *    without a ':' separator or with an invalid name throws;
 *  - component nesting is checked: END must match the open BEGIN, a property
 *    outside any component throws, EOF with an open component throws, and the
 *    single top-level component must be VCALENDAR;
 *  - TEXT unescaping is strict: \\, \;, \,, \n/\N only — any other escape or a
 *    dangling backslash throws;
 *  - DATE / DATE-TIME values are validated against the real calendar.
 *
 * It is NOT a semantic validator: a VEVENT missing UID/DTSTART still parses
 * (the projection counts it invalid) — the corpus decides what "supported"
 * means, the parser only guarantees the bytes were read honestly.
 */

export class Rfc5545ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Rfc5545ParseError";
  }
}

export interface Rfc5545Property {
  /** Uppercased property name (e.g. "DTSTART"). */
  name: string;
  /** Uppercased parameter names → raw (unquoted) values. */
  params: ReadonlyMap<string, string>;
  /** The raw value text (unfolded, NOT unescaped). */
  value: string;
}

export interface Rfc5545Component {
  /** Uppercased component name (e.g. "VCALENDAR", "VEVENT", "VTIMEZONE"). */
  name: string;
  properties: Rfc5545Property[];
  components: Rfc5545Component[];
}

/** Unfold folded lines (CRLF/LF + SPACE/HTAB continuation) into logical lines. */
function unfold(text: string): string[] {
  const physical = text.split(/\r\n|\n|\r/);
  const logical: string[] = [];
  for (const line of physical) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (logical.length === 0) {
        throw new Rfc5545ParseError("a continuation line appears before any content line");
      }
      logical[logical.length - 1] += line.slice(1);
      continue;
    }
    logical.push(line);
  }
  // A trailing newline terminates the last content line; it is not a line itself.
  while (logical.length > 0 && logical[logical.length - 1] === "") logical.pop();
  if (logical.some((line) => line === "")) {
    throw new Rfc5545ParseError("an empty line inside the stream is not a content line");
  }
  return logical;
}

const PROPERTY_NAME = /^[A-Za-z0-9-]+$/;
const PARAM_NAME = /^[A-Za-z0-9-]+$/;

/** Split on `separator` outside double quotes. */
function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (ch === separator && !quoted) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quoted) throw new Rfc5545ParseError(`unbalanced quote in ${JSON.stringify(text)}`);
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  if (value.startsWith('"') || value.endsWith('"')) {
    if (!(value.startsWith('"') && value.endsWith('"') && value.length >= 2)) {
      throw new Rfc5545ParseError(`unbalanced quote in parameter value ${JSON.stringify(value)}`);
    }
    return value.slice(1, -1);
  }
  return value;
}

/** Parse one logical line into NAME[;PARAM=VALUE]*:VALUE. */
export function parseContentLine(line: string): Rfc5545Property {
  // The value separator is the first ':' outside quotes.
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') quoted = !quoted;
    if (ch === ":" && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon === -1) {
    throw new Rfc5545ParseError(`content line without a ':' separator: ${JSON.stringify(line)}`);
  }
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segments = splitOutsideQuotes(head, ";");
  const name = segments[0]!;
  if (!PROPERTY_NAME.test(name)) {
    throw new Rfc5545ParseError(`invalid property name in ${JSON.stringify(line)}`);
  }
  const params = new Map<string, string>();
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      throw new Rfc5545ParseError(`malformed parameter ${JSON.stringify(segment)} in ${JSON.stringify(line)}`);
    }
    const paramName = segment.slice(0, eq);
    if (!PARAM_NAME.test(paramName)) {
      throw new Rfc5545ParseError(`invalid parameter name in ${JSON.stringify(line)}`);
    }
    params.set(paramName.toUpperCase(), unquote(segment.slice(eq + 1)));
  }
  return { name: name.toUpperCase(), params, value };
}

/**
 * Parse a whole iCalendar stream into its VCALENDAR root component.
 * Structure is checked strictly; property VALUES stay raw (use
 * {@link unescapeText} / {@link parseDateValue} for typed reads).
 */
export function parseICalendar(text: string): Rfc5545Component {
  const lines = unfold(text);
  let root: Rfc5545Component | null = null;
  const stack: Rfc5545Component[] = [];
  for (const line of lines) {
    const property = parseContentLine(line);
    if (property.name === "BEGIN") {
      const component: Rfc5545Component = {
        name: property.value.toUpperCase(),
        properties: [],
        components: [],
      };
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        parent.components.push(component);
      } else {
        if (root !== null) {
          throw new Rfc5545ParseError("a second top-level component follows the VCALENDAR");
        }
        root = component;
      }
      stack.push(component);
      continue;
    }
    if (property.name === "END") {
      const open = stack.pop();
      if (open === undefined) {
        throw new Rfc5545ParseError(`END:${property.value} without a matching BEGIN`);
      }
      if (open.name !== property.value.toUpperCase()) {
        throw new Rfc5545ParseError(`END:${property.value} closes BEGIN:${open.name}`);
      }
      continue;
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      throw new Rfc5545ParseError(`property ${property.name} outside any component`);
    }
    parent.properties.push(property);
  }
  if (stack.length > 0) {
    throw new Rfc5545ParseError(`unterminated component ${stack[stack.length - 1]!.name}`);
  }
  if (root === null || root.name !== "VCALENDAR") {
    throw new Rfc5545ParseError("the stream's top-level component is not VCALENDAR");
  }
  return root;
}

/** Strict TEXT unescape: \\, \;, \,, \n/\N only (RFC 5545 §3.3.11). */
export function unescapeText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = value[i + 1];
    if (next === undefined) throw new Rfc5545ParseError("a dangling backslash escape");
    if (next === "n" || next === "N") out += "\n";
    else if (next === "\\" || next === ";" || next === ",") out += next;
    else throw new Rfc5545ParseError(`unknown escape \\${next}`);
    i += 1;
  }
  return out;
}

// --- typed date values (independent of @notees/domain on purpose) -------------

export interface Rfc5545DateValue {
  kind: "date" | "datetime";
  /** YYYY-MM-DD (validated against the real calendar). */
  dayIso: string;
  /** HH:MM:SS for datetimes, null for dates. */
  time: string | null;
  zulu: boolean;
  tzid: string | null;
}

function isRealDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function dayIsoOf(year: string, month: string, day: string): string {
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  if (!isRealDay(y, mo, d)) {
    throw new Rfc5545ParseError(`not a real calendar day: ${year}-${month}-${day}`);
  }
  return `${year}-${month}-${day}`;
}

/**
 * Parse a DATE or DATE-TIME property value per its VALUE param (DATE-TIME is
 * the default). Strict shapes only: YYYYMMDD and YYYYMMDDTHHMMSS[Z].
 */
export function parseDateValue(property: Rfc5545Property): Rfc5545DateValue {
  const valueParam = property.params.get("VALUE")?.toUpperCase();
  const tzid = property.params.get("TZID") ?? null;
  const raw = property.value.trim();
  if (valueParam === "DATE" || (valueParam === undefined && /^\d{8}$/.test(raw))) {
    const match = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (match === null) {
      throw new Rfc5545ParseError(`invalid DATE value ${JSON.stringify(raw)}`);
    }
    return { kind: "date", dayIso: dayIsoOf(match[1]!, match[2]!, match[3]!), time: null, zulu: false, tzid: null };
  }
  const match = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (match === null) {
    throw new Rfc5545ParseError(`invalid DATE-TIME value ${JSON.stringify(raw)}`);
  }
  const [, y, mo, d, h, mi, s, z] = match;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 60) {
    throw new Rfc5545ParseError(`invalid DATE-TIME time in ${JSON.stringify(raw)}`);
  }
  return {
    kind: "datetime",
    dayIso: dayIsoOf(y!, mo!, d!),
    time: `${h}:${mi}:${s}`,
    zulu: z === "Z",
    tzid: z === "Z" ? null : tzid,
  };
}

// --- the VEVENT semantic projection --------------------------------------------

export interface SemanticEvent {
  uid: string;
  summary: string | null;
  start: Rfc5545DateValue;
  end: Rfc5545DateValue | null;
  /** The raw RRULE value (e.g. "FREQ=WEEKLY;BYDAY=MO,FR"), null when absent. */
  rrule: string | null;
  /** EXDATE values (multiple lines and comma-joined lists flattened). */
  exdates: Rfc5545DateValue[];
  /** The RECURRENCE-ID of a detached instance, null for a master/standalone. */
  recurrenceId: Rfc5545DateValue | null;
}

export interface VeventProjection {
  events: SemanticEvent[];
  /** VEVENTs missing UID or DTSTART — parsed but not projectable. */
  invalid: number;
}

function firstProperty(component: Rfc5545Component, name: string): Rfc5545Property | undefined {
  return component.properties.find((property) => property.name === name);
}

/**
 * Project the VCALENDAR's VEVENTs into the comparable semantic form. VTIMEZONE
 * and other components are ignored (their presence is asserted separately).
 */
export function projectVevents(calendar: Rfc5545Component): VeventProjection {
  const events: SemanticEvent[] = [];
  let invalid = 0;
  for (const component of calendar.components) {
    if (component.name !== "VEVENT") continue;
    const uidProperty = firstProperty(component, "UID");
    const startProperty = firstProperty(component, "DTSTART");
    if (uidProperty === undefined || startProperty === undefined) {
      invalid += 1;
      continue;
    }
    const summaryProperty = firstProperty(component, "SUMMARY");
    const endProperty = firstProperty(component, "DTEND");
    const rruleProperty = firstProperty(component, "RRULE");
    const recurrenceIdProperty = firstProperty(component, "RECURRENCE-ID");
    const exdates: Rfc5545DateValue[] = [];
    for (const property of component.properties) {
      if (property.name !== "EXDATE") continue;
      // An EXDATE line may carry a comma-joined value list.
      for (const piece of property.value.split(",")) {
        exdates.push(parseDateValue({ ...property, value: piece }));
      }
    }
    events.push({
      uid: unescapeText(uidProperty.value),
      summary: summaryProperty === undefined ? null : unescapeText(summaryProperty.value),
      start: parseDateValue(startProperty),
      end: endProperty === undefined ? null : parseDateValue(endProperty),
      rrule: rruleProperty === undefined ? null : rruleProperty.value,
      exdates,
      recurrenceId: recurrenceIdProperty === undefined ? null : parseDateValue(recurrenceIdProperty),
    });
  }
  return { events, invalid };
}
