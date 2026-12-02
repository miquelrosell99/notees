/**
 * prefs.ts — the graph view's per-surface settings: the persisted shape, the
 * shipped defaults, and the device-local load/save seam (localStorage via
 * deviceSettings — never an op, never a sync surface).
 *
 * The stored shape is a versioned envelope, `{ version, prefs }`. Loading
 * migrates the pre-versioning marker-key bags exactly once (the gravity and
 * semantic default flips of 2026-11-13 rode marker keys; the version number
 * replaces them — a versioned envelope never re-runs the retirement). An
 * envelope from a NEWER build fails closed: the view runs on defaults and
 * never writes back over it. Corrupt values fall back per key with a
 * non-blocking diagnostic. Everything here is device-local and idempotent.
 */

import type { GraphEdgeKind } from "@notees/store";

import { readDeviceSetting } from "../../settings/deviceSettings.js";
import { DEFAULT_GRAPH_SETTINGS } from "./filter.js";
import type { GraphLayoutMode } from "./layouts.js";
import type { LinkDirection, NodeSizeMode } from "./nodeRadius.js";
import type { GraphColorGroup } from "./colorGroups.js";

/** The stored-envelope version this build reads and writes. */
export const PREFS_VERSION = 1;

export type PhysicsPreset = "sparse" | "balanced" | "compact" | "clustered";

/** The RETIRED per-class color entry — kept as a local type because the
 *  persisted prefs shape still carries the (always-empty-since-migration)
 *  list so old device stores round-trip. */
export interface RetiredClassColorEntry {
  classId: string;
  /** Preset token or #RRGGBB. */
  color: string;
}

export interface GraphPrefs {
  showClasses: boolean;
  journalYear: boolean;
  journalMonth: boolean;
  journalDay: boolean;
  showSystemPages: boolean;
  showOrphans: boolean;
  families: Record<GraphEdgeKind, boolean>;
  semanticTopK: number;
  semanticMinWeight: number;
  /** Physics: more-connected nodes attract more strongly (v1's own toggle). */
  linkCountAttraction: boolean;
  /** Center gravity pulls components toward the middle (v1 toggle). */
  centralGravityOn: boolean;
  /** Mass accumulation: heavy parents resist movement (v1 toggle). */
  massAccumulation: boolean;
  /** Uniform-mode node radius (the v1 slider, 3–20). */
  baseNodeRadius: number;
  nodeSize: NodeSizeMode;
  linkDirection: LinkDirection;
  preset: PhysicsPreset;
  paused: boolean;
  layoutMode: GraphLayoutMode;
  /** Clustering: cohesion + soft-shell separation between communities. */
  clustering: boolean;
  /** Cluster separation slider (0–100) — scales the inter-cluster margin. */
  clusterSeparation: number;
  colorGroupsOn: boolean;
  colorGroups: GraphColorGroup[];
  /** The RETIRED per-class color list — retained in the persisted shape so
   *  old stores round-trip; the one-time load migration converts entries
   *  into query groups and clears this to []. Painting is groups-only. */
  classColors: RetiredClassColorEntry[];
  /** The right rail (full surface only): open/closed, persisted per device. */
  railOpen: boolean;
}

export const FAMILY_LABELS: Array<{ key: GraphEdgeKind; label: string }> = [
  { key: "mention", label: "Mentions" },
  { key: "property", label: "Properties" },
  { key: "tag", label: "Tags" },
  { key: "parent", label: "Parents" },
  { key: "class", label: "Classes" },
  { key: "semantic", label: "Semantic" },
  { key: "temporal", label: "Temporal" },
];

export const PREFS_KEY = (surface: string): string => `graphPrefs.${surface}`;

export function defaultPrefs(): GraphPrefs {
  return {
    ...DEFAULT_GRAPH_SETTINGS,
    linkCountAttraction: false,
    // Gravity defaults OFF: an unbounded central spring pulls every free
    // component toward the origin forever, so the graph either piles at the
    // center or (with the force-balance settle gate) never quite settles.
    // The deterministic seed already places the map; gravity is an opt-in
    // gatherer for strays.
    centralGravityOn: false,
    massAccumulation: true,
    baseNodeRadius: 8,
    nodeSize: "uniform",
    linkDirection: "all",
    preset: "balanced",
    paused:
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    layoutMode: "force",
    clustering: true,
    clusterSeparation: 65,
    colorGroupsOn: false,
    colorGroups: [],
    classColors: [],
    railOpen: false,
  };
}

export interface GraphPrefsLoad {
  prefs: GraphPrefs;
  /**
   * False when the stored bag is an envelope from a NEWER build: the view
   * fails closed (defaults) and must NEVER write back — persisting would
   * destroy prefs a newer version owns. True otherwise (including the
   * legacy-bag migration, whose re-persist lands the envelope).
   */
  persist: boolean;
}

