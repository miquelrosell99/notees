/**
 * Seed parity — the platform-fixed seed manifest as a CHECKABLE contract, and
 * the missing-only sweep that re-authors whatever the log (or a restore
 * baseline) lost. The seed-convergence hardening: a workspace whose
 * log/restore baseline lacks seed envelopes must be detected everywhere the
 * loss could propagate (snapshot upload, prune, install/clone, hydration
 * audit) and healed by re-issuing exactly the missing pieces through the
 * normal write path (never history surgery).
 *
 * `seedParityManifest()` is the expected-state contract derived from the same
 * manifests `buildSystemSeedEnvelopes` consumes — one source of truth.
 * `planSeedSweep()` is a PURE function over a caller-supplied state snapshot
 * (node ids, is_class node ids, extends pairs, schema ids, binding pairs), so
 * every backend (server better-sqlite3, CLI store, migration scratch stores)
 * plans identically. `buildSeedSweepEnvelopes()` stamps the plan into
 * envelopes; for the everything-missing case the output equals
 * `buildSystemSeedEnvelopes` (pinned by the domain suite) — the sweep is the
 * seed, filtered.
 *
 * Title/state adoption (the conflict-preserving arm): `class.create`'s applier
 * preserves stored fields on conflict when the payload OMITS them
 * (`packages/store` applyClassCreate — absent contentAst never wipes a title,
 * absent icon never clobbers a user icon). So a class whose NODE already
 * exists somewhere in the fleet is declared with a TITLE-ONLY payload
 * (`declareOnly`) — or with the adopted title carried verbatim when the
 * caller knows it (rename history) — while a genuinely absent node gets the
 * full seeded payload. The active bit is normalized ONLY for classes the
 * sweep itself creates (`SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES` archival at the
 * tail); user-archived classes are never touched.
 */

import {
  SEEDED_SYSTEM_CLASSES,
  SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES,
  SYSTEM_CLASS_DISPLAY_NAMES,
  SYSTEM_CLASS_DISPLAY_TEMPLATES,
  SYSTEM_CLASS_EXTENDS,
  SYSTEM_CLASS_ICONS,
  SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_EXTRA_CLASS_BINDINGS,
  SYSTEM_PAGE_DISPLAY_NAMES,
  SYSTEM_PAGE_UUIDS,
  SYSTEM_PROPERTY_DISPLAY_NAMES,
  SYSTEM_PROPERTY_SPECS,
  SYSTEM_PROPERTY_UUIDS,
  type SystemClassName,
  type SystemPropertyName,
} from "./seeds.js";
import { SYSTEM_SOURCE_CLASS_BINDINGS, sourceBindingPropertyOf } from "./sources/source-class-bindings.js";
import type { Envelope } from "@notees/protocol";

import type { SeedStamp } from "./system-seed-envelopes.js";

/** "child|parent" / "classId|schemaId" pair encoding for set membership. */
function pair(a: string, b: string): string {
  return `${a}|${b}`;
}

/** The full expected seed state — the parity contract (one derivation). */
export interface SeedParityManifest {
  /** Every seeded class node id (SEEDED_SYSTEM_CLASSES → SYSTEM_CLASS_UUIDS). */
  classIds: string[];
  /** Every system page node id. */
  pageIds: string[];
  /** Every seeded property-schema id (one per SYSTEM_PROPERTY_SPECS entry). */
  schemaIds: string[];
  /** Every seeded extends edge (child → parent). */
  extendsPairs: Array<{ childId: string; parentId: string }>;
  /** Every seeded class_property binding row. */
  bindingPairs: Array<{ classId: string; schemaId: string }>;
}

