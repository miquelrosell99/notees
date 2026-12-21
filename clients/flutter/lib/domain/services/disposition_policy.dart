import '../models/relay/operation_envelope.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/store_errors.dart';

/// Remote materialization health of the local projection (`ProjectionHealth`
/// in `@notees/sync`; `.name` gives the exact wire/status strings).
enum ProjectionHealth { fresh, behind, quarantined, restoring, unavailable }

/// Terminal disposition kind when a parked NotFound dependency never resolves
/// by generation-end drain at head H (TS `NOT_FOUND_UNRESOLVED_DISPOSITION`).
const String notFoundUnresolvedDisposition = 'not_found_unresolved';

/// Legacy pre-v53 rows without full envelope JSON (never fabricated).
const String legacyPartialDisposition = 'legacy_quarantined';

/// Halt-cursor errors: schema/payload validation or unknown opType. Never parked
/// or dispositioned; cursor stays at the failing page's starting cursor.
bool isHaltStoreError(Object error) => error is EnvelopeValidationError;

/// Dependency-park class (TS `NotFoundError` <-> Dart `NodeNotFoundError`).
bool isDependencyParkError(Object error) => error is NodeNotFoundError;

/// Canonical `<errorClass>` for non-halt, non-park semantic `StoreError`
/// dispositions — exact lockstep with TS `dispositionErrorClass` in
/// `packages/store/src/dispositions.ts`. Pure class mapping (never localized
/// message text), so identical relay prefixes produce identical dispositions.
String dispositionErrorClass(StoreError error) {
  if (error is MoveGuardError) return 'move_guard';
  if (error is CycleError) return 'cycle';
  if (error is SystemExtendsLockError) return 'system_extends_lock';
  if (error is LockedSystemClassError) return 'locked_system_class';
  if (error is UnsupportedCarrierError) return 'unsupported_carrier';
  if (error is SubtreeScopeError) return 'subtree_scope';
  if (error is PropertyValueShapeError) return 'property_value_shape';
  if (error is CheckConstraintError) return 'check_constraint';
  return 'store_error';
}

final RegExp _uuidInMessageRe = RegExp(
  r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  caseSensitive: false,
);

/// First uuid in a NotFound message (applier messages name missing id first).
String? extractMissingTargetId(Object? error) {
  final text = error is StoreError ? error.message : '$error';
  final match = _uuidInMessageRe.firstMatch(text);
  return match?.group(0)?.toLowerCase();
}

/// Preflight validation matching TS `validateEnvelope` for remote apply:
/// unknown opType (including retired op types absent from `knownOpTypes`) or
/// invalid/strict payload schema throws `EnvelopeValidationError` BEFORE any
/// store write of the page. Never silently ignored like legacy `plugin.op`/
/// retired arms on direct `RelayAppliers.apply` calls.
void validateRemoteEnvelopePreflight(OperationEnvelope envelope) {
  if (envelope.protocolVersion != 4) {
    throw EnvelopeValidationError(
      'unsupported protocolVersion ${envelope.protocolVersion}',
      envelope.opType,
    );
  }
  if (envelope.payload.containsKey(r'$e')) {
    throw EnvelopeValidationError(
      'encrypted payload slot (\$e) on decrypted envelope',
      envelope.opType,
    );
  }
  if (!OperationPayloads.isKnownOpType(envelope.opType)) {
    throw EnvelopeValidationError(
      'unknown opType: ${envelope.opType}',
      envelope.opType,
    );
  }
  try {
    OperationPayloads.validatePayload(envelope.opType, envelope.payload);
  } on FormatException catch (e) {
    throw EnvelopeValidationError(
      'invalid ${envelope.opType} payload: ${e.message}',
      envelope.opType,
    );
  }
}
