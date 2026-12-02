/**
 * Node titles for display — the unified `titleOf` / `titleOfNode` funnel
 * (one entry point, four explicit axes: budget / flatten / read / empty —
 * see the seam block below) plus the date-page formatting utilities (the
 * user's `dateFormat` device setting applied to the stored compact date
 * labels; the domain's derivations stay pure because they also run in the
 * worker, where device settings do not exist).
 */

import {
  deriveDisplayName,
  fullTitleOf,
  isRangeDatetimeValue,
  isValidTimeOfDay,
  parseDateNodeId,
  dateNodeLabel,
  splitMarkdownLinks,
  DISPLAY_NAME_MAX,
  type NodeLike,
} from "@notees/domain";

import { readDeviceSetting } from "../features/settings/deviceSettings.js";
import { displayTemplateResolver } from "./displayTemplateTitle.js";
import { untitledLabelOf, type RenderStateLabelInput } from "./renderStateLabel.js";
import type {
  ClientPropertySchema,
  EffectiveProperty,
} from "../core/workspace-client/index.js";

export type DateFormat =
  | "YYYY/MM/DD"
  | "YYYY-MM-DD"
  | "DD/MM/YYYY"
  | "DD-MM-YYYY"
  | "MM/DD/YYYY"
  | "MM-DD-YYYY";

const DATE_FORMATS: readonly DateFormat[] = [
  "YYYY/MM/DD",
  "YYYY-MM-DD",
  "DD/MM/YYYY",
  "DD-MM-YYYY",
  "MM/DD/YYYY",
  "MM-DD-YYYY",
];

/** The device setting, validated against the known formats. */
export function readDateFormat(): DateFormat {
  const value = readDeviceSetting<string | null>("dateFormat", null);
  return DATE_FORMATS.includes(value as DateFormat) ? (value as DateFormat) : "YYYY-MM-DD";
}

/**
 * The field order an ambiguous all-numeric typed date (02/12/2026) resolves
 * to FIRST, derived from the user's format setting: a DD-led layout reads
 * day-first, an MM-led layout month-first. The locale-neutral YYYY-led
 * layouts read day-first (the ISO-8601 world's convention) — the other
 * reading still rides as the second candidate everywhere candidates are
 * offered, so no interpretation is ever lost.
 */
export function dateFormatFieldOrder(format: DateFormat = readDateFormat()): "day-first" | "month-first" {
  return format.startsWith("MM") ? "month-first" : "day-first";
}

/**
 * Format an ISO timestamp (created_at/updated_at, UTC on the wire) as a
 * LOCAL calendar date in the user's display format — the single helper the
 * Created/Updated stamps ride everywhere (footer, tables). Null when the
 * timestamp is missing/unparseable.
 */
export function formatIsoDate(
  iso: string | null,
  format: DateFormat = readDateFormat(),
): string | null {
  if (iso === null) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const year = String(date.getFullYear());
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  return format.replace(/YYYY/g, year).replace(/MM/g, month).replace(/DD/g, day);
}

/**
 * Format a stored date-node name for display, honoring the user's format.
 * Day names apply the setting's token layout; month names apply the same
 * layout minus the day token (`formatMonthName`); year names stay the bare
 * year in every layout. Null when the name is not a compact date label.
 */
export function formatDateName(
  name: string,
  format: DateFormat = readDateFormat(),
): string | null {
  const digits = name.replace(/\D/g, "");
  if (!/^\d{8}$/.test(digits)) return null;
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  if (month === "00") return year;
  if (day === "00") return formatMonthName(year, month, format);
  return format.replace(/YYYY/g, year).replace(/MM/g, month).replace(/DD/g, day);
}

/**
 * The month label derived from the user's day format: the setting's token
 * layout minus the day token (`YYYY/MM/DD` → `YYYY/MM`, `DD/MM/YYYY` →
 * `MM/YYYY`), so month pages read as the day pages' year-month in the same
 * order and separator style. The year shape is format-independent.
 */
