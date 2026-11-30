/**
 * CalendarView — the grid-first Google-style calendar behind the sidebar's
 * Calendar entry: a top bar with the Day/Week/Month/Year/Agenda ladder (the
 * SelectionButton button-switch) and a centered period navigator, and one
 * body per zoom. Day and Week ride the TimeGrid (the
 * Google time-grid register): an all-day band above a 24-hour interval
 * grid, timed events as absolutely-positioned cards, the red now-line,
 * dblclick-at-hour creates. Month/Year ride the CalendarGrid — the events
 * read model (calendarRows.eventRowsForDays: event-family nodes dated into
 * the day or embedded in its page) as colored blocks, drag-create,
 * dblclick-to-create. The Agenda zoom lists the days
 * with events in one windowed column (AgendaView). The old day agenda
 * (the DayAgenda cards column) retired with the time grid.
 *
 * Data flow follows the JournalsView pattern: synchronous reads off the
 * local store plus client.subscribe re-render. Times and ranges: a datetime value may carry a clock time and span a range of
 * days — spannedRowsOf expands ranges across their covered days, and the
 * time grid splits each day's rows into the all-day band vs the hour grid
 * (calendarRows.timeGridSplitForDays).
 */

import { useEffect, useMemo, useRef, useState } from "react";

import { SYSTEM_CLASS_UUIDS } from "@notees/domain";

import { formatDateName } from "../../ui/dateDisplay.js";
import { MainContentFrame } from "../../ui/MainContentFrame.js";
import { useDeviceSetting } from "../settings/deviceSettings.js";
import {
  calendarPeriodTitle,
  type CalendarRoute,
  type CalendarZoom,
} from "../../ui/app/routing.js";
import {
  addDaysIso,
  addMonthsIso,
  isoWeekNumber,
  todayIsoLocal,
  UI_DATE_LOCALE,
  weekdayLabel,
  weekDaysOfIso,
} from "./calendarViewUtils.js";
import {
  recurringRowsOf,
  spannedRowsOf,
} from "./calendarRows.js";
import { Button } from "../../components/ui/kit/Button.js";
import { SurfaceTopBar } from "../../components/ui/kit/SurfaceTopBar.js";
import { SelectionButton } from "../../components/ui/kit/SelectionButton.js";
import { TimeGrid } from "./TimeGrid.js";
import { AgendaView } from "./AgendaView.js";
import { CalendarGrid, periodOf, shiftMonth } from "./CalendarGrid.js";
import type { AnyClient } from "../../ui/app/Sidebar.js";
import "./CalendarView.css";

/** The calendar's own zoom ladder (google-calendar slice 2;
    the Agenda zoom joins 2026-10-24): Day/Week = the time grid, Month/Year =
    the colored-blocks grids, Agenda = the days-with-events column.
    Grid-first per the owner: month is the default. The switch rides the
    SelectionButton register: icons, radiogroup semantics, the sliding
    indicator. The CalendarZoom type lives in routing.ts beside the path
    mapping. */

const CALENDAR_ZOOMS: ReadonlyArray<{ value: CalendarZoom; label: string; icon: string }> = [
  { value: "day", label: "Day", icon: "mdi-calendar-today" },
  { value: "week", label: "Week", icon: "mdi-view-column" },
  { value: "month", label: "Month", icon: "mdi-calendar-month" },
  { value: "year", label: "Year", icon: "mdi-calendar-range" },
  { value: "agenda", label: "Agenda", icon: "mdi-view-agenda-outline" },
];

