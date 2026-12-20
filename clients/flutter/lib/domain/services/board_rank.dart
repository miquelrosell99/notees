import '../../data/models/node.dart';
import '../../data/models/property.dart';
import 'collection_sort.dart';

const boardRankStep = 1024;

double? finiteRankOf(dynamic value) {
  if (value is! num || !value.isFinite) return null;
  return value.toDouble();
}

double assertWritableRank(double rank) {
  if (!rank.isFinite) throw StateError('Board rank must be finite');
  return rank;
}

double? midpointRank(double? afterRank, double? beforeRank) {
  if (afterRank == null && beforeRank == null) return boardRankStep.toDouble();
  if (afterRank == null) {
    final rank = beforeRank! - boardRankStep;
    return rank.isFinite && rank != beforeRank ? rank : null;
  }
  if (beforeRank == null) {
    final rank = afterRank + boardRankStep;
    return rank.isFinite && rank != afterRank ? rank : null;
  }
  if (beforeRank <= afterRank) return null;
  final midpoint = afterRank + (beforeRank - afterRank) / 2;
  if (!midpoint.isFinite || midpoint == afterRank || midpoint == beforeRank) {
    return null;
  }
  return midpoint;
}

List<double> rebalancedRanks(int count) => [
  for (var index = 0; index < count; index++)
    assertWritableRank((index + 1) * boardRankStep.toDouble()),
];

int compareBoardNodes(Node a, Node b, String rankSchemaId) {
  final rankA = finiteRankOf(a.properties[rankSchemaId]);
  final rankB = finiteRankOf(b.properties[rankSchemaId]);
  if (rankA != null && rankB != null) {
    if (rankA != rankB) return rankA.compareTo(rankB);
    return a.uuid.compareTo(b.uuid);
  }
  if (rankA != null) return -1;
  if (rankB != null) return 1;
  final created = (a.createDate ?? '').compareTo(b.createDate ?? '');
  return created != 0 ? created : a.uuid.compareTo(b.uuid);
}

class BoardPropertyWrite {
  const BoardPropertyWrite.set(
    this.objectId,
    this.schemaId,
    this.value, {
    this.idx = 0,
  }) : unset = false;

  const BoardPropertyWrite.unset(this.objectId, this.schemaId, {this.idx = 0})
    : value = null,
      unset = true;

  final String objectId;
  final String schemaId;
  final dynamic value;
  final int idx;
  final bool unset;
}

class BoardMovePlan {
  const BoardMovePlan({required this.writes, this.notice});

  final List<BoardPropertyWrite> writes;
  final String? notice;

  bool get isNoop => writes.isEmpty;
}

String? boardOptionIdOf(Node node, Property schema) {
  final authored = collectionValues(node.properties[schema.uuid]);
  final values = authored.isEmpty
      ? collectionValues(schema.defaultValue)
      : authored;
  for (final value in values) {
    if (value is! String) continue;
    for (final option in schema.options) {
      if (value == option.uuid || value == option.name) return option.uuid;
    }
  }
  return null;
}

BoardMovePlan planBoardMove({
  required List<Node> nodes,
  required String draggedId,
  required Property groupSchema,
  required String? targetGroupId,
  required int? targetIndex,
  required String? rankSchemaId,
}) {
  final dragged = nodes.where((node) => node.uuid == draggedId).firstOrNull;
  if (dragged == null) {
    return const BoardMovePlan(writes: [], notice: 'The card moved away.');
  }
  final sourceGroupId = boardOptionIdOf(dragged, groupSchema);
  final sameGroup = sourceGroupId == targetGroupId;
  final writes = <BoardPropertyWrite>[];
  if (!sameGroup) {
    if (targetGroupId == null) {
      writes.add(BoardPropertyWrite.unset(draggedId, groupSchema.uuid));
    } else if (groupSchema.multi || groupSchema.type == 'multi_select') {
      final existing = collectionValues(dragged.properties[groupSchema.uuid]);
      final next = <dynamic>[
        ...existing.where((value) => value != targetGroupId),
        targetGroupId,
      ];
      writes.add(BoardPropertyWrite.set(draggedId, groupSchema.uuid, next));
    } else {
      writes.add(
        BoardPropertyWrite.set(draggedId, groupSchema.uuid, targetGroupId),
      );
    }
  }
  if (rankSchemaId == null) {
    return BoardMovePlan(
      writes: writes,
      notice: sameGroup
          ? 'Automatic order is the collection order. Enable Ranked to reorder within a column.'
          : null,
    );
  }
  if (targetGroupId == null) {
    writes.add(BoardPropertyWrite.unset(draggedId, rankSchemaId));
    return BoardMovePlan(writes: writes);
  }

  final targetItems = nodes.where((node) {
    if (node.uuid == draggedId) return false;
    return boardOptionIdOf(node, groupSchema) == targetGroupId;
  }).toList()..sort((a, b) => compareBoardNodes(a, b, rankSchemaId));
  final clampedIndex = (targetIndex ?? targetItems.length).clamp(
    0,
    targetItems.length,
  );
  final previousRank = clampedIndex == 0
      ? null
      : finiteRankOf(targetItems[clampedIndex - 1].properties[rankSchemaId]);
  final nextRank = clampedIndex >= targetItems.length
      ? null
      : finiteRankOf(targetItems[clampedIndex].properties[rankSchemaId]);
  final rankedCount = targetItems
      .where((node) => finiteRankOf(node.properties[rankSchemaId]) != null)
      .length;
  final allocation = rankedCount == 0
      ? boardRankStep.toDouble()
      : midpointRank(previousRank, nextRank);
  if (allocation != null) {
    writes.add(BoardPropertyWrite.set(draggedId, rankSchemaId, allocation));
    return BoardMovePlan(writes: writes);
  }

  final reordered = targetItems.toList()..insert(clampedIndex, dragged);
  final ranks = rebalancedRanks(reordered.length);
  for (var index = 0; index < reordered.length; index++) {
    final node = reordered[index];
    if (node.uuid == draggedId) continue;
    writes.add(BoardPropertyWrite.set(node.uuid, rankSchemaId, ranks[index]));
  }
  writes.add(
    BoardPropertyWrite.set(draggedId, rankSchemaId, ranks[clampedIndex]),
  );
  return BoardMovePlan(writes: writes);
}
