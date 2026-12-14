/**
 * routing — the URL ↔ view mapping seam (framework-free).
 *
 * Hub routes (`/journal`, `/inbox`, …), the settings-section path mapping,
 * the calendar's zoom/day subroutes (`/calendar/<zoom>/<iso>`), the in-app
 * Back/Forward stack tracker, and the ONE tab-title rule (law 9 — view
 * surfaces own their tab title). App owns the state; this module owns the
 * pure path/stack/title logic. Exported pieces are unit-tested by the
 * routing/title/nav-stack suites.
 */

import { NAV_ENTRIES, type NavKey } from "./Sidebar.js";
import {
  SETTINGS_SECTIONS,
  pathForSettingsSection,
  settingsSectionFromPath,
  type SettingsSection,
} from "../../features/settings/SettingsPage.js";
import { readDeviceSetting } from "../../features/settings/deviceSettings.js";
import { DEFAULT_SOURCES_QUERY, parseSourcesQuery, type SourcesQueryState } from "../../features/sources/sourcesQuery.js";
import { formatDateName } from "../dateDisplay.js";
import { UI_DATE_LOCALE, weekDaysOfIso } from "../../features/calendar/calendarViewUtils.js";

/**
 * Hub routes: each NAVIGATION entry has a URL (`/journal`, `/inbox`, …) so a
 * reload or deep link boots straight into that hub. `/journals` is accepted
 * as a friendly alias.
 */
const NAV_PATHS: Record<string, NavKey> = {
  journal: "journal",
  journals: "journal",
  calendar: "calendar",
  inbox: "inbox",
  pages: "pages",
  classes: "classes",
  whiteboards: "whiteboards",
  tasks: "tasks",
  cards: "cards",
  sources: "sources",
  contacts: "contacts",
  assets: "assets",
  graph: "graph",
  trash: "trash",
  archived: "archived",
  shares: "shares",
};

export function navFromPath(pathname: string): NavKey | null {
  const key = pathname.replace(/^\//, "").replace(/\/$/, "").toLowerCase();
  if (NAV_PATHS[key] !== undefined) return NAV_PATHS[key];
  // The calendar owns its subroutes (`/calendar/<zoom>/<day>` — the zoom and
  // the day ride the calendarRoute seam, not the hub key): any /calendar/*
  // path still boots the calendar hub. The cards hub owns /cards the same
  // way: the review session rides /cards/review (the review surface's seam),
  // and any /cards/* path still boots the cards hub.
  const first = key.split("/")[0] ?? "";
  if (first === "calendar") return "calendar";
  if (first === "cards") return "cards";
  return null;
}

export function pathForNav(nav: NavKey): string {
  return `/${nav}`;
}

/** The cards review-session route (Task 10 renders the surface). */
export function pathForCardsReview(): string {
  return "/cards/review";
}

/** The routed visual query builder's path (law 9 — the surface owns its URL). */
export function pathForQueryBuilder(): string {
  return "/query-builder";
}

/** The routed scripting console's path (law 9 — the surface owns its URL). */
export function pathForConsole(): string {
  return "/console";
}

/**
 * True while the URL is the console's route (the /query-builder precedent —
 * a standalone surface beside the hubs, not a nav key).
 */
export function consoleFromPath(pathname: string): boolean {
  return pathname.replace(/\/$/, "") === pathForConsole();
}

/**
 * True while the URL is the query builder's route (the /search precedent —
 * a standalone surface beside the hubs, not a nav key). Boot deep links and
 * every popstate landing set the flag; an optional ?q=/?ast= param carries
 * the seed query, read by the page on mount.
 */
export function queryBuilderFromPath(pathname: string): boolean {
  return pathname.replace(/\/$/, "") === pathForQueryBuilder();
}

/**
 * The cards hub's subroute flag: true ONLY on the review surface's own
 * path. The review session rides /cards/review (law 9 — a view surface
 * owns its URL AND its tab title); any other /cards/* path is the hub.
 */
export function cardsReviewFromPath(pathname: string): boolean {
  return pathname.replace(/\/$/, "") === pathForCardsReview();
}

/**
 * The calendar's zoom ladder: the view's type lives here, beside the path mapping, so
 * the parse/build helpers and the tab-title register share one definition.
 */
export type CalendarZoom = "day" | "week" | "month" | "year" | "agenda";

const CALENDAR_ZOOM_SET: ReadonlySet<string> = new Set([
  "day",
  "week",
  "month",
  "year",
  "agenda",
]);

export function isCalendarZoom(value: string): value is CalendarZoom {
  return CALENDAR_ZOOM_SET.has(value);
}

/**
 * A compact URL day (YYYYMMDD, no dashes in calendar
 * URLs) that is a real local calendar day. The URL carries the compact
 * form; the app's internal iso stays dashed.
 */
export function isIsoDay(value: string): boolean {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month0 = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, month0, day);
  return (
    date.getFullYear() === year && date.getMonth() === month0 && date.getDate() === day
  );
}

