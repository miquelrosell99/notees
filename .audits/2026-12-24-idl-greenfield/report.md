# Digital Paper + React Aria greenfield alignment — visual QA record

Date: 2026-12-24. Target: web client on App Shell B (`digital-paper` paradigm, Knowledge Workspace archetype, curated 5-swatch accent picker, tri-state `light|dark|oled` appearance with `Auto` default).

Method: live Playwright probes against worktree Vite dev server on `127.0.0.1:8390` (proxying `/api` to local **dev** relay `127.0.0.1:8379`) using disposable E2EE test workspace `c491595f-9f94-5ade-a620-e30ed063d8d2` only. Owner workspace never opened. Probes self-closed browsers and temporary scripts were deleted after runs.

## Viewports, themes, and surfaces captured

- Viewports: 1440×900 (large), 768×1024 (medium), 390×844 (compact).
- Themes/accents: light-moss, dark-moss, oled-moss, light-sea, dark-coffee, light-monochrome, light-azure, plus `prefers-reduced-motion: reduce`.
- Surfaces: rich outline page (`Atlas Design System` — headings, inline marks, mention chips, highlight mark, code pill, code block, quote, child pages, collapsed cover/banner handles, left context pane, right properties pane), Settings → Appearance, Sources hub (facets + table), Journal hub, command palette, context menu with flyout, New-node class picker popup, Share bottom sheet modal on compact, compact sidebar drawer open/scrim/nav/Escape.

## Measured conformance checks (computed styles in Chromium)

- Top bar height `64px`, transparent on ground; sidebar width `240px` on ground (240px expanded), content card `margin: 8px`, `radius: 20px`, white `#ffffff` on light ground `#f7f4ec`, shadow `rgba(0,0,0,0.3) 0 1px 2px 0, rgba(0,0,0,0.15) 0 1px 3px 1px` (M3 level 1).
- Inner side/context sub-panes: transparent background, `border-radius: 0`, separated by `outline-variant` hairlines; `320px` (`--panel-width`) default flex basis.
- Fonts: `body` / chrome `"Instrument Sans"`, reading block text `Newsreader, georgia, serif` at 16px, code `JetBrains Mono`.
- Buttons: `border-radius: 9999px`; persistent panel toggles carry `btn--outline` with visible border (`1px solid rgb(216, 211, 199)` even when active) and 48px invisible hit floor.
- Context menu: menu and flyout `radius: 4px`, level-2 shadow, `--md-sys-color-surface-container-low` (`rgb(252, 250, 248)`); measured flyout `gap` relative to parent menu right edge = **0px overlap**; Escape closes flyout first (menus `2 → 1`) then root menu (`1 → 0`).
- Appearance picker: 4-option segmented mode control (Light, Dark, OLED, Auto); 5 unlabeled circular swatches (`radius: 9999px`) with selected ring and single selected-name caption.
- Compact (390×844): `scrollWidth === innerWidth` (no horizontal overflow); every topbar button rect within viewport; drawer exposes `.nt-sidebar-scrim` and closes on Escape and navigation; Share dialog renders `.modal--sheet` (`28px 28px 0px 0px` radius, full 390px width, bottom edge at `844px`).
- Medium (768×1024): no horizontal overflow; topbar buttons within 768px; `Add parent` rides compact 36px `+` add button (`right: 356` inside center cell right `446`) with no mid-word clipping.

## Critique findings fixed in this pass (capture → critique → fix → re-capture)

- P1/P2: nested rounded bordered side cards competing with content → replaced with hairline-separated sub-panes.
- P1: font-family overrides in `tokens.css` masked Instrument Sans and JetBrains Mono → removed overrides; verified computed families in browser.
- P1/P2: `btn--active` made outline panel-toggle borders transparent → active outline border stays visible; all outline borders use interactive `outline` role.
- P2: flyout overlapped parent menu by 5px and Escape closed both layers at once → measured `offset` along `end` axis for 0px overlap, RAC flyout Escape closes flyout only, root Escape handler guarded.
- P2: collapsed cover/banner bare chevrons (`24×100px` strip, floating `ˇ` glyph) → compact bordered circular/capsule handle chips with 48px hit floors and state-layer hover (no primary-ink hover); collapsed cover positioned at header top-right without a separate row below header on narrow screens.
- P2: command palette double border around borderless search input and overlong placeholder → borderless wrapper, concise placeholder, single wrapper focus ring.
- P2: zero-count clutter (`Navigation`/`Shares`/section `0` badges, `· 0` on 18 empty Sources type chips, sidebar `class` text pill) → suppressed; non-zero counts retained.
- P2: 768px topbar `Add parent` clipped mid-word → icon-only add button ≤960px with explicit `aria-label`.
- P2: reminder toasts firing `Untitled` during initial op replay and sticking → defer firing until the task node is materialized locally (re-checks on client notify or 5s retry, never marks deferred reminder fired).

## 8-point cognitive load check (post-fix)

1. Single focus: pass on page editor (body text hero, single accent primary CTA in empty states/modal footers) and Settings (one grouped surface).
2. Chunking: pass (metadata rows, collapsible header sections, context section groups).
3. Grouping: pass (left context pane, right properties pane, header chips grouped).
4. Visual hierarchy: pass (Newsreader page title and body lead; chrome recedes).
5. One decision at a time: pass on page view and Appearance settings.
6. Bounded choices: pass (5 accent swatches, 4 theme modes, searchable class/node pickers and command palette).
7. Working memory: pass (modals show context title; stacked pickers close independently).
8. Progressive disclosure: pass (collapsed sections, `More views` / `Node actions` overflow menus, Hidden source types disclosure).

## Notes / remaining registered boundaries

- Static `audit.mjs` over `apps/web` reports 0 critical, 0 warning, 6 note (canvas token reads).
- Documented boundary deviations in `.agents/design-overrides.md`: MDI content icon strings via `MdiIcon` (chrome uses Lucide kit `Icon`), RGA CRDT outliner engine (instead of TipTap), `dnd-kit` outliner/rank DnD controller (cross-parent splice depth not expressible in RAC container `onMove`), compound date/range/RRULE editors (visual tokens conformant; behavioral RAC Calendar cutover deferred to a dedicated lockstep slice).
- Native Tauri webview shell was not separately launched for captures; web Chromium captures cover the same web bundle Tauri wraps.
