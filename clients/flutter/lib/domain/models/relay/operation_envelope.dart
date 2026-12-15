import './hlc.dart';

/// Envelope schema version this client speaks (`PROTOCOL_VERSION` in
/// `packages/protocol/src/envelope.ts`). v4 seals metadata: only
/// `{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?, payload: { $e } }`
/// travels clear on the wire (`WireEnvelope`); actor, device, client, HLC,
/// timestamp, opType, affectedNodeIds, and payload seal inside `$e`
/// (`InnerEnvelopeV4`). Only version 4 is accepted — no backward compatibility.
const kRelayProtocolVersion = 4;

/// Provenance-claim shape from `envelope.ts` `clientClaimSchema`
/// (`'web'`, `'cli'`, `'flutter'`, `'agent:<id>'`, …).
final RegExp _clientClaimPattern = RegExp(r'^[a-z][a-z0-9-]*(:[a-z0-9-]+)?$');

/// Standard UUID shape (`z.string().uuid()` in the zod schemas).
final RegExp _uuidPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
);

void _checkVersion(Object? version, Object? id) {
  if (version is! int) {
    throw FormatException('Relay envelope is missing protocolVersion', id);
  }
  if (version > kRelayProtocolVersion) {
    throw FormatException(
      'Relay envelope protocolVersion $version is newer than '
      'supported $kRelayProtocolVersion',
      id,
    );
  }
  if (version != kRelayProtocolVersion) {
    throw FormatException(
      'Relay envelope protocolVersion $version is not supported '
      '(this client speaks v$kRelayProtocolVersion only)',
      id,
    );
  }
}

void _checkUuid(Object? value, String field, Object? id) {
  if (value is! String || !_uuidPattern.hasMatch(value)) {
    throw FormatException('Relay envelope has a missing or non-uuid $field', id);
  }
}

void _checkClient(Object? client, Object? id) {
  if (client != null &&
      (client is! String ||
          client.isEmpty ||
          client.length > 64 ||
          !_clientClaimPattern.hasMatch(client))) {
    throw FormatException(
      "Relay envelope client must look like 'web', 'cli', or 'agent:<id>'",
      id,
    );
  }
}

/// The clear v4 wire stub (`wireEnvelopeSchema` in `envelope.ts`).
///
/// Strict camelCase-only: extra keys (including retired plaintext metadata
/// such as `actorId`/`opType`) and non-`$e` payloads fail loud.
class WireEnvelope {
  const WireEnvelope({
    required this.id,
    required this.workspaceId,
    required this.payload,
    this.keyEpoch = 0,
    this.keyId,
    this.protocolVersion = kRelayProtocolVersion,
  });

  final String id;
  final String workspaceId;
  final int keyEpoch;
  final String? keyId;
  final Map<String, dynamic> payload;
  final int protocolVersion;

  static const _allowedKeys = {
    'id',
    'protocolVersion',
    'workspaceId',
    'keyEpoch',
    'keyId',
    'payload',
  };

  factory WireEnvelope.fromJson(Map<String, dynamic> json) {
    for (final key in json.keys) {
      if (!_allowedKeys.contains(key)) {
        throw FormatException('Wire envelope carries unknown key "$key"', json['id']);
      }
    }
    final id = json['id'];
    _checkVersion(json['protocolVersion'], id);
    _checkUuid(id, 'id', id);
    final workspaceId = json['workspaceId'];
    _checkUuid(workspaceId, 'workspaceId', id);
    final keyEpoch = json['keyEpoch'] ?? 0;
    if (keyEpoch is! int || keyEpoch < 0) {
      throw FormatException('Wire envelope keyEpoch must be a non-negative int', id);
    }
    final keyId = json['keyId'];
    if (keyId != null && (keyId is! String || keyId.isEmpty || keyId.length > 128)) {
      throw FormatException('Wire envelope keyId must be a non-empty string', id);
    }
    final payload = json['payload'];
    if (payload is! Map<String, dynamic>) {
      throw FormatException('Wire envelope has a missing payload', id);
    }
    validateEncryptedSlot(payload, id);
    return WireEnvelope(
      id: id as String,
      workspaceId: workspaceId as String,
      keyEpoch: keyEpoch,
      keyId: keyId as String?,
      payload: payload,
    );
  }

