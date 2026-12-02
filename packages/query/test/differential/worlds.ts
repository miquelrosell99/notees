/**
 * The differential corpus's seeded worlds. Four specs:
 *
 *  - MAIN: the rich topology (class closure chain, tags, links/mentions,
 *    embedded vs standalone children, a block-role standalone, trash/archive,
 *    wire fields, property defaults/bindings/multi-values, untitled vs
 *    empty-titled nodes, diacritics).
 *  - TOMBSTONE: PG5 OR-Set visibility sequences, including the exact-HLC tie
 *    cases (element add-wins, slot tombstone wins).
 *  - DATE: created/updated boundary nodes at exact instants plus the
 *    deterministic date-chain nodes and datetime point/range values. All
 *    date expectations are computed in the Europe/Madrid frame — the harness
 *    pins process.env.TZ to it.
 *  - DST: nodes at the 2026 spring-forward and fall-back local-day edges
 *    (Europe/Madrid), evaluated with an injected clock.
 */

import { chainNodeIds } from "@notees/domain";

import { BASE_MS, type WorldSpec } from "./graph.js";

/** ms offset from BASE for an exact UTC instant. */
const at = (iso: string): number => Date.parse(iso) - BASE_MS;

const id = (suffix: string): string => `0192b000-0000-7000-8000-000000000${suffix}`;

// --- MAIN world ids ---------------------------------------------------------------

export const MAIN = {
  // classes
  PLACE: id("201"),
  CITY: id("202"),
  COUNTRY: id("203"),
  METRO: id("204"),
  BLOCKNOTE: id("205"),
  EXTRA: id("206"),
  // tag pages
  TAGRED: id("301"),
  TAGBLUE: id("302"),
  // property schemas
  PRIORITY: id("401"),
  RATING: id("402"),
  YEAR: id("403"),
  OPENED: id("404"),
  NOTE: id("405"),
  INHERITED: id("406"),
  GHOSTDEF: id("407"),
  INACTIVE: id("408"),
  SCOPEDNARROW: id("409"),
  EMPTYASSIGN: id("410"),
  // nodes
  FRANCE: id("101"),
  PARIS: id("102"),
  LYON: id("103"),
  LONE: id("104"),
  UNTITLED: id("105"),
  EMPTYTITLE: id("106"),
  CAFE: id("107"),
  TAGGED: id("108"),
  TAGGED2: id("109"),
  STANDALONE_BLOCK: id("110"),
  FR_BLOCK: id("111"),
  PARIS_BLOCK: id("112"),
  OUT_BLOCK: id("113"),
  LONE_BLOCK: id("114"),
  EXTRA_CITY: id("115"),
  TRASHED: id("116"),
  TRASHED_CHILD: id("117"),
  ARCHIVED: id("118"),
  ASSET: id("119"),
  COVERED: id("120"),
  METRO_NODE: id("121"),
  MULTI: id("122"),
  PROP_NODE: id("123"),
  DEFAULT_NODE: id("124"),
  ASSIGNED_NODE: id("125"),
  // value element ids
  EL1: id("e01"),
  EL2: id("e02"),
} as const;

const text = (s: string) => [{ type: "text" as const, text: s }];
const mention = (targetNodeId: string) => [{ type: "mention" as const, targetNodeId }];

