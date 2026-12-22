import { ChangeSummary, propertySchemaTypeOf, summary } from "./shared.js";
import {
  envelopeSchema,
  payloadSchemaFor,
  type ContentAst,
  type Envelope,
  type OpPayload,
  type OpType,
  type WorkspaceFeature,
} from "@notees/protocol";
import {
  familyClassNames,
  featureForManagedClass,
  gatingFeaturesForClass,
  dateChainClassId,
  dateChainParentId,
  deriveDisplayName,
  isFamilyFeature,
  isLockedSystemClassId,
  managedClassIds,
  parseDateNodeId,
  plainTextExcerpt,
  stringifyContentAst,
  systemClassNameForId,
  SYSTEM_CLASS_EXTENDS_IDS,
  SYSTEM_CLASS_ICONS,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PAGE_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  TASK_FAMILY_SEED,
  type FamilyFeature,
} from "@notees/domain";

import { parseContentAst } from "../content.js";
import {
  applyTextMergeToStore,
  seedTextCrdtIfMissing,
  spliceTextUpdateToStore,
} from "../text-crdt-store.js";

import { reindexNode, removeSearchIndexEntry } from "../search.js";
import { rebuildEdges, reresolveEdgeTargets } from "../edges.js";
import { adjustAncestorStats, getAncestorClosure, rebuildNodeStats, subtreeWeight } from "../stats.js";
import {
  assertValueForSchema,
  isValidDefaultForType,
  nodeRefOfValue,
  normalizeQualifierMetadata,
  type PropertySchemaValidationRow,
  visiblePropertyValueRows,
} from "../property-values.js";
import {
  CycleError,
  EnvelopeValidationError,
  isSqliteError,
  LockedSystemClassError,
  MoveGuardError,
  NotFoundError,
  PropertyValueShapeError,
  StoreError,
  SubtreeScopeError,
  SystemExtendsLockError,
  translateSqliteError,
  UnsupportedCarrierError,
} from "../errors.js";
import { inListChunks } from "../db.js";
import type { StoreDatabase } from "../types.js";
// --- propertySchema.* ---------------------------------------------------------

export function applyPropertySchemaCreate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "propertySchema.create";
  const p = env.payload as OpPayload<"propertySchema.create">;
  // PC2 (moved from the binding): the default is
  // typed per the schema's (payload) type — a wrong-typed default fails loud
  // here instead of deriving silently on every read. Node-typed schemas
  // (datetime/object/asset) accept only JSON null — a default that links a
  // node is meaningless. Absent = no default (NULL column).
  if (p.defaultValue !== undefined && p.defaultValue !== null && !isValidDefaultForType(p.type, p.defaultValue)) {
    throw new PropertyValueShapeError(
      `${opType}: defaultValue for ${p.type} schema ` +
        (p.type === "datetime" || p.type === "object" || p.type === "asset"
          ? "must be null — node-typed defaults are not supported"
          : `must be typed ${p.type}`) +
        ` — got ${JSON.stringify(p.defaultValue)}`,
      opType,
    );
  }
  db.prepare(
    `INSERT INTO property_schema
       (id, workspace_id, name, type, multi, icon, scope_class_ids, options, target_class_filter,
        date_precision, date_qualified, number_pad, number_decimals, number_rounding,
        display, hide_when_empty, default_value,
        active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name, type = excluded.type, multi = excluded.multi, icon = excluded.icon,
       scope_class_ids = excluded.scope_class_ids,
       options = excluded.options, target_class_filter = excluded.target_class_filter,
       date_precision = excluded.date_precision, date_qualified = excluded.date_qualified,
       number_pad = excluded.number_pad, number_decimals = excluded.number_decimals,
       number_rounding = excluded.number_rounding,
       display = excluded.display,
       hide_when_empty = excluded.hide_when_empty,
       default_value = excluded.default_value,
       active = 1, updated_at = excluded.updated_at`,
  ).run(
    p.propertySchemaId,
    env.workspaceId,
    p.name,
    p.type,
    p.multi ? 1 : 0,
    p.icon ?? null,
    p.scopeClassIds !== undefined ? JSON.stringify(p.scopeClassIds) : null,
    JSON.stringify(p.options ?? []),
    p.targetClassFilter !== undefined ? JSON.stringify(p.targetClassFilter) : null,
    p.datePrecision ?? null,
    p.dateQualified !== undefined ? (p.dateQualified ? 1 : 0) : null,
    p.numberPad ?? null,
    p.numberDecimals ?? null,
    p.numberRounding ?? null,
    p.display ?? null,
    p.hideWhenEmpty !== undefined ? (p.hideWhenEmpty ? 1 : 0) : null,
    p.defaultValue !== undefined && p.defaultValue !== null ? JSON.stringify(p.defaultValue) : null,
    env.timestamp,
    env.timestamp,
  );
  return summary(opType, []);
}

