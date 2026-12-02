/**
 * The contact-properties migration's node-free planning core — the
 * client-side executor pattern (the pmid-property / zotero-full-alignment
 * precedent). NODE-DEP-FREE by contract: imports only the browser-safe
 * workspace packages (protocol/domain/store), no node builtins, no
 * better-sqlite3, no RelayStorage, no fs.
 *
 * The CLI (scripts/migrate-contact-properties.mts) delegates here unchanged;
 * its rehearsal suite (apps/server/test/migrate-contact-properties.test.ts)
 * is the pin (it imports the planner/builder through the script's
 * re-export).
 *
 * Semantics (the script header is the normative story): the six contacts
 * family schemas (the …0005- block — email/phone/address/website on the
 * agent base, jobTitle/worksAt on person) seed at their reserved ids when
 * missing, drifted class-local scopes converge to the seed's bound-class
 * scope before the binding they gate, and the binding rows carry the seed's
 * flags (email/phone pinned + node-row-previewed). Flag convergence is
 * one-directional: a seed-true flag patches an existing row toward true; a
 * user-set flag the seed does not declare is never cleared. Attribute drift
 * on existing schemas is reported, never touched.
 */

import {
  envelopeSchema,
  newEnvelope,
  payloadSchemaFor,
  type Envelope,
} from "../../../packages/protocol/src/index.ts";
import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_DISPLAY_NAMES,
  SYSTEM_PROPERTY_SPECS,
  SYSTEM_PROPERTY_UUIDS,
  type SystemClassName,
  type SystemPropertyName,
} from "../../../packages/domain/src/index.ts";
import type { Store } from "../../../packages/store/src/index.ts";

/** The migration's actor/device/client constants — the CLI path's identity. */
export interface MigrationIdentity {
  actorId: string;
  deviceId: string;
  client?: string;
}

export const MIGRATION_IDENTITY: MigrationIdentity = {
  actorId: "01920000-0000-7000-8000-0000000000a7",
  deviceId: "migrate-contact-properties",
  client: "migrate-contact-properties",
};

/** One migration write in its wire-neutral triple form (the client-side
 *  executor stamps these with its session constants through the normal
 *  write path — no new crypto, no wire change). */
export interface MigrationOp {
  opType: string;
  payload: Record<string, unknown>;
  affected: string[];
}

// --- the batch table (derived from the domain manifests) ----------------------

interface BatchEntry {
  name: SystemPropertyName;
  schemaId: string;
  displayName: string;
  type: string;
  multi: boolean;
  /** The bound class (the spec's bindTo — agent or person). */
  bindClassName: SystemClassName;
  bindClassId: string;
  pinned: boolean;
  showInNodeRows: boolean;
  /** Node-typed target filter (already-resolved class ids; worksAt only). */
  targetClassFilter: string[] | null;
}

/**
 * The six-property contacts batch: every SYSTEM_PROPERTY_UUIDS entry in the
 * reserved …0005- block (contacts-management slice 1). Deriving (instead of
 * hand-listing) means manifest drift changes the plan — and the e2e count
 * pins fail loudly. Load-time assertions guard the seed invariants the
 * envelopes depend on.
 */
function deriveBatch(): BatchEntry[] {
  const problems: string[] = [];
  const entries: BatchEntry[] = [];
  for (const [name, schemaId] of Object.entries(SYSTEM_PROPERTY_UUIDS) as Array<
    [SystemPropertyName, string]
  >) {
    if (!schemaId.startsWith("00000000-0000-0000-0005-")) continue;
    const spec = SYSTEM_PROPERTY_SPECS[name];
    if (spec === undefined) {
      problems.push(`${name}: no SYSTEM_PROPERTY_SPECS entry`);
      continue;
    }
    if (spec.bindTo === undefined || Array.isArray(spec.bindTo)) {
      problems.push(`${name}: spec bindTo is not a single class (${String(spec.bindTo)})`);
      continue;
    }
    if (spec.global === true) {
      problems.push(`${name}: spec is global (seed: local to the bound class)`);
      continue;
    }
    entries.push({
      name,
      schemaId,
      displayName: SYSTEM_PROPERTY_DISPLAY_NAMES[name],
      type: spec.type,
      multi: spec.multi ?? false,
      bindClassName: spec.bindTo,
      bindClassId: SYSTEM_CLASS_UUIDS[spec.bindTo],
      pinned: spec.pinned === true,
      showInNodeRows: spec.showInNodeRows === true,
      targetClassFilter:
        spec.targetClassFilter !== undefined
          ? spec.targetClassFilter.map((c) => SYSTEM_CLASS_UUIDS[c])
          : null,
    });
  }
  entries.sort((a, b) => a.schemaId.localeCompare(b.schemaId));
  if (entries.length !== 6) {
    problems.push(`expected a 6-property batch (…0005-…0001–…0006), derived ${entries.length}`);
  }
  if (problems.length > 0) {
    throw new Error(
      "migrate-contact-properties: the domain manifests drifted from the seed invariants:\n  " +
        problems.join("\n  "),
    );
  }
  return entries;
}

