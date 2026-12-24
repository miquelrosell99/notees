/**
 * The drift-sweep alignment slices — CSS-source pins for the
 * hover/press/hit-area register, the §7 list-row register, the §8
 * range-syntax media queries across the palette, the hub rows, the settings
 * accents, and the two JS matchMedia call sites, plus the final six-note
 * closure (token literals, the badge radius, the control-width family, the
 * journals hover register, the calendar grid arity, the empty states
 * composing the kit EmptyState). jsdom applies no layout — the contracts
 * are asserted at the source level (the css-token-drift pattern). The hover
 * register is FLEET-STANDARD (foundations.md §4): hover is the
 * hover-overlay everywhere; primary-container is selected/active only, and
 * already-active controls keep their active fill while hovered (combined
 * `--active, --active:hover` rules).
 */

import { describe, expect, it } from "vitest";

const process_ = process as unknown as {
  getBuiltinModule(name: string): typeof import("node:fs");
};
const fs = process_.getBuiltinModule("node:fs");
const path = process_.getBuiltinModule("node:path") as unknown as typeof import("node:path");

function readCss(...segments: string[]): string {
  return fs.readFileSync(path.join(process.cwd(), "src", ...segments), "utf8");
}

const OVERLAY_WIDTH = "width: max(100%, var(--button-min-height))";
const OVERLAY_HEIGHT = "height: max(100%, var(--button-min-height))";

function expectHitAreaOverlay(css: string, selector: string): void {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const base = new RegExp(`${escaped} \\{[^}]*position: relative[^}]*\\}`).exec(css);
  expect(base, `${selector} positions the overlay`).not.toBeNull();
  const overlay = new RegExp(`${escaped}::after \\{[^}]*\\}`).exec(css);
  expect(overlay, `${selector}::after`).not.toBeNull();
  expect(overlay![0]).toContain(OVERLAY_WIDTH);
  expect(overlay![0]).toContain(OVERLAY_HEIGHT);
  expect(overlay![0]).toContain("pointer-events: auto");
}

const paletteCss = readCss("features", "command-palette", "CommandPalette.css");
const commentsCss = readCss("features", "page-sections", "CommentsSection.css");
const trashCss = readCss("features", "trash", "TrashHub.css");
const settingsPageCss = readCss("features", "settings", "SettingsPage.css");
const settingsModalCss = readCss("features", "settings", "settingsModal.css");
const journalsCss = readCss("features", "calendar", "JournalsView.css");

describe("command palette rows: the cursor is a genuine active state", () => {
  it("plain hover rides the hover overlay; the combined active rule keeps primary-container", () => {
    const hover = /\.nt-palette-item:hover \{[^}]*\}/.exec(paletteCss);
    expect(hover).not.toBeNull();
    expect(hover![0]).toContain("background: var(--md-sys-color-hover-overlay)");
    const active =
      /\.nt-palette-item\[data-active="true"\],\s*\.nt-palette-item\[data-active="true"\]:hover \{[^}]*\}/.exec(
        paletteCss,
      );
    expect(active).not.toBeNull();
    expect(active![0]).toContain("background: var(--md-sys-color-primary-container)");
    expect(active![0]).toContain("color: var(--md-sys-color-on-primary-container)");
  });

  it("the palette row carries the pressed layer", () => {
    const pressed = /\.nt-palette-item:active \{[^}]*\}/.exec(paletteCss);
    expect(pressed).not.toBeNull();
    expect(pressed![0]).toContain("background: var(--md-sys-color-pressed-overlay)");
  });
});

describe("compact hub actions reach the 48px floor and press", () => {
  it("the comments Reply/Delete actions: invisible overlay + pressed layer", () => {
    expectHitAreaOverlay(commentsCss, ".nt-comments__action");
    const pressed = /\.nt-comments__action:active \{[^}]*\}/.exec(commentsCss);
    expect(pressed).not.toBeNull();
    expect(pressed![0]).toContain("background: var(--md-sys-color-pressed-overlay)");
  });

  it("the trash restore/delete-permanently actions: invisible overlay + pressed layer", () => {
    expectHitAreaOverlay(trashCss, ".nt-trash-hub__action");
    const pressed = /\.nt-trash-hub__action:active \{[^}]*\}/.exec(trashCss);
    expect(pressed).not.toBeNull();
    expect(pressed![0]).toContain("background: var(--md-sys-color-pressed-overlay)");
  });
});

