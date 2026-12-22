- **fix(web): the calendar popups' ‹ › period arrows render and size to the
  catalogue.** Two defects, one root: the nav arrows were raw feature-code
  buttons — in the top-bar CalendarPopup and the Calendar view's MonthCalendar
  panel they wrapped `<span class="mdi mdi-chevron-…">`, which this app never
  renders (icons are the `Icon` SVG sprite, the MDI webfont isn't loaded), so
  the arrows were INVISIBLE; everywhere (those two plus the date picker's
  DatePickerPopup and the shared CalendarGrids header) the raw buttons were
  sized to `--button-icon-only-sm` — the 48px INVISIBLE hit-area floor — so
  they read as bloated next to the 32px catalogue standard. All four now
  compose the fleet `Button` (`variant="ghost" size="sm"`, icon-only): the
  SVG chevron renders, the visible box rides the icon-only-visible-sm
  register (32px), and the invisible 48px touch floor rides the catalogue's
  overlay span. The dead `.calendar-nav-btn` / `.month-calendar__nav` CSS
  blocks go with them. `TopBarCalendarPopup.tsx` + `.css`, `MonthCalendar.tsx`
  + `.css`, `DatePickerPopup.tsx`, `calendar/CalendarGrids.tsx`,
  `date-pickers/CalendarPopup.css`. Full gate green.