export const CONTACTS_BATCH: BatchEntry[] = deriveBatch();

// --- plan shape ---------------------------------------------------------------

export interface ContactBindingPlan {
  className: SystemClassName;
  classId: string;
  /** The bound class NODE is absent from this workspace. */
  classNodeMissing: boolean;
  /** A binding row already exists (any flags). */
  bound: boolean;
  /** The existing row's pinned tier flag (meaningful when bound). */
  boundPinned: boolean;
  /** The existing row's node-row preview flag (meaningful when bound). */
  boundPreviewed: boolean;
  /** Emit `class.property.set` (create, or a seed-true flag patch). */
  planSet: boolean;
}

export interface ContactPropertyPlan {
  name: SystemPropertyName;
  schemaId: string;
  displayName: string;
  type: string;
  multi: boolean;
  schemaMissing: boolean;
  /**
   * The stored scope is a class-local list excluding the bound class while
   * the binding needs planning → converge to the seed's [bindClass] FIRST
   * (the update is ordered before the binding op, same ingest).
   */
  scopeConverge: boolean;
  /** The converged stored scope; null = global (wider than the seed, legal). */
  storedScope: string[] | null;
  /** Attribute drift on an existing schema — reported, never touched. */
  attributeDrift: string[];
  binding: ContactBindingPlan;
}

export interface ContactsPlan {
  /** Every bound class node is absent — nothing to do (the web ensure
   *  self-heals the family on the next contacts-hub open). */
  classesMissing: boolean;
  properties: ContactPropertyPlan[];
}

export function planContacts(store: Store): ContactsPlan {
  const db = store.database;
  const classNodeStmt = db.prepare("SELECT id FROM node WHERE id = ? AND is_class = 1");
  const schemaStmt = db.prepare(
    "SELECT name, type, multi, scope_class_ids FROM property_schema WHERE id = ?",
  );
  const bindingStmt = db.prepare(
    "SELECT pinned, show_in_node_rows FROM class_property WHERE class_id = ? AND property_schema_id = ?",
  );

  const classNodeMissing = new Map<string, boolean>();
  const missing = (classId: string): boolean => {
    const cached = classNodeMissing.get(classId);
    if (cached !== undefined) return cached;
    const value = classNodeStmt.get(classId) === undefined;
    classNodeMissing.set(classId, value);
    return value;
  };

  const properties: ContactPropertyPlan[] = CONTACTS_BATCH.map((entry) => {
    const schema = schemaStmt.get(entry.schemaId) as
      | { name: string; type: string; multi: number; scope_class_ids: string | null }
      | undefined;

    const attributeDrift: string[] = [];
    if (schema !== undefined) {
      if (schema.type !== entry.type) attributeDrift.push(`type=${schema.type} (seed: ${entry.type})`);
      if (schema.name !== entry.displayName) {
        attributeDrift.push(`name=${schema.name} (seed: ${entry.displayName})`);
      }
      if ((schema.multi === 1) !== entry.multi) {
        attributeDrift.push(`multi=${schema.multi === 1} (seed: ${entry.multi})`);
      }
    }
    const storedScope =
      schema === undefined || schema.scope_class_ids === null
        ? null
        : (JSON.parse(schema.scope_class_ids) as string[]);

    const row = bindingStmt.get(entry.bindClassId, entry.schemaId) as
      | { pinned: number; show_in_node_rows: number }
      | undefined;
    const bound = row !== undefined;
    const boundPinned = row?.pinned === 1;
    const boundPreviewed = row?.show_in_node_rows === 1;
    const classNodeMissingHere = missing(entry.bindClassId);

    // Scope arm: a missing schema creates at the seed's [bindClass]; a
    // stored global scope admits the binding; a drifted class-local scope
    // excluding the bound class converges to [bindClass] FIRST.
    const scopeConverge =
      schema !== undefined &&
      storedScope !== null &&
      !storedScope.includes(entry.bindClassId) &&
      (!bound || (entry.pinned && !boundPinned) || (entry.showInNodeRows && !boundPreviewed));

    return {
      name: entry.name,
      schemaId: entry.schemaId,
      displayName: entry.displayName,
      type: entry.type,
      multi: entry.multi,
      schemaMissing: schema === undefined,
      scopeConverge,
      storedScope,
      attributeDrift,
      binding: {
        className: entry.bindClassName,
        classId: entry.bindClassId,
        classNodeMissing: classNodeMissingHere,
        bound,
        boundPinned,
        boundPreviewed,
        // Flag patches converge toward the seed's TRUE flags only — a
        // user-set flag the seed does not declare is never cleared.
        planSet:
          !classNodeMissingHere &&
          (!bound || (entry.pinned && !boundPinned) || (entry.showInNodeRows && !boundPreviewed)),
      },
    };
  });

  return {
    classesMissing: CONTACTS_BATCH.every((entry) => missing(entry.bindClassId)),
    properties,
  };
}