  /// `{"$e": {iv, ct}}` with string `iv`/`ct` and no sibling keys.
  static void validateEncryptedSlot(Map<String, dynamic> payload, Object? id) {
    if (payload.length != 1 || !payload.containsKey(r'$e')) {
      throw FormatException(
        'Encrypted payload must be exactly {"\$e": {...}} with no sibling keys',
        id,
      );
    }
    final slot = payload[r'$e'];
    if (slot is! Map<String, dynamic> ||
        slot.length != 2 ||
        slot['iv'] is! String ||
        slot['ct'] is! String) {
      throw FormatException(
        'Encrypted payload slot must have shape {"\$e": {iv, ct}}',
        id,
      );
    }
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'protocolVersion': protocolVersion,
        'workspaceId': workspaceId,
        'keyEpoch': keyEpoch,
        if (keyId != null) 'keyId': keyId,
        'payload': payload,
      };

  WireEnvelope copyWith({
    String? id,
    String? workspaceId,
    int? keyEpoch,
    String? keyId,
    Map<String, dynamic>? payload,
  }) =>
      WireEnvelope(
        id: id ?? this.id,
        workspaceId: workspaceId ?? this.workspaceId,
        keyEpoch: keyEpoch ?? this.keyEpoch,
        keyId: keyId ?? this.keyId,
        payload: payload ?? this.payload,
      );

  @override
  String toString() => 'WireEnvelope($id, epoch=$keyEpoch)';
}

/// The flat local v4 envelope (opened inside a keyed client).
///
/// Appliers, conflict detection, and the outbox read this shape; its payload
/// is always plaintext (`$e` is rejected). `decryptEnvelope` opens a
/// [WireEnvelope] into this shape.
class OperationEnvelope {
  const OperationEnvelope({
    required this.id,
    required this.workspaceId,
    required this.actorId,
    required this.deviceId,
    required this.hlc,
    required this.affectedNodeIds,
    required this.opType,
    required this.payload,
    required this.timestamp,
    this.keyEpoch = 0,
    this.keyId,
    this.client,
    this.protocolVersion = kRelayProtocolVersion,
  });

  final String id;
  final String workspaceId;
  final String actorId;
  final int keyEpoch;
  final String? keyId;

  /// Stable per-install device identity (`client_id.dart`'s client id).
  final String deviceId;

  /// Optional provenance claim: which client produced the operation
  /// (`'flutter'` for this app). `envelope.ts` `clientClaimSchema`.
  final String? client;
  final Hlc hlc;
  final List<String> affectedNodeIds;
  final String opType;
  final Map<String, dynamic> payload;
  final int protocolVersion;

  /// ISO-8601 UTC timestamp.
  final String timestamp;