const NODE_SIZES: readonly NodeSizeMode[] = ["uniform", "connections", "mass", "content"];
const LINK_DIRECTIONS: readonly LinkDirection[] = ["all", "in", "out"];
const PRESETS: readonly PhysicsPreset[] = ["sparse", "balanced", "compact", "clustered"];
const LAYOUT_MODES: readonly GraphLayoutMode[] = ["force", "circle", "tree"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Per-key validation over a stored bag: every known key applies only when
 * its value has the right shape; anything else falls back to the default
 * for THAT key and is named in one non-blocking diagnostic.
 */
function sanitizePrefs(source: Record<string, unknown>, base: GraphPrefs): GraphPrefs {
  const dropped: string[] = [];
  const prefs: GraphPrefs = { ...base, families: { ...base.families } };

  const boolKey = (key: keyof GraphPrefs): void => {
    const value = source[key];
    if (value === undefined) return;
    if (typeof value === "boolean") {
      (prefs as unknown as Record<string, unknown>)[key] = value;
    } else {
      dropped.push(key);
    }
  };
  const numberKey = (key: keyof GraphPrefs): void => {
    const value = source[key];
    if (value === undefined) return;
    if (typeof value === "number" && Number.isFinite(value)) {
      (prefs as unknown as Record<string, unknown>)[key] = value;
    } else {
      dropped.push(key);
    }
  };
  const enumKey = (key: keyof GraphPrefs, allowed: readonly string[]): void => {
    const value = source[key];
    if (value === undefined) return;
    if (typeof value === "string" && allowed.includes(value)) {
      (prefs as unknown as Record<string, unknown>)[key] = value;
    } else {
      dropped.push(key);
    }
  };
  const arrayKey = (key: "colorGroups" | "classColors"): void => {
    const value = source[key];
    if (value === undefined) return;
    if (Array.isArray(value)) {
      (prefs as unknown as Record<string, unknown>)[key] = value;
    } else {
      dropped.push(key);
    }
  };

  boolKey("showClasses");
  boolKey("journalYear");
  boolKey("journalMonth");
  boolKey("journalDay");
  boolKey("showSystemPages");
  boolKey("showOrphans");
  boolKey("linkCountAttraction");
  boolKey("centralGravityOn");
  boolKey("massAccumulation");
  boolKey("clustering");
  boolKey("colorGroupsOn");
  boolKey("railOpen");
  boolKey("paused");
  numberKey("semanticTopK");
  numberKey("semanticMinWeight");
  numberKey("baseNodeRadius");
  numberKey("clusterSeparation");
  enumKey("nodeSize", NODE_SIZES);
  enumKey("linkDirection", LINK_DIRECTIONS);
  enumKey("preset", PRESETS);
  enumKey("layoutMode", LAYOUT_MODES);
  arrayKey("colorGroups");
  arrayKey("classColors");

  const families = source["families"];
  if (families !== undefined) {
    if (isPlainObject(families)) {
      for (const kind of Object.keys(base.families) as GraphEdgeKind[]) {
        const value = families[kind];
        if (value === undefined) continue;
        if (typeof value === "boolean") prefs.families[kind] = value;
        else dropped.push(`families.${kind}`);
      }
    } else {
      dropped.push("families");
    }
  }

  if (dropped.length > 0) {
    // Non-blocking: the view runs on the per-key fallbacks; the diagnostic
    // names exactly what was ignored.
    console.warn(`[graph] ignoring corrupt stored prefs: ${dropped.join(", ")}`);
  }
  return prefs;
}

/**
 * Load the stored prefs for a surface. Three arms:
 *  - no bag (or an unreadable one) → defaults, persistable;
 *  - a versioned envelope → per-key sanitize; a version NEWER than this
 *    build fails closed (defaults, never re-persisted);
 *  - a pre-versioning marker-key bag → the one-time default-flip
 *    retirements (gravity, semantic — a bag saved when those defaulted ON
 *    carries the old default, not an owner choice; the marker keys tell a
 *    genuine re-enable apart), then the debounced save re-persists it as
 *    the versioned envelope. Idempotent: a versioned bag never re-enters
 *    this arm, so the migration runs exactly once.
 */
export function loadPrefs(surface: string): GraphPrefsLoad {
  const raw = readDeviceSetting<unknown>(PREFS_KEY(surface), null);
  const base = defaultPrefs();
  if (!isPlainObject(raw)) return { prefs: base, persist: true };

  const version = raw["version"];
  if (typeof version === "number" && Number.isInteger(version)) {
    if (version > PREFS_VERSION) {
      return { prefs: base, persist: false };
    }
    const inner = raw["prefs"];
    return {
      prefs: sanitizePrefs(isPlainObject(inner) ? inner : {}, base),
      persist: true,
    };
  }

  // Legacy marker-key bag (pre-versioning).
  const prefs = sanitizePrefs(raw, base);
  // One-time gravity-default flip: bags saved before the marker existed
  // carry centralGravityOn: true because it WAS the default — retire that
  // once. A post-flip save always carries the marker.
  if (raw["gravityDefaultMigrated"] !== true && prefs.centralGravityOn === true) {
    prefs.centralGravityOn = false;
  }
  // Same pattern for the semantic-default flip: a pre-marker bag carries
  // families.semantic: true from the old default, not an owner choice.
  if (raw["semanticDefaultMigrated"] !== true && prefs.families.semantic === true) {
    prefs.families = { ...prefs.families, semantic: false };
  }
  return { prefs, persist: true };
}