export const MAIN_WORLD: WorldSpec = {
  nodes: [
    // classes
    { id: MAIN.PLACE, isClass: true, content: text("Place"), tick: 1 },
    { id: MAIN.CITY, isClass: true, content: text("City"), tick: 2 },
    { id: MAIN.COUNTRY, isClass: true, content: text("Country"), tick: 4 },
    { id: MAIN.METRO, isClass: true, content: text("Metro"), tick: 6 },
    { id: MAIN.BLOCKNOTE, isClass: true, content: text("Blocknote"), parentlessRole: "block", tick: 8 },
    { id: MAIN.EXTRA, isClass: true, content: text("Extra"), tick: 9 },
    // tag pages
    { id: MAIN.TAGRED, content: text("Red"), tick: 10 },
    { id: MAIN.TAGBLUE, content: text("Blue"), tick: 11 },
    // the France topology
    { id: MAIN.FRANCE, content: text("France"), classIds: [MAIN.COUNTRY], tick: 100 },
    { id: MAIN.PARIS, parentId: MAIN.FRANCE, isEmbedded: false, content: text("Paris"), classIds: [MAIN.CITY], tick: 101 },
    { id: MAIN.LYON, parentId: MAIN.FRANCE, isEmbedded: false, content: text("Lyon"), classIds: [MAIN.CITY], tick: 102 },
    { id: MAIN.LONE, content: text("Lone Page"), tick: 103 },
    { id: MAIN.UNTITLED, content: [], tick: 104 },
    // The empty-string title: pages normalize empty text runs away at the
    // create boundary, so the '' title is only representable on a block.
    { id: MAIN.EMPTYTITLE, parentId: MAIN.FRANCE, content: text(""), tick: 105 },
    { id: MAIN.CAFE, content: text("Café Münster"), tick: 106 },
    { id: MAIN.TAGGED, content: text("Tagged page"), tagIds: [MAIN.TAGRED], tick: 107 },
    { id: MAIN.TAGGED2, content: text("Double tagged"), tagIds: [MAIN.TAGRED, MAIN.TAGBLUE], tick: 108 },
    { id: MAIN.STANDALONE_BLOCK, content: text("Loose block"), classIds: [MAIN.BLOCKNOTE], tick: 109 },
    {
      id: MAIN.FR_BLOCK,
      parentId: MAIN.FRANCE,
      content: [...text("The capital city "), ...mention(MAIN.PARIS)],
      tick: 110,
    },
    {
      id: MAIN.PARIS_BLOCK,
      parentId: MAIN.PARIS,
      content: [...text("Capital of "), ...mention(MAIN.FRANCE)],
      tick: 111,
    },
    {
      id: MAIN.OUT_BLOCK,
      parentId: MAIN.FRANCE,
      content: [...text("Traveller notes "), ...mention(MAIN.LONE)],
      tick: 112,
    },
    {
      id: MAIN.LONE_BLOCK,
      parentId: MAIN.LONE,
      content: [...text("An orphan note "), ...mention(MAIN.FRANCE)],
      tick: 113,
    },
    { id: MAIN.EXTRA_CITY, content: text("Multi class city"), classIds: [MAIN.CITY, MAIN.EXTRA], tick: 114 },
    { id: MAIN.TRASHED, content: text("Trashed page"), tick: 115, trashTick: 950 },
    { id: MAIN.TRASHED_CHILD, parentId: MAIN.TRASHED, content: text("Trashed child"), tick: 116 },
    {
      id: MAIN.ARCHIVED,
      content: text("Archived page"),
      tick: 117,
      updates: [{ tick: 951, archived: true }],
    },
    { id: MAIN.ASSET, content: text("Cover asset"), tick: 118 },
    {
      id: MAIN.COVERED,
      content: text("Covered page"),
      tick: 119,
      updates: [{ tick: 952, coverAssetId: MAIN.ASSET, bannerAssetId: MAIN.ASSET, aliasedNodeId: MAIN.LONE }],
    },
    { id: MAIN.METRO_NODE, content: text("Metro node"), classIds: [MAIN.METRO], tick: 120 },
    { id: MAIN.MULTI, content: text("Multi value node"), classIds: [MAIN.PLACE], tick: 121 },
    { id: MAIN.PROP_NODE, content: text("Property node"), classIds: [MAIN.CITY], tick: 122 },
    { id: MAIN.DEFAULT_NODE, content: text("Default node"), classIds: [MAIN.CITY], tick: 123 },
    { id: MAIN.ASSIGNED_NODE, content: text("Assigned node"), classIds: [MAIN.CITY], tick: 124 },
  ],
  schemas: [
    {
      id: MAIN.PRIORITY,
      name: "priority",
      type: "select",
      options: [
        { id: "low", label: "low" },
        { id: "medium", label: "medium" },
        { id: "high", label: "high" },
      ],
      defaultValue: "medium",
      tick: 20,
    },
    { id: MAIN.RATING, name: "rating", type: "number", defaultValue: 1, tick: 21 },
    { id: MAIN.YEAR, name: "year", type: "number", tick: 22 },
    { id: MAIN.OPENED, name: "opened", type: "text", tick: 23 },
    { id: MAIN.NOTE, name: "note", type: "text", multi: true, tick: 24 },
    { id: MAIN.INHERITED, name: "inherited", type: "text", defaultValue: "inherited-default", tick: 25 },
    {
      id: MAIN.GHOSTDEF,
      name: "ghostdef",
      type: "select",
      options: [{ id: "real", label: "real" }],
      defaultValue: "ghost",
      tick: 26,
    },
    { id: MAIN.INACTIVE, name: "inactivedef", type: "text", defaultValue: "inactive-default", tick: 27 },
    { id: MAIN.SCOPEDNARROW, name: "scopednarrow", type: "text", defaultValue: "narrow-default", tick: 28 },
    { id: MAIN.EMPTYASSIGN, name: "emptyassign", type: "text", tick: 29 },
  ],
  bindings: [
    { classId: MAIN.PLACE, schemaId: MAIN.PRIORITY, tick: 31 },
    { classId: MAIN.CITY, schemaId: MAIN.PRIORITY, tick: 32 },
    { classId: MAIN.COUNTRY, schemaId: MAIN.PRIORITY, tick: 33 },
    { classId: MAIN.CITY, schemaId: MAIN.RATING, tick: 34 },
    // Bound ONLY to Place — the extends-inheritance divergence carrier.
    { classId: MAIN.PLACE, schemaId: MAIN.INHERITED, tick: 35 },
    { classId: MAIN.PLACE, schemaId: MAIN.GHOSTDEF, tick: 36 },
    { classId: MAIN.PLACE, schemaId: MAIN.INACTIVE, active: false, tick: 37 },
    // Bound to City while global, then narrowed to [Country] — the R4 carrier.
    { classId: MAIN.CITY, schemaId: MAIN.SCOPEDNARROW, tick: 38 },
  ],
  extends: [
    { classId: MAIN.CITY, parentClassIds: [MAIN.PLACE], tick: 3 },
    { classId: MAIN.COUNTRY, parentClassIds: [MAIN.PLACE], tick: 5 },
    { classId: MAIN.METRO, parentClassIds: [MAIN.CITY], tick: 7 },
  ],
  values: [
    // The multi-value OR-Set sequence: alpha removed, beta survives.
    { nodeId: MAIN.MULTI, schemaId: MAIN.NOTE, op: "set", value: "alpha", elementId: MAIN.EL1, tick: 200 },
    { nodeId: MAIN.MULTI, schemaId: MAIN.NOTE, op: "set", value: "beta", elementId: MAIN.EL2, tick: 201 },
    { nodeId: MAIN.MULTI, schemaId: MAIN.NOTE, op: "unset", elementId: MAIN.EL1, tick: 202 },
    { nodeId: MAIN.PROP_NODE, schemaId: MAIN.PRIORITY, op: "set", value: "high", tick: 203 },
    { nodeId: MAIN.PARIS, schemaId: MAIN.RATING, op: "set", value: 3, tick: 204 },
    { nodeId: MAIN.LONE, schemaId: MAIN.PRIORITY, op: "set", value: "low", tick: 205 },
    { nodeId: MAIN.FRANCE, schemaId: MAIN.YEAR, op: "set", value: 1900, tick: 206 },
    { nodeId: MAIN.FRANCE, schemaId: MAIN.OPENED, op: "set", value: "1900-01-15", tick: 207 },
    { nodeId: MAIN.PARIS, schemaId: MAIN.YEAR, op: "set", value: 1950, tick: 208 },
    { nodeId: MAIN.PARIS, schemaId: MAIN.OPENED, op: "set", value: "1937-05-06", tick: 209 },
    { nodeId: MAIN.LONE, schemaId: MAIN.YEAR, op: "set", value: 1920, tick: 210 },
    { nodeId: MAIN.LONE, schemaId: MAIN.OPENED, op: "set", value: "1920-06-20", tick: 211 },
    // Assigned-but-empty: a declaration with no value (panel-only).
    { nodeId: MAIN.ASSIGNED_NODE, schemaId: MAIN.EMPTYASSIGN, op: "assign", tick: 212 },
  ],
};