describe("hub/list row names ride the §7 list-row register", () => {
  // The register's home since the ListRow extraction is the fleet
  // ListRow.css (14px/600 on-surface rides .list-row__primary, the muted
  // stamp color rides .list-row__trailing); the hub stylesheets keep only
  // their deviations — the stamp size override and the button contracts.
  const listRowCss = readCss("components", "ui", "kit", "ListRow.css");

  it("trash hub rows: the name rides the register at 14px/600, the stamp 12px muted", () => {
    const primary = /\.list-row__primary \{[^}]*\}/.exec(listRowCss);
    expect(primary).not.toBeNull();
    expect(primary![0]).toContain("font-size: var(--font-size-sm)");
    expect(primary![0]).toContain("var(--font-weight-semibold)");
    const trailing = /\.nt-trash-hub__row \.list-row__trailing \{[^}]*\}/.exec(trashCss);
    expect(trailing).not.toBeNull();
    expect(trailing![0]).toContain("font-size: var(--font-size-sm)");
    const kitTrailing = /\.list-row__trailing \{[^}]*\}/.exec(listRowCss);
    expect(kitTrailing).not.toBeNull();
    expect(kitTrailing![0]).toContain("var(--md-sys-color-on-surface-variant)");
  });
});

describe("custom buttons carry the pressed layer (skill §6 tactile press)", () => {
  it("the journals Today button composes the kit Button — no custom pill", () => {
    // The hand-rolled .journals-view__today-btn retired with the hub-surface
    // restructure: Today is a fleet outline Button inside the SurfaceTopBar's
    // actions cluster now (owner second pass: the bordered variant reads
    // clickable; "Jump to today" carries the title/aria). Its pressed
    // register lives in the kit Button — pinned at the source by the
    // empty-state CTA test below — so the view CSS must carry no
    // today-button rule of its own.
    expect(journalsCss).not.toMatch(/\.journals-view__today-btn/);
    const journalsSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "features", "calendar", "JournalsView.tsx"),
      "utf8",
    );
    expect(journalsSrc).toContain('variant="outline"');
    expect(journalsSrc).toContain('title="Jump to today"');
    expect(journalsSrc).toContain("scrollToToday");
  });

  it("the journals empty state composes the kit EmptyState — the CTA register lives in the kit Button", () => {
    // The hand-rolled .journals-empty__action retired with the composition;
    // the CTA is the kit primary Button, whose pressed register is pinned
    // here as the single source of truth. The register lives in the Button
    // wrapper's variant classes since the shadcn-catalog migration
    // (Button.css retired).
    expect(journalsCss).not.toMatch(/\.journals-empty__action/);
    const buttonSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "components", "ui", "kit", "Button.tsx"),
      "utf8",
    );
    const buttonCss = readCss("components", "ui", "kit", "Button.css");
    expect(buttonCss).toContain(".btn--primary");
    expect(buttonCss).toContain("var(--md-sys-color-pressed-overlay)");
    expect(buttonCss).toContain("var(--md-sys-color-hover-overlay)");
  });
});