/** The compact URL form of a dashed local iso day (-> 20261020). */
function compactIso(iso: string): string {
  return iso.replace(/-/g, "");
}

/** The dashed internal form of a compact URL day (20261020 ->). */
export function dashedIso(compact: string): string {
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
}

/**
 * The calendar surface's parsed route: the URL's zoom + selected day. A null
 * `zoom` is the bare-calendar default (the `calendarZoom` device setting
 * fills it); a null `iso` is the today default. The whole result is null
 * when the path is not a calendar route at all.
 */
export interface CalendarRoute {
  zoom: CalendarZoom | null;
  iso: string | null;
}

/**
 * Parse `/calendar`, `/calendar/<zoom>`, `/calendar/<zoom>/<iso>` into the
 * route state. Only valid zooms ride the URL — anything else parses as the
 * bare default (`{ zoom: null, iso: null }`, still a calendar route); a
 * malformed/absent iso is ignored (null = today). Returns null for
 * non-calendar paths.
 */
export function calendarRouteFromPath(pathname: string): CalendarRoute | null {
  const segments = pathname.split("/").filter((segment) => segment !== "");
  if (segments.length === 0 || segments[0]!.toLowerCase() !== "calendar") return null;
  // Valid zooms only: an invalid zoom segment falls back to the bare default
  // wholesale (the iso is the ZOOM's segment — it never rides alone).
  if (segments.length < 2 || !isCalendarZoom(segments[1]!)) return { zoom: null, iso: null };
  const iso =
    segments.length >= 3 && isIsoDay(segments[2]!) ? dashedIso(segments[2]!) : null;
  return { zoom: segments[1]! as CalendarZoom, iso };
}

/**
 * Build the calendar path: `/calendar/<zoom>` or `/calendar/<zoom>/<day>` —
 * the day in the compact YYYYMMDD URL register.
 */
export function pathForCalendar(zoom: CalendarZoom, iso: string | null = null): string {
  return iso !== null ? `/calendar/${zoom}/${compactIso(iso)}` : `/calendar/${zoom}`;
}

/**
 * The calendar tab-title's period register (law 9 — the calendar names the
 * surface + the visible period): day = the formatted day (the user's
 * date-format setting, like the view's own date line); week = the week's
 * date range ("Week of 19 Oct – 25 Oct"); month/agenda = the long month +
 * year of the visible period; year = the year. The App's title writer
 * appends " — Calendar".
 */
export function calendarPeriodTitle(
  zoom: CalendarZoom,
  period: { iso: string; year: number; month0: number; firstDayOfWeek: number },
): string {
  switch (zoom) {
    case "day":
      return formatDateName(period.iso.replace(/-/g, "")) ?? period.iso;
    case "week": {
      const days = weekDaysOfIso(period.iso, period.firstDayOfWeek);
      const fmt = (iso: string): string => {
        const [y, m, d] = iso.split("-").map(Number);
        return new Date(y!, m! - 1, d!).toLocaleDateString(UI_DATE_LOCALE, {
          day: "numeric",
          month: "short",
        });
      };
      return `Week of ${fmt(days[0]!)} – ${fmt(days[6]!)}`;
    }
    case "year":
      return String(period.year);
    case "month":
    case "agenda":
      return new Date(period.year, period.month0, 1).toLocaleDateString(UI_DATE_LOCALE, {
        month: "long",
        year: "numeric",
      });
  }
}

/** Push a settings-section change onto the history stack (the URL seam the
 *  popstate handler maps back); exported for the routing tests. */