// NB: the SCOPEDNARROW scope narrowing rides the schema's scopeUpdate.
MAIN_WORLD.schemas!.find((schema) => schema.id === MAIN.SCOPEDNARROW)!.scopeUpdate = {
  scopeClassIds: [MAIN.COUNTRY],
  tick: 39,
};

// --- TOMBSTONE world --------------------------------------------------------------

export const TOMB = {
  TS: id("501"),
  T1: id("511"),
  E1: id("e11"),
  E2: id("e12"),
  E3: id("e13"),
} as const;

export const TOMBSTONE_WORLD: WorldSpec = {
  nodes: [{ id: TOMB.T1, content: text("Tombstone node"), tick: 1 }],
  schemas: [{ id: TOMB.TS, name: "ts", type: "text", multi: true, tick: 2 }],
  values: [
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "set", value: "one", elementId: TOMB.E1, tick: 10 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "unset", elementId: TOMB.E1, tick: 20 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "set", value: "uno", elementId: TOMB.E1, tick: 30 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "set", value: "two", elementId: TOMB.E2, tick: 40 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "empty", tick: 50 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "set", value: "three", elementId: TOMB.E1, tick: 60 },
    // Exact-HLC tie, element-addressed: the add wins (the tombstone needs a
    // strictly newer HLC).
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "set", value: "tie", elementId: TOMB.E3, tick: 70 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "unset", elementId: TOMB.E3, tick: 70 },
    // Exact-HLC tie, positional: the slot tombstone wins (>= suppresses).
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "set", value: "pos", idx: 1, tick: 80 },
    { nodeId: TOMB.T1, schemaId: TOMB.TS, op: "unset", idx: 1, tick: 80 },
  ],
};