export function seedParityManifest(): SeedParityManifest {
  const classIds = SEEDED_SYSTEM_CLASSES.map((name) => SYSTEM_CLASS_UUIDS[name]);
  const pageIds = Object.values(SYSTEM_PAGE_UUIDS);
  const schemaIds = (Object.keys(SYSTEM_PROPERTY_SPECS) as SystemPropertyName[])
    .filter((name) => SYSTEM_PROPERTY_SPECS[name] !== undefined)
    .map((name) => SYSTEM_PROPERTY_UUIDS[name]);
  const extendsPairs: Array<{ childId: string; parentId: string }> = [];
  for (const [child, parents] of Object.entries(SYSTEM_CLASS_EXTENDS)) {
    const childId = SYSTEM_CLASS_UUIDS[child as SystemClassName];
    for (const parent of parents) {
      extendsPairs.push({ childId, parentId: SYSTEM_CLASS_UUIDS[parent] });
    }
  }
  // Binding rows — the SAME normalization as buildSystemSeedEnvelopes: one
  // row per normalized bound class, skipped for bind:false specs, plus the
  // EXTRA rows and the source library's per-class rows.
  const bindingPairs: Array<{ classId: string; schemaId: string }> = [];
  for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
    if (spec === undefined || spec.bindTo === undefined || spec.bind === false) continue;
    const classes = Array.isArray(spec.bindTo) ? spec.bindTo : [spec.bindTo];
    for (const cls of classes) {
      bindingPairs.push({
        classId: SYSTEM_CLASS_UUIDS[cls],
        schemaId: SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName],
      });
    }
  }
  for (const extra of SYSTEM_EXTRA_CLASS_BINDINGS) {
    bindingPairs.push({
      classId: SYSTEM_CLASS_UUIDS[extra.bindTo],
      schemaId: SYSTEM_PROPERTY_UUIDS[extra.property],
    });
  }
  for (const [name, properties] of Object.entries(SYSTEM_SOURCE_CLASS_BINDINGS)) {
    if (properties === undefined) continue;
    for (const ref of properties) {
      bindingPairs.push({
        classId: SYSTEM_CLASS_UUIDS[name as SystemClassName],
        schemaId: SYSTEM_PROPERTY_UUIDS[sourceBindingPropertyOf(ref)],
      });
    }
  }
  return { classIds, pageIds, schemaIds, extendsPairs, bindingPairs };
}

/**
 * A caller-supplied snapshot of the derived state the plan compares against.
 * `nodeIds` = every node row; `classNodeIds` = the subset declared a class
 * (is_class = 1); pairs are the `a|b` encoding.
 */
export interface SeedSweepState {
  nodeIds: ReadonlySet<string>;
  classNodeIds: ReadonlySet<string>;
  extendsPairs: ReadonlySet<string>;
  schemaIds: ReadonlySet<string>;
  bindingPairs: ReadonlySet<string>;
}

export interface PlannedClassCreate {
  name: SystemClassName;
  classId: string;
  /**
   * A node row already exists at the seed id: the sweep DECLARES it a class
   * (conversion path) and must not clobber title/icon — the caller either
   * omits contentAst entirely or carries an adopted title it knows is
   * current (rename history).
   */
  declareOnly: boolean;
  /** Adopted title from log rename history (null = caller uses the seeded display name). */
  adoptedTitle: string | null;
  /** Seed-semantics archival needed after a fresh create (archived-by-default roster). */
  archiveAfterCreate: boolean;
}

export interface PlannedSchemaCreate {
  name: SystemPropertyName;
  schemaId: string;
}

export interface SeedSweepPlan {
  classCreates: PlannedClassCreate[];
  pageCreates: Array<{ pageId: string; title: string }>;
  schemaCreates: PlannedSchemaCreate[];
  /** Binding rows for classes/schemas the plan itself creates (or pre-existing gaps). */
  bindingCreates: Array<{ classId: string; schemaId: string }>;
  /** Extends sets for classes the plan itself creates (full seeded set, the create tail). */
  extendsCreates: Array<{ classId: string; parentClassIds: string[] }>;
  /** True when nothing is missing (the converged no-op — callers write nothing). */
  converged: boolean;
}

/**
 * Plan the missing-only sweep. `adoptedTitles` maps a class id to its
 * fleet-current title when the caller has rename-history evidence (the last
 * object.update contentAst targeting the id); the plan carries it so fresh
 * replays converge on the current title instead of the seeded one.
 */
