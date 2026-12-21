/**
 * Deterministic remote-apply disposition classes and halt/park classifiers.
 *
 * Canonical snake_case strings are lockstep with Flutter's
 * `disposition_policy.dart` (`dispositionErrorClass`) and documented in
 * `packages/protocol/conformance/sync/README.md`. They are pure class
 * mappings — never localized message text — so identical relay prefixes
 * produce identical dispositions across stacks.
 */

import {
  CheckConstraintError,
  CycleError,
  EnvelopeValidationError,
  LockedSystemClassError,
  MoveGuardError,
  NotFoundError,
  PropertyValueShapeError,
  StoreError,
  SubtreeScopeError,
  SystemExtendsLockError,
  UnsupportedCarrierError,
} from "./errors.js";

export const NOT_FOUND_UNRESOLVED_DISPOSITION = "not_found_unresolved";
export const LEGACY_PARTIAL_DISPOSITION = "legacy_quarantined";

/**
 * Halt-cursor fail-loud errors: envelope wire/payload schema failure or
 * unknown `opType` (`EnvelopeValidationError`) and wire zod failures.
 * Decrypt failures throw before store apply in the sync engine and likewise
 * halt the cursor at the last durable page boundary. Never dispositioned.
 */
export function isRemoteHaltError(error: unknown): boolean {
  if (error instanceof EnvelopeValidationError) return true;
  if (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "ZodError") {
    return true;
  }
  return false;
}

/** Dependency-park class (`NotFoundError` in TS, `NodeNotFoundError` in Dart). */
export function isRemoteDependencyError(error: unknown): boolean {
  return error instanceof NotFoundError;
}

/** Canonical `<errorClass>` for non-halt, non-park semantic `StoreError` dispositions. */
export function dispositionErrorClass(error: unknown): string {
  if (error instanceof MoveGuardError) return "move_guard";
  if (error instanceof CycleError) return "cycle";
  if (error instanceof SystemExtendsLockError) return "system_extends_lock";
  if (error instanceof LockedSystemClassError) return "locked_system_class";
  if (error instanceof UnsupportedCarrierError) return "unsupported_carrier";
  if (error instanceof SubtreeScopeError) return "subtree_scope";
  if (error instanceof PropertyValueShapeError) return "property_value_shape";
  if (error instanceof CheckConstraintError) return "check_constraint";
  if (error instanceof StoreError) return "store_error";
  return "store_error";
}

const UUID_IN_MESSAGE_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** First uuid in a `NotFoundError` message (applier NotFound messages name the missing id first). */
export function extractMissingTargetId(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const match = UUID_IN_MESSAGE_RE.exec(message);
  return match !== null ? match[0].toLowerCase() : null;
}