// --- DATE world -------------------------------------------------------------------

export const DATE = {
  D1: id("601"),
  D2: id("602"),
  D3: id("603"),
  D4: id("604"),
  D5: id("605"),
  D6: id("606"),
  DT: id("701"),
  DT_NODE: id("611"),
  RANGE_NODE: id("612"),
  OPEN_RANGE_NODE: id("613"),
  MONTH_PRECISION_NODE: id("614"),
} as const;

const YEAR_CLASS = "00000000-0000-0000-0001-000000000003";
const MONTH_CLASS = "00000000-0000-0000-0001-000000000004";
const DAY_CLASS = "00000000-0000-0000-0001-000000000005";

const CHAIN_04 = chainNodeIds("2026-10-04");
const CHAIN_01 = chainNodeIds("2026-10-01");
const CHAIN_10 = chainNodeIds("2026-10-10");

export const DATE_WORLD: WorldSpec = {
  nodes: [
    // created/updated boundary nodes (instants are UTC; expectations ride the
    // Europe/Madrid local frame the harness pins).
    { id: DATE.D1, content: text("Date one"), tick: at("2026-09-01T10:00:00Z") },
    { id: DATE.D2, content: text("Date two"), tick: at("2026-09-02T10:00:00Z") },
    { id: DATE.D3, content: text("Date three"), tick: at("2026-09-03T23:30:00Z") },
    { id: DATE.D4, content: text("Date four"), tick: at("2026-09-04T00:30:00Z") },
    {
      id: DATE.D5,
      content: text("Date five"),
      tick: at("2026-09-01T10:00:00Z"),
      // An icon write bumps updated_at to 2026-09-06.
      updates: [{ tick: at("2026-09-06T10:00:00Z"), icon: "mdiCalendar" }],
    },
    { id: DATE.D6, content: text("Date six"), tick: at("2026-09-03T10:00:00Z") },
    // The deterministic date chain for the datetime values (created at a
    // quiet instant far from every tested boundary).
    { id: CHAIN_04.year, content: text("20260000"), classIds: [YEAR_CLASS], tick: at("2026-08-15T09:00:00Z") },
    { id: CHAIN_04.month, parentId: CHAIN_04.year, content: text("20261000"), classIds: [MONTH_CLASS], tick: at("2026-08-15T09:01:00Z") },
    { id: CHAIN_04.day, parentId: CHAIN_04.month, content: text("20261004"), classIds: [DAY_CLASS], tick: at("2026-08-15T09:02:00Z") },
    { id: CHAIN_01.day, parentId: CHAIN_01.month, content: text("20261001"), classIds: [DAY_CLASS], tick: at("2026-08-15T09:03:00Z") },
    { id: CHAIN_10.day, parentId: CHAIN_10.month, content: text("20261010"), classIds: [DAY_CLASS], tick: at("2026-08-15T09:04:00Z") },
    // The datetime carriers.
    { id: DATE.DT_NODE, content: text("Point date node"), tick: at("2026-08-15T10:00:00Z") },
    { id: DATE.RANGE_NODE, content: text("Range date node"), tick: at("2026-08-15T10:01:00Z") },
    { id: DATE.OPEN_RANGE_NODE, content: text("Open range node"), tick: at("2026-08-15T10:02:00Z") },
    { id: DATE.MONTH_PRECISION_NODE, content: text("Month precision node"), tick: at("2026-08-15T10:03:00Z") },
  ],
  schemas: [{ id: DATE.DT, name: "when", type: "datetime", tick: at("2026-08-15T08:00:00Z") }],
  values: [
    { nodeId: DATE.DT_NODE, schemaId: DATE.DT, op: "set", value: { nodeId: CHAIN_04.day }, tick: at("2026-08-15T11:00:00Z") },
    {
      nodeId: DATE.RANGE_NODE,
      schemaId: DATE.DT,
      op: "set",
      value: { start: { nodeId: CHAIN_01.day }, end: { nodeId: CHAIN_10.day } },
      tick: at("2026-08-15T11:01:00Z"),
    },
    {
      nodeId: DATE.OPEN_RANGE_NODE,
      schemaId: DATE.DT,
      op: "set",
      value: { start: null, end: { nodeId: CHAIN_10.day } },
      tick: at("2026-08-15T11:02:00Z"),
    },
    {
      nodeId: DATE.MONTH_PRECISION_NODE,
      schemaId: DATE.DT,
      op: "set",
      value: { nodeId: CHAIN_04.month },
      tick: at("2026-08-15T11:03:00Z"),
    },
  ],
};

