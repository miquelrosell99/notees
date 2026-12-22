- **fix(web): the PDF's visual regressions from the app-chrome slice — no
  more double bullets, pills at deterministic size — and the export modal's
  settings rows look like the rest of the UI (new kit `Radio` primitive;
  layout choice moved into Options as a radio group; the page-size dropdown
  constrained to a compact control).** The inline-block row wrapper rendered
  its own bullet on top of each paragraph's row bullet (two dots per block)
  — the wrapper lost its dot (the block rows keep theirs). The class pill
  could blow up to a tall stretched box (text pinned top-left): the pill now
  has a deterministic height from the theme type metrics, centered content,
  and `alignSelf: flex-start`. The modal side: the PDF layout cards row
  retired in favor of a kit `Radio` group inside the collapsible Options
  section (alongside the page-size `Dropdown`, which the kit styled at
  width:100% — now constrained to `max-content`), one settings surface like
  every other modal; `Dropdown` gained an `ariaLabel` forward and
  `Radio`/`Radio.css` join the kit with a catalog entry in
  `ui-primitives.md`. Verified: web export suites green (50 specs incl. the
  layout-radio flow), css-token-drift gate green.
