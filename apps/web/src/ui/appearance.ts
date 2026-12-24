/**
 * appearance — the ONE appearance-resolution module for the tri-state theme
 * seam and curated accent.
 *
 * Both writers resolve identically:
 * - `applyAppearance()` (src/features/settings/deviceSettings.ts) — runtime
 *   writer on boot and every settings change;
 * - the inline pre-paint bootstrap in index.html — mirrors
 *   `resolveAppearanceAttributes` verbatim, pinned by
 *   test/appearance-bootstrap-parity.test.ts against a scenario matrix.
 *
 * The concrete theme attribute is `data-theme="light|dark|oled"` (OLED is a
 * mode, never a separate boolean attribute) and the accent is `data-accent`.
 */

export const APPEARANCE_KEYS = {
  theme: "notees.settings.theme",
  accentColor: "notees.settings.accentColor",
} as const;

export type ThemePreference = "light" | "dark" | "oled" | "system";
export type ResolvedTheme = "light" | "dark" | "oled";

/** The curated 5-swatch picker values (the [data-accent] blocks in variables.css). */
export const ACCENT_VALUES = ["moss", "monochrome", "coffee", "sea", "azure"] as const;
export type AccentValue = (typeof ACCENT_VALUES)[number];

export interface AppearanceAttributes {
  theme: ResolvedTheme;
  accent: AccentValue;
}

function parseStored(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function resolveAppearanceAttributes(
  readRaw: (key: string) => string | null,
  systemDark: boolean,
): AppearanceAttributes {
  const stored = parseStored(readRaw(APPEARANCE_KEYS.theme));
  const themePref: ThemePreference =
    stored === "light" || stored === "dark" || stored === "oled" || stored === "system"
      ? stored
      : "system";
  const theme: ResolvedTheme =
    themePref === "system" ? (systemDark ? "dark" : "light") : themePref;

  const accentRaw = parseStored(readRaw(APPEARANCE_KEYS.accentColor));
  const accent: AccentValue = (ACCENT_VALUES as readonly string[]).includes(accentRaw as string)
    ? (accentRaw as AccentValue)
    : "moss";

  return { theme, accent };
}
