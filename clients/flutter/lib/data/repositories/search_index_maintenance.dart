import 'dart:convert';

import 'package:sqflite_sqlcipher/sqflite.dart';

import '../../core/constants/system.dart';
import '../../core/utils/search_index_builder.dart';
import '../../core/utils/ast_stringifier.dart';
import '../../core/utils/node_display_name.dart';
import '../models/node.dart';

const int searchRebuildChunkSize = 500;

Node searchNodeFromCacheRow(Map<String, Object?> row) {
  final rawName = (row['name'] as String?) ?? '';
  var name = rawName;
  if (rawName.trimLeft().startsWith('[')) {
    try {
      name = jsonEncode(
        unwrapCrdtContentAst(jsonDecode(rawName) as List<dynamic>),
      );
    } catch (_) {
      name = rawName;
    }
  }
  final classIds = (jsonDecode(row['classes_uuid'] as String? ?? '[]') as List<dynamic>)
      .cast<String>();
  return Node(
    id: 0,
    uuid: row['uuid'] as String,
    name: name,
    displayName: deriveDisplayName(name),
    icon: row['icon'] as String?,
    color: row['color'] as String?,
    parentUuid: row['parent_uuid'] as String?,
    sequence: (row['sequence'] as num?)?.toDouble() ?? 0.0,
    position: row['position'] as String?,
    isPage: (row['is_page'] as int? ?? 0) == 1,
    isTask: classIds.contains(SystemClassUuids.task),
    isDaily: classIds.contains(SystemClassUuids.day),
    isMonthly: classIds.contains(SystemClassUuids.month),
    isYearly: classIds.contains(SystemClassUuids.year),
    isTable: classIds.contains(SystemClassUuids.table),
    isAsset: classIds.contains(SystemClassUuids.asset),
    isComment: classIds.contains(SystemClassUuids.comment),
    isDeleted: (row['is_deleted'] as int? ?? 0) == 1,
    isArchived: (row['is_archived'] as int? ?? 0) == 1,
    classesUuid: classIds,
    properties: const {},
  );
}

Node decodeCachedNodeRow(Map<String, Object?> row) {
  final payload = row['payload'] as String;
  return Node.fromJson(jsonDecode(payload) as Map<String, dynamic>);
}

String inClauseForCount(int count) =>
    List<String>.filled(count, '?').join(', ');

List<List<T>> chunkList<T>(List<T> items, int size) {
  final out = <List<T>>[];
  for (var i = 0; i < items.length; i += size) {
    final end = i + size < items.length ? i + size : items.length;
    out.add(items.sublist(i, end));
  }
  return out;
}

Future<void> deleteFtsRowsForUuidsInTxn(
  DatabaseExecutor txn,
  List<String> uuids, {
  int idBatchSize = 400,
}) async {
  if (uuids.isEmpty) return;
  final docids = <int>[];
  for (final batch in chunkList(uuids, idBatchSize)) {
    final ph = inClauseForCount(batch.length);
    final rows = await txn.rawQuery(
      'SELECT docid FROM search_index_fts_docid WHERE node_id IN ($ph)',
      batch,
    );
    for (final r in rows) {
      docids.add(r['docid'] as int);
    }
    await txn.rawDelete(
      'DELETE FROM search_index_fts_docid WHERE node_id IN ($ph)',
      batch,
    );
  }
  for (final batch in chunkList(docids, idBatchSize)) {
    final ph = inClauseForCount(batch.length);
    await txn.rawDelete(
      'DELETE FROM search_index_fts WHERE rowid IN ($ph)',
      batch,
    );
  }
}

Future<void> indexNodesInSearchTxn(
  DatabaseExecutor txn,
  List<Node> nodes, {
  int idBatchSize = 400,
  bool skipDelete = false,
}) async {
  if (nodes.isEmpty) return;
  final uuids = [for (final n in nodes) n.uuid];
  if (!skipDelete) {
    for (final batch in chunkList(uuids, idBatchSize)) {
      await txn.rawDelete(
        'DELETE FROM search_index WHERE node_uuid IN (${inClauseForCount(batch.length)})',
        batch,
      );
    }
  }

  final batch = txn.batch();
  for (final node in nodes) {
    if (node.isDeleted || node.isArchived) continue;
    for (final row in buildSearchIndexRows(node)) {
      batch.insert('search_index', row.toMap());
    }
  }
  await batch.commit(noResult: true);

  final liveNodes = [
    for (final node in nodes)
      if (!node.isDeleted && !node.isArchived) node,
  ];
  if (!skipDelete) {
    await deleteFtsRowsForUuidsInTxn(txn, uuids, idBatchSize: idBatchSize);
  }
  if (liveNodes.isEmpty) return;
  if (liveNodes.length < 8) {
    for (final node in liveNodes) {
      final docid = await txn.insert('search_index_fts', {
        'content': searchPlaintextFor(node),
      });
      await txn.insert('search_index_fts_docid', {
        'node_id': node.uuid,
        'docid': docid,
      });
    }
    return;
  }
  for (final slice in chunkList(liveNodes, 500)) {
    final ftsBatch = txn.batch();
    for (final node in slice) {
      ftsBatch.insert('search_index_fts', {'content': searchPlaintextFor(node)});
    }
    final docids = await ftsBatch.commit();
    final mapBatch = txn.batch();
    for (var i = 0; i < slice.length; i++) {
      mapBatch.insert('search_index_fts_docid', {
        'node_id': slice[i].uuid,
        'docid': (docids[i] as num).toInt(),
      });
    }
    await mapBatch.commit(noResult: true);
  }
}

Future<void> rebuildSearchIndexesInTxn(DatabaseExecutor txn) async {
  await txn.delete('search_index');
  await txn.delete('search_index_fts');
  await txn.delete('search_index_fts_docid');
  var offset = 0;
  for (;;) {
    final rows = await txn.query(
      'node_cache',
      where: 'is_deleted = 0',
      limit: searchRebuildChunkSize,
      offset: offset,
    );
    if (rows.isEmpty) break;
    final nodes = [for (final row in rows) searchNodeFromCacheRow(row)];
    await indexNodesInSearchTxn(txn, nodes, skipDelete: true);
    offset += rows.length;
    if (rows.length < searchRebuildChunkSize) break;
  }
}
