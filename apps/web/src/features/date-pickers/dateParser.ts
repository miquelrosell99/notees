/**
 * Date Parser Utility
 *
 * Parses various date string formats into structured date info. Used by the
 * date-picker popup to recognize typed dates and natural-language literals.
 *
 * Supported formats:
 * - ISO: 20260804, 202604, 2026-02-09, 2026/02/09
 * - US: 02/09/2026, 02-09-2026
 * - EU: 09/02/2026, 09-02-2026, 09.02.2026
 *   (the slash/dash trailing-year forms are AMBIGUOUS between the US and EU
 *   readings — `parseDateCandidates` returns both, preferred order first;
 *   `parseDate` keeps the single best answer)
 * - Named months: Feb 9, 2026 / February 9 2026 / 9 Feb 2026 / Feb 2026
 *   (ordinal day suffixes ride: "Feb 9th", "9th February")
 * - Month only: February 2026 / Feb 2026
 * - Year only: 2026
 * - Relative: today, tonight, tomorrow, yesterday, next/last week/month/year,
 *   in N days/weeks/months/years, N days/weeks/months/years ago
 * - Weekdays: friday (the coming one — today when today IS Friday),
 *   next friday (strictly after the coming one when today matches),
 *   last friday (the most recent past one)
 * - An optional trailing wall-clock time: "tomorrow 14:30",
 *   "2026-10-09 09:15" (24h, minute precision), 12h with am/pm
 *   ("tomorrow at 5pm", "friday 5:30 pm"), "noon", "midnight" — the unified
 *   datetime value's time arm; callers at a coarser precision drop it.
 */

import { DATE_UUID_MAX_YEAR, DATE_UUID_MIN_YEAR } from "@notees/domain";

export interface ParsedDate {
  type: "day" | "month" | "year";
  year: number;
  month?: number; // 1-12
  day?: number; // 1-31
  /** Display label for the parsed date */
  label: string;
  /** Optional wall-clock time "HH:MM" (24h, zero-padded) from a trailing suffix. */
  time?: string;
}

const MONTH_NAMES: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