  factory OperationEnvelope.fromJson(Map<String, dynamic> json) {
    final id = json['id'];
    _checkVersion(json['protocolVersion'], id);
    _checkUuid(id, 'id', id);
    final workspaceId = json['workspaceId'];
    _checkUuid(workspaceId, 'workspaceId', id);
    final keyEpoch = json['keyEpoch'] ?? 0;
    if (keyEpoch is! int || keyEpoch < 0) {
      throw FormatException('Relay envelope keyEpoch must be a non-negative int', id);
    }
    final keyId = json['keyId'];
    if (keyId != null && (keyId is! String || keyId.isEmpty || keyId.length > 128)) {
      throw FormatException('Relay envelope keyId must be a non-empty string', id);
    }
    final actorId = json['actorId'];
    _checkUuid(actorId, 'actorId', id);
    final deviceId = json['deviceId'];
    if (deviceId is! String || deviceId.isEmpty || deviceId.length > 128) {
      throw FormatException(
        'Relay envelope has a missing or invalid deviceId (1-128 chars)',
        id,
      );
    }
    final client = json['client'];
    _checkClient(client, id);
    final timestamp = json['timestamp'];
    if (timestamp is! String || DateTime.tryParse(timestamp) == null) {
      throw FormatException(
        'Relay envelope has a missing or invalid timestamp',
        id,
      );
    }
    final hlcJson = json['hlc'];
    if (hlcJson is! Map<String, dynamic>) {
      throw FormatException('Relay envelope has a missing hlc', id);
    }
    final affectedNodeIds = json['affectedNodeIds'] ?? const <dynamic>[];
    if (affectedNodeIds is! List<dynamic>) {
      throw FormatException('Relay envelope has an invalid affectedNodeIds', id);
    }
    final opType = json['opType'];
    if (opType is! String || opType.isEmpty) {
      throw FormatException('Relay envelope has a missing opType', id);
    }
    final payload = json['payload'];
    if (payload is! Map<String, dynamic>) {
      throw FormatException('Relay envelope has a missing payload', id);
    }
    if (payload.containsKey(r'$e')) {
      throw FormatException(
        'Local OperationEnvelope payload must be plaintext (\$e belongs on WireEnvelope)',
        id,
      );
    }
    return OperationEnvelope(
      id: id as String,
      workspaceId: workspaceId as String,
      keyEpoch: keyEpoch,
      keyId: keyId as String?,
      actorId: actorId as String,
      deviceId: deviceId,
      client: client as String?,
      hlc: Hlc.fromJson(hlcJson),
      affectedNodeIds: affectedNodeIds.cast<String>(),
      opType: opType,
      payload: payload,
      timestamp: timestamp,
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'protocolVersion': protocolVersion,
        'workspaceId': workspaceId,
        'keyEpoch': keyEpoch,
        if (keyId != null) 'keyId': keyId,
        'actorId': actorId,
        'deviceId': deviceId,
        if (client != null) 'client': client,
        'hlc': hlc.toJson(),
        'affectedNodeIds': affectedNodeIds,
        'opType': opType,
        'timestamp': timestamp,
        'payload': payload,
      };

  /// Wraps a raw `$e`-carrying archive row back into its wire stub so custody
  /// can open it (`decryptEnvelope`).
  WireEnvelope toWireStub() => WireEnvelope(
        id: id,
        workspaceId: workspaceId,
        keyEpoch: keyEpoch,
        keyId: keyId,
        payload: payload,
      );

  /// The sealed inner record (`InnerEnvelopeV4`, before optional padding).
  Map<String, dynamic> toInnerJson() => {
        'actorId': actorId,
        'deviceId': deviceId,
        if (client != null) 'client': client,
        'hlc': hlc.toJson(),
        'timestamp': timestamp,
        'opType': opType,
        'affectedNodeIds': affectedNodeIds,
        'payload': payload,
      };

  factory OperationEnvelope.fromWire(WireEnvelope stub, Map<String, dynamic> inner) {
    final payload = inner['payload'];
    if (payload is! Map<String, dynamic> || payload.containsKey(r'$e')) {
      throw FormatException('Opened inner payload must be a plaintext object', stub.id);
    }
    final actorId = inner['actorId'];
    _checkUuid(actorId, 'actorId', stub.id);
    final deviceId = inner['deviceId'];
    if (deviceId is! String || deviceId.isEmpty || deviceId.length > 128) {
      throw FormatException('Opened inner deviceId must be 1-128 chars', stub.id);
    }
    final client = inner['client'];
    _checkClient(client, stub.id);
    final hlcJson = inner['hlc'];
    if (hlcJson is! Map<String, dynamic>) {
      throw FormatException('Opened inner record has a missing hlc', stub.id);
    }
    final timestamp = inner['timestamp'];
    if (timestamp is! String || DateTime.tryParse(timestamp) == null) {
      throw FormatException('Opened inner record has an invalid timestamp', stub.id);
    }
    final opType = inner['opType'];
    if (opType is! String || opType.isEmpty) {
      throw FormatException('Opened inner record has a missing opType', stub.id);
    }
    final affected = inner['affectedNodeIds'] ?? const <dynamic>[];
    if (affected is! List<dynamic>) {
      throw FormatException('Opened inner record has an invalid affectedNodeIds', stub.id);
    }
    return OperationEnvelope(
      id: stub.id,
      workspaceId: stub.workspaceId,
      keyEpoch: stub.keyEpoch,
      keyId: stub.keyId,
      actorId: actorId as String,
      deviceId: deviceId,
      client: client as String?,
      hlc: Hlc.fromJson(hlcJson),
      affectedNodeIds: affected.cast<String>(),
      opType: opType,
      payload: payload,
      timestamp: timestamp,
    );
  }

  OperationEnvelope copyWith({
    String? id,
    String? workspaceId,
    int? keyEpoch,
    String? keyId,
    String? actorId,
    String? deviceId,
    String? client,
    Hlc? hlc,
    List<String>? affectedNodeIds,
    String? opType,
    Map<String, dynamic>? payload,
    int? protocolVersion,
    String? timestamp,
  }) =>
      OperationEnvelope(
        id: id ?? this.id,
        workspaceId: workspaceId ?? this.workspaceId,
        keyEpoch: keyEpoch ?? this.keyEpoch,
        keyId: keyId ?? this.keyId,
        actorId: actorId ?? this.actorId,
        deviceId: deviceId ?? this.deviceId,
        client: client ?? this.client,
        hlc: hlc ?? this.hlc,
        affectedNodeIds: affectedNodeIds ?? this.affectedNodeIds,
        opType: opType ?? this.opType,
        payload: payload ?? this.payload,
        protocolVersion: protocolVersion ?? this.protocolVersion,
        timestamp: timestamp ?? this.timestamp,
      );

  @override
  String toString() => 'OperationEnvelope($opType, $hlc, $id)';
}
