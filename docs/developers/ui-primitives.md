# UI primitives — the web client's component library

The web client (`apps/web`) composes **all chrome from one primitive library**:
`src/components/ui/kit/` — one reusable element per file, co-located CSS,
exported through the `index.ts` barrel. This page is the canonical reference
for that library (extracted from AGENTS.md, 2026-10-06; the path corrected to
the kit tree realignment, 2026-10-20); AGENTS.md carries only
the pointer and the law.

## The law

1. **Compose, don't clone.** No ad-hoc styled buttons, inputs, pills, or
   toggles in feature code. Need a new element? Extend the library — new
   primitive file + co-located CSS + barrel export.
2. **Token-only CSS.** Every value in library CSS resolves to a custom
   property from `src/ui/variables.css` — no hex literals, no hard-coded
   colors. (`var(--token, literal)` fallbacks must only fire when the
   custom properties are absent, e.g. tests — a fallback that always wins
   is a hard-coded color with extra steps.)
3. **Never mention legacy version names** in files, comments, or class
   names; provenance lives in git history.
4. **Color tokens are Material You roles, single track.** Every color is a
   `--md-sys-color-*` custom property (`primary`, `on-primary`,
   `primary-container`, `on-primary-container`, `secondary`, `tertiary`,
   `error`, the `surface`/`surface-container` family, `outline`,
   `inverse-*`, …) defined ONLY in `variables.css`. The selected accent IS
   the primary role: the `[data-accent]` blocks set just
   `--md-sys-color-primary` + `--md-sys-color-on-primary`, and
   `primary-container` / `on-primary-container` / `primary-hover` /
   `primary-pressed` / `inverse-primary` derive from them via `color-mix`
   in the theme blocks — there is no second accent track and no legacy
   color alias. New colors extend the role list in `variables.css`; they
   never appear as literals in component CSS.
