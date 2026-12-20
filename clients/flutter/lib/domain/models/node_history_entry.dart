import 'relay/hlc.dart';

class NodeHistoryEntry {
  const NodeHistoryEntry({
    required this.id,
    required this.sequence,
    required this.actorId,
    required this.opType,
    required this.payload,
    required this.hlc,
    required this.timestamp,
    required this.isLocal,
  });

  final String id;
  final int sequence;
  final String actorId;
  final String opType;
  final Map<String, dynamic> payload;
  final Hlc hlc;
  final DateTime timestamp;
  final bool isLocal;

  List<Map<String, dynamic>>? get contentSnapshot {
    if (opType != 'object.create' && opType != 'object.update') return null;
    final raw = payload['contentAst'];
    if (raw is! List) return null;
    return raw.map((token) => (token as Map).cast<String, dynamic>()).toList();
  }
}