/**
 * R2 applicability: the update payload is a patch
 * carrying no type, so validationRules applicability is enforced HERE against
 * the schema's STORED type — min/max only on `number` schemas, pattern only
 * on `text`/`email`. (min <= max is a parse-time rule.) Fail loud —
 * the rules would be provably inert or wrong-typed.
 */
function assertValidationRulesApplicable(
  schemaType: string,
  rules: { min?: number | undefined; max?: number | undefined; pattern?: string | undefined },
  opType: string,
): void {
  if (rules.min !== undefined || rules.max !== undefined) {
    if (schemaType !== "number") {
      throw new PropertyValueShapeError(
        `${opType}: validationRules min/max apply to number schemas only — schema type is ${schemaType}`,
        opType,
      );
    }
  }
  if (rules.pattern !== undefined) {
    if (schemaType !== "text" && schemaType !== "email") {
      throw new PropertyValueShapeError(
        `${opType}: validationRules pattern applies to text/email schemas only — schema type is ${schemaType}`,
        opType,
      );
    }
  }
}

/**
 * A pattern that does not compile would throw at value-check time (an applier
 * crash is never acceptable) — the rule write itself fails loud instead. The
 * pattern is stored as authored (no anchoring rewrite: the value check adds
 * the full-string anchors around the source).
 */
function assertValidationPatternCompilable(
  rules: { pattern?: string | undefined },
  opType: string,
): void {
  if (rules.pattern === undefined) return;
  try {
    new RegExp(rules.pattern);
  } catch {
    throw new PropertyValueShapeError(
      `${opType}: validationRules pattern is not a compilable regex — got ${JSON.stringify(rules.pattern)}`,
      opType,
    );
  }
}

