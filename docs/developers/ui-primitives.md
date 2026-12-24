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
   property from the token files — no hex literals, no hard-coded
   colors. (`var(--token, literal)` fallbacks must only fire when the
   custom properties are absent, e.g. tests — a fallback that always wins
   is a hard-coded color with extra steps.)
3. **Never mention legacy version names** in files, comments, or class
   names; provenance lives in git history.
4. **Color tokens are Material You roles, single track.** Every color is a
   `--md-sys-color-*` custom property (`primary`, `on-primary`,
   `primary-container`, `on-primary-container`, `secondary`, `tertiary`,
   `error`, the `surface`/`surface-container` family, `outline`,
   `inverse-*`, …) and accent/appearance only swap `data-accent` and
   `data-theme="light|dark|oled"` on the root (OLED is one of the three
   theme values, never a second boolean attribute). **Token ownership and
   generation**: `src/styles/variables.css` and `src/styles/theme.css` are
   GENERATED — run `pnpm identity:build` (or `node
   identity/build-identity.mjs`) and never hand-edit them. The versioned
   adapter `identity/build-identity.mjs` reads brand anchors from
   `brand/palette.json` + `brand/identity.json` and the curated identity
   inputs (`identity/palette.json`, `identity/accents.json`), runs the
   `interface-design-library` `buildTokens()` generator for tri-state
   themes and the 5 curated accents (Moss brand default, Monochrome,
   Coffee, Sea, Azure — each accent sets `primary`/`on-primary` plus its
   derived accent roles, never neutral surfaces), verifies WCAG AA
   contrast, and writes:
   - `apps/web/src/styles/variables.css` (law color/type/shape/elevation/
     motion scales, `:root` dark-first defaults, `[data-theme='light']`,
     `[data-theme='oled']` pure-black ladder, accent blocks, shadcn alias
     roles, font families — Stack A Instrument Sans chrome, Newsreader
     reading, JetBrains Mono code/data);
   - `apps/web/src/styles/theme.css` (Tailwind v4 `@theme` / `@theme inline`
     mapping onto `--md-sys-*` roles and `SCALES` radii/spacing);
   - `clients/flutter/lib/core/theme/generated/fleet_theme.g.dart` and
     `clients/flutter/test/fixtures/parity_matrix.json` (light/dark/oled
     rows for all 5 accents);
   - byte-exact brand icon copies in `apps/web/public/` and
     `identity/manifest.json` (sha256 provenance + contrast ratios).
   `pnpm identity:check` (and `scripts/gates/identity-adapter.test.mjs`)
   fails on any drift between the adapter inputs and committed outputs.
   `src/styles/tokens.css` holds hand-maintained app registers ONLY
   (semantic status extensions, `--highlight-bg`/`--highlight-text`
   inline-mark pair, composite `--font-*` shorthands, spacing/layout/z
   aliases) — it must NEVER redefine a role or family already emitted by
   `variables.css` (no second font-family or accent track). Re-pin the
   `css-token-values.test.tsx` hash after any intentional change to
   `variables.css` or `tokens.css`.
5. **Overlays and Escape run on one authority — React Aria.** Dialogs,
   sheets, menus, context menus, popovers, and tooltips in the kit wrap
   React Aria Components (`ModalOverlay`/`Modal`/`Dialog`, `Popover`,
   `Menu`, `SubmenuTrigger`, `Tooltip`); Radix, Base UI, and `cmdk` are
   banned everywhere (enforced by
   `scripts/gates/check-web-module-boundaries.mjs` — `react-aria`,
   `react-aria-components`, and `lucide-react` may be imported only inside
   `src/components/ui/kit/`). Non-RAC portaled feature popups bridge into
   React Aria's topmost-overlay ordering through kit `usePopupDismissal.ts`
   (`useOverlay` from `react-aria/useOverlay` decides Escape dismissal —
   there is no second Escape token stack). A non-RAC popup stamps
   **`data-fleet-popup`** while open and is exempt from modal background
   aria-hiding (re-asserted through a MutationObserver): a press or focus
   move into a stamped popup or a stacked modal never dismisses the modal
   underneath, and while any stamped popup is open modals yield Escape to
   the popup. `overlay-hooks.ts` keeps measurement/focus helpers only
   (`observeResizes`, `useClickOutside`, `useViewportFlip`, `useIsMobile`,
   `useReducedMotion`, `useFocusTrap`); `sheetGesture.ts` owns bottom-sheet
   touch drag-to-dismiss.