/** Weekday names → Date#getDay() index (0 = Sunday). */
const WEEKDAY_NAMES: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTH_DISPLAY = [
  "",
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The date-node id window (dates.ts `parse_date_uuid` acceptance range). */
const DATE_NODE_MIN_YEAR = DATE_UUID_MIN_YEAR;
const DATE_NODE_MAX_YEAR = DATE_UUID_MAX_YEAR;

/**
 * A bare 4-digit year the date system does NOT claim (outside the
 * 1900..2200 date-node window — 1711, 1066, 2450…). Pickers keep offering
 * a plain create for it, labeled as a year (`Create year "1711"`) rather
 * than a generic numbered page. Inside the window the date suggestion row
 * already owns the year affordance, so this stays false there.
 */
export function isPlainYearQuery(text: string): boolean {
  const match = /^(\d{4})$/.exec(text.trim());
  if (match === null) return false;
  const year = Number(match[1]);
  return year < DATE_NODE_MIN_YEAR || year > DATE_NODE_MAX_YEAR;
}

/**
 * Check if a year/month/day combination is a valid date
 */
function isValidDate(year: number, month?: number, day?: number): boolean {
  if (year < 1900 || year > 2200) return false;
  if (month !== undefined && (month < 1 || month > 12)) return false;
  if (day !== undefined && month !== undefined) {
    if (day < 1 || day > 31) return false;
    // Check actual days in month
    const daysInMonth = new Date(year, month, 0).getDate();
    if (day > daysInMonth) return false;
  }
  return true;
}

function formatLabel(
  type: "day" | "month" | "year",
  year: number,
  month?: number,
  day?: number,
): string {
  if (type === "year") return `${year}`;
  if (type === "month" && month) return `${MONTH_DISPLAY[month]} ${year}`;
  if (type === "day" && month && day) return `${MONTH_DISPLAY[month]} ${day}, ${year}`;
  return "";
}

/**
 * Try to parse a month name from a string, returns month number (1-12) or null
 */
function parseMonthName(str: string): number | null {
  return MONTH_NAMES[str.toLowerCase()] ?? null;
}

/**
 * The field order an ambiguous all-numeric trailing-year date resolves to
 * first: "02/12/2026" reads month-first (US) or day-first (EU). Callers
 * derive the preference from the user's dateFormat display setting
 * (`dateFormatFieldOrder` in ui/dateDisplay.ts).
 */
export type DateFieldOrder = "day-first" | "month-first";

/**
 * Parse a date string into structured date info.
 * Returns null if the string doesn't match any recognized date format.
 * The single-answer seam: the first (preferred) candidate of
 * `parseDateCandidates` under the default month-first order — every
 * previously-parsing input keeps its exact result.
 */
export function parseDate(input: string): ParsedDate | null {
  return parseDateCandidates(input)[0] ?? null;
}

/**
 * Every valid interpretation of the input, preferred field order first.
 * Only the all-numeric slash/dash trailing-year forms are ambiguous (both
 * the day-first and the month-first reading are returned when both are
 * valid and distinct); every other arm answers at most one candidate. A
 * trailing wall-clock time rides EVERY candidate.
 */
export function parseDateCandidates(
  input: string,
  prefer: DateFieldOrder = "month-first",
): ParsedDate[] {
  const trimmed = input.trim();
  if (!trimmed) return [];

  // Split a trailing wall-clock time off the date expression; the time
  // rides the result when present. Accepted shapes: 24h "14:30", 12h with
  // am/pm ("5pm", "5:30 pm", optionally "at "-prefixed), "noon",
  // "midnight".
  let dateText = trimmed;
  let time: string | undefined;

  const named = trimmed.match(/^(.*?)(?:\s+at)?\s+(noon|midnight)$/i);
  if (named !== null && named[1]!.trim() !== "") {
    time = named[2]!.toLowerCase() === "noon" ? "12:00" : "00:00";
    dateText = named[1]!.trim();
  } else {
    const twelveHour = trimmed.match(
      /^(.*?)(?:\s+at)?\s+(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?$/i,
    );
    if (twelveHour !== null && twelveHour[1]!.trim() !== "") {
      let hour = parseInt(twelveHour[2]!, 10);
      if (hour >= 1 && hour <= 12) {
        const pm = twelveHour[4]!.toLowerCase() === "p";
        if (hour === 12) hour = 0;
        if (pm) hour += 12;
        time = `${String(hour).padStart(2, "0")}:${twelveHour[3] ?? "00"}`;
        dateText = twelveHour[1]!.trim();
      }
    }
    if (time === undefined) {
      const twentyFourHour = trimmed.match(/^(.*?)(?:\s+at)?\s+(\d{1,2}):([0-5]\d)$/);
      if (twentyFourHour !== null) {
        const hour = parseInt(twentyFourHour[2]!, 10);
        if (hour <= 23) {
          time = `${String(hour).padStart(2, "0")}:${twentyFourHour[3]}`;
          dateText = twentyFourHour[1]!.trim();
          if (dateText === "") return [];
        }
      }
    }
  }

  const parsed = parseDateOnly(dateText, prefer);
  return time !== undefined ? parsed.map((candidate) => ({ ...candidate, time })) : parsed;
}

function parseDateOnly(trimmed: string, prefer: DateFieldOrder): ParsedDate[] {
  const numeric = parseNumericTrailingYear(trimmed, prefer);
  if (numeric !== null) return numeric;
  const single = parseDateOnlySingle(trimmed);
  return single === null ? [] : [single];
}

/**
 * The all-numeric trailing-year forms. Slash/dash separators are AMBIGUOUS
 * between the US (month-first) and EU (day-first) readings — both valid,
 * distinct interpretations come back, the preferred order first; dots stay
 * day-first only (the European convention, the pre-candidates behavior).
 * Null when the shape doesn't match at all (the caller falls through to the
 * other arms); an empty array when the shape matches but neither reading is
 * a valid date.
 */
function parseNumericTrailingYear(trimmed: string, prefer: DateFieldOrder): ParsedDate[] | null {
  // US + EU slash/dash: MM/DD/YYYY, DD/MM/YYYY (and the - variants).
  const slashDash = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (slashDash !== null) {
    const a = parseInt(slashDash[1]!, 10);
    const b = parseInt(slashDash[2]!, 10);
    const year = parseInt(slashDash[3]!, 10);
    const dayFirst: ParsedDate | null = isValidDate(year, b, a)
      ? { type: "day", year, month: b, day: a, label: formatLabel("day", year, b, a) }
      : null;
    const monthFirst: ParsedDate | null = isValidDate(year, a, b)
      ? { type: "day", year, month: a, day: b, label: formatLabel("day", year, a, b) }
      : null;
    if (dayFirst !== null && monthFirst !== null) {
      if (dayFirst.month === monthFirst.month && dayFirst.day === monthFirst.day) return [dayFirst];
      return prefer === "day-first" ? [dayFirst, monthFirst] : [monthFirst, dayFirst];
    }
    if (dayFirst !== null) return [dayFirst];
    if (monthFirst !== null) return [monthFirst];
    return [];
  }
  // EU dot format: DD.MM.YYYY — day-first only.
  const dot = trimmed.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dot !== null) {
    const day = parseInt(dot[1]!, 10);
    const month = parseInt(dot[2]!, 10);
    const year = parseInt(dot[3]!, 10);
    if (isValidDate(year, month, day)) {
      return [{ type: "day", year, month, day, label: formatLabel("day", year, month, day) }];
    }
    return [];
  }
  return null;
}

function parseDateOnlySingle(trimmed: string): ParsedDate | null {
  const dayLabel = (d: Date): string =>
    formatLabel("day", d.getFullYear(), d.getMonth() + 1, d.getDate());

  // --- Relative dates ---
  const lower = trimmed.toLowerCase();
  if (lower === "today") {
    const d = new Date();
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "tomorrow") {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "yesterday") {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "tonight") {
    // The evening convention: today at 20:00 (an explicit trailing time
    // still wins — parseDate overrides when one parsed).
    const d = new Date();
    return {
      type: "day",
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      label: dayLabel(d),
      time: "20:00",
    };
  }

  // --- Relative expressions ---
  // "next week" / "last week" / "in N days" / "N days ago"
  if (lower === "next week") {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "last week") {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "next month") {
    const d = new Date();
    d.setMonth(d.getMonth() + 1);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "last month") {
    const d = new Date();
    d.setMonth(d.getMonth() - 1);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "next year") {
    const d = new Date();
    d.setFullYear(d.getFullYear() + 1);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  if (lower === "last year") {
    const d = new Date();
    d.setFullYear(d.getFullYear() - 1);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  // "in N days/weeks/months/years"
  const inNMatch = lower.match(/^in\s+(\d+)\s+(days?|weeks?|months?|years?)$/);
  if (inNMatch) {
    const n = parseInt(inNMatch[1]!, 10);
    const unit = inNMatch[2]!.replace(/s$/, "");
    const d = new Date();
    if (unit === "day") d.setDate(d.getDate() + n);
    else if (unit === "week") d.setDate(d.getDate() + n * 7);
    else if (unit === "month") d.setMonth(d.getMonth() + n);
    else if (unit === "year") d.setFullYear(d.getFullYear() + n);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }
  // "N days/weeks/months/years ago"
  const agoMatch = lower.match(/^(\d+)\s+(days?|weeks?|months?|years?)\s+ago$/);
  if (agoMatch) {
    const n = parseInt(agoMatch[1]!, 10);
    const unit = agoMatch[2]!.replace(/s$/, "");
    const d = new Date();
    if (unit === "day") d.setDate(d.getDate() - n);
    else if (unit === "week") d.setDate(d.getDate() - n * 7);
    else if (unit === "month") d.setMonth(d.getMonth() - n);
    else if (unit === "year") d.setFullYear(d.getFullYear() - n);
    return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
  }

  // --- Weekdays ---
  // Bare weekday = the coming occurrence (today included); "next X" = the
  // same, except today-matches roll a week out; "last X" = the most recent
  // past one (today excluded).
  const weekdayMatch = lower.match(/^(?:(next|last)\s+)?([a-z]+)$/);
  if (weekdayMatch) {
    const target = WEEKDAY_NAMES[weekdayMatch[2]!];
    if (target !== undefined) {
      const d = new Date();
      const todayDow = d.getDay();
      const mod = weekdayMatch[1];
      let delta: number;
      if (mod === "last") {
        delta = -((todayDow - target + 7) % 7 || 7);
      } else if (mod === "next") {
        delta = (target - todayDow + 7) % 7 || 7;
      } else {
        delta = (target - todayDow + 7) % 7;
      }
      d.setDate(d.getDate() + delta);
      return { type: "day", year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), label: dayLabel(d) };
    }
  }

  // --- ISO basic format: YYYYMMDD ---
  const isoBasicMatch = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (isoBasicMatch) {
    const year = parseInt(isoBasicMatch[1]!, 10);
    const month = parseInt(isoBasicMatch[2]!, 10);
    const day = parseInt(isoBasicMatch[3]!, 10);
    if (isValidDate(year, month, day)) {
      return { type: "day", year, month, day, label: formatLabel("day", year, month, day) };
    }
  }

  // --- ISO basic month: YYYYMM ---
  const isoBasicMonthMatch = trimmed.match(/^(\d{4})(\d{2})$/);
  if (isoBasicMonthMatch) {
    const year = parseInt(isoBasicMonthMatch[1]!, 10);
    const month = parseInt(isoBasicMonthMatch[2]!, 10);
    if (isValidDate(year, month)) {
      return { type: "month", year, month, label: formatLabel("month", year, month) };
    }
  }

  // --- ISO format: YYYY-MM-DD or YYYY/MM/DD ---
  const isoMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1]!, 10);
    const month = parseInt(isoMatch[2]!, 10);
    const day = parseInt(isoMatch[3]!, 10);
    if (isValidDate(year, month, day)) {
      return { type: "day", year, month, day, label: formatLabel("day", year, month, day) };
    }
  }

  // --- ISO month: YYYY-MM ---
  const isoMonthMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})$/);
  if (isoMonthMatch) {
    const year = parseInt(isoMonthMatch[1]!, 10);
    const month = parseInt(isoMonthMatch[2]!, 10);
    if (isValidDate(year, month)) {
      return { type: "month", year, month, label: formatLabel("month", year, month) };
    }
  }

  // --- Named month formats ---
  // "Month Day, Year" or "Month Day Year" — e.g., "February 9, 2026", "Feb 9 2026"
  const namedMDY = trimmed.match(/^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i);
  if (namedMDY) {
    const month = parseMonthName(namedMDY[1]!);
    const day = parseInt(namedMDY[2]!, 10);
    const year = parseInt(namedMDY[3]!, 10);
    if (month && isValidDate(year, month, day)) {
      return { type: "day", year, month, day, label: formatLabel("day", year, month, day) };
    }
  }

  // "Day Month Year" — e.g., "9 February 2026", "9th Feb 2026"
  const namedDMY = trimmed.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})$/i);
  if (namedDMY) {
    const day = parseInt(namedDMY[1]!, 10);
    const month = parseMonthName(namedDMY[2]!);
    const year = parseInt(namedDMY[3]!, 10);
    if (month && isValidDate(year, month, day)) {
      return { type: "day", year, month, day, label: formatLabel("day", year, month, day) };
    }
  }

  // "Day Month" (no year, use current year) — e.g., "9 February", "9th Feb"
  const namedDMNoYear = trimmed.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)$/i);
  if (namedDMNoYear) {
    const day = parseInt(namedDMNoYear[1]!, 10);
    const month = parseMonthName(namedDMNoYear[2]!);
    if (month) {
      const year = new Date().getFullYear();
      if (isValidDate(year, month, day)) {
        return { type: "day", year, month, day, label: formatLabel("day", year, month, day) };
      }
    }
  }

  // "Month Day" (no year, use current year) — e.g., "February 9", "Feb 9th"
  const namedMDNoYear = trimmed.match(/^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/i);
  if (namedMDNoYear) {
    const month = parseMonthName(namedMDNoYear[1]!);
    const day = parseInt(namedMDNoYear[2]!, 10);
    if (month) {
      const year = new Date().getFullYear();
      if (isValidDate(year, month, day)) {
        return { type: "day", year, month, day, label: formatLabel("day", year, month, day) };
      }
    }
  }

  // "Month Year" — e.g., "February 2026", "Feb 2026"
  const namedMY = trimmed.match(/^([A-Za-z]+)\s+(\d{4})$/);
  if (namedMY) {
    const month = parseMonthName(namedMY[1]!);
    const year = parseInt(namedMY[2]!, 10);
    if (month && isValidDate(year, month)) {
      return { type: "month", year, month, label: formatLabel("month", year, month) };
    }
  }

  // "Month" only (use current year) — e.g., "February", "Feb"
  // Only match if it's purely a month name
  const monthOnly = parseMonthName(trimmed);
  if (monthOnly) {
    const year = new Date().getFullYear();
    return { type: "month", year, month: monthOnly, label: formatLabel("month", year, monthOnly) };
  }

  // --- Year only: 4-digit year ---
  const yearMatch = trimmed.match(/^(\d{4})$/);
  if (yearMatch) {
    const year = parseInt(yearMatch[1]!, 10);
    if (isValidDate(year)) {
      return { type: "year", year, label: formatLabel("year", year) };
    }
  }

  return null;
}
