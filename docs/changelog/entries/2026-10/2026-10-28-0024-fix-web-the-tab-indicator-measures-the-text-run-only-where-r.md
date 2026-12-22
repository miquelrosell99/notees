- **fix(web): the tab indicator measures the text run only where Range rects
  exist.** The active-tab underline's text-run measurement called
  `Range.getBoundingClientRect()` unguarded; jsdom implements no Range
  rects, so every suite rendering the kit Tabs crashed (~35 files). The
  measurement now guards the API and keeps the label-rect fallback
  otherwise — no browser-path change.