6. **Transient popups ride `--z-floating`** (10002, above the modal band —
   the tier exists for menus/pickers opened from inside dialogs). The
   below-modal tiers (`--z-dropdown` 100 … `--z-node-overlay` 1000) are for
   chrome that never flies above a dialog; anything portaled and dismissible
   composes the seam and takes `--z-floating` (Dropdown's menu, the date
   pickers, the editor's floating toolbar/trigger/find-replace widgets, the
   ButtonWithPanel portal, the template list — consolidated 2026-10-26 from
   the scattered 600/1000/same-tier-modal values).
7. **Adaptive layout values over hard-coded numbers.** When a layout
   value tracks type metrics or container geometry, write the adaptive
   form, never a fixed literal: `1lh` / `ch` / `%` for line- or
   glyph-sized boxes and text measure, the spacing, radius, and motion
   tokens for rhythm and chrome, and `clamp()` / `min()` / `max()` for
   bounds. Font sizes themselves always cite canonical `--font-size-*`
   scale tokens (never `em` or px font-size literals in component CSS —
   inline code and headings included). A hard-coded px number is a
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
5. **Persistent panel toggles use `variant="outline"` with `active` and
   `aria-pressed`** (state-carrying chrome keeps a visible border; action
   buttons stay borderless ghost with hover overlay). Panel-toggle icons
   name the panel: `mdi-dock-left`/`mdi-dock-right` for navigation sidebars,
   `mdi-format-list-bulleted` for properties, `mdi-information-outline` for
   context/info columns. Never nest a `Badge` inside an active count toggle
   button (rule 2 above).
6. **Hiding a kit `Button` via a custom `className` needs higher specificity than its Tailwind utilities, and browser verification.** Kit `Button` merges `inline-flex` onto its root; a single-class rule like `.nt-topbar-aux { display: none }` ties specificity and loses by import order. Scope the override (`.nt-topbar .nt-topbar-aux { display: none }`) and verify computed `display` + bounding rects in a real browser probe — jsdom CSS-source/class pins pass while the button stays visible on screen.

## Catalog

Icons: chrome and kit icons use **`Icon`** (`kit/Icon.tsx` — Lucide
`LucideIcon` prop `icon` + `size: 'xs'|'sm'|'md'|'lg'|'xl'`). Stored icon
strings (MDI names on nodes/classes/seeds, `Button.icon`,
`DropdownOption.icon`, `TabProps.icon`, `ContextMenuItem.icon`, plus emoji
passthrough) render through `src/lib/MdiIcon.tsx` (`MdiIcon`) against the
shared sprite — a documented content-data boundary deviation in
`.agents/design-overrides.md`.

Inputs & buttons: `Button` (React Aria `Button`, variants `default` |
`primary` | `outline` | `ghost` | `danger` — `danger` is solid error per the
Constitution; `corner-full` radius at every size; 48px invisible hit floor
via `.btn__hit`; `loading` sets `isPending` + `aria-busy` and disables
activation), `Pill`/`AddPill` (quiet ghost add register, never dashed
wireframe borders), `Chip` (the single-toggle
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
   — a kit `TooltipTrigger` (React Aria Components) wrapping a `.tooltip-anchor`
   span and a `RACTooltip` bubble (`placement={side}`, `offset={6}`): 300ms
   hover intent (`delayMs` configurable), immediate on keyboard focus,
   blur/Escape/leave dismiss, `pointer-events: none` bubble so it never
   steals hover. It replaces the native `title` on hint chrome: `Badge`'s
   `title` prop, `ButtonWithPanel`'s `tooltip` prop, `InlineConfirmButton`,
   the `Tabs` add button, `SidePanelToggle`, the `SearchField`/
   `CollapsibleSearchField` clears, the `FileDropZone` and `ImageModal`
   action buttons, and the `ColorButton` swatches all ride it. Deliberate native-title holds: menu rows that open submenus (a bubble would
fight the flyout — `ContextMenu` keeps `title`) and plain text truncation
reveals in feature code, which migrate opportunistically),
`BackendDownLock` (the backend-down
risk gate: full-screen lock with a "Continue anyway" escape once an outage
outlasts the grace window or the local backlog crosses the risk threshold —
the outage's at-a-glance signal is the avatar's sync badge, not a banner),
`InProcessStoreBanner` (the in-process-store warning bar), `Banner`
(the full-width tonal notice — `progress` renders an indeterminate sliding
line along the bottom edge, or a clamped determinate fill when paired with
`progressValue={{ value, max }}`).