export function CalendarView({
  client,
  onOpenPage,
  /** Shift+click "peek" on the day arrows: the day page cards in the right rail. */
  onOpenInSidebar,
  route = null,
  onRouteChange,
  onTitle,
}: {
  client: AnyClient;
  onOpenPage: (nodeId: string) => void;
  /** The right-rail peek seam (the day arrows' shift+click). */
  onOpenInSidebar?: ((nodeId: string) => void) | undefined;
  /**
   * The App-owned parsed route: the URL's zoom + day. Null / a null zoom = the bare
   * path — the `calendarZoom` device setting fills the zoom, today fills
   * the day. The App sets it on boot and on every popstate landing.
   */
  route?: CalendarRoute | null;
  /**
   * The URL seam: a zoom change PUSHES history; a selected-day change
   * REPLACES it (day picking must not spam history). Omitted = the view
   * runs URL-less (the unit tests).
   */
  onRouteChange?: ((route: { zoom: CalendarZoom; iso: string }, mode: "push" | "replace") => void) | undefined;
  /** The tab-title seam (law 9): the view's period title ("October 2026") while mounted — the App's title writer rides the register (`<title> - Notees`). */
  onTitle?: ((title: string | null) => void) | undefined;
}) {
  const [version, setVersion] = useState(0);
  useEffect(() => client.subscribe(() => setVersion((v) => v + 1)), [client]);
  const [selectedIso, setSelectedIso] = useState(() => route?.iso ?? todayIsoLocal());
  const [firstDayOfWeek] = useDeviceSetting("firstDayOfWeek", 1);

  // The calendar's own zoom ladder state: grid-first,
  // month default. Since the URL ruling the device
  // setting fills the BARE path only — the URL wins whenever it carries a
  // zoom. The day-number register: a grid day number opens the day PAGE —
  // the chain is ensured on demand, the page opens.
  const [deviceZoom, setDeviceZoom] = useDeviceSetting<CalendarZoom>(
    "calendarZoom",
    "month",
  );
  const calendarZoom = route?.zoom ?? deviceZoom;

  // --- the URL seam ---------------------------------------
  // Back/forward and boot deep links flow down via `route`; the zoom derives
  // from it live, and the selection re-syncs whenever the route changes
  // underneath the mounted view (a popstate landing, a bare re-entry).
  const routeRef = useRef(route);
  useEffect(() => {
    if (route === routeRef.current) return;
    routeRef.current = route;
    setSelectedIso(route?.iso ?? todayIsoLocal());
  }, [route]);
  /**
   * The view claims its FULL URL on load: a bare or route-less calendar (the
   * sidebar entry, an invalid zoom segment) AND a zoom-without-day URL
   * (/calendar/agenda) each claim the missing segments once — the URL's
   * values win where present, the device setting fills the zoom, today
   * fills the day — a REPLACE, never a history push.
   */
  const claimedRouteRef = useRef(false);
  useEffect(() => {
    if (route !== null && route.zoom !== null && route.iso !== null) {
      claimedRouteRef.current = false;
      return;
    }
    if (claimedRouteRef.current || onRouteChange === undefined) return;
    claimedRouteRef.current = true;
    onRouteChange(
      { zoom: route?.zoom ?? deviceZoom, iso: route?.iso ?? todayIsoLocal() },
      "replace",
    );
  });
  /** Zoom ladder change: PUSH a new history entry (a real navigation). */
  const changeZoom = (value: CalendarZoom): void => {
    setDeviceZoom(value);
    onRouteChange?.({ zoom: value, iso: selectedIso }, "push");
  };
  /** Day picking: REPLACE the current entry (never spams history). */
  const pickDay = (iso: string): void => {
    setSelectedIso(iso);
    onRouteChange?.({ zoom: calendarZoom, iso }, "replace");
  };

  // --- recurrence + spans (compute-on-read) ---------------------------------
  // Every date value carrying a `repeat` rule, scanned once per store
  // change. Occurrences are virtual — the grid blocks and the day agenda
  // expand from this list; tasks recur through the same metadata (a
  // repeating task shows on every occurrence day, never as overdue).
  const recurringRows = useMemo(() => recurringRowsOf(client), [client, version]);
  const recurringEvents = useMemo(
    () => recurringRows.filter((row) => !row.node.classIds.includes(SYSTEM_CLASS_UUIDS.task)),
    [recurringRows],
  );
  // Multi-day spans (the datetime-range ruling): the client-side expansion
  // feed for the grid blocks, the time grid, and the agenda — canonical
  // range values plus the legacy endDate metadata register (spannedRowsOf's
  // doc).
  const spannedEvents = useMemo(() => spannedRowsOf(client), [client, version]);

  // --- the grid's visible period — the top-bar navigator owns it: it follows the selection when that drifts across a
  // boundary (the MonthCalendar contract) and shifts by the zoom's step.
  const [period, setPeriod] = useState(() => periodOf(selectedIso));
  useEffect(() => {
    const next = periodOf(selectedIso);
    if (calendarZoom === "month" && (next.year !== period.year || next.month0 !== period.month0)) {
      setPeriod(next);
    }
    if (calendarZoom === "year" && next.year !== period.year) setPeriod(next);
    if (calendarZoom === "week") setPeriod(next);
    if (calendarZoom === "agenda" && (next.year !== period.year || next.month0 !== period.month0)) {
      setPeriod(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follow the selection only
  }, [selectedIso, calendarZoom]);
  const shiftPeriod = (delta: number): void => {
    if (calendarZoom === "week") {
      // Week steps the SELECTION by a week — a selected-day change (the
      // URL rides along with a replace).
      pickDay(addDaysIso(selectedIso, delta * 7));
    } else if (calendarZoom === "agenda") {
      // Agenda steps MONTH to month (the agenda lists
      // days with events across months; a week's stride is noise there).
      pickDay(addMonthsIso(selectedIso, delta));
    } else if (calendarZoom === "year") setPeriod((p) => ({ ...p, year: p.year + delta }));
    else setPeriod((p) => shiftMonth(p, delta));
  };
  const jumpToToday = (): void => {
    // The period resets too — the selection may ALREADY be today (a bare
    // setSelectedIso would no-op and leave a wandered period behind).
    pickDay(todayIsoLocal());
    setPeriod(periodOf(todayIsoLocal()));
  };
  /** The day arrows' shift+click: ensure the chain, then peek the day page. */
  const peekDayPage = (iso: string): void => {
    if (onOpenInSidebar === undefined) return;
    void client.ensureDateChain(iso).then(({ day }) => onOpenInSidebar(day));
  };
  const openDayPage = (iso: string): void => {
    void client
      .ensureDateChain(iso)
      .then(({ day }) => onOpenPage(day))
      .catch(() => {});
  };
  // A year-zoom month pick: jump to the month grid at its first day (a zoom
  // change — it PUSHES the URL, with the new day in the path).
  const openMonthZoom = (year: number, month0: number): void => {
    const iso = `${year}-${String(month0 + 1).padStart(2, "0")}-01`;
    setSelectedIso(iso);
    setDeviceZoom("month");
    onRouteChange?.({ zoom: "month", iso }, "push");
  };
  // The grid title buttons (panel/popup parity): open the monthly/yearly
  // date-chain pages.
  const openMonthPage = (year: number, month0: number): void => {
    const iso = `${year}-${String(month0 + 1).padStart(2, "0")}-01`;
    void client.ensureDateChain(iso).then(({ month }) => onOpenPage(month)).catch(() => {});
  };
  const openYearPage = (year: number): void => {
    void client
      .ensureDateChain(`${year}-01-01`)
      .then(({ year: yearId }) => onOpenPage(yearId))
      .catch(() => {});
  };

  const isToday = selectedIso === todayIsoLocal();
  const formattedDate = formatDateName(selectedIso.replace(/-/g, "")) ?? selectedIso;

  // The tab title (law 9 — the calendar's subject is the visible period):
  // the period register derives from the zoom; the view hands up the bare
  // period title and the App's single title writer rides the register
  // ("October 2026 - Notees", the day-page convention). Cleared on unmount
  // (ceding back to the hub register).
  const periodTitle = calendarPeriodTitle(calendarZoom, {
    iso: selectedIso,
    year: period.year,
    month0: period.month0,
    firstDayOfWeek,
  });
  useEffect(() => {
    onTitle?.(periodTitle);
    return () => onTitle?.(null);
  }, [periodTitle, onTitle]);

  return (
    <div className="calendar-view">
      {/* The composition rides the shared MainContentFrame: the top
          bar spans the whole card above the body, and the day content
          rides the middle cell. */}
      <MainContentFrame
        topBar={
          <SurfaceTopBar
            className="calendar-view__topbar"
            title="Calendar"
            context={
              calendarZoom === "day" ? (
                /* The Day zoom keeps the date-line context: weekday, the
                   Today marker (today only), the full date in the
                   date-format setting, and the ISO week number. */
                <div className="calendar-view__date-line">
                  <span className="calendar-view__weekday">{weekdayLabel(selectedIso)}</span>
                  {isToday && <span className="calendar-view__today-marker">Today</span>}
                  <span className="calendar-view__date">{formattedDate}</span>
                  <span className="calendar-view__week">Week {isoWeekNumber(selectedIso)}</span>
                </div>
              ) : (
                /* The period navigator: centered in the
                   top bar — the prev/next chevrons stepping by the
                   zoom's period flank the panel/popup title buttons (month
                   prominent, year greyed) opening the date-chain pages.
                   The Today jump rides the actions cluster at the bar's
                   right (the owner ruling: left of the view-mode switcher). */
                <div className="calendar-view__period-nav">
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="mdi-chevron-left"
                    aria-label="Previous period"
                    onClick={() => shiftPeriod(-1)}
                  />
                  <span className="calendar-title">
                    {calendarZoom === "year" ? (
                      <button
                        type="button"
                        className="calendar-title-btn"
                        title="Open yearly page"
                        onClick={() => openYearPage(period.year)}
                      >
                        {period.year}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="calendar-title-btn calendar-title-btn--month"
                          title="Open monthly page"
                          onClick={() => openMonthPage(period.year, period.month0)}
                        >
                          {new Date(period.year, period.month0, 1).toLocaleDateString(UI_DATE_LOCALE, {
                            month: calendarZoom === "month" ? "long" : "short",
                          })}
                        </button>
                        <button
                          type="button"
                          className="calendar-title-btn"
                          title="Open yearly page"
                          onClick={() => openYearPage(period.year)}
                        >
                          {period.year}
                        </button>
                      </>
                    )}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="mdi-chevron-right"
                    aria-label="Next period"
                    onClick={() => shiftPeriod(1)}
                  />
                </div>
              )
            }
            actions={
              <div className="calendar-view__ladder">
                <Button
                  variant="outline"
                  size="sm"
                  title="Jump to today"
                  aria-label="Jump to today"
                  onClick={jumpToToday}
                >
                  Today
                </Button>
                <SelectionButton
                  size="sm"
                  options={CALENDAR_ZOOMS.map((zoom) => ({
                    value: zoom.value,
                    icon: zoom.icon,
                    label: zoom.label,
                  }))}
                  value={calendarZoom}
                  onChange={(value) => changeZoom(value as CalendarZoom)}
                />
              </div>
            }
          />
        }
      >
        <div className="calendar-view__main">
          {(calendarZoom === "day" || calendarZoom === "week") && (
            <TimeGrid
              client={client}
              days={
                calendarZoom === "day"
                  ? [selectedIso]
                  : weekDaysOfIso(selectedIso, firstDayOfWeek)
              }
              selectedIso={selectedIso}
              recurringRows={recurringEvents}
              spannedRows={spannedEvents}
              onSelectDay={pickDay}
              onOpenEvent={onOpenPage}
              onOpenDayPage={openDayPage}
              onOpenDayPageInSidebar={peekDayPage}
            />
          )}
          {calendarZoom === "agenda" && (
            <AgendaView
              client={client}
              anchorIso={selectedIso}
              recurringRows={recurringEvents}
              spannedRows={spannedEvents}
              onOpenEvent={onOpenPage}
              onOpenDayPage={openDayPage}
              onOpenDayPageInSidebar={peekDayPage}
            />
          )}
          {(calendarZoom === "month" || calendarZoom === "year") && (
            <CalendarGrid
              client={client}
              zoom={calendarZoom}
              selectedIso={selectedIso}
              firstDayOfWeek={firstDayOfWeek}
              recurringRows={recurringEvents}
              spannedRows={spannedEvents}
              period={period}
              onSelectDay={pickDay}
              onOpenEvent={onOpenPage}
              onOpenDayPage={openDayPage}
              onOpenMonth={openMonthZoom}
              onOpenMonthPage={openMonthPage}
              onOpenYearPage={openYearPage}
            />
          )}
        </div>
      </MainContentFrame>
    </div>
  );
}
