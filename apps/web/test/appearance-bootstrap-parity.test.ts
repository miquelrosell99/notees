/**
 * appearance bootstrap parity — the tri-state appearance-seam gate.
 *
 * Both writers of `data-theme` and `data-accent` are executed against the
 * same scenario matrix:
 *   1. `resolveAppearanceAttributes` in src/ui/appearance.ts (via applyAppearance);
 *   2. the inline pre-paint bootstrap <script> in index.html.
 */
import { describe, expect, it } from "vitest";

import { resolveAppearanceAttributes } from "../src/ui/appearance.js";

const nodeFs = (process as unknown as {
  getBuiltinModule(name: "node:fs"): { readFileSync(path: string, encoding: "utf8"): string };
}).getBuiltinModule("node:fs");
const nodePath = (process as unknown as {
  getBuiltinModule(name: "node:path"): { join(...parts: string[]): string };
}).getBuiltinModule("node:path");

const html = nodeFs.readFileSync(nodePath.join(process.cwd(), "index.html"), "utf8");
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
if (!scriptMatch) throw new Error("index.html: inline bootstrap <script> not found");
const BOOTSTRAP_SOURCE = scriptMatch[1]!;

interface Scenario {
  store: Record<string, string>;
  systemDark: boolean;
}

const THEME_RAW = [
  undefined,
  '"light"',
  '"dark"',
  '"oled"',
  '"system"',
  '"banana"',
  "42",
  "true",
  "{oops",
  '"light", "oled"',
];
const ACCENT_RAW = [
  undefined,
  '"moss"',
  '"monochrome"',
  '"coffee"',
  '"sea"',
  '"azure"',
  '"blue"',
  '"margin"',
  '"nope"',
  "7",
];

const scenarios: Scenario[] = [];
for (const theme of THEME_RAW) {
  for (const accent of ACCENT_RAW) {
    for (const systemDark of [false, true]) {
      const store: Record<string, string> = {};
      if (theme !== undefined) store["notees.settings.theme"] = theme;
      if (accent !== undefined) store["notees.settings.accentColor"] = accent;
      scenarios.push({ store, systemDark });
    }
  }
}

function runBootstrap(store: Record<string, string>, systemDark: boolean): Record<string, string> {
  const dataset: Record<string, string> = {};
  const localStorage = {
    getItem: (key: string) => (Object.hasOwn(store, key) ? store[key]! : null),
  };
  const window = {
    matchMedia: () => ({ matches: systemDark }),
  };
  const document = { documentElement: { dataset } };
  const run = new Function("window", "document", "localStorage", BOOTSTRAP_SOURCE) as (
    window: unknown,
    document: unknown,
    localStorage: unknown,
  ) => void;
  run(window, document, localStorage);
  return dataset;
}

function runModule(store: Record<string, string>, systemDark: boolean): Record<string, string> {
  const attrs = resolveAppearanceAttributes(
    (key) => (Object.hasOwn(store, key) ? store[key]! : null),
    systemDark,
  );
  return { theme: attrs.theme, accent: attrs.accent };
}

describe("appearance bootstrap parity (tri-state data-theme)", () => {
  it(`index.html bootstrap matches resolveAppearanceAttributes across ${scenarios.length} scenarios`, () => {
    for (const { store, systemDark } of scenarios) {
      const got = runBootstrap(store, systemDark);
      expect(got, `store=${JSON.stringify(store)} systemDark=${systemDark}`).toEqual(
        runModule(store, systemDark),
      );
      expect(got.theme).toMatch(/^(light|dark|oled)$/);
      expect(got.oled).toBeUndefined();
    }
  });
});
