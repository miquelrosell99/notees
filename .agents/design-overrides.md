# Design overrides — Notees

Per-project override and identity register for `interface-design-library`
(contract: `identity/procedure.md`). Only active decisions live here; an
undocumented deviation is drift, a documented one is a decision. Newest first.

## Identity decisions

### Visual paradigm, archetype, interaction models, and shell pattern
- **Rule**: `interface-design-library` `identity/procedure.md` step 1 and `identity/paradigms.md` — each app composes one visual paradigm, one application archetype, interaction paradigms, and an appearance default on independent axes.
- **Decision**: visual paradigm = **Digital Paper (`digital-paper`)**; application archetype = **Knowledge Workspace**; interaction paradigms = **Information architecture + Direct manipulation + optimistic Motion & feedback** (no AI-native paradigm); shell pattern = **App shell B (card-on-backdrop)** (`law/patterns.md`): sidebar solid on the warm paper ground with a 1px right hairline, 64px top bar, one main content card (`radius: 20px` / `--radius-card`, level-1 elevation, 8px outer gap), inner panes separated by `outline-variant` hairlines rather than nested bordered cards, and ~32px status footer where present. Brand Margin motif: permanent `outline-variant` margin guide hairlines carry block nesting; a transient ≤3px `--md-sys-color-primary` margin bar marks active/newly-arriving blocks (allowed accent use).
- **Rationale**: Notees's Margin Green brand kit ("The page is the canvas… Newsreader for the words, Instrument Sans for the chrome") is a reading/writing margin system; Digital Paper and Shell B express it natively within LAW without magazine-scale layouts or SaaS widget chrome.
- **Scope**: global
- **Ruled**: 2026-12-24, owner ruling / agent session
- **Review trigger**: `interface-design-library` paradigm or Shell B law changes, or the owner re-rules the brand paradigm.

### Palette hue direction, neutral ladders, type stack, accent picker, and default appearance
- **Rule**: `identity/procedure.md` contract item 4 and `law/spec.md` §0/§3 — hue direction, palette role values, type stack, curated accents, and default appearance are per-app identity recorded here; accent sets only primary/on-primary and derived primary roles; appearance is tri-state `data-theme="light|dark|oled"` plus `data-accent`.
- **Decision**: hue direction = **warm**. Light ground `#f7f4ec` (brand paper) with `#ffffff` surface; dark ground `#161412` (brand night) with `#1e1b17` dark card surface and ascending warm container ladder; OLED pure-black `#000000` ladder in `identity/palette.json`; `data-theme="light|dark|oled"` tri-state (never a separate `data-oled` flag or `oledMode` boolean). Type stack = **Stack A**: Instrument Sans for chrome/UI display, Newsreader for reading content and page titles (Shell B register), JetBrains Mono for code/data. Default appearance = **Auto (`system`)**. Curated accent picker = 5 unlabeled circle swatches with selected ring, selected accent name shown once, and accessible names: **Moss** (brand `#2e5e46` light / `#6da789` dark, default), **Monochrome**, **Coffee**, **Sea**, **Azure**. Versioned adapter `identity/build-identity.mjs` reads `brand/palette.json` + `identity/` data and emits web `variables.css` (full `buildTokens` law output), Tailwind v4 `theme.css` (`@theme`), Flutter `fleet_theme.g.dart`, `parity_matrix.json` (light/dark/oled), icon snapshots, and `identity/manifest.json` provenance.
- **Rationale**: brand paper/ink grounds and Stack A are authoritative brand equity; `#1e1b17` dark card surface keeps warm matte elevation without a heavy brown cast while preserving the ascending container ladder; 5 curated accents are AA-verified across modes.
- **Scope**: global
- **Ruled**: 2026-12-24, owner ruling / agent session
- **Review trigger**: brand kit hexes change (`brand/` submodule bump) or owner re-curates accent swatches — regenerate via `node identity/build-identity.mjs` and re-verify contrast/parity tests.

### Flutter sync uses one visible pill and a web-parity detail surface
- **Rule**: `interface-design-library` `components/catalog.md` (Alert / progress / skeleton) and `flutter-app-development` `references/sync-status-chrome.md` — routine sync stays non-blocking, delayed, and available on demand.
- **Decision**: on Flutter, every visible in-flight sync uses the same compact labeled pill after the anti-flash delay; the thin bar-to-pill promotion is retired. Tapping the pill opens the sync details surface: a bottom sheet on compact screens and a dialog on larger screens. Its content aligns with the web `SyncDetailsModal`: the five-state hero, live progress, local-copy health, pending/outbox activity, quarantine, errors, and manual actions. Healthy idle remains quiet; offline and failure states keep their slim status treatment.
- **Rationale**: one shape avoids an arbitrary visual handoff and preserves a consistent, discoverable target for understanding work in progress.
- **Scope**: Flutter sync status chrome and details, including the sidebar footer and Settings entry points.
- **Ruled**: 2027-01-02, owner ruling / agent session
- **Review trigger**: the shared sync-status contract changes or Flutter and web adopt a different common indicator.

## Active registered boundary deviations

