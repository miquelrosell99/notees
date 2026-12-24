#!/usr/bin/env node
/**
 * check-web-module-boundaries.mjs — the web client's module-boundary gate.
 *
 * The module map (below) groups apps/web/src/features/* into bounded
 * contexts measured from 90 days of change coupling (slice-0 dataset in
 * the ownership-boundaries plan; records/view, outliner, calendar, sources,
 * sharing, and a shell of cross-cutting chrome). Rules:
 *
 *  1. Every features/<dir> belongs to exactly one module — a new feature
 *     dir without a module assignment fails here (assign it deliberately).
 *  2. Imports within a module are free (any two dirs of one context).
 *  3. Imports INTO shell are free (chrome is the shared hub: modals,
 *     pickers, node-menu, settings, …).
 *  4. Any other cross-module edge must be in ALLOWED_CROSS — the measured
 *     baseline at introduction. This is a ratchet: the existing dense
 *     records/outliner/calendar triangle and the shell's current reach are
 *     grandfathered, but a NEW context-to-context edge fails until the map
 *     is amended deliberately (edit ALLOWED_CROSS with the reason).
 *  5. Platform areas (src/core, src/ui, src/editor, src/worker,
 *     src/components, src/utils, …) may import any module — they are the
 *     platform layers the modules compose.
 *
 * Both static `from "..."` and dynamic `import("...")` specifiers are
 * scanned. Exit 0 = clean, exit 1 = violations (file:line report).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "../..");

export const MODULES = {
  records: ["collection", "classview", "metadata", "cards", "record", "query-dsl"],
  outliner: ["block-editor", "page-sections"],
  calendar: ["calendar", "date-pickers"],
  sources: ["sources"],
  sharing: ["sharing"],
  shell: [
    "modals", "pickers", "node-menu", "settings", "workspaces", "command-palette",
    "sidebar", "trash", "icon-picker", "find-in-page", "import", "export",
    "console", "palette-batch", "templates", "archived", "research-lint",
    "connector", "search-filters", "search", "contacts", "workflows",
  ],
};

/** Measured cross-module baseline (context -> context) at introduction. */
export const ALLOWED_CROSS = [
  ["calendar", "outliner"],
  ["calendar", "records"],
  ["calendar", "shell"],
  ["outliner", "calendar"],
  ["outliner", "records"],
  ["outliner", "shell"],
  ["records", "calendar"],
  ["records", "outliner"],
  ["records", "shell"],
  ["records", "sources"],
  ["sharing", "outliner"],
  ["sharing", "shell"],
  ["shell", "calendar"],
  ["shell", "outliner"],
  ["shell", "records"],
  ["shell", "sharing"],
  ["shell", "sources"],
  ["sources", "outliner"],
  ["sources", "records"],
  ["sources", "shell"],
];

const ctxOf = (dir) => {
  for (const [ctx, dirs] of Object.entries(MODULES)) if (dirs.includes(dir)) return ctx;
  return null;
};

const walk = (dir, out = []) => {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e)) out.push(p);
  }
  return out;
};

/** Returns { violations: string[], unassigned: string[] }. */
export function checkModuleBoundaries(root = rootDir) {
  const srcRoot = join(root, "apps/web/src");
  const featuresRoot = join(srcRoot, "features");
  const violations = [];
  const unassigned = new Set();

  for (const dir of readdirSync(featuresRoot)) {
    if (!statSync(join(featuresRoot, dir)).isDirectory()) continue;
    if (ctxOf(dir) === null) unassigned.add(dir);
  }

  const files = walk(srcRoot);
  const allowed = new Set(ALLOWED_CROSS.map(([a, b]) => `${a}->${b}`));
  for (const file of files) {
    const rel = file.slice(srcRoot.length + 1);
    const fromMatch = rel.match(/^features\/([^/]+)\//);
    const fromCtx = fromMatch ? ctxOf(fromMatch[1]) : null;
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s*|import\(\s*)["']([^"']+)["']/g)) {
      const spec = m[1];
      let target = null;
      if (spec.startsWith("@/")) target = normalize(join(srcRoot, spec.slice(2)));
      else if (spec.startsWith(".")) target = normalize(join(dirname(file), spec));
      if (target === null || !target.startsWith(featuresRoot + "/")) continue;
      const toDir = target.slice(featuresRoot.length + 1).split("/")[0];
      const toCtx = ctxOf(toDir);
      if (toCtx === null) {
        unassigned.add(toDir);
        continue;
      }
      if (fromCtx === null || fromCtx === toCtx || toCtx === "shell") continue;
      if (!allowed.has(`${fromCtx}->${toCtx}`)) {
        const line = src.slice(0, m.index).split("\n").length;
        violations.push(`${rel}:${line} ${fromCtx} -> ${toCtx} (${spec})`);
      }
    }
  }
  return { violations, unassigned: [...unassigned].sort() };
}

/**
 * Kit-only import boundary (interface-design-library sourcing law):
 * - Radix, Base UI, and cmdk are banned everywhere in apps/web/src.
 * - react-aria / react-aria-components and lucide-react are imported ONLY inside
 *   components/ui/kit/; features, ui, and core compose the public kit.
 */
export function checkHeadlessImports(root = rootDir) {
  const srcRoot = join(root, "apps/web/src");
  if (!existsSync(srcRoot)) return [];
  const out = [];
  for (const file of walk(srcRoot)) {
    const rel = file.slice(srcRoot.length + 1);
    const inKit = rel.startsWith("components/ui/kit/");
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s*|import\(\s*)["']([^"']+)["']/g)) {
      const spec = m[1];
      const line = src.slice(0, m.index).split("\n").length;
      if (spec.startsWith("@radix-ui") || spec.startsWith("@base-ui") || spec === "cmdk") {
        out.push(`${rel}:${line} forbidden-headless-foundation (${spec})`);
        continue;
      }
      if (!inKit && (spec === "react-aria" || spec.startsWith("react-aria/") || spec === "react-aria-components")) {
        out.push(`${rel}:${line} kit-only-headless-import (${spec} — compose components/ui/kit)`);
      }
      if (!inKit && spec === "lucide-react") {
        out.push(`${rel}:${line} kit-only-icon-adapter (lucide-react — use kit Icon)`);
      }
    }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { violations, unassigned } = checkModuleBoundaries();
  const headlessViolations = checkHeadlessImports();
  let failed = false;
  for (const dir of unassigned) {
    console.error(`UNASSIGNED features/${dir}: not in any module — add it to MODULES deliberately`);
    failed = true;
  }
  for (const v of violations) console.error(`VIOLATION ${v}`);
  for (const v of headlessViolations) console.error(`HEADLESS VIOLATION ${v}`);
  if (violations.length > 0) console.error(`module-boundary violations: ${violations.length} (new edges need an ALLOWED_CROSS entry with a reason)`);
  if (failed || violations.length > 0 || headlessViolations.length > 0) process.exit(1);
  console.log("web module boundaries: clean");
}