export function planSeedSweep(
  state: SeedSweepState,
  adoptedTitles: ReadonlyMap<string, string> = new Map(),
): SeedSweepPlan {
  const manifest = seedParityManifest();
  const classCreates: PlannedClassCreate[] = [];
  for (const name of SEEDED_SYSTEM_CLASSES) {
    const classId = SYSTEM_CLASS_UUIDS[name];
    if (state.classNodeIds.has(classId)) continue;
    // Archival rides ONLY a full fresh create: a declareOnly conversion (the
    // node exists somewhere in the fleet) preserves the fleet's active state —
    // an actively-used archived-by-default class must never be re-hidden by
    // the sweep (the applier's conflict arm never touches `active` either).
    const declareOnly = state.nodeIds.has(classId);
    classCreates.push({
      name,
      classId,
      declareOnly,
      adoptedTitle: adoptedTitles.get(classId) ?? null,
      archiveAfterCreate: !declareOnly && SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES.includes(name),
    });
  }
  const createdClassIds = new Set(classCreates.map((c) => c.classId));
  const pageCreates = Object.entries(SYSTEM_PAGE_UUIDS)
    .filter(([, pageId]) => !state.nodeIds.has(pageId))
    .map(([name, pageId]) => ({
      pageId,
      title: SYSTEM_PAGE_DISPLAY_NAMES[name as keyof typeof SYSTEM_PAGE_DISPLAY_NAMES],
    }));
  const schemaCreates: PlannedSchemaCreate[] = [];
  for (const name of Object.keys(SYSTEM_PROPERTY_SPECS) as SystemPropertyName[]) {
    if (SYSTEM_PROPERTY_SPECS[name] === undefined) continue;
    const schemaId = SYSTEM_PROPERTY_UUIDS[name];
    if (!state.schemaIds.has(schemaId)) schemaCreates.push({ name, schemaId });
  }
  // Binding rows: missing from the registry AND usable — the schema must exist
  // after the plan (pre-existing or created here) and the class row attachable
  // (class node exists or is created here). Rows on never-created phantom
  // classes are the asymmetric-write-path scar; they land after the class
  // create in the same plan when the class is in classCreates.
  const schemaIdsAfter = new Set([
    ...state.schemaIds,
    ...schemaCreates.map((s) => s.schemaId),
  ]);
  const bindingCreates: Array<{ classId: string; schemaId: string }> = [];
  for (const { classId, schemaId } of manifest.bindingPairs) {
    if (state.bindingPairs.has(pair(classId, schemaId))) continue;
    if (!schemaIdsAfter.has(schemaId)) continue;
    if (!state.classNodeIds.has(classId) && !createdClassIds.has(classId)) continue;
    bindingCreates.push({ classId, schemaId });
  }
  // Extends: only for classes this plan creates — the full seeded parent set
  // (the seed shape, one envelope per child replacing the whole set).
  const extendsCreates: Array<{ classId: string; parentClassIds: string[] }> = [];
  for (const [child, parents] of Object.entries(SYSTEM_CLASS_EXTENDS)) {
    const classId = SYSTEM_CLASS_UUIDS[child as SystemClassName];
    if (!createdClassIds.has(classId)) continue;
    extendsCreates.push({
      classId,
      parentClassIds: parents.map((parent) => SYSTEM_CLASS_UUIDS[parent]),
    });
  }
  const converged =
    classCreates.length === 0 &&
    pageCreates.length === 0 &&
    schemaCreates.length === 0 &&
    bindingCreates.length === 0;
  return {
    classCreates,
    pageCreates,
    schemaCreates,
    bindingCreates,
    extendsCreates,
    converged,
  };
}

/** Per-binding config flags keyed "classId|schemaId" — the SINGLE derivation
 *  of the seed binding rows' pinned / showInNodeRows config. The envelope
 *  builder and every client reconcile arm read this map, so a binding lands
 *  with the same flags no matter which actor authors it. Only DEFINED flags
 *  ride the entries (undefined omitted = the wire's keep/absent semantics). */
export function seedBindingFlags(): ReadonlyMap<
  string,
  { pinned?: boolean; showInNodeRows?: boolean }
> {
  const flags = new Map<string, { pinned?: boolean; showInNodeRows?: boolean }>();
  const set = (
    classId: string,
    schemaId: string,
    value: { pinned?: boolean | undefined; showInNodeRows?: boolean | undefined },
  ): void => {
    const entry: { pinned?: boolean; showInNodeRows?: boolean } = {};
    if (value.pinned !== undefined) entry.pinned = value.pinned;
    if (value.showInNodeRows !== undefined) entry.showInNodeRows = value.showInNodeRows;
    flags.set(pair(classId, schemaId), entry);
  };
  for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
    if (spec === undefined || spec.bindTo === undefined || spec.bind === false) continue;
    const schemaId = SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName];
    for (const cls of Array.isArray(spec.bindTo) ? spec.bindTo : [spec.bindTo]) {
      set(SYSTEM_CLASS_UUIDS[cls], schemaId, { pinned: spec.pinned, showInNodeRows: spec.showInNodeRows });
    }
  }
  for (const extra of SYSTEM_EXTRA_CLASS_BINDINGS) {
    set(SYSTEM_CLASS_UUIDS[extra.bindTo], SYSTEM_PROPERTY_UUIDS[extra.property], {
      pinned: extra.pinned,
      showInNodeRows: extra.showInNodeRows,
    });
  }
  for (const [name, properties] of Object.entries(SYSTEM_SOURCE_CLASS_BINDINGS)) {
    if (properties === undefined) continue;
    const classId = SYSTEM_CLASS_UUIDS[name as SystemClassName];
    for (const ref of properties) {
      const property = sourceBindingPropertyOf(ref);
      set(classId, SYSTEM_PROPERTY_UUIDS[property], {
        pinned: typeof ref === "string" ? undefined : ref.pinned,
        showInNodeRows: typeof ref === "string" ? undefined : ref.showInNodeRows,
      });
    }
  }
  return flags;
}