### Content icon strings use the MDI data renderer while chrome icons use Lucide
- **Rule**: `components/sourcing.md` capability table — icons resolve through Lucide React via one kit `Icon` adapter.
- **Decision**: chrome/kit iconography uses Lucide through `apps/web/src/components/ui/kit/Icon.tsx`. Stored node/class/user icon values on the wire are MDI name strings (plus emoji passthrough); those content data strings and component icon-string props (`Button.icon`, `DropdownOption.icon`, `TabProps.icon`, `ContextMenuItem.icon`, etc.) render through `apps/web/src/lib/MdiIcon.tsx` (`MdiIcon`) against the shared sprite asset, never through a second chrome icon library.
- **Rationale**: icon names persisted on nodes and system-class seeds are wire/data values — rewriting stored icon strings or breaking protocol seed fixtures to swap a UI icon font is not a visual-system change.
- **Scope**: content icon data renderer and icon-string component props only
- **Ruled**: 2026-12-24, agent session
- **Review trigger**: protocol stores a library-agnostic icon key or Lucide-named icon vocabulary with lockstep migration across clients.

### RGA CRDT outliner engine retained over TipTap replacement
- **Rule**: `components/sourcing.md` capability table — rich text and custom inline nodes/marks use TipTap.
- **Decision**: Notees's outliner keeps its purpose-built multi-row editor on the RGA sequence CRDT (`packages/domain/src/text-crdt.ts`, `object.text.merge`, `WorkspaceClient.mergeObjectText`) and inline token renderer; the Digital Paper paradigm and LAW tokens govern its typography, margin guides, markers, and chrome around that engine.
- **Rationale**: concurrent inline text is an op-log wire contract with TS, Flutter, and CLI lockstep over byte-identical `object-text-merge.json` fixtures; replacing the editor model with TipTap's document model is a protocol/CRDT redesign, not visual alignment.
- **Scope**: block editor and inline rich-token engine only
- **Ruled**: 2026-12-24, agent session
- **Review trigger**: an explicit protocol proposal for a new CRDT/document model with lockstep fixtures across all clients.

### Outliner and rank/collection drag-and-drop engine retained (`dnd-kit`)
- **Rule**: `components/sourcing.md` capability table — collection drag-and-drop uses React Aria `useDragAndDrop` (mouse, touch, keyboard, and screen readers).
- **Decision**: Notees's outliner block drag (`src/ui/block-dnd.ts`, `src/ui/useWorkspaceDnd.tsx`, `src/ui/BlockRow.tsx`, `src/ui/PageView.tsx`) and rank/reorder drag (`CardsBoard`, `CardsView`, `NodePills`, `NodeSelector`, `FavoritesRecents`, `ReferenceSubtree`, and kit `ListSortable`/`useListDragSort`) keep their `dnd-kit` sensor and controller stack with screen-reader live regions and keyboard coordinate sensors.
- **Rationale**: outliner drop intents are cross-parent tree splices with indent/promote depth and before/after drop lines computed by `block-dnd.ts` (plus multi-select drag sources and `DragOverlay` portals), which React Aria's container-target `onMove` model does not express; rank boards additionally persist fractional/column ranks. Replacing this mid-migration would put the wire op/move lockstep at risk. Chrome, indicators, and drag overlays ride LAW tokens.
- **Scope**: outliner block DnD, board/card/pill/selector rank drag, and kit `ListSortable` only; no other library or ad-hoc HTML5 drag source.
- **Ruled**: 2026-12-24, agent session
- **Review trigger**: React Aria `useDragAndDrop` supports before/after drop intents with tree-depth adjustment and multi-select cross-parent splices, or `block-dnd.ts` retires custom splice geometry.

### Compound date/range/recurrence editors kept over a mid-pass RAC Calendar cutover
- **Rule**: `components/sourcing.md` and `components/react.md` — dates, times, calendars use React Aria date/calendar components plus `@internationalized/date`.
- **Decision**: `src/features/date-pickers/` (`DatePickerPopup`, `DateSlotControl`, `CalendarPopup`, `calendar/`) and the calendar month/time-grid day cells keep their bespoke range/all-day/time/relative-period/RRULE editors and month grid for this pass, styled with `--md-sys-*` roles and composed from kit primitives; `@internationalized/date` (`3.12.4`) is installed for the date-model cutover.
- **Rationale**: a Notees date value packs start/end bounds, all-day vs local-time toggles, dynamic `{today}`/`{this_week}` placeholders and RRULE repeat state into one popover writing LWW `property.set` payloads and date-chain nodes; cutting straight to RAC `DatePicker`/`Calendar`/`RangeCalendar` alongside the full React Aria overlay rebuild risks silent timezone/boundary drift on schema and recurrence fixtures. Visual chrome already conforms to LAW tokens; the behavioral date cutover is isolated as its own follow-up slice.
- **Scope**: `features/date-pickers/` and calendar grid date cells only; all modal/menu/switch/tabs/tooltip interaction chrome is already React Aria.
- **Ruled**: 2026-12-24, agent session
- **Review trigger**: a dedicated date-picker cutover slice with round-trip tests for range, all-day/time, placeholder, and RRULE values through `@internationalized/date` + RAC `DatePicker`/`RangeCalendar` behind a kit DatePicker.
