/**
 * Appearance token law: tri-state data-theme neutral ladders, curated
 * accent independence, cross-runtime parity (CSS + parity_matrix.json),
 * WCAG AA contrast, and LAW scale values from SCALES.
 */
import { describe, expect, it } from "vitest";

import { resolveAppearanceAttributes } from "../src/ui/appearance.js";

const nodeFs = (process as unknown as {
  getBuiltinModule(name: "node:fs"): { readFileSync(path: string, encoding: "utf8"): string };
}).getBuiltinModule("node:fs");
const nodePath = (process as unknown as {
  getBuiltinModule(name: "node:path"): { resolve(...parts: string[]): string; join(...parts: string[]): string };
}).getBuiltinModule("node:path");

const readSrc = (...parts: string[]) => nodeFs.readFileSync(nodePath.join(process.cwd(), "src", ...parts), "utf8");
const rootDir = nodePath.resolve(process.cwd(), "..", "..");
const palette = JSON.parse(nodeFs.readFileSync(nodePath.join(rootDir, "identity/palette.json"), "utf8")) as Record<string, Record<string, string>>;
const accents = JSON.parse(nodeFs.readFileSync(nodePath.join(rootDir, "identity/accents.json"), "utf8")) as Record<string, { name: string; light: [string, string]; dark: [string, string] }>;
const parityMatrix = JSON.parse(nodeFs.readFileSync(nodePath.join(rootDir, "clients/flutter/test/fixtures/parity_matrix.json"), "utf8")) as {
  accents: Record<string, { light: string[]; dark: string[] }>;
  matrix: Record<string, Record<string, Record<string, string>>>;
};

const generatedCss = readSrc("styles", "variables.css");
const appCss = readSrc("styles", "tokens.css");
const themeCss = readSrc("styles", "theme.css");
const mediaCss = readSrc("ui", "BlockMedia.css");

function blockFor(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "m");
  const match = re.exec(source);
  if (!match) throw new Error(`block not found for ${selector}`);
  return match[1]!;
}

