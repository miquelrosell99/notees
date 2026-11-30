# UX audit (follow-up): the app's working interior

Date: 2026-11-30 (same day, second pass) · Scope: the surfaces the first
audit could not reach — the page editor with real content, populated hubs,
the remaining settings sections, and the working flows. Method: seeded a
representative fixture in the disposable test workspace through the CLI
(a project page with rich blocks, nested bullets, classed tasks with
statuses/deadlines, a meeting with location/date, an event, two book
sources with authors/citekeys, a person, a whiteboard, a trashed node —
plus the date-chain nodes the datetime properties reference), then drove
the live dev stack with Playwright: 30+ captures of editor interactions,
populated hubs, all nine settings sections, trash, search, and the
signed-out auth flow; every finding below is grounded in a capture or a
code read.

Headline: the interior holds up well — rich content renders beautifully,
the whiteboard is exemplary, hubs propagate data faithfully, and the
reminder toast that looked like a bug is the designed register. Three
Warnings, all actionable; six Notes.

## Warnings

### W4 — Hub outline rows don't open on click
In the Pages and Whiteboards hubs, clicking a row's title text does
nothing (URL stays on the hub), double-click does nothing, and hover
reveals no open affordance — only class-pill buttons (`Add class`,
`Whiteboard`, `Remove class`). The only ways onto the page from the hub
are the right-click context menu's **Open** row or the command palette.
Verified on "Fixture — Proyecto Alfa" (Pages) and "Fixture — Pizarra de
plan" (Whiteboards). This contradicts both the outliner convention and
the app's own Tasks hub, where the Projects rail's page button DOES
navigate on click. The wiring exists (`CollectionHub` forwards
`onNodeClick={onOpenNode}`, `CollectionHub.tsx:428`) — the row's title
click never reaches it.

### W5 — Title-less nodes render their raw UUID in search and pickers
A block whose content is only a structural widget (code_block in the
fixture) excerpts to empty prose — `plainTextExcerpt` deliberately skips
code_block/whiteboard/query (`packages/domain/src/node.ts:86-87`) — and
`NodeResultItem`'s title fallback is `titleOfNode(...) || node.id`
(`apps/web/src/features/pickers/NodeResultItem.tsx:82-83`), so the
full-page search shows `01a22c6c-7e9a-7d40-b217-6059d2ffa0e2` as the
result title (capture `h10`). The id leaks anywhere `NodeResultItem`
renders (search, metadata pickers). The fallback should be a human
label — "Untitled" at minimum, ideally a widget-aware one (a code block
can excerpt its first line the way the row renders it).

### W6 — The floating formatting toolbar covers the text being edited
On text selection inside a block, the floating toolbar renders directly
over the block's own next line — the selected text's continuation is
hidden behind the toolbar (capture `e05`: "presupuesto. Ver Fixture…" is
illegible under the bar). The toolbar needs a viewport gap or a flip
when its default placement would overlap the selection.

## Notes

- **N7 — Sources hub top-bar crowding.** The lifted toolbar (search +
  eight controls) squeezes the table at 1600px: the search placeholder
  truncates ("Search title, author, or citeke…") and the table's last
  column clips at the viewport edge ("Attachm…") with no horizontal
  scroll cue (`h03`).
- **N8 — Two adjacent overflow menus on the node top bar.** "More
  options" and "Node actions" sit side by side with overlapping
  vocabularies (the page-view topbar exposes both, verified via
  aria-labels). A consolidation candidate.
- **N9 — The icon-only SelectionButton recurs in settings.** Editor
  (outdent behavior, hashtag paste) and General (quick-add destination)
  ride icon-only segmented controls; the row descriptions mitigate, and
  the labeled variant shipped for Appearance (N2) could apply
  consistently.
- **N10 — Login error placement.** The "invalid email or password"
  error renders below the "Locked out? Use a recovery code" line,
  detached from the fields it concerns (`f12`); grouping it with the
  form (and wiring `aria-describedby`) would clarify.
- **N11 — Graph edges are unreadable at rest.** The counter reports 8
  edges but none are visible in the default render (too faint against
  the ground, or hover-gated), and the force layout lets labels
  collide ("Whiteboard" over "Fixture — Pizarra de plan") (`h06`).
- **N12 — Search result rows triple-state the same text.** Title,
  highlighted match line, and grey context line often repeat the same
  words three times per row (`h10`); noise, not breakage.

## Verified good (this pass)

- **Rich content rendering** — heading (serif, TOC picks it up), bold
  runs, markdown links (linkified in read mode), mention pills, code
  block with a language chip, quote rail (`e02`).
- **Block context menu** — complete action set with a proper flyout
  submenu (Copy › Markdown / with children / Node id / Link) and a red
  Delete (`e06/e07`).
- **Whiteboard** — opens via palette with the token auto-initialized,
  fully text-labeled toolbar (Select/Card/Sticky/…), zoom controls, and
  an inviting empty-state hint (`g05`). The earlier "whiteboard won't
  open" observation was W4's row-click gap, not the canvas.
- **Tasks hub** — rail counts (Overdue 1 / Today 1 / Upcoming 2), the
  Projects grouping, status-grouped main pane, per-row deadline chips
  (`h01`); the reminder toast is the designed persistent register
  (`useTaskReminders.ts`, `duration: 0` — a first-pass suspicion
  retracted).
- **Calendar** — events land on their days with counts; the N1 locale
  pin reads live ("November 2026", `h05`).
- **Search** — fast, class-labeled, with property sublines
  (deadline+status on task rows).
- **Settings** — all nine sections own URLs and tab titles; the Account
  ADS-token copy is honest; Appearance's labeled controls ship (N2).
- **Trash** — ages, Restore / Delete permanently per row, Empty trash
  (`f09`).
- **Day page** — the W3 persistent "+ Add block" ghost is live; Dated /
  Created / Backlinks sections populate (`h09`).
- **Editor editing** — caret, selection, and typing all land (the probe
  typed into a block and the write synced).

## Scope still not covered

The export modal (its entry rides the "More options" overflow — not
captured), the Cards review flow, sync-conflict and backend-down
states, comments/activity threads, populated surfaces at mobile widths,
and the GTK/Flutter/CLI clients. Captures live in `/tmp/ux-audit-2/`
(ephemeral); this report stands alone.

## Fixture disposition

The fixture nodes ("Fixture …" titles, the date-chain extension through
2026-12-10, and the first-seed duplicates already in trash) live in the
disposable test workspace; they are scratch data for future probes and
safe to trash whenever the workspace is next cleaned.
