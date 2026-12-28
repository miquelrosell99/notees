import './operation_envelope.dart';
import './payload_crypto.dart';

/// Request body for `POST /api/relay/v2/batch` (WIRE.md v4).
class RelayBatchRequest {
  const RelayBatchRequest({required this.envelopes});

  final List<WireEnvelope> envelopes;

  Map<String, dynamic> toJson() => {
        'envelopes': envelopes.map((e) => e.toJson()).toList(),
      };
}

/// Response body for `POST /api/relay/v2/batch` (WIRE.md).
///
/// Duplicate envelope ids are silently ignored server-side (idempotent
/// retry), so [savedIds] may omit ids that were sent.
class RelayBatchResponse {
  const RelayBatchResponse({
    required this.savedCount,
    required this.savedIds,
  });

  final int savedCount;
  final List<String> savedIds;

  factory RelayBatchResponse.fromJson(Map<String, dynamic> json) =>
      RelayBatchResponse(
        savedCount: (json['savedCount'] as num?)?.toInt() ?? 0,
        savedIds: (json['savedIds'] as List<dynamic>? ?? const [])
            .cast<String>(),
      );
}

/// Request body for `POST /api/relay/v2/catch-up` (WIRE.md).
class CatchUpRequest {
  const CatchUpRequest({
    required this.workspaceId,
    this.afterSeq = 0,
    this.limit = 1000,
  });

  final String workspaceId;

  /// Exclusive lower bound on the server-assigned envelope sequence number.
  /// `0` fetches from the beginning.
  final int afterSeq;
  final int limit;

  Map<String, dynamic> toJson() => {
        'workspaceId': workspaceId,
        'afterSeq': afterSeq,
        'limit': limit,
      };
}

/// Response body for `POST /api/relay/v2/catch-up` (WIRE.md).
class CatchUpResponse {
  const CatchUpResponse({
    required this.envelopes,
    required this.nextAfterSeq,
    required this.hasMore,
    required this.restoreEpoch,
    this.totalRemaining = 0,
    this.seqs = const {},
  });

  final List<WireEnvelope> envelopes;

  /// Cursor to adopt and pass back as `afterSeq`. Still set on the final
  /// page (`hasMore == false`) to the last envelope's seq; null only when the
  /// page is empty.
  final int? nextAfterSeq;
  final bool hasMore;
  final int restoreEpoch;

  /// Number of envelopes with a seq greater than the request's `afterSeq`
  /// (including this page) — lets the UI render global catch-up progress.
  final int totalRemaining;

  /// Additive per-envelope server seq map (`WIRE.md` `/catch-up` `seqs`).
  final Map<String, int> seqs;

  factory CatchUpResponse.fromJson(Map<String, dynamic> json) {
    return CatchUpResponse(
      envelopes: (json['envelopes'] as List<dynamic>? ?? const [])
          .map((e) => WireEnvelope.fromJson(e as Map<String, dynamic>))
          .toList(),
      nextAfterSeq: (json['nextAfterSeq'] as num?)?.toInt(),
      hasMore: json['hasMore'] as bool? ?? false,
      restoreEpoch: (json['restoreEpoch'] as num?)?.toInt() ?? 0,
      totalRemaining: (json['totalRemaining'] as num?)?.toInt() ?? 0,
      seqs: _parseSeqs(json['seqs']),
    );
  }

  static Map<String, int> _parseSeqs(Object? raw) {
    if (raw == null) return const {};
    if (raw is! Map) {
      throw const FormatException('catch-up seqs must be an object');
    }
    final out = <String, int>{};
    for (final entry in raw.entries) {
      final key = entry.key;
      final value = entry.value;
      if (key is! String ||
          value is! num ||
          value != value.roundToDouble() ||
          value < 0) {
        throw FormatException('invalid catch-up seq entry: $key=$value');
      }
      out[key] = value.toInt();
    }
    return out;
  }
}

class LatestSnapshotResponse {
  const LatestSnapshotResponse({
    required this.snapshotId,
    required this.hasSnapshot,
    required this.restoreEpoch,
    this.upToSeq,
    this.keyEpoch = 0,
    this.sealed = false,
    this.storeSchemaVersion,
    this.oldestSeq,
    this.prunedEnvelopeCount,
    this.legacyEnvelopeCount = 0,
    this.legacyMaxSeq = 0,
    this.latestSeq,
  });

  final String? snapshotId;
  final bool hasSnapshot;
  final int restoreEpoch;

  /// Highest envelope seq covered by the snapshot; post-restore catch-up
  /// resumes from it. Null when no snapshot exists — catch up from `0` and
  /// rely on operation-id dedupe.
  final int? upToSeq;

  /// Keyring epoch the sealed blob was sealed under (default 0).
  final int keyEpoch;

  /// What the blob IS (WIRE.md `GET /relay/v2/snapshot`): true = a SEALED
  /// image (a keyed client sealed it); false = a plaintext derived store
  /// (a keyless client upload, or the server's own content-empty image).
  final bool sealed;

