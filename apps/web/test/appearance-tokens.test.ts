import { describe, expect, it } from "vitest";

import { resolveAppearanceAttributes } from "../src/ui/appearance.js";

const nodeFs = (process as unknown as {
  getBuiltinModule(name: "node:fs"): { readFileSync(path: string, encoding: "utf8"): string };
}).getBuiltinModule("node:fs");
const nodePath = (process as unknown as {
  getBuiltinModule(name: "node:path"): { resolve(...parts: string[]): string; join(...parts: string[]): string };
}).getBuiltinModule("node:path");

const readSrc = (...parts: string[]) => nodeFs.readFileSync(nodePath.join(process.cwd(), "src", ...parts), "utf8");
const identityDir = nodePath.resolve(process.cwd(), "..", "..", "clients", "flutter", "identity");
const palette = JSON.parse(nodeFs.readFileSync(nodePath.join(identityDir, "palette.json"), "utf8")) as Record<string, Record<string, string>>;
const accents = JSON.parse(nodeFs.readFileSync(nodePath.join(identityDir, "accents.json"), "utf8")) as Record<string, { name: string; light: [string, string]; dark: [string, string] }>;
const parityMatrix = JSON.parse(nodeFs.readFileSync(nodePath.resolve(process.cwd(), "..", "..", "clients", "flutter", "test", "fixtures", "parity_matrix.json"), "utf8")) as { accents: Record<string, { light: string[]; dark: string[] }> };

const generatedCss = readSrc("ui", "variables.css");
const appCss = readSrc("ui", "variables-app.css");
const mediaCss = readSrc("ui", "BlockMedia.css");

function blockFor(source: string, selectorPattern: string): string {
  const re = new RegExp(selectorPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}");
  const match = re.exec(source);
  if (!match) throw new Error(`block not found for ${selectorPattern}`);
  return match[1]!;
}

function declarations(block: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function normHex(value: string): string {
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  }
  return v;
}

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

const SURFACE_KEYS = [
  "background",
  "surface",
  "surfaceContainerLow",
  "surfaceContainer",
  "surfaceContainerHigh",
];

describe("appearance tokens: style/accent/mode independence and cross-runtime parity", () => {
  it("generated light and dark neutral roles equal palette.json and never reference primary", () => {
    const rootDecls = declarations(blockFor(generatedCss, ":root"));
    const darkDecls = declarations(blockFor(generatedCss, "[data-theme='dark']"));
    for (const [camel, hex] of Object.entries(palette["light"]!)) {
      const token = `--md-sys-color-${camelToKebab(camel)}`;
      expect(rootDecls.get(token)?.toLowerCase(), `light ${token}`).toBe(normHex(hex));
    }
    for (const [camel, hex] of Object.entries(palette["dark"]!)) {
      const token = `--md-sys-color-${camelToKebab(camel)}`;
      expect(darkDecls.get(token)?.toLowerCase(), `dark ${token}`).toBe(normHex(hex));
    }
    for (const decls of [rootDecls, darkDecls]) {
      for (const [token, value] of decls) {
        if (/^--md-sys-color-(background|surface|on-surface|on-background|outline)/.test(token)) {
          expect(value, `${token} must stay accent-neutral`).not.toContain("var(--md-sys-color-primary)");
        }
      }
    }
  });

  it("variables-app.css OLED overrides match palette.json OLED roles", () => {
    const oledDecls = declarations(blockFor(appCss, '[data-oled="true"]'));
    for (const [camel, hex] of Object.entries(palette["oled"]!)) {
      const token = `--md-sys-color-${camelToKebab(camel)}`;
      expect(normHex(oledDecls.get(token) ?? ""), token).toBe(normHex(hex));
    }
  });

  it("CSS accent presets, accents.json, and the Dart parity matrix carry identical seed pairs", () => {
    for (const [id, pair] of Object.entries(accents)) {
      const lightBlock = declarations(blockFor(generatedCss, `[data-accent='${id}']`));
      const darkBlock = declarations(blockFor(generatedCss, `[data-theme='dark'][data-accent='${id}']`));
      expect(lightBlock.get("--md-sys-color-primary")).toBe(pair.light[0]);
      expect(lightBlock.get("--md-sys-color-on-primary")).toBe(pair.light[1]);
      expect(darkBlock.get("--md-sys-color-primary")).toBe(pair.dark[0]);
      expect(darkBlock.get("--md-sys-color-on-primary")).toBe(pair.dark[1]);
      expect(parityMatrix.accents[id]?.light).toEqual(pair.light);
      expect(parityMatrix.accents[id]?.dark).toEqual(pair.dark);
    }
  });

  it("ships five named accents: brand moss, Monochrome, and three curated hues", () => {
    expect(Object.keys(accents).sort()).toEqual(["azure", "coffee", "monochrome", "moss", "sea"]);
    expect(accents["moss"]).toBeDefined();
    expect(accents["monochrome"]).toBeDefined();
    for (const entry of Object.values(accents)) expect(entry.name.length).toBeGreaterThan(0);
    const attrs = resolveAppearanceAttributes((key) => key === "notees.settings.accentColor" ? '"azure"' : null, false);
    expect(attrs.accent).toBe("azure");
  });
});

describe("appearance contrast matrix (WCAG AA >= 4.5:1)", () => {
  it("accent primary/on-primary pairs pass on all surface steps in light, dark, and OLED", () => {
    for (const [id, pair] of Object.entries(accents)) {
      for (const [mode, [primary, onPrimary], table] of [
        ["light", pair.light, palette["light"]!],
        ["dark", pair.dark, palette["dark"]!],
        ["oled", pair.dark, { ...palette["dark"]!, ...palette["oled"]! }],
      ] as const) {
        expect(contrast(onPrimary, primary), `${id}/${mode} onPrimary`).toBeGreaterThanOrEqual(4.5);
        for (const role of SURFACE_KEYS) {
          expect(contrast(primary, table[role]!), `${id}/${mode} primary on ${role}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("neutral on-surface text roles and highlight tokens meet AA contrast", () => {
    for (const mode of ["light", "dark"] as const) {
      const table = palette[mode]!;
      expect(contrast(table["onSurface"]!, table["surface"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(table["onSurface"]!, table["background"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(table["onSurfaceVariant"]!, table["surface"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(table["onSurfaceVariant"]!, table["background"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(table["onSurfaceVariant"]!, table["surfaceContainerHigh"]!)).toBeGreaterThanOrEqual(4.5);
    }
    const lightDecls = declarations(blockFor(appCss, ":root"));
    const darkDecls = declarations(blockFor(appCss, '[data-theme="dark"]'));
    expect(contrast(lightDecls.get("--highlight-text")!, lightDecls.get("--highlight-bg")!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(darkDecls.get("--highlight-text")!, darkDecls.get("--highlight-bg")!)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("inline code and highlight CSS registers", () => {
  it("mark sets both highlight tokens and never rides warning-container; inline code uses the mono token", () => {
    const markRule = blockFor(mediaCss, "mark");
    expect(markRule).toContain("background: var(--highlight-bg)");
    expect(markRule).toContain("color: var(--highlight-text)");
    expect(markRule).not.toContain("warning-container");
    const codeRule = blockFor(mediaCss, "code");
    expect(codeRule).toContain("font-family: var(--font-family-mono)");
  });
});