/**
 * Stamp the plan into envelopes (the caller's stamp supplies workspace,
 * actor, device, HLC — the same SeedStamp contract as the full seed builder).
 * The walk mirrors buildSystemSeedEnvelopes EXACTLY (classes, extends, then
 * PER-SPEC schema create + its binding rows interleaved, then the EXTRA rows,
 * then the source library's per-class rows, then archival in roster order,
 * then pages) so the everything-missing plan stays sequence-identical to the
 * platform seed — only entries missing from the plan are skipped.
 *
 * Payload shaping (the conflict-preserving law): a declareOnly create carries
 * NO icon/color and contentAst ONLY when an adopted title is known (absent
 * fields preserve on conflict); a full create carries the seeded payload.
 */
export function buildSeedSweepEnvelopes(stamp: SeedStamp, plan: SeedSweepPlan): Envelope[] {
  const envelopes: Envelope[] = [];
  const bindingFlags = seedBindingFlags();
  const plannedSchemas = new Set(plan.schemaCreates.map((s) => s.schemaId));
  const plannedBindings = new Set(plan.bindingCreates.map((b) => `${b.classId}|${b.schemaId}`));
  for (const create of plan.classCreates) {
    const full = !create.declareOnly;
    envelopes.push(
      stamp(
        "class.create",
        {
          classId: create.classId,
          // declareOnly + no adopted title: bare declaration, nothing clobbered.
          ...(create.adoptedTitle !== null
            ? { contentAst: [{ type: "text", text: create.adoptedTitle }] }
            : full
              ? { contentAst: [{ type: "text", text: SYSTEM_CLASS_DISPLAY_NAMES[create.name] }] }
              : {}),
          ...(full ? { icon: SYSTEM_CLASS_ICONS[create.name] } : {}),
          ...(full && SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK.has(create.name)
            ? { parentlessRole: "block" as const }
            : {}),
          ...(full && SYSTEM_CLASS_DISPLAY_TEMPLATES[create.name] !== undefined
            ? { displayTemplate: SYSTEM_CLASS_DISPLAY_TEMPLATES[create.name] }
            : {}),
        },
        [create.classId],
      ),
    );
  }
  for (const edge of plan.extendsCreates) {
    envelopes.push(stamp("class.setExtends", edge, [edge.classId]));
  }
  // Per-spec interleave — the builder's order: the schema create, then its
  // binding rows, before the next spec.
  for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
    if (spec === undefined) continue;
    const schemaId = SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName];
    if (plannedSchemas.has(schemaId)) {
      const classes =
        spec.bindTo === undefined ? [] : Array.isArray(spec.bindTo) ? spec.bindTo : [spec.bindTo];
      const scopeClassIds =
        classes.length === 0 || spec.global === true
          ? null
          : classes.map((c) => SYSTEM_CLASS_UUIDS[c]);
      envelopes.push(
        stamp(
          "propertySchema.create",
          {
            propertySchemaId: schemaId,
            name: SYSTEM_PROPERTY_DISPLAY_NAMES[name as SystemPropertyName],
            type: spec.type,
            multi: spec.multi ?? false,
            ...(scopeClassIds !== null ? { scopeClassIds } : {}),
            ...(spec.defaultValue !== undefined ? { defaultValue: spec.defaultValue } : {}),
            ...(spec.options !== undefined ? { options: spec.options } : {}),
            ...(spec.targetClassFilter !== undefined
              ? { targetClassFilter: spec.targetClassFilter.map((c) => SYSTEM_CLASS_UUIDS[c]) }
              : {}),
            ...(spec.hideWhenEmpty !== undefined ? { hideWhenEmpty: spec.hideWhenEmpty } : {}),
          },
        ),
      );
    }
    if (spec.bindTo === undefined || spec.bind === false) continue;
    const classes = Array.isArray(spec.bindTo) ? spec.bindTo : [spec.bindTo];
    for (const cls of classes) {
      const classId = SYSTEM_CLASS_UUIDS[cls];
      if (!plannedBindings.has(`${classId}|${schemaId}`)) continue;
      envelopes.push(
        stamp("class.property.set", { classId, propertySchemaId: schemaId, ...bindingFlags.get(`${classId}|${schemaId}`)! }, [classId]),
      );
    }
  }
  for (const extra of SYSTEM_EXTRA_CLASS_BINDINGS) {
    const classId = SYSTEM_CLASS_UUIDS[extra.bindTo];
    const schemaId = SYSTEM_PROPERTY_UUIDS[extra.property];
    if (!plannedBindings.has(`${classId}|${schemaId}`)) continue;
    envelopes.push(
      stamp("class.property.set", { classId, propertySchemaId: schemaId, ...bindingFlags.get(`${classId}|${schemaId}`)! }, [classId]),
    );
  }
  for (const [name, properties] of Object.entries(SYSTEM_SOURCE_CLASS_BINDINGS)) {
    if (properties === undefined) continue;
    const classId = SYSTEM_CLASS_UUIDS[name as SystemClassName];
    for (const ref of properties) {
      const property = sourceBindingPropertyOf(ref);
      const schemaId = SYSTEM_PROPERTY_UUIDS[property];
      if (!plannedBindings.has(`${classId}|${schemaId}`)) continue;
      envelopes.push(
        stamp("class.property.set", { classId, propertySchemaId: schemaId, ...bindingFlags.get(`${classId}|${schemaId}`)! }, [classId]),
      );
    }
  }
  // Archival in SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES order (the full builder's
  // order) so the everything-missing plan stays sequence-identical to the
  // platform seed.
  const createdById = new Map(plan.classCreates.map((c) => [c.classId, c]));
  for (const name of SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES) {
    const create = createdById.get(SYSTEM_CLASS_UUIDS[name]);
    if (create === undefined || !create.archiveAfterCreate) continue;
    envelopes.push(
      stamp("object.update", { objectId: create.classId, active: false }, [create.classId]),
    );
  }
  for (const page of plan.pageCreates) {
    envelopes.push(
      stamp(
        "object.create",
        { objectId: page.pageId, isEmbedded: false, contentAst: [{ type: "text", text: page.title }] },
        [page.pageId],
      ),
    );
  }
  return envelopes;
}

