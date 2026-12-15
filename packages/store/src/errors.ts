/**
 * Typed errors for the derived-state store. Appliers fail loud: constraint
 * violations, move-guard breaches, extends cycles and unsupported wire
 * carriers surface as dedicated error types instead of silent drops.
 */

export class StoreError extends Error {
  constructor(
    message: string,
    readonly opType?: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Envelope or payload failed protocol validation before application. */
export class EnvelopeValidationError extends StoreError {}

/** A node CHECK constraint rejected a write (bullet-proof schema:
 *  class nodes are always roots — `is_class = 0 OR parent_id IS NULL`). */
export class CheckConstraintError extends StoreError {
  constructor(
    message: string,
    readonly constraint?: string,
    opType?: string,
  ) {
    super(message, opType);
  }
}

/** Structural guard: a class node may never take a parent (classes are
 * always roots), a date-chain node's structure is FIXED — its parent is the
 * deterministic chain parent, its class set is its precision's system class
 * (never declared a class itself) — and a node may never move into its own
 * subtree (SCHEMA.md). */
export class MoveGuardError extends StoreError {}

/** class.setExtends would introduce a cycle in the extends chain. */
export class CycleError extends StoreError {}

/**
 * class.setExtends attempted to modify a system class's frozen extends
 * mapping (SCHEMA.md "Class properties" — system mappings are seeded platform
 * structure; only an idempotent re-issue of the seeded parent set applies,
 * every deviation fails loud and is never applied).
 */
export class SystemExtendsLockError extends StoreError {}

/**
 * object.delete (or an archival `object.update {active: false}`) addressed
 * at a LOCKED system class — the date chain (year/month/day) + table, asset,
 * query, code, template, comment (the
 * classes-gallery batch; LOCKED_SYSTEM_CLASSES in @notees/domain). Locked
 * classes are platform structure: they can never be archived or deleted.
 * Fails loud, never applied.
 */
export class LockedSystemClassError extends StoreError {}

/**
 * object.update arrived with the canonical CRDT wire carrier
 * (contentDeltaB64) but no readable contentAst mirror. The Yjs port is
 * still-owed store/sync work; until it lands this carrier cannot be interpreted, so the
 * applier fails loud rather than dropping a write silently.
 */
export class UnsupportedCarrierError extends StoreError {}

/** Referenced row (node/parent) does not exist in the derived state. */
export class NotFoundError extends StoreError {}

/**
 * An envelope stamped with a subtree capability `keyId` has no active `edit`
 * binding for that key, or touches a node outside the bound root's descendant
 * closure (SCHEMA.md "Subtree capability keys"). Fails loud, never applied.
 */
export class SubtreeScopeError extends StoreError {}

/**
 * property.set / class.property.set carried a value whose shape does not
 * match the property schema's type (SCHEMA.md "Node-backed text
 * properties": one-shape-per-type, fail-loud at the apply-time write path).
 */
export class PropertyValueShapeError extends StoreError {}

export function isSqliteError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    ((error as { code: string }).code.startsWith("ERR_SQLITE") ||
      (error as { code: string }).code.startsWith("SQLITE_"))
  );
}

/** Convert a raw driver error (better-sqlite3 or tagged sql.js) into a typed store error. */
export function translateSqliteError(error: unknown, opType: string): StoreError {
  const message = error instanceof Error ? error.message : String(error);
  const match = /CHECK constraint failed: (.+)$/.exec(message);
  if (match) {
    return new CheckConstraintError(
      `${opType}: CHECK constraint failed: ${match[1]}`,
      match[1],
      opType,
    );
  }
  return new StoreError(`${opType}: ${message}`, opType);
}