  /// Canonical checkpoint format version (`1`); null on pre-canonical checkpoints.
  final int? storeSchemaVersion;

  /// Oldest surviving envelope seq in the workspace log (null when empty).
  /// Optional: older relays omit it. Envelope seqs are server-wide across
  /// workspaces, so `oldestSeq > 1` alone does not mean this log was pruned.
  final int? oldestSeq;

  /// Envelopes pruned from this workspace's log. `0` (or null on an older
  /// relay) means a from-scratch replay still rebuilds the whole graph;
  /// `> 0` means any destructive `ignoreSnapshot` rebuild must refuse rather
  /// than wipe a valid restored snapshot (TS `isServerLogComplete`).
  final int? prunedEnvelopeCount;

  /// Archived pre-v4 envelopes awaiting member-client import + v4
  /// re-checkpoint (`legacyEnvelopeCount` in `SnapshotMeta`). `0` (or omitted
  /// by an older relay) means no archive is pending.
  final int legacyEnvelopeCount;

  /// Highest server seq in the pre-v4 archive. Clients whose `cursorSeq`
  /// already covers it skip the archive import.
  final int legacyMaxSeq;

  /// Newest server-assigned envelope seq (null when omitted by an older
  /// relay). Below the local cursor with an unchanged `restoreEpoch` signals
  /// a rewound relay log.
  final int? latestSeq;

  /// Whether a from-seq-0 wipe rebuild can still rebuild the full graph.
  bool get isServerLogComplete =>
      prunedEnvelopeCount == 0 ||
      (prunedEnvelopeCount == null && (oldestSeq == null || oldestSeq! <= 1));

  factory LatestSnapshotResponse.fromJson(Map<String, dynamic> json) =>
      LatestSnapshotResponse(
        snapshotId: json['snapshotId'] as String?,
        hasSnapshot: json['hasSnapshot'] as bool? ?? false,
        restoreEpoch: (json['restoreEpoch'] as num?)?.toInt() ?? 0,
        upToSeq: (json['upToSeq'] as num?)?.toInt(),
        keyEpoch: (json['keyEpoch'] as num?)?.toInt() ?? 0,
        sealed: json['sealed'] as bool? ?? false,
        storeSchemaVersion: (json['storeSchemaVersion'] as num?)?.toInt(),
        oldestSeq: (json['oldestSeq'] as num?)?.toInt(),
        prunedEnvelopeCount: (json['prunedEnvelopeCount'] as num?)?.toInt(),
        legacyEnvelopeCount: (json['legacyEnvelopeCount'] as num?)?.toInt() ?? 0,
        legacyMaxSeq: (json['legacyMaxSeq'] as num?)?.toInt() ?? 0,
        latestSeq: (json['latestSeq'] as num?)?.toInt(),
      );
}

/// One archived pre-v4 envelope with its server-assigned [seq]
/// (`LegacyCatchUpEntry` in `packages/sync/src/types.ts`).
class LegacyCatchUpEntry extends LegacyEnvelopeInput {
  const LegacyCatchUpEntry({
    required this.seq,
    required super.id,
    required super.workspaceId,
    required super.actorId,
    required super.deviceId,
    required super.hlc,
    required super.timestamp,
    required super.opType,
    required super.affectedNodeIds,
    required super.payload,
    super.keyEpoch,
    super.client,
  });

  final int seq;

  factory LegacyCatchUpEntry.fromJson(Map<String, dynamic> json) {
    final base = LegacyEnvelopeInput.fromJson(json);
    final seq = json['seq'];
    if (seq is! int || seq < 1) {
      throw FormatException('Legacy catch-up entry has an invalid seq', json['id']);
    }
    return LegacyCatchUpEntry(
      seq: seq,
      id: base.id,
      workspaceId: base.workspaceId,
      keyEpoch: base.keyEpoch,
      actorId: base.actorId,
      deviceId: base.deviceId,
      client: base.client,
      hlc: base.hlc,
      timestamp: base.timestamp,
      opType: base.opType,
      affectedNodeIds: base.affectedNodeIds,
      payload: base.payload,
    );
  }
}

/// Response body for `POST /api/relay/v2/legacy-catch-up` (WIRE.md).
class LegacyCatchUpResponse {
  const LegacyCatchUpResponse({
    required this.envelopes,
    required this.nextAfterSeq,
    required this.hasMore,
    this.totalRemaining = 0,
  });

  final List<LegacyCatchUpEntry> envelopes;
  final int? nextAfterSeq;
  final bool hasMore;
  final int totalRemaining;

  factory LegacyCatchUpResponse.fromJson(Map<String, dynamic> json) =>
      LegacyCatchUpResponse(
        envelopes: (json['envelopes'] as List<dynamic>? ?? const [])
            .map((e) => LegacyCatchUpEntry.fromJson(e as Map<String, dynamic>))
            .toList(),
        nextAfterSeq: (json['nextAfterSeq'] as num?)?.toInt(),
        hasMore: json['hasMore'] as bool? ?? false,
        totalRemaining: (json['totalRemaining'] as num?)?.toInt() ?? 0,
      );
}