function declarations(block: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

const camelToKebab = (name: string) => name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
const normHex = (value: string) => value.trim().toLowerCase();

function luminance(hex: string): number {
  const n = parseInt(normHex(hex).slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const MODE_TABLES: Record<string, Record<string, string>> = {
  light: palette["light"]!,
  dark: palette["dark"]!,
  oled: { ...palette["dark"]!, ...palette["oled"]! },
};

const SURFACE_SELECTOR: Record<string, string> = {
  light: "[data-theme='light']",
  dark: ":root",
  oled: "[data-theme='oled']",
};

describe("tri-state appearance tokens (light / dark / oled)", () => {
  it("every data-theme block's neutral surface roles match identity/palette.json exactly", () => {
    for (const [mode, selector] of Object.entries(SURFACE_SELECTOR)) {
      const decls = declarations(blockFor(generatedCss, selector));
      const expected = MODE_TABLES[mode]!;
      for (const [camel, hex] of Object.entries(expected)) {
        const token = `--md-sys-color-${camelToKebab(camel)}`;
        expect(normHex(decls.get(token) ?? ""), `${mode} ${token}`).toBe(normHex(hex));
      }
      const neutralRoles = new Set([
        "background", "on-background", "surface", "on-surface", "surface-variant", "on-surface-variant",
        "surface-dim", "surface-bright", "surface-container-lowest", "surface-container-low", "surface-container",
        "surface-container-high", "surface-container-highest", "outline", "outline-variant",
      ]);
      for (const [token, value] of decls) {
        if (token.startsWith("--md-sys-color-") && neutralRoles.has(token.slice("--md-sys-color-".length))) {
          expect(value, `${mode} ${token} must stay accent-neutral`).not.toContain("var(--md-sys-color-primary)");
        }
      }
    }
    expect(generatedCss).not.toContain("data-oled");
    expect(appCss).not.toContain("data-oled");
  });

  it("OLED inherits dark primary/derived/accent roles and sets pure-black ground", () => {
    expect(generatedCss).toMatch(/\[data-theme='oled'\]\s*\{[^}]*color-scheme:\s*dark/);
    const oledDecls = declarations(blockFor(generatedCss, "[data-theme='oled']"));
    expect(oledDecls.get("--md-sys-color-background")).toBe("#000000");
    expect(oledDecls.get("--md-sys-color-primary")).toBeUndefined();
  });

  it("accent presets, accents.json, and parity_matrix (light/dark/oled) agree", () => {
    for (const [id, pair] of Object.entries(accents)) {
      const darkBlock = declarations(blockFor(generatedCss, `[data-accent='${id}']`));
      const lightBlock = declarations(blockFor(generatedCss, `[data-theme='light'][data-accent='${id}']`));
      expect(darkBlock.get("--md-sys-color-primary")).toBe(pair.dark[0]);
      expect(darkBlock.get("--md-sys-color-on-primary")).toBe(pair.dark[1]);
      expect(lightBlock.get("--md-sys-color-primary")).toBe(pair.light[0]);
      expect(lightBlock.get("--md-sys-color-on-primary")).toBe(pair.light[1]);
      expect(parityMatrix.accents[id]?.light).toEqual(pair.light);
      expect(parityMatrix.accents[id]?.dark).toEqual(pair.dark);
      for (const mode of ["light", "dark", "oled"]) {
        const row = parityMatrix.matrix[id]?.[mode];
        expect(row, `parity ${id}/${mode}`).toBeDefined();
        expect(row!["primary"]).toBe(pair[mode === "light" ? "light" : "dark"][0]);
        expect(row!["onPrimary"]).toBe(pair[mode === "light" ? "light" : "dark"][1]);
      }
      expect(parityMatrix.matrix[id]!["oled"]!["background"]).toBe("#000000");
    }
  });

  it("neutral roles are invariant across every accent in every mode in the parity matrix", () => {
    for (const mode of ["light", "dark", "oled"]) {
      const ids = Object.keys(accents);
      const baseline = parityMatrix.matrix[ids[0]!]![mode]!;
      for (const id of ids.slice(1)) {
        for (const key of ["background", "surface", "onSurface", "surfaceContainer", "surfaceContainerHigh", "outline"]) {
          expect(parityMatrix.matrix[id]![mode]![key], `${id}/${mode} ${key}`).toBe(baseline[key]);
        }
      }
    }
  });

  it("ships five named accents: Moss brand default, Monochrome, Coffee, Sea, Azure", () => {
    expect(Object.keys(accents).sort()).toEqual(["azure", "coffee", "monochrome", "moss", "sea"]);
    for (const entry of Object.values(accents)) expect(entry.name.length).toBeGreaterThan(0);
    const attrs = resolveAppearanceAttributes((key) => key === "notees.settings.accentColor" ? '"azure"' : null, false);
    expect(attrs.accent).toBe("azure");
    const oled = resolveAppearanceAttributes((key) => key === "notees.settings.theme" ? '"oled"' : null, false);
    expect(oled.theme).toBe("oled");
  });
});

describe("appearance contrast matrix (WCAG AA >= 4.5:1)", () => {
  it("accent primary/on-primary pairs pass on background and surface steps in all modes", () => {
    for (const [id, pair] of Object.entries(accents)) {
      for (const mode of ["light", "dark", "oled"]) {
        const row = parityMatrix.matrix[id]![mode]!;
        expect(contrast(row["onPrimary"]!, row["primary"]!), `${id}/${mode} onPrimary`).toBeGreaterThanOrEqual(4.5);
        for (const bgKey of ["surface", "background", "surfaceContainerLow", "surfaceContainer"]) {
          expect(contrast(row["primary"]!, row[bgKey]!), `${id}/${mode} primary on ${bgKey}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("neutral text roles and highlight token pairs meet AA contrast in all modes", () => {
    for (const mode of ["light", "dark", "oled"]) {
      const table = MODE_TABLES[mode]!;
      for (const bgKey of ["surface", "background", "surfaceContainer", "surfaceContainerHigh"]) {
        expect(contrast(table["onSurface"]!, table[bgKey]!)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(table["onSurfaceVariant"]!, table[bgKey]!)).toBeGreaterThanOrEqual(4.5);
      }
    }
    const lightDecls = declarations(blockFor(appCss, ":root"));
    const darkDecls = declarations(blockFor(appCss, '[data-theme="dark"], [data-theme="oled"]'));
    expect(contrast(lightDecls.get("--highlight-text")!, lightDecls.get("--highlight-bg")!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(darkDecls.get("--highlight-text")!, darkDecls.get("--highlight-bg")!)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("LAW token values and typography/highlight registers", () => {
  it("top bar, corner-full buttons, M3 elevations and state layers come from SCALES", () => {
    const rootDecls = declarations(blockFor(generatedCss, ":root"));
    expect(rootDecls.get("--topbar-height")).toBe("64px");
    expect(rootDecls.get("--radius-button-lg")).toBe("9999px");
    expect(rootDecls.get("--radius-button-sm")).toBe("9999px");
    expect(rootDecls.get("--radius-card")).toBe("20px");
    expect(rootDecls.get("--radius-dialog")).toBe("16px");
    expect(rootDecls.get("--radius-sheet")).toBe("28px");
    expect(rootDecls.get("--elevation-4")).not.toBe("none");
    expect(rootDecls.get("--elevation-5")).not.toBe("none");
    expect(rootDecls.get("--font-size-2xs")).toBe("0.6875rem");
    expect(rootDecls.get("--font-size-xl")).toBe("1.5rem");
    expect(appCss).not.toContain("--font-size-3xs");
  });

  it("theme.css maps @theme onto tokens and includes all 5 swatch previews", () => {
    expect(themeCss).toContain("@theme");
    expect(themeCss).toContain("--color-primary: var(--md-sys-color-primary)");
    for (const id of Object.keys(accents)) {
      expect(themeCss).toContain(`--accent-swatch-light-${id}:`);
      expect(themeCss).toContain(`--accent-swatch-dark-${id}:`);
    }
  });

  it("mark sets highlight tokens and inline code uses the mono token", () => {
    const markRule = blockFor(mediaCss, "mark");
    expect(markRule).toContain("background: var(--highlight-bg)");
    expect(markRule).toContain("color: var(--highlight-text)");
    expect(markRule).not.toContain("warning-container");
    const codeRule = blockFor(mediaCss, ".nt-block-content code");
    expect(codeRule).toContain("font-family: var(--font-family-mono)");
  });
});
