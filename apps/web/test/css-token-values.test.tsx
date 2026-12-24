// Token value pin — revaluing a token must fail here even when its name stays.
import { describe, expect, it } from "vitest";

const nodeModules = (() => {
  const proc = process as unknown as { getBuiltinModule(name: string): unknown };
  const crypto_ = proc.getBuiltinModule("node:crypto") as typeof import("node:crypto");
  const fs_ = proc.getBuiltinModule("node:fs") as typeof import("node:fs");
  const path_ = proc.getBuiltinModule("node:path") as typeof import("node:path");
  return { createHash: crypto_.createHash, readFileSync: fs_.readFileSync, join: path_.join };
})();
const { createHash, readFileSync, join } = nodeModules;

const css = ["variables.css", "tokens.css"]
  .map((name) => readFileSync(join(process.cwd(), "src", "styles", name), "utf8"))
  .join("\n");

const declarations = [...css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;{}]+);/gi)].map((m) => [
  m[1]!,
  m[2]!.trim(),
] as const);

const once = new Map<string, string>();
for (const [name, value] of declarations) {
  if (!once.has(name)) once.set(name, value);
}

const HASH = "2e52d1c6d32c5c4ce1f91b2c074351257aef6354a80c1c2004c28a71c66d7b6f";

describe("token values are pinned (generated law + extension registers)", () => {
  it("the full declaration set is unchanged (sha256)", () => {
    const digest = createHash("sha256")
      .update(declarations.map(([n, v]) => `${n}:${v}`).join("\n"))
      .digest("hex");
    expect(digest).toBe(HASH);
  });

  it.each([
    ["--spacing-1", "4px"],
    ["--spacing-2", "8px"],
    ["--spacing-4", "16px"],
    ["--spacing-8", "32px"],
    ["--border-width-default", "1px"],
    ["--border-width-thick", "2px"],
    ["--topbar-height", "64px"],
    ["--radius-button-lg", "9999px"],
    ["--radius-button-sm", "9999px"],
    ["--radius-popover", "4px"],
    ["--radius-card", "20px"],
    ["--radius-dialog", "16px"],
    ["--radius-sheet", "28px"],
    ["--radius-full", "9999px"],
    ["--motion-short", "150ms"],
    ["--motion-medium", "250ms"],
    ["--motion-long", "400ms"],
    ["--font-size-2xs", "0.6875rem"],
    ["--font-size-xs", "0.75rem"],
    ["--font-size-sm", "0.875rem"],
    ["--font-size-md", "1rem"],
    ["--font-size-lg", "1.25rem"],
    ["--font-size-xl", "1.5rem"],
  ])("%s is %s", (name, value) => {
    expect(once.get(name), `token ${name} must be declared`).toBe(value);
  });
});