describe("settings accents: state layers, not hover-scale", () => {
  it("the swatch has no hover-scale — feedback rides the state-layer overlay", () => {
    expect(settingsPageCss).not.toMatch(/\.settings-accent-swatch:hover \{\s*transform: scale/);
    // Hover + press share one combined overlay rule (the ::after rides the
    // inline accent fill).
    const overlay =
      /\.settings-accent-swatch:hover::after,\s*\.settings-accent-swatch:active::after \{[^}]*\}/.exec(
        settingsPageCss,
      );
    expect(overlay).not.toBeNull();
    expect(overlay![0]).toContain("opacity: 1");
    const base = /^\.settings-accent-swatch::after \{[^}]*\}/m.exec(settingsPageCss);
    expect(base).not.toBeNull();
    expect(base![0]).toContain("background: var(--md-sys-color-hover-overlay)");
    const pressed =
      /\.settings-accent-swatch:active::after \{[^}]*background: var\(--md-sys-color-pressed-overlay\)[^}]*\}/.exec(
        settingsPageCss,
      );
    expect(pressed).not.toBeNull();
  });

  it("the selected register survives: border + ring on the active swatch", () => {
    const active = /\.settings-accent-swatch--active \{[^}]*\}/.exec(settingsPageCss);
    expect(active).not.toBeNull();
    expect(active![0]).toContain("border-color: var(--md-sys-color-primary)");
  });
});

describe("media queries ride the range syntax (skill §8 — no legacy min/max-width)", () => {
  const overlayHooksSrc = readCss("components", "ui", "kit", "overlay-hooks.ts");
  const appSrc = readCss("ui", "App.tsx");

  it("useIsMobile builds range-syntax queries from the token breakpoint", () => {
    expect(overlayHooksSrc).toContain("window.matchMedia(`(width <= ${getMobileBreakpoint()}px)`)");
    expect(overlayHooksSrc).not.toContain("(max-width:");
  });

  it("the sidebar open-by-default gate keeps its deliberate 801px threshold in range syntax", () => {
    expect(appSrc).toContain('window.matchMedia("(width >= 801px)")');
    expect(appSrc).not.toContain("(min-width:");
    // 801px is a deliberate non-register threshold — behavior preservation
    // over breakpoint purity (noted at the call site).
    expect(appSrc).toMatch(/non-register threshold/);
  });
});

describe("token citations", () => {
  it("the shortcuts group title cites --letter-spacing-section", () => {
    const title = /\.settings-shortcuts__group-title \{[^}]*\}/.exec(settingsModalCss);
    expect(title).not.toBeNull();
    expect(title![0]).toContain("letter-spacing: var(--letter-spacing-section)");
    expect(title![0]).not.toContain("letter-spacing: 0.08em");
  });
});

