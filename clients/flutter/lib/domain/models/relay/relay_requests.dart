import './operation_envelope.dart';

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

  factory CatchUpResponse.fromJson(Map<String, dynamic> json) => CatchUpResponse(
        envelopes: (json['envelopes'] as List<dynamic>? ?? const [])
            .map((e) => WireEnvelope.fromJson(e as Map<String, dynamic>))
            .toList(),
        nextAfterSeq: (json['nextAfterSeq'] as num?)?.toInt(),
        hasMore: json['hasMore'] as bool? ?? false,
        restoreEpoch: (json['restoreEpoch'] as num?)?.toInt() ?? 0,
        totalRemaining: (json['totalRemaining'] as num?)?.toInt() ?? 0,
      );
}

/// Response body for `GET /api/relay/v2/snapshot` (metadata only — the blob
/// is served as a raw binary body by `GET /api/relay/v2/snapshot/data`).
class LatestSnapshotResponse {
  const LatestSnapshotResponse({
    required this.snapshotId,
    required this.hasSnapshot,
    required this.restoreEpoch,
    this.upToSeq,
    this.keyEpoch = 0,
    this.sealed = false,
    this.oldestSeq,
    this.prunedEnvelopeCount,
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

  /// Oldest surviving envelope seq in the workspace log (null when empty).
  /// Optional: older relays omit it. Envelope seqs are server-wide across
  /// workspaces, so `oldestSeq > 1` alone does not mean this log was pruned.
  final int? oldestSeq;

  /// Envelopes pruned from this workspace's log. `0` (or null on an older
  /// relay) means a from-scratch replay still rebuilds the whole graph;
  /// `> 0` means any destructive `ignoreSnapshot` rebuild must refuse rather
  /// than wipe a valid restored snapshot (TS `isServerLogComplete`).
  final int? prunedEnvelopeCount;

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
        oldestSeq: (json['oldestSeq'] as num?)?.toInt(),
        prunedEnvelopeCount: (json['prunedEnvelopeCount'] as num?)?.toInt(),
      );
}