export function pushSettingsSection(section: SettingsSection): void {
  window.history.pushState({ settings: section }, "", pathForSettingsSection(section));
}

/**
 * Back/forward navigation drives the selection / views / settings section.
 * Exported for the routing tests, mirroring the other handler factories.
 */
export function popStateNavHandler(opts: {
  openManager: () => void;
  closeManager: () => void;
  setNav: (nav: NavKey) => void;
  setNode: (id: string | null) => void;
  setSettingsSection: (section: SettingsSection | null) => void;
  /** The /search route flag; omitted by older callers (a no-op). */
  setSearch?: ((open: boolean) => void) | undefined;
  /** The /query-builder route flag (law 9); omitted = no-op. */
  setQueryBuilder?: ((open: boolean) => void) | undefined;
  /** The /console route flag (law 9); omitted = no-op. */
  setConsole?: ((open: boolean) => void) | undefined;
  /** The calendar's parsed route (null off the surface); omitted = no-op. */
  setCalendarRoute?: ((route: CalendarRoute | null) => void) | undefined;
  /** The cards-review subroute flag (law 9); omitted = no-op. */
  setCardsReview?: ((open: boolean) => void) | undefined;
  /** The Sources hub's parsed query state (law 9 — the hub owns its URL);
   *  parsed on /sources landings, reset to the default everywhere else;
   *  omitted = no-op. */
  setSourcesQuery?: ((query: SourcesQueryState) => void) | undefined;
  /** The back/forward tracker's seam: fires with the landed URL (every branch). */
  onNavigated?: ((url: string) => void) | undefined;
}): () => void {
  return () => {
    const path = window.location.pathname;
    opts.onNavigated?.(path + window.location.search);
    opts.setSettingsSection(settingsSectionFromPath(path));
    opts.setCalendarRoute?.(calendarRouteFromPath(path));
    // The query-builder route flag rides every landing (the calendar-route
    // precedent — true on /query-builder, false everywhere else).
    opts.setQueryBuilder?.(queryBuilderFromPath(path));
    // The console route flag rides the same seam (law 9).
    opts.setConsole?.(consoleFromPath(path));
    // The cards-review subroute flag (law 9 — the surface owns its URL and
    // its tab title; the calendar-route precedent).
    opts.setCardsReview?.(cardsReviewFromPath(path));
    // The sources grammar is the /surface's own — parse it ONLY on
    // /sources (another surface's ?q= is its own param, never ours);
    // landing anywhere else leaves the query at the default (law 9
    // state/URL parity, the calendar-route precedent above).
    opts.setSourcesQuery?.(
      path === "/sources" ? parseSourcesQuery(window.location.search) : DEFAULT_SOURCES_QUERY,
    );
    if (path === "/workspaces") {
      opts.openManager();
      return;
    }
    if (path === "/login" || path === "/auth") {
      opts.closeManager();
      opts.setNode(null);
      return;
    }
    if (path === "/search") {
      // The full-page search route: the flag carries it, like a settings
      // section (the query itself rides the ?q= param, read on mount).
      opts.closeManager();
      opts.setSearch?.(true);
      opts.setNode(null);
      return;
    }
    if (queryBuilderFromPath(path)) {
      // The routed query builder (law 9): the flag above carries it; the
      // seed query rides the ?q=/?ast= params, read by the page on mount.
      opts.closeManager();
      opts.setSearch?.(false);
      opts.setNode(null);
      return;
    }
    if (consoleFromPath(path)) {
      // The routed scripting console (law 9): the flag above carries it.
      opts.closeManager();
      opts.setSearch?.(false);
      opts.setNode(null);
      return;
    }
    const nav = navFromPath(path);
    if (nav !== null) {
      opts.closeManager();
      opts.setSearch?.(false);
      opts.setNav(nav);
      opts.setNode(null);
      return;
    }
    const match = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(path);
    opts.closeManager();
    opts.setSearch?.(false);
    opts.setNode(match !== null ? match[1]! : null);
  };
}

/**
 * The in-app navigation stack behind the top bar's Back/Forward arrows.
 * Every in-app navigation is a pushState with a distinct URL, so the App
 * tracks its OWN stack (entries + cursor) rather than asking the browser
 * (the browser stack reaches beyond the app — a Back that leaves Notees is
 * never what the arrows mean). Pure; exported for the routing tests.
 */