describe("the final sweep notes close (2026-10-16)", () => {
  const monthCalendarCss = readCss("features", "calendar", "MonthCalendar.css");
  const journalsSrc = readCss("features", "calendar", "JournalsView.tsx");
  const trashSrc = readCss("features", "trash", "TrashHub.tsx");

  it("the palette row gap cites the micro spacing token (no magic literal)", () => {
    const item = /\.nt-palette-item \{[^}]*\}/.exec(paletteCss);
    expect(item).not.toBeNull();
    expect(item![0]).toContain("gap: var(--spacing-micro)");
  });

  it("the month/year picker grids keep their deliberate fixed arity", () => {
    const months = /\.month-calendar__grid--months \{[^}]*\}/.exec(monthCalendarCss);
    const years = /\.month-calendar__grid--years \{[^}]*\}/.exec(monthCalendarCss);
    expect(months).not.toBeNull();
    expect(months![0]).toContain("repeat(4, 1fr)");
    expect(years).not.toBeNull();
    expect(years![0]).toContain("repeat(3, 1fr)");
  });

  it("the embedded feed title is a plain heading — no hover overlay, no pointer cursor", () => {
    // the feed title stopped being a navigation link;
    // the hover register rides the explicit "Open page" ghost button
    // (the kit Button's own overlay), not the headline.
    expect(/\.nt-page-title-link/.test(journalsCss)).toBe(false);
    const text = /\.nt-page-title-embed__text \{[^}]*\}/.exec(journalsCss);
    expect(text).not.toBeNull();
    expect(text![0]).toContain("font: var(--font-headline-medium)");
    expect(text![0]).not.toContain("cursor");
    // The heading itself never hovers; the title ROW is the hover target
    // for the button reveal below.
    const hover = /\.nt-page-title-embed(?!_)[^{]*:hover/.exec(journalsCss);
    expect(hover).toBeNull();
  });

  it("the embedded Open-page button reveals on title-row hover (fine pointers only)", () => {
    // follow-up: hidden at rest so the feed stays clean;
    // the wrap spans the row's free width, so hovering the words OR the
    // space beside them reveals it. Opacity (not visibility) keeps the
    // hidden button in the tab order — focus-within reveals it — and touch
    // devices (no hover) keep it always visible.
    expect(journalsCss).toContain("@media (hover: hover) and (pointer: fine)");
    expect(journalsCss).toContain(".nt-page-title-wrap:hover .nt-page-title-embed__open");
    expect(journalsCss).toContain(".nt-page-title-wrap:focus-within .nt-page-title-embed__open");
    const rest = /\.nt-page-title-embed__open \{[^}]*\}/.exec(journalsCss);
    expect(rest).not.toBeNull();
    expect(rest![0]).toContain("opacity: 0");
    expect(rest![0]).toContain("transition: opacity");
  });

  it("the settings badge rides the §7 tag/badge radius tier (the kit Badge's --shape-large)", () => {
    const badge = /\.settings-badge \{[^}]*\}/.exec(settingsModalCss);
    expect(badge).not.toBeNull();
    expect(badge![0]).toContain("border-radius: var(--radius-item)");
    expect(badge![0]).not.toContain("--shape-full");
  });

  it("the retention-days input width rides the layout-size family, not the spacing scale", () => {
    const input = /\.retention-days-input \{[^}]*\}/.exec(settingsModalCss);
    expect(input).not.toBeNull();
    expect(input![0]).toContain("width: var(--layout-size-2xs)");
    expect(input![0]).not.toContain("--spacing-16");
  });

  it("trash composes the kit EmptyState — and the journal feed no longer has an empty state at all", () => {
    // Journals: the permanent-address model — today always renders an entry
    // (virtual when unrealized), so the feed carries NO EmptyState and no
    // local empty CSS; the kit composition lives on in Trash alone.
    expect(journalsSrc).not.toContain('from "../../components/ui/kit/EmptyState.js"');
    expect(journalsSrc).toContain("journal-entry--virtual");
    expect(journalsCss).not.toMatch(/\.journals-empty/);
    // Trash: the icon/title/description map onto the kit; the hand-rolled
    // empty block and its styles are gone.
    expect(trashSrc).toContain('from "../../components/ui/kit/EmptyState.js"');
    expect(trashSrc).toContain("Trash is empty.");
    expect(trashCss).not.toMatch(/nt-trash-hub__empty/);
  });
});

describe("color swatch hover register and programmatic focus rings", () => {
  const colorRowCss = readCss("features", "pickers", "ColorPickerRow.css");
  const sourcesHubCss = readCss("features", "sources", "SourcesHub.css");
  const sourcesTableCss = readCss("features", "sources", "SourcesTable.css");

  it("context-menu color swatches transition explicit properties only and never hover-scale", () => {
    expect(colorRowCss).not.toContain("transition: all");
    const hover = /\.context-menu-color-swatch:hover \{([^}]*)\}/.exec(colorRowCss);
    expect(hover).not.toBeNull();
    expect(hover![1]).not.toContain("transform");
    expect(hover![1]).toContain("border-color: var(--md-sys-color-outline)");
    // Selected border survives hover by cascade order.
    expect(colorRowCss.indexOf(".context-menu-color-swatch.selected")).toBeGreaterThan(
      colorRowCss.indexOf(".context-menu-color-swatch:hover"),
    );
  });

  it("programmatically focused table/detail containers show an accent focus-visible ring", () => {
    for (const css of [sourcesHubCss, sourcesTableCss]) {
      expect(css).toMatch(/:focus-visible \{[^}]*outline: var\(--border-width-thick\) solid var\(--md-sys-color-primary\)/s);
    }
  });
});