export function isConverged(plan: ContactsPlan): boolean {
  return plan.properties.every(
    (property) => !property.schemaMissing && !property.scopeConverge && !property.binding.planSet,
  );
}

/**
 * The pending probe the client-side surface lists by: the migration needs
 * a run exactly when the planner finds work (a converged store plans
 * nothing — idempotent by construction). Absent bound-class nodes are the
 * web ensure's job (self-heals on the next contacts-hub open), not this
 * migration's.
 */
export function isPending(store: Store): boolean {
  const plan = planContacts(store);
  return !plan.classesMissing && !isConverged(plan);
}

// --- ops + envelopes --------------------------------------------------------------

export function buildOps(plan: ContactsPlan): MigrationOp[] {
  const ops: MigrationOp[] = [];
  const stamp = (opType: string, payload: Record<string, unknown>, affected: string[]): void => {
    ops.push({ opType, payload, affected });
  };

  for (const property of plan.properties) {
    const entry = CONTACTS_BATCH.find((batch) => batch.schemaId === property.schemaId)!;
    if (property.schemaMissing) {
      // The seed shape at the reserved id (the buildSystemSeedEnvelopes
      // payload shape): scoped to the bound class, flags on the binding row.
      stamp("propertySchema.create", {
        propertySchemaId: property.schemaId,
        name: property.displayName,
        type: property.type,
        multi: property.multi,
        scopeClassIds: [entry.bindClassId],
        ...(entry.targetClassFilter !== null
          ? { targetClassFilter: entry.targetClassFilter }
          : {}),
      }, []);
    } else if (property.scopeConverge) {
      // R5 dead-config guard: converge the drifted class-local scope to the
      // seed's [bindClass] FIRST — same ingest, ordered before the binding.
      stamp("propertySchema.update", {
        propertySchemaId: property.schemaId,
        scopeClassIds: [entry.bindClassId],
      }, []);
    }
    if (property.binding.planSet) {
      stamp(
        "class.property.set",
        {
          classId: property.binding.classId,
          propertySchemaId: property.schemaId,
          // The seed's declared flags ride the row; patch semantics keep
          // every other stored flag untouched.
          ...(entry.pinned ? { pinned: true } : {}),
          ...(entry.showInNodeRows ? { showInNodeRows: true } : {}),
        },
        [property.binding.classId],
      );
    }
  }
  return ops;
}

/**
 * The envelope builder: the plan's ops as fully-stamped protocol envelopes.
 * `stamp` is the HLC physical clock (the CLI passes `Date.now()`);
 * `identity` defaults to {@link MIGRATION_IDENTITY}.
 */
export function buildEnvelopes(
  workspaceId: string,
  plan: ContactsPlan,
  stamp: number,
  identity: MigrationIdentity = MIGRATION_IDENTITY,
): Envelope[] {
  const ops = buildOps(plan);
  return ops.map((op, logical) =>
    newEnvelope({
      workspaceId,
      actorId: identity.actorId,
      deviceId: identity.deviceId,
      ...(identity.client !== undefined ? { client: identity.client } : {}),
      hlc: { physical: stamp, logical },
      affectedNodeIds: op.affected,
      opType: op.opType,
      payload: op.payload,
    }),
  );
}

/**
 * The protocol gate: every envelope must satisfy the envelope schema AND its
 * per-op payload schema. Anything invalid aborts BEFORE anything is inserted.
 */
export function validateEnvelopes(envelopes: Envelope[]): void {
  const failures: string[] = [];
  for (const envelope of envelopes) {
    const envResult = envelopeSchema.safeParse(envelope);
    if (!envResult.success) {
      failures.push(`${envelope.opType} ${envelope.id}: envelope invalid — ${envResult.error.message}`);
      continue;
    }
    const schema = payloadSchemaFor(envelope.opType);
    if (schema === undefined) {
      failures.push(`${envelope.opType} ${envelope.id}: no payload schema registered`);
      continue;
    }
    const payloadResult = schema.safeParse(envelope.payload);
    if (!payloadResult.success) {
      failures.push(`${envelope.opType} ${envelope.id}: payload invalid — ${payloadResult.error.message}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `refusing to insert: ${failures.length} invalid envelope(s):\n  ${failures.join("\n  ")}`,
    );
  }
}