export function formatMonthName(
  year: string,
  month: string,
  format: DateFormat = readDateFormat(),
): string {
  const layout = format
    .replace(/DD/g, "")
    .replace(/^[-/]+|[-/]+$/g, "")
    .replace(/([-/])[-/]+/g, "$1");
  return layout.replace(/YYYY/g, year).replace(/MM/g, month);
}

/**
 * True when the node IS a date page: the deterministic date id is the
 * primary test, then the date classes. The compact-label NAME shape is
 * deliberately NOT a test: date formatting
 * applies only to date-classed nodes — an ordinary page whose title
 * happens to be 8 digits is not a date page. Migrated date pages carry the
 * deterministic date id, so the id test covers them.
 */
export function isDatePageNode(node: {
  id: string;
  /** @deprecated Unused (title-is-content): the id/class tests cover it. */
  name?: string | null;
  classIds?: readonly string[];
}): boolean {
  if (parseDateNodeId(node.id) !== null) return true;
  const DATE_CLASSES = [
    "00000000-0000-0000-0001-000000000003", // year
    "00000000-0000-0000-0001-000000000004", // month
    "00000000-0000-0000-0001-000000000005", // day
  ];
  return node.classIds?.some((c) => DATE_CLASSES.includes(c)) === true;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

// --- the unified title seam --------------------------------
//
// Every "display name of a node" in the UI derives from ONE funnel with five
// explicit axes — no more per-ruling helper proliferation (the bug class
// where a surface picked the wrong sibling and leaked raw markdown). The
// axes, each with a default matching the old most-common helper:
//
//   budget   "capped" (default, DISPLAY_NAME_MAX — dense chrome) | "full"
//            (the complete title — node links / mention chips)
//   flatten  "raw" (default — the excerpt as authored) | "chrome" (flattened
//            chrome: markdown link spans reduced to their label text, inline
//            class chips resolved to the class's current name, mentions
//            resolved to the target's current display name (customLabel
//            wins) — strings, never interactive markup; breadcrumbs, sidebar
//            rows, headers)
//   read     "live" (default — getNode, else the client's getDisplayName) |
//            "fallback" (live → getNodeRaw → getDisplayName — the
//            never-a-bare-UUID seam: an archived/trashed node KEEPS its name)
//   empty    "blank" (default — "" for empty content, callers pick their
//            placeholder) | "untitled" ("Untitled page/class/block", the
//            renderStateLabel convention)
//   template "on" (default — a class-templated node renders its resolved
//            displayTemplate everywhere it is REFERENCED) | "off" (the
//            node's own page header — title-is-content stays editable there;
//            see displayTemplateTitle.ts for the resolution rule)
//
// The seam has two entries: `titleOf(client, id, opts)` (the client funnel —
// resolvers come from the client) and `titleOfNode(node, opts)` (node in
// hand, no client). The DOMAIN derivations (deriveDisplayName/fullTitleOf)
// stay pure for the worker and for values that FEED THE LOG — this seam is
// presentation-only and applies the user's dateFormat device setting, which
// never crosses into the worker.

export type TitleBudget = "capped" | "full";
export type TitleFlatten = "raw" | "chrome";
export type TitleRead = "live" | "fallback";
export type TitleEmpty = "blank" | "untitled";
export type TitleTemplate = "on" | "off";

export type TitleOpts = {
  /** "capped" (default): the dense-chrome 80-char budget. "full": the
   *  complete title (node links / mention chips never truncate). */
  budget?: TitleBudget | undefined;
  /** "raw" (default): the excerpt as authored. "chrome": flattened chrome —
   *  markdown link spans reduced to their label text (per text token, BEFORE
   *  the cap, so a long href can never crowd the label out) and inline class
   *  chips resolved to the class's current name. */
  flatten?: TitleFlatten | undefined;
  /** "live" (default): the live read; a missing node defers to the client's
   *  getDisplayName. "fallback": live → raw read → getDisplayName — an
   *  archived or trashed node KEEPS its name (only permanent deletion leaves
   *  no row). */
  read?: TitleRead | undefined;
  /** "blank" (default): empty content reads "". "untitled": empty content
   *  reads "Untitled page/class/block" (the renderStateLabel convention). */
  empty?: TitleEmpty | undefined;
  /** "on" (default): a node whose class carries a displayTemplate renders
   *  the resolved template (references everywhere — breadcrumbs, pickers,
   *  search rows, backlinks, mention chips). "off": the content title (the
   *  page header's own reads — the editable title stays the authority). */
  template?: TitleTemplate | undefined;
};

/** The minimal client shape the funnel needs (WorkspaceClient and the test
 *  mocks both satisfy it). The optional reads power the "fallback" read,
 *  the parentlessRole-aware "Untitled" label, and the template axis. */
export type TitleClient = {
  getNode(id: string): NodeLike | undefined;
  getDisplayName(id: string): string | null;
  getNodeRaw?(id: string): NodeLike | undefined;
  effectiveClassParentlessBlock?(classId: string): boolean;
  /** The class's EFFECTIVE displayTemplate (the store's extends-aware
   *  resolver) — the template axis's per-class read. */
  resolveEffectiveDisplayTemplate?(classId: string): string | null;
  /** The node's effective properties — the template placeholders' value
   *  source (matched to placeholders by schema name). */
  getEffectiveProperties?(id: string): EffectiveProperty[];
  /** The property-schema registry — select option labels inside the
   *  placeholder flatten (propertyDisplayText). */
  listPropertySchemas?(): ClientPropertySchema[];
};

type TitleNodeOpts = TitleOpts & {
  /** Class-chip resolver for the "chrome" flatten (the client funnel builds
   *  it from the client automatically). */
  resolveClassName?: ((classId: string) => string | null) | undefined;
  /** Mention-target resolver: the target's current display name, for the
   *  excerpt's mention label (customLabel ?? resolved name — the client
   *  funnel builds it from the client automatically). */
  resolveMentionName?: ((targetNodeId: string) => string | null) | undefined;
  /** The parentlessRole "block" demote for the "untitled" label (the client
   *  funnel builds it from the client automatically). */
  isParentlessBlockClass?: ((classId: string) => boolean) | undefined;
  /** The template axis's resolver (the client funnel builds it from the
   *  client's template reads via displayTemplateResolver; a client without
   *  those reads — or an "off" axis — never templates). */
  resolveDisplayTemplate?: ((node: NodeLike) => string | null) | undefined;
};

function factsOf(n: NodeLike): RenderStateLabelInput {
  return {
    isClass: n.isClass === true || n.isClass === 1,
    isEmbedded: n.isEmbedded === true || n.isEmbedded === 1,
    parentId: n.parentId ?? null,
    classIds: n.classIds ?? [],
  };
}

/** The settings-aware title derivation over one node (the funnel core). */
function titleFromNode(node: NodeLike, opts: TitleNodeOpts): string {
  // The template axis runs BEFORE the content derivation: a class-templated
  // node renders its resolved displayTemplate everywhere it is referenced.
  // The resolver declines (null) for class/date nodes, nodes with no
  // resolving class template, and substance-free resolutions ("" / "@") —
  // all fall through to the content title below, so a blank template never
  // renders a blank title. The node's own header passes template:"off" and
  // never reaches this branch (title-is-content stays editable there).
  if (opts.template !== "off" && opts.resolveDisplayTemplate !== undefined) {
    const templated = opts.resolveDisplayTemplate(node);
    if (templated !== null) {
      return opts.budget === "full" ? templated : templated.slice(0, DISPLAY_NAME_MAX);
    }
  }
  const flattenChrome = opts.flatten === "chrome";
  const strippedAst = flattenChrome
    ? (node.contentAst ?? []).map((token) =>
        token.type === "text"
          ? { ...token, text: splitMarkdownLinks(token.text).map((segment) => segment.text).join("") }
          : token,
      )
    : node.contentAst;
  const effectiveNode = flattenChrome ? { ...node, contentAst: strippedAst ?? [] } : node;
  const name =
    opts.budget === "full"
      ? fullTitleForSettings(effectiveNode, opts.resolveClassName, opts.resolveMentionName)
      : nodeDisplayName(effectiveNode, opts.resolveClassName, opts.resolveMentionName);
  if (name !== "") return name;
  return opts.empty === "untitled"
    ? untitledLabelOf(factsOf(node), opts.isParentlessBlockClass)
    : "";
}

/**
 * The client funnel: the title for `id`, axes per `opts` (see TitleOpts).
 * Null ONLY when no row exists at all (permanent deletion / a dangling
 * reference) — identity is never user-facing, so callers hide the chip or
 * pick their own placeholder on null.
 */
export function titleOf(client: TitleClient, id: string, opts: TitleOpts = {}): string | null {
  const nodeOpts: TitleNodeOpts = {
    ...opts,
    resolveClassName:
      opts.flatten === "chrome"
        ? (classId) => client.getDisplayName(classId)
        : undefined,
    resolveMentionName:
      opts.flatten === "chrome"
        ? (targetNodeId) => client.getDisplayName(targetNodeId)
        : undefined,
    isParentlessBlockClass:
      opts.empty === "untitled" ? client.effectiveClassParentlessBlock?.bind(client) : undefined,
    resolveDisplayTemplate: displayTemplateResolver(client),
  };
  const live = client.getNode(id);
  if (live !== undefined) return titleFromNode(live, nodeOpts);
  if (opts.read === "fallback" && client.getNodeRaw !== undefined) {
    const raw = client.getNodeRaw(id);
    if (raw !== undefined) return titleFromNode(raw, nodeOpts);
  }
  return client.getDisplayName(id);
}

/**
 * The node funnel: the title for a node already in hand (no client lookup).
 * Pass `resolveClassName` / `resolveMentionName` for the "chrome" flatten's
 * chips and mention labels and `isParentlessBlockClass` for the
 * parentlessRole-aware "untitled" label when no client defaults exist.
 */
export function titleOfNode(
  node: NodeLike,
  opts: TitleNodeOpts = {},
): string {
  return titleFromNode(node, opts);
}

/**
 * The capped settings-aware derivation — the funnel core's budget:"capped"
 * branch. Module-private on purpose: presentation reads the funnel
 * (`titleOf` / `titleOfNode`); the domain's deriveDisplayName stays the
 * worker/log-feeding seam.
 */
function nodeDisplayName(
  node: NodeLike,
  resolveClassName?: (classId: string) => string | null,
  resolveMentionName?: (targetNodeId: string) => string | null,
): string {
  const fromId = parseDateNodeId(node.id);
  if (fromId !== null) {
    const year = String(fromId.year);
    const month = pad2(fromId.month);
    const day = pad2(fromId.day);
    if (fromId.precision === "year") return year;
    if (fromId.precision === "month") return formatMonthName(year, month);
    return (
      formatDateName(`${year}${month}${day}`) ?? deriveDisplayName(node, resolveClassName, resolveMentionName)
    );
  }
  return deriveDisplayName(node, resolveClassName, resolveMentionName);
}

/**
 * The full-title settings-aware derivation — the funnel core's budget:"full"
 * branch (node links and mention chips render the COMPLETE
 * title — a link must read as the page's whole title, never a truncation).
 * Module-private on purpose; presentation reads the funnel.
 */
function fullTitleForSettings(
  node: NodeLike,
  resolveClassName?: (classId: string) => string | null,
  resolveMentionName?: (targetNodeId: string) => string | null,
): string {
  const fromId = parseDateNodeId(node.id);
  if (fromId !== null) {
    const year = String(fromId.year);
    const month = pad2(fromId.month);
    const day = pad2(fromId.day);
    if (fromId.precision === "year") return year;
    if (fromId.precision === "month") return formatMonthName(year, month);
    return formatDateName(`${year}${month}${day}`) ?? fullTitleOf(node, resolveClassName, resolveMentionName);
  }
  return fullTitleOf(node, resolveClassName, resolveMentionName);
}

/**
 * The compact storage label of a date page (YYYYMMDD / YYYYMM00 / YYYY0000)
 * when its id is a deterministic date id — the raw form users type when
 * searching. Null for non-date nodes.
 */
export function rawDateKeywordOf(node: { id: string }): string {
  const parsed = parseDateNodeId(node.id);
  if (parsed === null) return "";
  return dateNodeLabel(
    { year: parsed.year, month: parsed.month, day: parsed.day },
    parsed.precision,
  );
}

/**
 * Every keyword a date page answers in search — the compact storage label
 * PLUS the date rendered in each of the six supported display formats, so a
 * query typed in any available format (a YYYY/MM/DD user typing
 * 02/12/2026, a DD-MM-YYYY user typing 12-02-2026) finds the page
 * regardless of the viewer's own format setting. The label itself only
 * carries the VIEWER's format; these keywords carry them all. "" for
 * non-date nodes (the rawDateKeywordOf contract).
 */
export function dateSearchKeywordsOf(node: { id: string }): string {
  const parsed = parseDateNodeId(node.id);
  if (parsed === null) return "";
  const year = String(parsed.year);
  const month = pad2(parsed.month);
  const day = pad2(parsed.day);
  const variants = new Set<string>([rawDateKeywordOf(node)]);
  if (parsed.precision !== "year") {
    // The year reads the same in every layout — nothing to add.
    for (const format of DATE_FORMATS) {
      variants.add(
        parsed.precision === "month"
          ? formatMonthName(year, month, format)
          : (formatDateName(`${year}${month}${day}`, format) ?? ""),
      );
    }
  }
  variants.delete("");
  return [...variants].join(" ");
}

// --- datetime property values (SCHEMA.md "Datetime" — the unified date type) ----

/**
 * One anchored endpoint's label: the date-node formatting pipeline
 * (settings-aware via the user's dateFormat — month refs drop the day token,
 * year refs stay the bare year), with ` HH:MM` appended when
 * a valid wall-clock time rides the slot. A non-date ref passes through.
 */
export function datetimeSlotText(slot: { nodeId: string; time?: unknown }): string {
  const label = dateLabelFromId(slot.nodeId);
  return isValidTimeOfDay(slot.time) ? `${label} ${slot.time}` : label;
}

/**
 * The user-facing text of one datetime VALUE (the union): a point renders its
 * single slot; a range renders `start → end` with `…` for an open side
 * (either side may be null). Legacy bare-uuid refs read leniently, on both
 * the point and the range arms. Null when the value carries no date ref at
 * all — callers fall back honestly.
 */
export function datetimeValueText(value: unknown): string | null {
  if (isRangeDatetimeValue(value)) {
    const range = value as { start?: unknown; end?: unknown };
    const side = (slot: unknown): string => {
      if (slot === null || slot === undefined) return "…";
      if (typeof slot === "string") return dateLabelFromId(slot);
      if (typeof slot === "object") return datetimeSlotText(slot as { nodeId: string; time?: unknown });
      return "…";
    };
    return `${side(range.start)} → ${side(range.end)}`;
  }
  const ref =
    typeof value === "string"
      ? value.length > 0
        ? value
        : null
      : typeof value === "object" && value !== null && typeof (value as { nodeId?: unknown }).nodeId === "string"
        ? (value as { nodeId: string }).nodeId
        : null;
  if (ref === null) return null;
  const time =
    typeof value === "object" && value !== null
      ? (value as { time?: unknown }).time
      : undefined;
  return datetimeSlotText({ nodeId: ref, time });
}

/**
 * The settings-aware label of a date-node id (the id-first branch of
 * nodeDisplayName, usable without a node lookup — property values
 * reference chain nodes that always carry deterministic ids).
 */
function dateLabelFromId(id: string): string {
  const parsed = parseDateNodeId(id);
  if (parsed === null) return id;
  const year = String(parsed.year);
  const month = pad2(parsed.month);
  const day = pad2(parsed.day);
  if (parsed.precision === "year") return year;
  if (parsed.precision === "month") return formatMonthName(year, month);
  return formatDateName(`${year}${month}${day}`) ?? `${year}-${month}-${day}`;
}