Structure & surfaces: `Card`, `Tabs`, `Modal` (React Aria `ModalOverlay`
   `isDismissable={false}` wrapping `Modal` + `Dialog` — the `.modal` card
   itself carries `role="dialog"` and size modifier `.modal--<size>`;
   backdrop pointerdown/click dismisses when `closeOnBackdrop` with a
   dedupe ref so one click never closes twice or leaks through, Escape
   closes only when `closeOnEscape` and no `[data-fleet-popup]` is open
   and ignores keys originating inside nested menus/portals, focus trap +
   restore and background `aria-hidden` come from React Aria's overlay
   stack (so stacked modals and confirmation-over-form work natively),
   `variant="auto"` renders a bottom sheet with drag-handle touch
   drag-to-dismiss on mobile and `radius: var(--radius-dialog)` on desktop
   (`--radius-sheet` top corners for sheets)), `ImageModal`,
`ConfirmationModal`, `ContextMenu` (React Aria controlled `Popover`
   `isNonModal` anchored at the pointer/`anchorEl` rect + `Menu`
   `shouldCloseOnSelect={false}` + `MenuItem` + `SubmenuTrigger` flyouts in
   `Popover placement="end top" offset={0} crossOffset={0}` — custom
   `submenu` content or `submenuItems` action lists fly out as a second
   `surface-container-low` level-2 card with `4px` `--radius-popover` and
   `overflow: visible`, flush to the parent edge, never inline expansion;
   outside pointerdown/Escape closes via the kit dismissal seam),
`Separator`, `ErrorBoundary`, `ListSortable` (+ the
`useListDragSort` hook), `FloatingToolbar` (the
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
so a bar without a given slot never renders an empty cluster. Counts that name the surface's items
render as a kit `Badge` in `titleExtra` next to the title — never an
"N things" text in the actions),
`MainContentFrame` (`src/ui/`, NOT a kit primitive — the app-chrome
composition layer: the panelled main-content layout generalized out of
PageView, a full-width top bar above a three-column body
of hairline-separated sub-panes (`.nt-page-context` left, `.nt-page-side-panel` right, divided by `outline-variant` hairlines inside the one content card — never nested bordered cards); purely
presentational, the host passes panel content or `undefined` per side and
owns all collapse state, so any main-content view opts in via props; the
panel widths are the host's call too (`leftPanelWidth`/`rightPanelWidth`
carry a token length into the flex-basis — the calendar rides
`var(--layout-size-8xl)`). PageView, CalendarView, and the Sources hub are
the hosts; the sub-panes keep the `.nt-page-context` / `.nt-page-side-panel`
class hooks; the panel CONTENT chrome is the frame's too:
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

Additional barrel primitives to reach for before writing feature-local markup: `ListRow` (44px-min list row with leading slot, primary/secondary lines, and trailing affordance), `Progress` (labelled determinate progress track — no indeterminate mode), `Radio` (`RadioGroup` composition on React Aria `RadioGroup`/`Radio`), `FilterChips` (applied-filter removable pill row) and `FilterMenu` (`/` filter option list), `GridMenu` (grid of selectable action items for popover choosers), `RepeatControl` (Google-Tasks-style recurrence authoring control), `AudioPlayer` (play/pause + seek slider with tabular times + speed cycle), `LintHintRow` (suggestion-only non-blocking hint), and `KeyedNoticeBanner` (post-keying status notice).

## The text-field register split

**The ruling is the design system's, not this repo's**: `interface-design-library`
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

Static and unit enforcement runs in `pnpm gates`, `pnpm docs:check`, and
`pnpm --filter @notees/web test`:

- **Identity adapter freshness** — `pnpm identity:check` and
  `scripts/gates/identity-adapter.test.mjs` (`node --test` self-tests in
  `pnpm gates`) verify committed web/Flutter tokens, parity matrix, icon
  copies, and contrast ratios match `identity/build-identity.mjs` inputs.
- **Token drift** (`apps/web/test/css-token-drift.test.ts`):
  (1) every `var(--token)` names a defined token (or the JS-scoped
  allowlist), (2) no bare color literal outside `variables.css` /
  `tokens.css` / `theme.css`, (3) no px `font-size` outside token files,
  (4) no px `border-radius` outside token files, (5) no color literal
  inside a `var()` fallback, (6) **zero `em` `font-size` outside defining
  token files** (no allowlist — font sizes always ride `--font-size-*`).
  `css-token-values.test.tsx` pins the full sha256 of `variables.css` +
  `tokens.css` declarations so accidental edits to either token file fail
  loudly until intentionally re-pinned. The repo-level
  `scripts/gates/check-css-tokens.mjs` (`pnpm gates` / CI) enforces
  canonical or registered `--md-sys-color-*` roles.