5. **Popups compose `usePopupDismissal`**: one dismissal layer —
   Escape (when the keydown didn't originate inside the popup) +
   pointer-down outside — so every picker/popover/menu closes the same way.
   The seam also stamps the popup root **`data-fleet-popup`** for as long as
   it is open; the overlay system keys off the stamp (the
   "popups in modals" fix):
   - `[data-fleet-popup] { pointer-events: auto }` (kit Modal.css) — a
     modal layer that locks the body's pointer events must not render
     portaled popups click-dead;
   - the kit Modal treats a press inside a stamped popup — or inside a
     stacked fleet dialog (the confirmation-over-form pattern) — as an
     INSIDE press, so a portaled picker or a raised confirmation never
     dismisses the dialog underneath the click; and focus may leave into
     those surfaces freely (a focus move must never dismiss the dialog it
     leaves);
   - the seam lifts the modal's background aria-hiding off the popup root
     (re-asserting through an observer — the hiding pass re-hides
     dynamically added siblings);
   - while any stamped popup is open, the app overlay stack (the Escape
     authority for modal surfaces) stays silent — popups own Escape, the
     stack resumes LIFO once the last one closes.
   (`usePopupDismissal.ts` lives in the library; overlay helpers and the
   sheet gesture seam sit beside it in `overlay-hooks.ts` /
   `sheetGesture.ts`.)
6. **Transient popups ride `--z-floating`** (10002, above the modal band —
   the tier exists for menus/pickers opened from inside dialogs). The
   below-modal tiers (`--z-dropdown` 100 … `--z-node-overlay` 1000) are for
   chrome that never flies above a dialog; anything portaled and dismissible
   composes the seam and takes `--z-floating` (Dropdown's menu, the date
   pickers, the editor's floating toolbar/trigger/find-replace widgets, the
   ButtonWithPanel portal, the template list — consolidated 2026-10-26 from
   the scattered 600/1000/same-tier-modal values).
7. **Adaptive values over hard-coded numbers.** When a value tracks type
   metrics or layout, write the adaptive form, never a fixed literal:
   `1lh` / `em` / `ch` / `%` for anything line- or glyph-sized, the
   spacing, radius, and motion tokens for rhythm and chrome, and
   `clamp()` / `min()` / `max()` for bounds. A hard-coded px number is a
   silent contract with today's font metrics and viewport — the moment the
   type scale or density shifts, the value lies (an empty text line
   collapsing to zero height and losing its click target is the canonical
   casualty). Fixed px is right only where the dimension is genuinely
   constant: border hairlines, icon canvases, tap-target floors. The drift
   gate (`css-token-drift.test.ts`) enforces the font-size slice of this
   rule.

## Chrome-row layout contracts

Rulings from shipped layout bugs (2026-10-28 block-backlinks round) — check
them before restructuring any chrome row:

1. **A chrome row's right side is ONE cluster.** Every right-hand control —
   the ported view chrome (`node-collection__view-chrome`), the filter
   toolbar (`NodeCollectionToolbar`), switchers — shares a single
   right-justified container (`NodeCollectionTopBar`, tabs left / cluster
   right). Sibling flex items with a grown `justify-end` row between them
   read as broken: controls split across the row with dead space in the
   middle (the sort button left, the search/filter icons right).
2. **The button IS the badge.** Never nest a `Badge` pill inside a `Button`
   — the two boxes double and overlap (owner screenshot). A count toggle
   passes the number as the Button's own label: ghost, transparent at rest,
   the `active` fill the only background (the block backlink gutter toggle
   is the precedent).
3. **In-card sections retire page-stack chrome.** Inside a container card
   the section's stack hairline, header clearance, and title-alignment
   content indent (`spacing-7`) retire — the card boundary and padding own
   the separation and the insets read like the card's own padding
   (`hideHeader` renders the content alone; the hosted default tab names the
   section). Page-stack spacing is for the page stack, not cards.
4. **Hover-gated chrome always pairs `:hover` with `:focus-within`.** A
   hover-only affordance strands keyboard users (the "+" add-tab precedent:
   `opacity: 0` at rest, both pseudo-states reveal).
5. **The ghost `active` prop is visual only** — pass `aria-pressed`
   explicitly (the top-bar sidebar toggles are the reference register).

## Catalog

Inputs & buttons: `Button`, `Pill`/`AddPill`, `Chip` (the single-toggle
pill — filter families, group toggles), `TextField`, `SearchField` (a
3-column anatomy — leading icon lane | input | trailing clear lane —
on `grid auto/minmax(0,1fr)/auto`; the catalog input's own inline
padding is stripped so the text rides the icon lane's trailing edge; `md`
by default on full surfaces; `size="sm"` on compact chrome rows and
anchored picker popovers — NodeSelector, the bind-property picker, and the
template-list popup; inside an anchored picker panel the field KEEPS its
own inline padding — the panel margin is the outer air, never the icon's
side-padding (zeroing it put the lens flush on the pill border; the
command palette's md field is the pattern for icon breathing room); at EVERY size the pill's block size is the input's button-height
token — the wrapper carries no block padding, the old
`py-2` stacked on `h-button-md` and doubled the vertical air, and the
command palette surfaced it as the last tall search box), `Input` (the boxed text field — the SelectTrigger register applied
to a native `<input>`; pairs with `Dropdown` in dense condition/toolbar
rows),
`Dropdown`, `SelectTrigger`, `Checkbox`, `Radio` (the checkbox variant's
single-selection sibling — groups compose by sharing a `name`),
`ToggleSwitch` (enabling/disabling a SETTING
only — never mode/view switching; that rides the bordered
`SelectionButton`, whose container's background can sink into a
same-token panel surface and need the one-step container-token nudge),
`BooleanToggle`,
`Slider`, `ColorButton`, `SelectionButton` (THE
control for mutually-exclusive MODE/VIEW switching — AND/OR, Blocks/Raw,
outline/cards/table — the bordered button switcher the ViewSwitcher
rides; `ToggleSwitch` is the settings idiom, not this),
`ButtonWithPanel` (the anchored-panel seam everything popup-ish composes —
the narrow-search fold, and `MoreActions`, the toolbar's secondary-action
overflow: a "⋮ More actions" ghost whose panel lists the secondary items —
the SelectionButton tier vocabulary for bar actions, primary inline /
secondary in the panel, so a bar never accumulates low-frequency utilities
like export inline),
`InlineConfirmButton`, `CodeTextarea`, `FileDropZone`,
`HoverRevealButton` (the hover-reveal affordance: zero footprint at rest —
collapsed width + faded out — expanded on hover of the surrounding
`.ui-hover-reveal-group`, on keyboard focus, or while an anchored popup is
open via `aria-expanded` on the trigger; the topbar undo cluster's history
chevron and the breadcrumb trails' parent-edit chevron compose it — the
trails were the pattern's origin).

Feedback & status: `Spinner`, `LoadingScreen`/`LoadingSkeleton`,
`DataStateView`, `EmptyState`, `NotificationToast` (+ `NotificationToaster`
and `notificationStore.ts`), `Badge`, `Tooltip` (the styled hover/focus hint
— an inverse-surface bubble portaled to the body, placed by the shared
`useAnchoredPopup` pass (preferred side, flip, viewport clamp, follows
scroll/resize); 300ms hover intent, immediate on keyboard focus, Escape
dismisses, `aria-describedby` on the anchor while open, `pointer-events:
none` so the bubble never steals hover. It replaces the native `title` on
hint chrome: `Badge`'s `title` prop, `ButtonWithPanel`'s `tooltip` prop (so
`MoreActions`, `SortMenuButton`, and every panel-trigger inherit it),
`InlineConfirmButton`, the `Tabs` add button, `SidePanelToggle`, the
`SearchField`/`CollapsibleSearchField` clears, the `FileDropZone` and
`ImageModal` action buttons, and the `ColorButton` swatches all ride it.
Deliberate native-title holds: menu rows that open submenus (a bubble would
fight the flyout — `ContextMenu` keeps `title`) and plain text truncation
reveals in feature code, which migrate opportunistically),
`BackendDownLock` (the backend-down
risk gate: full-screen lock with a "Continue anyway" escape once an outage
outlasts the grace window or the local backlog crosses the risk threshold —
the outage's at-a-glance signal is the avatar's sync badge, not a banner),
`InProcessStoreBanner` (the in-process-store warning bar).

Structure & surfaces: `Card`, `Tabs`, `Modal` (the kit owns the dialog
layer semantics deliberately: the Root runs Radix `modal={false}` so
portaled kit popups stay clickable and focusable inside the dialog — what
Radix modal mode gave up is re-implemented kit-side and popup-aware: the
`.modal-backdrop` scrim (backdrop click to close), the body scroll lock
(react-remove-scroll, dialog content as shard), the background aria-hiding
pass (the same `hideOthers` Radix runs, captured through a callback ref —
Radix's Presence can mount the portal content after mount effects have run),
a soft focus loop (Radix FocusScope loops Tab inside, lets it leave into
a stamped popup), and dismissal guards — a press or focus move into a
stamped popup or a stacked kit dialog (the confirmation-over-form
pattern) never dismisses the dialog underneath; Radix non-modal layers
otherwise dismiss on focus-outside, which collapsed stacked dialogs), `ImageModal`,
`ConfirmationModal`, `ContextMenu` (two submenu forms on one primitive —
`submenu` for custom content (the whiteboard color row) and `submenuItems`
for a native action list (the node menu's Copy › / Convert to page ›): the
submenu FLIES OUT to the side of the parent row as a second card — never
expands inline, which used to grow the menu's box and re-fit it on open —
riding flush against the menu edge (no overlap — enter-only hover needs
  no bridge), aligned to the
parent row's top, flipping left at the viewport edge, clamped vertically;
subitems fire their own onClick, then close the whole menu unless
`keepOpen`, and stay out of the arrow-key walk; the panel opens on hover
over the parent line on pointer-fine devices — the tap stays the explicit
toggle on touch — and the chevron rides the icon-role token, never the
outline border token), `Separator`, `ErrorBoundary`, `ListSortable` (+ the
`useListDragSort` hook), `FloatingButtonArray`, `FloatingToolbar` (the
transient toolbar panel — one elevated row of kit `Button`s riding the
popup register the menus ride, surface-container-high + level-2 shadow +
4dp menu corner; presentational only, the caller owns positioning, so the
editor's selection formatting bar portals it and writes top/left
imperatively against the live selection Range),
`SurfaceTopBar` (the in-card top bar for full-bleed hub surfaces, leading cluster + icon + title + title-extra chrome + context +
right-aligned actions, pinned above the surface's card-border scrolling body —
every hub view composes it instead of a hand-rolled header; the bottom hairline marks
the seam, a body scrolling tight under the bar read as cut. Extended
2026-10-23: `title` optional with a freeform `lead` slot + `className`
passthrough — the nodeview top bar (NodeTopbar, PageChrome.tsx) composes it
with its own toggle/pills cluster through `lead`, closing the loop the
extraction announced: every in-card top bar rides one element and one
hairline register. Extended 2026-10-25: `leading`
panel-toggle cluster BEFORE the title and `titleExtra` title-adjacent
chrome. Extended 2026-10-26: `trailing` cluster —
the FAR RIGHT END of the bar, after the actions cluster. **The hub
convention (general; split 2026-10-26): a hub's panel
toggles live in the bar split by panel side — the LEFT-panel toggle in
the `leading` cluster, before (left of) the title; the RIGHT-panel toggle
in the `trailing` cluster, the bar's far right end after the actions
(actions like search stay left of it)**; a hub whose only toggle drives
the left panel (the Journal hub, JournalsView) keeps it in `leading` and
passes no `trailing` — the additive slot renders no cluster when absent,
so no existing bar's layout shifts. The Sources hub and the Journal hub
are the reference hosts, and future hubs inherit the placement by
composing `leading`/`trailing`. Counts that name the surface's items
render as a kit `Badge` in `titleExtra` next to the title — never an
"N things" text in the actions),
`MainContentFrame` (`src/ui/`, NOT a kit primitive — the app-chrome
composition layer: the panelled main-content layout generalized out of
PageView, a full-width top bar above a three-column body
of raised-card panel · uncapped content cell · raised-card panel; purely
presentational, the host passes panel content or `undefined` per side and
owns all collapse state, so any main-content view opts in via props; the
panel widths are the host's call too (`leftPanelWidth`/`rightPanelWidth`
carry a token length into the flex-basis — the calendar rides
`var(--layout-size-8xl)`). PageView, CalendarView, and the Sources hub are
the hosts; the panel cards keep the `.nt-page-context` / `.nt-page-side-panel`
registers; the panel CONTENT chrome is the frame's too:
the cards own padding/scroll/rhythm, and a single-column pane rides the
canonical `.nt-main-frame__panel-content` class on its content root instead
of re-styling padding per view (the hub panes do; PageView keeps riding the
context card's own flex column directly — a wrapper would break its
footer's `margin-top: auto` pin, so the register is opt-in, never applied
by the frame itself). (review round 3) — the OUTER body
inset is the frame's too: `.nt-main-frame__body` carries the horizontal
padding (card-edge → panel-card gap, var(--spacing-4) — the measure the
panelled nodeview's host shell used to carry per view) for EVERY host;
hosts must NOT carry their own side padding (`.nt-page--panelled` and
`.calendar-view` dropped their copies) and each host's top bar carries
its own horizontal inset (the `.nt-node-topbar` / `.calendar-view__topbar`
two-class overrides) — one consistent inset everywhere, the compact
stacked adaptation keeps it),
`PresentationOverlay` (the fullscreen presentation host: dark
stage, auto-hiding toolbar, edge zones, Esc/focus-trap, owned keymap).

Calendar: `MonthCalendar` (the month-grid panel), the top-bar
`CalendarPopup`, and `WeekStrip` all render over the shared
`calendar/dayGrid.tsx` day grid — calendar day cells stay one
implementation.

## The text-field register split

**The ruling is the design system's, not this repo's**: `rosellramos-design-system`
→ `law/spec.md` §8 — the UNDERLINE register is the kit default for labeled
form fields (straight hairline, 2px accent underline + accent label on focus,
the underline IS the focus indicator); boxed is reserved for dense toolbar
rows; in-row cells may be borderless. It was promoted from this repo's
override register to the skill law (the preference is
fleet-wide).

Notees-specific implementation notes the skill cannot know:

- The app.css global `input` register carries an extra-large `border-radius`
  and a `:focus-visible` box-shadow ring; the kit `TextField` opts out of
  all three (`rounded-none`, `focus-visible:outline-none`,
  `focus-visible:shadow-none`) — otherwise the underline curves and the
  field reads as a rounded box.
- `.nt-property-value` (the in-row property cells) and
  `.nt-property-settings__input` (the settings-form fields, boxed small by
  owner revert) are this app's registers per the law's borderless/boxed
  allowances.

## Drift checks

The 2026-10-19 shadcn-alignment slice ("full shadcn
alignment and implementation") added the catalog layer and the class half
of the gate. **The catalog** (`src/components/ui/`, 22 normalized
components — button, input, textarea, label, card, dialog, alert-dialog,
tabs, switch, checkbox, radio-group, badge, select, dropdown-menu,
popover, tooltip, separator, skeleton, scroll-area, command, spinner,
slider): shadcn new-york sources normalized to the tokens per the fleet
bridge checklist —
theme-key utilities only, fleet radii (buttons corner-full at every size
per the 2026-10-19 ruling), hover = state-layer overlay through the
`--accent` alias, focus ring from `--ring`, chrome icons on the fleet
`Icon` primitive. Tailwind is the implementation layer
(`tailwind.config.ts` maps every cited utility to a token; preflight stays
OFF, a base-layer `border-style: solid` stands in for the one preflight
fact the utilities need). The six fleet primitives (Button, TextField,
Card, Tabs, ToggleSwitch, Modal) are thin wrappers composing the catalog —
full prop APIs preserved, their CSS retired (Tabs.css keeps the
sliding-indicator register, Modal.css the sheet/overlay chrome; legacy
`btn`/`card` marker classes stay where feature CSS compounds on them).
The leaf sweep (same day, full-alignment stage) migrated the remaining
catalog-covered leaves to the same thin-wrapper architecture — Badge,
Separator, Spinner, LoadingSkeleton, Checkbox, Radio, Input, SearchField,
BooleanToggle, Slider, CodeTextarea, SelectTrigger — with their
stylesheets retired (Spinner/SearchField keep only the reduced-motion,
hit-area-floor, and wrapper-focus-ring CSS the utility layer can't
express; the tailwind config grew the registered keys they ride:
min-w/icon/sep/skeleton/shimmer/spinner-arc/slider/inset-ring/error-ring/
shape radii). **Dropdown and ContextMenu are the two composites still
custom** — documented in `.agents/design-overrides.md` with a scheduled
migration (combobox / context-menu-sub compositions), not silent drift.
New catalog-covered work composes `src/components/ui/`; the drift gate's
class
half (checks 8–11) enforces the same token discipline on class strings:
no default-palette utilities, no raw radii outside the registered family,
no arbitrary values/default shadows/default durations, and a
registered-mapping check proving every catalog utility resolves to a
config key. The bridge fixture (`/__design-bridge-fixture` +
`e2e/bridge-fixture.spec.ts`, Playwright) proves computed behavior across
themes and accent switches — token resolution, contrast, the hover
register, the focus ring, disabled dimming, `aria-busy`, dialog elevation.

The 2026-10-05 UI audit (Impeccable method) verified the library rule holds
across ~230 components — no ad-hoc clones found — and flagged the drift
classes to watch: undefined-token fallbacks (`var(--shadow-medium, rgba…)`
where the token doesn't exist), stray hex/rgba literals, and micro-text
below readable floors. Keep new primitives inside the token system.

The 2026-10-08 design-system audit fixed that drift and extended the gate
(`css-token-drift.test.ts`, 6 checks): **(1)** every `var(--token)` names a
defined token (or the JS-scoped allowlist), **(2)** no bare color literal
outside the defining files, **(3)** no px `font-size` at all outside the
defining files (the scale is rem-token based), **(4)** no px
`border-radius` outside the defining files (the `--shape-*` scale owns
corners), **(5)** no color literal inside a `var()` fallback (a fallback
that always wins is a hardcoded color; honest fallbacks are `var()` chains
or unitless defaults like `0`/`1`), **(6)** no `em` `font-size` outside the
defining files except the allowlisted adaptive sites (`EM_FONT_SIZE_ALLOWLIST`
— heading scale source, inline code, deck density multipliers; each entry
self-checks it still uses em). The gate is CSS-only — TS canvas/paint
code stays ungated, so token resolution in canvas code (the
`views/graph/renderer/theme.ts` pattern) is a code-review duty.

The 2026-10-15 design-system audit (report in `.audits/`) closed its
findings in the same pass: the three undocumented deviations registered or
reverted (transparent "chrome on canvas" sidebar → override register;
dialogs at the 28px `--shape-sheet` radius; static page-panel shadows
removed), the loading-timing rule implemented for data views
(`DataStateView` rides `useDelayedVisible`), pressed states on the quiet
chrome controls, the touch-floor overlays, and the appearance seam unified —
`src/ui/appearance.ts` is the one resolver, the index.html pre-paint
bootstrap mirrors it, and `test/appearance-bootstrap-parity.test.ts` gates
the two against each other across a scenario matrix.