// --- DST world (Europe/Madrid; the harness pins TZ) --------------------------------

export const DST = {
  SP_BEFORE: id("701"),
  SP_START: id("702"),
  SP_NOON: id("703"),
  SP_END: id("704"),
  SP_AFTER: id("705"),
  FA_BEFORE: id("706"),
  FA_START: id("707"),
  FA_NOON: id("708"),
  FA_END: id("709"),
  FA_AFTER: id("710"),
} as const;

export const DST_WORLD: WorldSpec = {
  nodes: [
    // Spring forward 2026-03-29 (CET→CEST): the local day spans
    // [2026-03-28T23:00:00Z, 2026-03-29T21:59:59.999Z] — 23 hours.
    { id: DST.SP_BEFORE, content: text("Before spring"), tick: at("2026-03-28T22:59:59.000Z") },
    { id: DST.SP_START, content: text("Spring day start"), tick: at("2026-03-28T23:00:00.000Z") },
    { id: DST.SP_NOON, content: text("Spring noon"), tick: at("2026-03-29T12:00:00.000Z") },
    { id: DST.SP_END, content: text("Spring day end"), tick: at("2026-03-29T21:59:59.999Z") },
    { id: DST.SP_AFTER, content: text("After spring"), tick: at("2026-03-29T22:00:00.000Z") },
    // Fall back 2026-10-25 (CEST→CET): the local day spans
    // [2026-10-24T22:00:00Z, 2026-10-25T22:59:59.999Z] — 25 hours.
    { id: DST.FA_BEFORE, content: text("Before fall"), tick: at("2026-10-24T21:59:59.999Z") },
    { id: DST.FA_START, content: text("Fall day start"), tick: at("2026-10-24T22:00:00.000Z") },
    { id: DST.FA_NOON, content: text("Fall noon"), tick: at("2026-10-25T12:00:00.000Z") },
    { id: DST.FA_END, content: text("Fall day end"), tick: at("2026-10-25T22:59:59.999Z") },
    { id: DST.FA_AFTER, content: text("After fall"), tick: at("2026-10-25T23:00:00.000Z") },
  ],
};