- **Tailwind v4 theme-only utilities** — `src/ui/app.css` imports
  `tailwindcss/utilities.css` (preflight and default Tailwind
  color/radius/shadow palettes are NOT loaded) and `src/styles/theme.css`
  maps utilities to `--md-sys-*` roles and `SCALES` values; `@source`
  scans `apps/web/src`. `src/utils/cn.ts` registers canonical `font-size`
  names (`text-2xs`…`text-xl`) and `border-w` names so `tailwind-merge`
  keeps width/size classes separate from color classes.
- **Headless & icon module boundaries** —
  `scripts/gates/check-web-module-boundaries.mjs` bans `@radix-ui/*`,
  `@base-ui/*`, `cmdk`, `aria-hidden`, `react-remove-scroll` everywhere and
  restricts `react-aria`, `react-aria-components`, and `lucide-react` to
  `components/ui/kit/`. Features compose kit primitives and `Icon`;
  content icon strings use `MdiIcon`.
- **Appearance & parity** — `appearance-tokens.test.ts` checks tri-state
  `data-theme="light|dark|oled"` ladder structure and WCAG AA contrast
  across accent × mode × surface pairs; `appearance-bootstrap-parity.test.ts`
  proves `index.html`'s inline pre-paint bootstrap matches
  `resolveAppearanceAttributes` across the scenario matrix (stored
  preferences are JSON under `notees.settings.theme` and
  `notees.settings.accentColor`); Flutter `theme_parity_test.dart` checks
  `fleet_theme.g.dart` against `parity_matrix.json` for light, dark, and
  OLED in every accent.
- **Design-library audit** — run the skill's static audit over `apps/web`
  passing all three token files and the register:
  `node <interface-design-library>/scripts/audit.mjs --root apps/web --tokens src/styles/variables.css,src/styles/tokens.css,src/styles/theme.css --register ../../.agents/design-overrides.md --out <report.md>`
  (0 critical / 0 warning target; documented deviations live in
  `.agents/design-overrides.md`, including the MDI content-icon renderer,
  the RGA CRDT outliner engine, the `dnd-kit` outliner/rank DnD controller,
  and the compound date/range/RRULE editors).

### React Aria implementation invariants in this kit

- `Dropdown`: single-select `onSelectionChange` handles changed selections, and a document `click` listener in **capture** phase closes on option press (even an already-selected option, where `onSelectionChange` never fires) and on outside clicks. Do not replace with `ListBox` `onAction` (breaks single-click selection in tests and RAC) or wrapper bubble `onClick` (`usePress` stops propagation).
- `ContextMenu`: root `Popover` sets `isKeyboardDismissDisabled`; flyout `Popover` stays RAC-dismissable with `autoFocus` on flyout `<Menu>` so focus lives in flyout DOM. Root Escape listener runs only when no flyout of this menu is connected and target is outside `.context-menu-flyout-popover`, closing just the root menu. Flyout horizontal separation uses `offset` (main axis for `end top`), measured from parent `Menu` right minus `MenuItem` right so `flyout.left === menu.right` (0 overlap); `crossOffset` is the perpendicular axis. Outside pointerdown ignores `.context-menu-flyout-popover` so pressing inside a flyout never dismisses the parent menu underneath.
- `Tabs`: `Tabs.List` partitions children so `<RACTabList>` only receives `Tab` elements and trailing chrome renders in `.tabs__bar`; modal/portaled content must be rendered outside `<Tabs>` (RAC collection building mounts non-tab children inside `<RACTabs>` twice). Persistent panel toggles pass `variant="outline"` and `active` — `Button.css` keeps `--md-sys-color-outline` border color on `.btn--active.btn--outline`.
- Vite 8 + Vitest 5: `vite.config.ts` exports `sharedResolveAlias` (including `{ find: /^@\//, replacement: .../src/ }` — regex `/^@\//`, required for Vite dev pre-bundle scanning of `.js` TS imports) and `vitest.config.ts` imports it. Dev proxy override: `NOTEES_DEV_PROXY_TARGET=http://127.0.0.1:8379 ./node_modules/.bin/vite --port 8390` runs the worktree against the dev relay without touching shared containers.

