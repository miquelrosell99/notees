import '../../core/constants/system.dart';
import '../../core/utils/uuid7.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_payloads.dart';

const defaultTableColumns = 3;
const minTableColumns = 1;
const maxTableColumns = 20;

int? parseTableColumnCount(String source) {
  final trimmed = source.trim();
  if (trimmed.isEmpty) return null;
  final match = RegExp(r'^[+-]?\d+').firstMatch(trimmed);
  if (match == null) return null;
  final parsed = int.tryParse(match.group(0)!);
  if (parsed == null) return null;
  return parsed.clamp(minTableColumns, maxTableColumns);
}

int tableColumnCount(Iterable<int> rowCellCounts) {
  final first = rowCellCounts.firstOrNull ?? 1;
  return first < minTableColumns ? minTableColumns : first;
}

typedef TableEmit =
    Future<void> Function(
      String opType,
      Map<String, dynamic> payload,
      List<String> affectedNodeIds,
    );

class CreatedTable {
  const CreatedTable({
    required this.containerId,
    required this.rowId,
    required this.firstCellId,
  });

  final String containerId;
  final String rowId;
  final String firstCellId;
}

class TableGridService {
  const TableGridService({required this.cache, required this.emit});

  final NodeCacheRepository cache;
  final TableEmit emit;

  Future<String> ensureFamily() async {
    const classId = SystemClassUuids.table;
    if (await cache.getByUuid(classId) == null) {
      await emit(
        'class.create',
        OperationPayloads.classCreate(
          classId: classId,
          name: 'Table',
          icon: 'mdiTable',
          parentlessRole: 'block',
        ),
        [classId],
      );
    }
    return classId;
  }

  Future<CreatedTable> createTable(
    String parentId, {
    int columnCount = defaultTableColumns,
    String Function()? newId,
  }) async {
    final classId = await ensureFamily();
    final mint = newId ?? Uuid7.generate;
    final containerId = mint();
    final rowId = mint();
    final count = columnCount.clamp(minTableColumns, maxTableColumns);
    final cellIds = List.generate(count, (_) => mint());
    await _create(containerId, parentId: parentId, classIds: [classId]);
    await _create(rowId, parentId: containerId);
    String? previousCellId;
    for (final cellId in cellIds) {
      await _create(cellId, parentId: rowId, afterId: previousCellId);
      previousCellId = cellId;
    }
    return CreatedTable(
      containerId: containerId,
      rowId: rowId,
      firstCellId: cellIds.first,
    );
  }

  Future<String> addRow(String containerId, {String Function()? newId}) async {
    final rows = await cache.getChildren(containerId);
    final count = tableColumnCount(
      rows.isEmpty
          ? const <int>[]
          : [(await cache.getChildren(rows.first.uuid)).length],
    );
    final mint = newId ?? Uuid7.generate;
    final rowId = mint();
    await _create(rowId, parentId: containerId);
    String? previousCellId;
    for (var index = 0; index < count; index++) {
      final cellId = mint();
      await _create(cellId, parentId: rowId, afterId: previousCellId);
      previousCellId = cellId;
    }
    return rowId;
  }

  Future<void> addColumn(String containerId) async {
    for (final row in await cache.getChildren(containerId)) {
      await _create(Uuid7.generate(), parentId: row.uuid);
    }
  }

  Future<void> deleteLastRow(String containerId) async {
    final rows = await cache.getChildren(containerId);
    if (rows.isEmpty) return;
    final row = rows.last;
    await emit(
      'object.delete',
      OperationPayloads.objectDelete(objectId: row.uuid),
      [row.uuid, containerId],
    );
  }

  Future<void> deleteLastColumn(String containerId) async {
    final rows = await cache.getChildren(containerId);
    if (rows.isEmpty) return;
    final firstCells = await cache.getChildren(rows.first.uuid);
    final columnIndex = tableColumnCount([firstCells.length]) - 1;
    for (final row in rows) {
      final cells = await cache.getChildren(row.uuid);
      if (columnIndex >= cells.length) continue;
      final cell = cells[columnIndex];
      await emit(
        'object.delete',
        OperationPayloads.objectDelete(objectId: cell.uuid),
        [cell.uuid, row.uuid],
      );
    }
  }

  Future<void> _create(
    String objectId, {
    required String parentId,
    String? afterId,
    List<String> classIds = const [],
  }) => emit(
    'object.create',
    OperationPayloads.objectCreate(
      objectId: objectId,
      parentId: parentId,
      afterId: afterId,
      isEmbedded: true,
      classIds: classIds,
      contentAst: const [],
    ),
    [objectId, parentId],
  );
}