export function applyPropertySchemaUpdate(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "propertySchema.update";
  const p = env.payload as OpPayload<"propertySchema.update">;
  const sets: string[] = [];
  const values: unknown[] = [];
  if (p.name !== undefined) {
    sets.push("name = ?");
    values.push(p.name);
  }
  // icon / scope / validation rules: the keep/clear contract (absent keeps
  // the stored value, present-null clears back to NULL/global/none) — the
  // same shape as the number formats below.
  if (p.icon !== undefined) {
    sets.push("icon = ?");
    values.push(p.icon);
  }
  if (p.scopeClassIds !== undefined) {
    sets.push("scope_class_ids = ?");
    values.push(p.scopeClassIds === null ? null : JSON.stringify(p.scopeClassIds));
  }
  if (p.targetClassFilter !== undefined) {
    sets.push("target_class_filter = ?");
    values.push(p.targetClassFilter === null ? null : JSON.stringify(p.targetClassFilter));
  }
  if (p.multi !== undefined) {
    // The column is NOT NULL — "clear" is the single-value default (0), not SQL NULL.
    sets.push("multi = ?");
    values.push(p.multi === null ? 0 : p.multi ? 1 : 0);
  }
  if (p.validationRules !== undefined) {
    if (p.validationRules !== null) {
      const schemaType = propertySchemaTypeOf(db, p.propertySchemaId);
      // A schema-less update (unknown id — no schema FK here either) stores
      // unchecked, exactly like property.set; a known schema enforces.
      if (schemaType !== null) {
        assertValidationRulesApplicable(schemaType, p.validationRules, opType);
      }
      // Applicable to every write carrying a pattern: a stored pattern that
      // throws at value-check time would be an applier crash.
      assertValidationPatternCompilable(p.validationRules, opType);
    }
    sets.push("validation_rules = ?");
    values.push(p.validationRules === null ? null : JSON.stringify(p.validationRules));
  }
  if (p.options !== undefined) {
    sets.push("options = ?");
    values.push(JSON.stringify(p.options));
  }
  if (p.datePrecision !== undefined) {
    sets.push("date_precision = ?");
    values.push(p.datePrecision);
  }
  if (p.dateQualified !== undefined) {
    sets.push("date_qualified = ?");
    values.push(p.dateQualified ? 1 : 0);
  }
  // Number display formatting: absent keeps the stored value, null clears it
  // (the keep-vs-clear contract — a plain `?? undefined` cannot express
  // "clear" for nullable fields).
  if (p.numberPad !== undefined) {
    sets.push("number_pad = ?");
    values.push(p.numberPad);
  }
  if (p.numberDecimals !== undefined) {
    sets.push("number_decimals = ?");
    values.push(p.numberDecimals);
  }
  if (p.numberRounding !== undefined) {
    sets.push("number_rounding = ?");
    values.push(p.numberRounding);
  }
  // The default value: absent keeps,
  // present-null clears. PC2 runs against the schema's STORED type, exactly
  // like validationRules applicability (a schema-less update stores
  // unchecked).
  if (p.defaultValue !== undefined) {
    if (p.defaultValue !== null) {
      const schemaType = propertySchemaTypeOf(db, p.propertySchemaId);
      if (schemaType !== null && !isValidDefaultForType(schemaType, p.defaultValue)) {
        throw new PropertyValueShapeError(
          `${opType}: defaultValue for ${schemaType} schema ` +
            (schemaType === "datetime" || schemaType === "object" || schemaType === "asset"
              ? "must be null — node-typed defaults are not supported"
              : `must be typed ${schemaType}`) +
            ` — got ${JSON.stringify(p.defaultValue)}`,
          opType,
        );
      }
    }
    sets.push("default_value = ?");
    values.push(p.defaultValue === null ? null : JSON.stringify(p.defaultValue));
  }
  // Render contracts (PROPERTY-level): absent keeps the stored value,
  // present-null clears (the same keep-vs-clear contract as the number
  // formats — `required`/`defaultValue` left the binding entirely under the
  // the default lives here). `readonly` retired
  // outright under derived from the system
  // property list instead, nothing to store.
  if (p.display !== undefined) {
    sets.push("display = ?");
    values.push(p.display);
  }
  if (p.hideWhenEmpty !== undefined) {
    sets.push("hide_when_empty = ?");
    values.push(p.hideWhenEmpty === null ? null : p.hideWhenEmpty ? 1 : 0);
  }
  if (sets.length === 0) return summary(opType, [], true);
  sets.push("updated_at = ?");
  values.push(env.timestamp, p.propertySchemaId);
  db.prepare(`UPDATE property_schema SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  return summary(opType, []);
}

export function applyPropertySchemaDelete(db: StoreDatabase, env: Envelope): ChangeSummary {
  const opType = "propertySchema.delete";
  const p = env.payload as OpPayload<"propertySchema.delete">;
  db.prepare("UPDATE property_schema SET active = 0, updated_at = ? WHERE id = ?").run(
    env.timestamp,
    p.propertySchemaId,
  );
  return summary(opType, []);
}
