/**
 * prefs.ts — the graph view's per-surface settings: the persisted shape, the
 * shipped defaults, and the device-local load/save seam (localStorage via
 * deviceSettings — never an op, never a sync surface).
 *
 * The stored bags predate the marker era in the wild: loadPrefs carries the
 * one-time default-flip retirements (gravity, semantic) so a bag written
 * when those defaulted ON doesn't read the old default as an owner choice.
 */

import type { GraphEdgeKind } from "@notees/store";

import { readDeviceSetting } from "../../settings/deviceSettings.js";
import { DEFAULT_GRAPH_SETTINGS } from "./filter.js";
import type { GraphLayoutMode } from "./layouts.js";
import type { LinkDirection, NodeSizeMode } from "./nodeRadius.js";
import type { GraphColorGroup } from "./colorGroups.js";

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
  /**
   * Written on every prefs save since the gravity default flipped to off
   * (2026-11-13). A stored bag WITHOUT the marker predates the flip, so its
   * `centralGravityOn: true` records the old default, not an owner choice —
   * loadPrefs retires it once. Flipping the toggle on writes the marker with
   * it, so a genuine choice survives.
   */
  gravityDefaultMigrated: boolean;
  /**
   * Same one-time pattern for the semantic-links default flip (2026-11-13):
   * a stored bag without the marker carries `families.semantic: true` from
   * the old default, not an owner choice.
   */
  semanticDefaultMigrated: boolean;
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
    gravityDefaultMigrated: true,
    semanticDefaultMigrated: true,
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

/** Stored prefs merge over the defaults so new keys appear. The persisted
 *  color groups may still hold pre-AST legacy rows (text-DSL strings) — the
 *  type is the post-migration shape; the one-time migration effect rewrites
 *  them in place on mount. */
export function loadPrefs(surface: string): GraphPrefs {
  const stored = readDeviceSetting<Partial<GraphPrefs> | null>(PREFS_KEY(surface), null);
  const base = defaultPrefs();
  if (stored === null) return base;
  const prefs: GraphPrefs = {
    ...base,
    ...stored,
    families: { ...base.families, ...(stored.families ?? {}) },
    colorGroups: Array.isArray(stored.colorGroups) ? stored.colorGroups : [],
    classColors: Array.isArray(stored.classColors) ? stored.classColors : [],
  };
  // One-time gravity-default flip: bags saved before the marker existed
  // carry centralGravityOn: true because it WAS the default — retire that
  // once. A post-flip save always carries the marker.
  if (stored.gravityDefaultMigrated !== true && prefs.centralGravityOn === true) {
    prefs.centralGravityOn = false;
  }
  prefs.gravityDefaultMigrated = true;
  // Same pattern for the semantic-default flip: a pre-marker bag carries
  // families.semantic: true from the old default, not an owner choice.
  if (stored.semanticDefaultMigrated !== true && prefs.families.semantic === true) {
    prefs.families = { ...prefs.families, semantic: false };
  }
  prefs.semanticDefaultMigrated = true;
  return prefs;
}