/** Read a sweep-plan state snapshot from a derived SQLite database. */
export function readSeedSweepStateSqlite(db: {
  prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown };
}): SeedSweepState {
  const nodes = db.prepare("SELECT id, is_class AS isClass FROM node").all() as Array<{
    id: string;
    isClass: number;
  }>;
  const nodeIds = new Set(nodes.map((n) => n.id));
  const classNodeIds = new Set(nodes.filter((n) => n.isClass === 1).map((n) => n.id));
  const extendsPairs = new Set(
    (
      db
        .prepare("SELECT class_id AS a, parent_class_id AS b FROM class_extends")
        .all() as Array<{ a: string; b: string }>
    ).map((r) => pair(r.a, r.b)),
  );
  const schemaIds = new Set(
    (db.prepare("SELECT id FROM property_schema").all() as Array<{ id: string }>).map((r) => r.id),
  );
  const bindingPairs = new Set(
    (
      db
        .prepare("SELECT class_id AS a, property_schema_id AS b FROM class_property")
        .all() as Array<{ a: string; b: string }>
    ).map((r) => pair(r.a, r.b)),
  );
  return { nodeIds, classNodeIds, extendsPairs, schemaIds, bindingPairs };
}

/** Extract adopted titles from quarantined rename history (last write wins). */
export function adoptedTitlesFromQuarantine(
  rows: Array<{ opType: string; payload: string }>,
): Map<string, string> {
  const titles = new Map<string, string>();
  for (const row of rows) {
    if (row.opType !== "object.update") continue;
    let payload: { objectId?: unknown; contentAst?: unknown };
    try {
      payload = JSON.parse(row.payload) as typeof payload;
    } catch {
      continue;
    }
    if (typeof payload.objectId !== "string" || !Array.isArray(payload.contentAst)) continue;
    const text = (payload.contentAst as Array<{ type?: unknown; text?: unknown }>)
      .filter((t) => t.type === "text" && typeof t.text === "string")
      .map((t) => t.text as string)
      .join("");
    titles.set(payload.objectId, text);
  }
  return titles;
}