export interface NavStack {
  entries: string[];
  index: number;
}

/** The URL identity of a navigation: path + query (e.g. /search?q=x). */
export function currentNavUrl(loc: Pick<Location, "pathname" | "search"> = window.location): string {
  return loc.pathname + loc.search;
}

/** A push: truncate any forward tail, append, move the cursor. */
export function recordNavPush(stack: NavStack, url: string): NavStack {
  return { entries: [...stack.entries.slice(0, stack.index + 1), url], index: stack.index + 1 };
}

/**
 * A popstate landing: step the cursor toward the matching neighbor, or reset
 * to a single-entry stack when the URL is foreign (deep link typed by hand,
 * boot) — the stack only ever describes navigations the app recorded.
 */
export function recordNavPop(stack: NavStack, url: string): NavStack {
  if (stack.entries[stack.index - 1] === url) return { ...stack, index: stack.index - 1 };
  if (stack.entries[stack.index + 1] === url) return { ...stack, index: stack.index + 1 };
  if (stack.entries[stack.index] === url) return stack;
  return { entries: [url], index: 0 };
}

/**
 * The ONE tab-title rule (law 9 — view surfaces own their tab title): names
 * the open surface, mirroring the PageCard render precedence — the settings
 * section first, then the open node, then the full-page search, then the
 * active nav hub ("Trash - Notees", "Graph - Notees", …). A view without a
 * selection no longer leaves a stale title. The App's title effect is the
 * only writer; exported for the title tests, mirroring the other handler
 * factories.
 */
export function tabTitle(opts: {
  /** False while signed out / booting — the bare app name. */
  clientPresent: boolean;
  selectedPageId: string | null;
  settingsSection: SettingsSection | null;
  searchOpen: boolean;
  activeNav: NavKey;
  /** The resolved display name of the open node ("" when unknown). */
  nodeName: string;
  /**
   * The calendar view's period title (e.g. "October 2026" — the UI_DATE_LOCALE
   * pin keeps it English), set while the surface is mounted. The register
   * appends " - Notees" here, matching the day-page title
   * (" - Notees"); null/absent cedes to the hub register.
   */
  calendarTitle?: string | null;
  /** The cards-review subroute is showing (law 9 — "Review - Notees"). */
  cardsReview?: boolean | undefined;
  /** The routed query builder is showing (law 9 — "Query builder - Notees"). */
  queryBuilder?: boolean | undefined;
  /** The routed scripting console is showing (law 9 — "Console - Notees"). */
  console?: boolean | undefined;
  /** The Sources hub's matrix mode is showing (law 9 — "Matrix - Notees"). */
  sourcesMatrix?: boolean | undefined;
}): string {
  if (opts.settingsSection !== null) {
    const label =
      SETTINGS_SECTIONS.find((section) => section.id === opts.settingsSection)?.label ?? "Settings";
    return `${label} - Notees`;
  }
  if (!opts.clientPresent) return "Notees";
  if (opts.selectedPageId !== null) {
    return opts.nodeName !== "" ? `${opts.nodeName} - Notees` : "Notees";
  }
  if (opts.searchOpen) return "Search - Notees";
  if (opts.queryBuilder === true) return "Query builder - Notees";
  if (opts.console === true) return "Console - Notees";
  if (opts.cardsReview === true) return "Review - Notees";
  if (opts.sourcesMatrix === true) return "Matrix - Notees";
  if (opts.activeNav === "calendar" && opts.calendarTitle) return `${opts.calendarTitle} - Notees`;
  const entry = NAV_ENTRIES.find((item) => item.key === opts.activeNav);
  return entry !== undefined ? `${entry.label} - Notees` : "Notees";
}

/**
 * Initial view: a hub URL in the address bar wins; otherwise the journal
 * feed is the default ("open in journal view") with the device-local
 * "default view" preference overriding it (legacy choices that have no hub
 * in this build land on Pages).
 */
export function initialNav(): NavKey {
  const fromPath = navFromPath(window.location.pathname);
  if (fromPath !== null) return fromPath;
  const view = readDeviceSetting<string | null>("defaultView", null);
  if (view === null) return "journal";
  if (view === "journal" || view === "today") return "journal";
  return "pages";
}
