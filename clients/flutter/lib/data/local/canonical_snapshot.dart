import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:sqflite_sqlcipher/sqflite.dart';

import 'canonical_manifest_v1.dart';

/// Canonical checkpoint image contract (`storeSchemaVersion = 1`).
///
/// Pinned against `packages/protocol/conformance/snapshot/manifest-v1.json`
/// (embedded as [canonicalManifestV1Base64]; `test/canonical_snapshot_test.dart`
/// asserts byte-equality with the monorepo file).
const int canonicalSnapshotFormatVersion = 1;
const int canonicalStoreSchemaVersion = 45;

String get canonicalManifestV1Json => utf8.decode(base64Decode(canonicalManifestV1Base64));

final RegExp _semanticAppMetaRe = RegExp(r'^workspace:[^:]+:activeKeyEpoch$');
final RegExp _identRe = RegExp(r'^[a-z_][a-z0-9_]*$');
final RegExp _isoInstantRe = RegExp(
  r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$',
);
const Set<String> _excludedTables = {
  'local_op_log',
  'sync_state',
  'search_index',
  'search_index_docid',
  'node_stats',
  'pending_dependency',
};

Map<String, dynamic> loadCanonicalManifest() =>
    jsonDecode(canonicalManifestV1Json) as Map<String, dynamic>;

String quoteIdent(String name) {
  if (!_identRe.hasMatch(name)) throw ArgumentError('unsafe SQL identifier: $name');
  return '"$name"';
}

Future<void> createCanonicalSchema(Database db) async {
  final manifest = loadCanonicalManifest();
  await db.execute('PRAGMA user_version = ${manifest['storeSchemaVersion']}');
  for (final table in manifest['tables'] as List<dynamic>) {
    final ddl = (table as Map<String, dynamic>)['ddl'] as String;
    await db.execute(ddl.replaceFirst('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS '));
  }
}

/// Cheap metadata + 100-byte header gate run BEFORE opening or wiping anything.
String? canonicalHeaderRejectionReason(Uint8List header, int? storeSchemaVersion) {
  if (storeSchemaVersion == null) {
    return 'pre-canonical checkpoint (no storeSchemaVersion) — refusing to restore';
  }
  if (storeSchemaVersion != canonicalSnapshotFormatVersion) {
    return 'snapshot declares storeSchemaVersion $storeSchemaVersion '
        '(this client supports $canonicalSnapshotFormatVersion) — refusing to restore';
  }
  const magic = 'SQLite format 3';
  if (header.length < 100) return 'decrypted snapshot is shorter than a SQLite header';
  for (var i = 0; i < magic.length; i++) {
    if (header[i] != magic.codeUnitAt(i)) {
      return 'decrypted snapshot lacks the SQLite database header magic';
    }
  }
  final userVersion = ByteData.sublistView(header, 60, 64).getUint32(0);
  if (userVersion != canonicalStoreSchemaVersion) {
    return 'snapshot image declares user_version $userVersion, expected $canonicalStoreSchemaVersion';
  }
  return null;
}

Future<Map<String, List<String>>> _readTables(DatabaseExecutor db) async {
  final masters = await db.rawQuery("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  final out = <String, List<String>>{};
  for (final row in masters) {
    final name = row['name'] as String;
    if (name.startsWith('sqlite_') || name.startsWith('search_index') || _excludedTables.contains(name)) {
      continue;
    }
    final cols = await db.rawQuery('PRAGMA table_info(${quoteIdent(name)})');
    out[name] = [for (final c in cols) c['name'] as String];
  }
  return out;
}

/// Returns a refusal reason, or null when [db] is a pure canonical image.
Future<String?> verifyCanonicalConnection(DatabaseExecutor db) async {
  final manifest = loadCanonicalManifest();
  final versionRows = await db.rawQuery('PRAGMA user_version');
  final version = (versionRows.first.values.first as num).toInt();
  if (version != manifest['storeSchemaVersion']) {
    return 'canonical snapshot format v${manifest['formatVersion']} requires store '
        'user_version ${manifest['storeSchemaVersion']} (image declares $version)';
  }
  final actual = await _readTables(db);
  final expectedNames = <String>{};
  for (final table in manifest['tables'] as List<dynamic>) {
    final spec = table as Map<String, dynamic>;
    final name = spec['name'] as String;
    expectedNames.add(name);
    final expectedCols = (spec['columns'] as List<dynamic>).cast<String>();
    final found = actual[name];
    if (found == null) return 'snapshot is missing canonical table "$name"';
    if (found.length != expectedCols.length || !List.generate(found.length, (i) => found[i] == expectedCols[i]).every((x) => x)) {
      return 'snapshot table "$name" columns [${found.join(', ')}] do not match canonical [${expectedCols.join(', ')}]';
    }
  }
  final extra = actual.keys.where((k) => !expectedNames.contains(k)).toList();
  if (extra.isNotEmpty) return 'snapshot carries non-canonical table(s): ${extra.join(', ')}';
  for (final table in ['quarantined_envelope', 'pending_dependency', 'local_op_log', 'sync_state']) {
    final exists = await db.rawQuery("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    if (exists.isEmpty) continue;
    final count = (await db.rawQuery('SELECT COUNT(*) AS n FROM ${quoteIdent(table)}')).first['n'] as int;
    if (count > 0) return 'snapshot carries $count row(s) in non-checkpoint table "$table"';
  }
  final keys = await db.rawQuery('SELECT key FROM app_meta');
  for (final row in keys) {
    final key = row['key'] as String;
    if (!_semanticAppMetaRe.hasMatch(key)) return 'snapshot app_meta carries non-semantic key "$key"';
  }
  return null;
}

Map<String, Object?> _fromLocalNodeUuid(Map<String, Object?> row) => {
      for (final e in row.entries)
        if (e.key != 'node_uuid') e.key: e.value,
      'node_id': row['node_uuid'],
    };

Map<String, Object?> _toLocalNodeUuid(Map<String, Object?> row) => {
      for (final e in row.entries)
        if (e.key != 'node_id') e.key: e.value,
      'node_uuid': row['node_id'],
    };

Future<bool> _tableExists(DatabaseExecutor db, String table) async =>
    (await db.rawQuery("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table])).isNotEmpty;

Future<Set<String>> _columnsOf(DatabaseExecutor db, String table) async =>
    {for (final r in await db.rawQuery('PRAGMA table_info(${quoteIdent(table)})')) r['name'] as String};

Future<List<Map<String, Object?>>> _localTableExistsRows(
  DatabaseExecutor local,
  String table,
  List<String> cols, {
  String? where,
  List<Object?>? args,
}) async {
  if (!await _tableExists(local, table)) return const [];
  final available = await _columnsOf(local, table);
  if (!cols.every(available.contains)) {
    final missing = cols.where((c) => !available.contains(c)).toList();
    throw StateError('local table $table lacks canonical column(s): ${missing.join(', ')}');
  }
  final colSql = cols.map(quoteIdent).join(', ');
  return local.rawQuery('SELECT $colSql FROM ${quoteIdent(table)}${where ?? ''}', args);
}

/// Populate a fresh canonical [buildDb] from Flutter's local projection in [local].
Future<void> populateCanonicalSnapshot(Database buildDb, DatabaseExecutor local, String workspaceId) async {
  final manifest = loadCanonicalManifest();
  await buildDb.transaction((txn) async {
    for (final table in manifest['tables'] as List<dynamic>) {
      final spec = table as Map<String, dynamic>;
      final name = spec['name'] as String;
      final cols = (spec['columns'] as List<dynamic>).cast<String>();
      if (name == 'quarantined_envelope') continue;

      if (name == 'app_meta') {
        final rotations = await local.rawQuery(
          "SELECT payload, actor_id, hlc_physical, hlc_logical FROM relay_operations "
          "WHERE workspace_id = ? AND op_type = 'workspace.key.rotate' ORDER BY rowid DESC",
          [workspaceId],
        );
        String? marker;
        for (final row in rotations) {
          final payload = jsonDecode(row['payload'] as String) as Map<String, dynamic>;
          final epoch = (payload['newEpoch'] as num).toInt();
          marker = jsonEncode({
            'epoch': epoch,
            'reason': payload['reason'],
            'actorId': row['actor_id'],
            'hlc': {'physical': row['hlc_physical'], 'logical': row['hlc_logical']},
          });
          break;
        }
        marker ??= (await local.rawQuery(
          'SELECT value FROM sync_state WHERE key = ?',
          ['workspace_key_epoch_marker.$workspaceId'],
        ))
            .firstOrNull?['value'] as String?;
        if (marker != null) {
          await txn.insert('app_meta', {'key': 'workspace:$workspaceId:activeKeyEpoch', 'value': marker});
        }
        continue;
      }

      if (name == 'applied_envelope') {
        final rows = await local.rawQuery(
          'SELECT id, timestamp FROM relay_operations ORDER BY rowid ASC',
        );
        var seq = 0;
        final batch = txn.batch();
        for (final row in rows) {
          seq += 1;
          batch.insert('applied_envelope', {'id': row['id'], 'seq': seq, 'applied_at': row['timestamp']});
        }
        await batch.commit(noResult: true);
        continue;
      }

      final batch = txn.batch();
      void insertRows(Iterable<Map<String, Object?>> rows) {
        for (final row in rows) {
          batch.insert(name, row);
        }
      }

      switch (name) {
        case 'node':
          final parentRoles = <String, Object?>{
            if (await _tableExists(local, 'class_cache'))
              for (final r in await local.rawQuery('SELECT uuid, parentless_role FROM class_cache'))
                r['uuid'] as String: r['parentless_role'],
          };
          final classOrders = <String, String>{
            if ((await _columnsOf(local, 'node_cache')).contains('class_order'))
              for (final r in await local.rawQuery('SELECT uuid, class_order FROM node_cache WHERE class_order IS NOT NULL'))
                r['uuid'] as String: r['class_order'] as String,
          };
          final rows = await local.rawQuery('SELECT * FROM node_cache ORDER BY uuid');
          for (final row in rows) {
            final payload = jsonDecode(row['payload'] as String) as Map<String, dynamic>;
            final isDeleted = (row['is_deleted'] as int? ?? 0) == 1;
            final isArchived = (row['is_archived'] as int? ?? 0) == 1;
            final uuid = row['uuid'] as String;
            batch.insert('node', {
              'id': uuid,
              'workspace_id': workspaceId,
              'is_class': row['is_class'] ?? 0,
              'is_embedded': row['is_embedded'] ?? 1,
              'parent_id': row['parent_uuid'],
              'class_ids': row['classes_uuid'] ?? '[]',
              'class_order': classOrders[uuid] ?? '[]',
              'tag_ids': row['tag_ids'] ?? '[]',
              'name': row['title'],
              'content': row['name'] as String? ?? '[]',
              'icon': payload['icon'],
              'color': payload['color'],
              'cover_asset_id': row['cover_asset_id'],
              'banner_asset_id': row['banner_asset_id'],
              'aliased_node_id': row['aliased_node_id'],
              'description': row['description'],
              'list_style': row['list_style'],
              'parentless_role': parentRoles[uuid],
              'is_active': (isDeleted || isArchived) ? 0 : 1,
              'created_at': row['created_at'] ?? payload['create_date'],
              'updated_at': row['updated_at'] ?? row['write_date'],
              'created_by': row['actor_id'],
              'updated_by': row['actor_id'],
              'hlc_physical': row['hlc_physical'] ?? 0,
              'hlc_logical': row['hlc_logical'] ?? 0,
              'actor_id': row['actor_id'],
            });
          }
          break;
        case 'node_child_order':
          final rows = await local.rawQuery(
            'SELECT parent_uuid, uuid, position FROM node_cache '
            'WHERE parent_uuid IS NOT NULL AND position IS NOT NULL ORDER BY parent_uuid, uuid',
          );
          insertRows(rows.map((r) => {
                'parent_id': r['parent_uuid'],
                'child_id': r['uuid'],
                'position': r['position'],
              }));
          break;
        case 'class':
          final rows = await local.rawQuery('SELECT * FROM class_cache ORDER BY uuid');
          insertRows(rows.map((r) => {
                'id': r['uuid'],
                'workspace_id': workspaceId,
                'name': r['name'],
                'icon': r['icon'],
                'color': r['color'],
                'description': r['description'],
                'parentless_role': r['parentless_role'],
                'display_template': r['display_template'],
                'active': r['active'] ?? 1,
                'created_at': r['created_at'],
                'updated_at': r['updated_at'],
              }));
          break;
        case 'class_member_set':
          insertRows(await _localTableExistsRows(
            local,
            'class_member_set',
            ['node_uuid', 'class_id', 'present', 'hlc_physical', 'hlc_logical', 'actor_id'],
            where: ' ORDER BY node_uuid, class_id',
          ).then((rows) => rows.map(_fromLocalNodeUuid)));
          break;
        case 'tag_member_set':
          insertRows(await _localTableExistsRows(
            local,
            'tag_member_set',
            ['node_uuid', 'tag_id', 'present', 'hlc_physical', 'hlc_logical', 'actor_id'],
            where: ' ORDER BY node_uuid, tag_id',
          ).then((rows) => rows.map(_fromLocalNodeUuid)));
          break;
        case 'property_schema':
          final rows = await local.rawQuery('SELECT * FROM property_schema ORDER BY uuid');
          insertRows(rows.map((r) => {
                'id': r['uuid'],
                'workspace_id': workspaceId,
                'name': r['name'],
                'type': r['type'] ?? 'text',
                'multi': r['multi'] ?? 0,
                'icon': r['icon'],
                'scope_class_ids': r['scope_class_ids'],
                'validation_rules': r['validation_rules'],
                'options': r['options'] ?? '[]',
                'target_class_filter': r['class_filter_uuids'] == '[]' ? null : r['class_filter_uuids'],
                'date_precision': r['date_precision'],
                'date_qualified': r['date_qualified'],
                'number_pad': r['number_pad'],
                'number_decimals': r['number_decimals'],
                'number_rounding': r['number_rounding'],
                'display': r['display'],
                'hide_when_empty': (r['hide_when_empty'] as int? ?? 0) == 1 ? 1 : null,
                'default_value': r['default_value'],
                'active': r['active'] ?? 1,
                'created_at': r['created_at'],
                'updated_at': r['updated_at'],
              }));
          break;
        case 'property_value':
          insertRows(await _localTableExistsRows(
            local,
            'property_value',
            ['id', 'node_uuid', 'property_schema_id', 'value', 'idx', 'metadata', 'hlc_physical', 'hlc_logical', 'actor_id'],
            where: ' ORDER BY id',
          ).then((rows) => rows.map(_fromLocalNodeUuid)));
          break;
        case 'property_value_tombstone':
          insertRows(await _localTableExistsRows(
            local,
            'property_value_tombstone',
            ['node_uuid', 'property_schema_id', 'idx', 'hlc_physical', 'hlc_logical', 'actor_id'],
            where: ' ORDER BY node_uuid, property_schema_id, idx',
          ).then((rows) => rows.map(_fromLocalNodeUuid)));
          break;
        case 'property_value_element_tombstone':
          insertRows(await _localTableExistsRows(
            local,
            'property_value_element_tombstone',
            ['element_id', 'node_uuid', 'property_schema_id', 'hlc_physical', 'hlc_logical', 'actor_id'],
            where: ' ORDER BY element_id',
          ).then((rows) => rows.map(_fromLocalNodeUuid)));
          break;
        case 'node_property':
          insertRows(await _localTableExistsRows(
            local,
            'node_property',
            ['node_uuid', 'property_schema_id', 'hlc_physical', 'hlc_logical', 'actor_id'],
            where: ' ORDER BY node_uuid, property_schema_id',
          ).then((rows) => rows.map(_fromLocalNodeUuid)));
          break;
        case 'edge':
          final aliasOf = <String, String?>{
            for (final r in await local.rawQuery('SELECT uuid, aliased_node_id FROM node_cache WHERE aliased_node_id IS NOT NULL'))
              r['uuid'] as String: r['aliased_node_id'] as String?,
          };
          String? resolveAlias(String? target) {
            var current = target;
            final seen = <String>{};
            while (current != null && aliasOf.containsKey(current) && seen.add(current)) {
              current = aliasOf[current];
            }
            return current;
          }
          final rows = await local.rawQuery('SELECT * FROM edge ORDER BY id');
          insertRows(rows.map((r) => {
                'id': r['id'],
                'workspace_id': r['workspace_id'] ?? workspaceId,
                'source_id': r['source_id'],
                'target_id': r['target_id'],
                'resolved_target_id': resolveAlias(r['target_id'] as String?),
                'type': r['type'],
                'verb': r['verb'],
                'metadata': r['metadata'],
                'is_embedded': r['is_embedded'] ?? 0,
                'created_at': r['created_at'],
              }));
          break;
        case 'trash':
          insertRows(await _localTableExistsRows(local, 'trash_root', cols, where: ' ORDER BY node_id'));
          break;
        case 'subtree_capability':
          final prefix = 'subtree_capability.$workspaceId.';
          final rows = await local.rawQuery('SELECT key, value FROM sync_state WHERE key LIKE ? ORDER BY key', ['$prefix%']);
          for (final row in rows) {
            final binding = jsonDecode(row['value'] as String) as Map<String, dynamic>;
            batch.insert('subtree_capability', {
              'workspace_id': workspaceId,
              'key_id': (row['key'] as String).substring(prefix.length),
              'root_node_id': binding['rootNodeId'],
              'role': binding['role'],
              'hlc_physical': binding['hlc']?['physical'] ?? 0,
              'hlc_logical': binding['hlc']?['logical'] ?? 0,
              'actor_id': binding['actorId'],
            });
          }
          break;
        default:
          if (await _tableExists(local, name)) {
            insertRows(await _localTableExistsRows(local, name, cols));
          }
      }
      await batch.commit(noResult: true);
    }
  });
  await buildDb.execute('VACUUM');
}

/// Replace Flutter's local semantic tables from a verified canonical [snap]
/// in ONE transaction. Tables stream from [snap] in bounded chunks and insert
/// in bounded batches — no whole-table Dart lists are retained. Outbox
/// (`relay_outbox`) and sync cursors (`sync_watermark`) are never touched.
Future<void> importCanonicalSnapshot(Database local, Database snap, String workspaceId) async {
  final refusal = await verifyCanonicalConnection(snap);
  if (refusal != null) throw StateError(refusal);
  final remoteWs = {
    for (final r in await snap.rawQuery('SELECT DISTINCT workspace_id FROM node'))
      r['workspace_id'] as String,
  };
  if (remoteWs.length != 1 || !remoteWs.contains(workspaceId)) {
    throw StateError('snapshot image is not a single workspace');
  }

  final manifest = loadCanonicalManifest();
  final manifestTables = [
    for (final t in manifest['tables'] as List<dynamic>)
      (t as Map<String, dynamic>)['name'] as String,
  ];

  const sharedHandledSeparately = {
    'node',
    'node_child_order',
    'class',
    'class_extends',
    'class_hierarchy',
    'class_member_set',
    'tag_member_set',
    'property_schema',
    'class_property',
    'property_value',
    'property_value_tombstone',
    'property_value_element_tombstone',
    'node_property',
    'collection_member',
    'node_asset',
    'trash',
    'app_meta',
    'applied_envelope',
    'quarantined_envelope',
    'subtree_capability',
    'node_link',
    'edge',
  };

  final existsLocal = <String, bool>{};
  final columnsLocal = <String, Set<String>>{};
  for (final table in {
    'node_cache',
    'class_cache',
    'property_schema',
    'class_property',
    'class_member_set',
    'tag_member_set',
    'class_extends',
    'property_value',
    'property_value_tombstone',
    'property_value_element_tombstone',
    'node_property',
    'collection_member',
    'node_asset',
    'trash_root',
    'edge',
    'relay_operations',
    'sync_state',
    ...manifestTables,
  }) {
    final exists = await _tableExists(local, table);
    existsLocal[table] = exists;
    if (exists) columnsLocal[table] = await _columnsOf(local, table);
  }

  Future<void> readSnapChunks(
    String sql,
    List<Object?> args,
    int chunkSize,
    Future<void> Function(List<Map<String, Object?>> chunk) onChunk,
  ) async {
    var offset = 0;
    for (;;) {
      final rows = await snap.rawQuery('$sql LIMIT ? OFFSET ?', [...args, chunkSize, offset]);
      if (rows.isEmpty) break;
      await onChunk(rows);
      offset += rows.length;
      if (rows.length < chunkSize) break;
    }
  }

  await local.transaction((txn) async {
    Future<void> insertMappedChunk(
      String table,
      List<Map<String, Object?>> chunk,
      Map<String, Object?> Function(Map<String, Object?>) map, {
      ConflictAlgorithm? conflictAlgorithm,
      bool filterLocalColumns = false,
    }) async {
      if (chunk.isEmpty || !(existsLocal[table] ?? false)) return;
      final cols = columnsLocal[table];
      for (var i = 0; i < chunk.length; i += 500) {
        final end = i + 500 < chunk.length ? i + 500 : chunk.length;
        final batch = txn.batch();
        for (final raw in chunk.sublist(i, end)) {
          final mapped = map(raw);
          batch.insert(
            table,
            filterLocalColumns && cols != null
                ? {for (final e in mapped.entries) if (cols.contains(e.key)) e.key: e.value}
                : mapped,
            conflictAlgorithm: conflictAlgorithm,
          );
        }
        await batch.commit(noResult: true);
      }
    }


    for (final table in [
      'node_cache',
      'search_index',
      'search_index_fts',
      'search_index_fts_docid',
      'class_cache',
      'property_schema',
      'class_property_edge',
      'node_content_hlc',
      'class_member_set',
      'tag_member_set',
      'class_extends',
      'class_hierarchy',
      'class_property',
      'property_value',
      'property_value_tombstone',
      'property_value_element_tombstone',
      'node_property',
      'collection_member',
      'node_asset',
      'trash_root',
      'workspace_feature',
      'external_ref',
      'external_ref_tombstone',
      'card_review',
      'node_text_crdt',
      'node_text_crdt_state',
      'edge',
      'pending_dependency',
      'quarantined_envelope',
    ]) {
      if (existsLocal[table] ?? await _tableExists(txn, table)) await txn.delete(table);
    }
    if (existsLocal['relay_operations'] ?? false) {
      await txn.delete('relay_operations', where: 'is_local = 0');
    }

    for (final name in manifestTables) {
      if (sharedHandledSeparately.contains(name)) continue;
      await readSnapChunks(
        'SELECT * FROM ${quoteIdent(name)}',
        const [],
        1000,
        (chunk) => insertMappedChunk(name, chunk, (r) => r, filterLocalColumns: true),
      );
    }

    await readSnapChunks('SELECT * FROM node ORDER BY id', const [], 400, (nodeRows) async {
      final ids = [for (final r in nodeRows) r['id'] as String];
      final ph = List.filled(ids.length, '?').join(', ');
      final positions = await snap.rawQuery(
        'SELECT child_id, position FROM node_child_order WHERE child_id IN ($ph)',
        ids,
      );
      final positionByChild = <String, String>{
        for (final r in positions) r['child_id'] as String: r['position'] as String,
      };
      final trashed = await snap.rawQuery(
        'SELECT node_id FROM trash WHERE node_id IN ($ph)',
        ids,
      );
      final trashedIds = {for (final r in trashed) r['node_id'] as String};
      await insertMappedChunk('node_cache', nodeRows, (row) {
        final id = row['id'] as String;
        final isTrashed = trashedIds.contains(id);
        final inactive = (row['is_active'] as int? ?? 1) == 0;
        return {
          'uuid': id,
          'name': row['content'],
          'parent_uuid': row['parent_id'],
          'classes_uuid': row['class_ids'],
          'is_page': row['parent_id'] == null && (row['is_class'] as int? ?? 0) == 0 ? 1 : 0,
          'is_task': 0,
          'is_daily': 0,
          'is_monthly': 0,
          'is_yearly': 0,
          'is_deleted': isTrashed ? 1 : 0,
          'is_archived': !isTrashed && inactive ? 1 : 0,
          'sequence': 0.0,
          'version': 0,
          'write_date': row['updated_at'],
          'payload': jsonEncode({
            'uuid': id,
            'name': row['content'],
            'icon': row['icon'],
            'color': row['color'],
            'create_date': row['created_at'],
            'write_date': row['updated_at'],
            'cover_asset_id': row['cover_asset_id'],
            'banner_asset_id': row['banner_asset_id'],
            'aliased_node_id': row['aliased_node_id'],
            'description': row['description'],
            'list_style': row['list_style'],
            'hlc_physical': row['hlc_physical'],
            'hlc_logical': row['hlc_logical'],
            'actor_id': row['actor_id'],
          }),
          'synced_at': DateTime.now().millisecondsSinceEpoch,
          'title': null,
          'position': positionByChild[id],
          'is_class': row['is_class'],
          'is_embedded': row['is_embedded'],
          'class_order': row['class_order'],
          'tag_ids': row['tag_ids'],
          'hlc_physical': row['hlc_physical'],
          'hlc_logical': row['hlc_logical'],
          'actor_id': row['actor_id'],
          'cover_asset_id': row['cover_asset_id'],
          'banner_asset_id': row['banner_asset_id'],
          'aliased_node_id': row['aliased_node_id'],
          'description': row['description'],
          'list_style': row['list_style'],
        };
      }, conflictAlgorithm: ConflictAlgorithm.replace);
    });

    await readSnapChunks('SELECT * FROM class ORDER BY id', const [], 500, (classes) {
      return insertMappedChunk('class_cache', classes, (r) => {
            'uuid': r['id'],
            'name': r['name'],
            'icon': r['icon'],
            'color': r['color'],
            'description': r['description'],
            'parentless_role': r['parentless_role'],
            'display_template': r['display_template'],
            'extends_uuid': '[]',
            'active': r['active'],
            'created_at': r['created_at'],
            'updated_at': r['updated_at'],
          }, conflictAlgorithm: ConflictAlgorithm.replace);
    });

    await readSnapChunks('SELECT * FROM property_schema ORDER BY id', const [], 500, (schemas) {
      return insertMappedChunk('property_schema', schemas, (r) => {
            'uuid': r['id'],
            'workspace_id': r['workspace_id'],
            'name': r['name'],
            'icon': r['icon'],
            'type': r['type'],
            'multi': r['multi'],
            'is_system': 0,
            'scope': 'global',
            'scope_class_ids': r['scope_class_ids'],
            'validation_rules': r['validation_rules'],
            'hide_when_empty': r['hide_when_empty'] ?? 0,
            'default_value': r['default_value'],
            'class_filter_uuids': r['target_class_filter'] ?? '[]',
            'options': r['options'],
            'date_precision': r['date_precision'],
            'date_qualified': r['date_qualified'],
            'number_pad': r['number_pad'],
            'number_decimals': r['number_decimals'],
            'number_rounding': r['number_rounding'],
            'display': r['display'],
            'active': r['active'],
            'created_at': r['created_at'],
            'updated_at': r['updated_at'],
          }, conflictAlgorithm: ConflictAlgorithm.replace);
    });

    Map<String, Object?> identity(Map<String, Object?> r) => r;

    Future<void> copyMapped(
      String snapTable,
      String localTable,
      String orderBy,
      Map<String, Object?> Function(Map<String, Object?>) map,
    ) {
      return readSnapChunks(
        'SELECT * FROM ${quoteIdent(snapTable)}$orderBy',
        const [],
        1000,
        (chunk) => insertMappedChunk(localTable, chunk, map, conflictAlgorithm: ConflictAlgorithm.replace),
      );
    }

    await copyMapped('class_property', 'class_property', ' ORDER BY class_id, property_schema_id', (r) => {
          'class_id': r['class_id'],
          'property_schema_id': r['property_schema_id'],
          'active': r['active'],
          'pinned': r['pinned'],
          'show_in_node_rows': r['show_in_node_rows'],
          'hlc_physical': r['hlc_physical'],
          'hlc_logical': r['hlc_logical'],
          'actor_id': r['actor_id'],
        });
    await copyMapped('class_member_set', 'class_member_set', ' ORDER BY node_id, class_id', _toLocalNodeUuid);
    await copyMapped('tag_member_set', 'tag_member_set', '', _toLocalNodeUuid);
    await copyMapped('class_extends', 'class_extends', ' ORDER BY class_id, parent_class_id', identity);
    await copyMapped('property_value', 'property_value', ' ORDER BY id', _toLocalNodeUuid);
    await copyMapped('property_value_tombstone', 'property_value_tombstone', ' ORDER BY node_id, property_schema_id, idx', _toLocalNodeUuid);
    await copyMapped('property_value_element_tombstone', 'property_value_element_tombstone', ' ORDER BY element_id', _toLocalNodeUuid);
    await copyMapped('node_property', 'node_property', ' ORDER BY node_id, property_schema_id', _toLocalNodeUuid);
    await copyMapped('collection_member', 'collection_member', ' ORDER BY collection_id, object_id', identity);
    await copyMapped('node_asset', 'node_asset', ' ORDER BY node_id, asset_id', identity);
    await copyMapped('trash', 'trash_root', ' ORDER BY node_id', identity);

    await readSnapChunks('SELECT * FROM edge ORDER BY id', const [], 500, (edges) {
      return insertMappedChunk('edge', edges, (r) => {
            'id': r['id'],
            'workspace_id': r['workspace_id'],
            'source_id': r['source_id'],
            'target_id': r['resolved_target_id'] ?? r['target_id'],
            'type': r['type'],
            'verb': r['verb'],
            'metadata': r['metadata'],
            'is_embedded': r['is_embedded'],
            'created_at': r['created_at'],
          });
    });

    final appMeta = await snap.rawQuery('SELECT key, value FROM app_meta ORDER BY key');
    for (final row in appMeta) {
      final key = row['key'] as String;
      if (key == 'workspace:$workspaceId:activeKeyEpoch' && (existsLocal['sync_state'] ?? false)) {
        final parsed = jsonDecode(row['value'] as String) as Map<String, dynamic>;
        await txn.insert(
          'sync_state',
          {'key': 'workspace_key_epoch.$workspaceId', 'value': '${parsed['epoch']}'},
          conflictAlgorithm: ConflictAlgorithm.replace,
        );
        await txn.insert(
          'sync_state',
          {'key': 'workspace_key_epoch_marker.$workspaceId', 'value': row['value'] as String},
          conflictAlgorithm: ConflictAlgorithm.replace,
        );
      }
    }
    await readSnapChunks('SELECT * FROM subtree_capability', const [], 500, (subtrees) async {
      if (!(existsLocal['sync_state'] ?? false)) return;
      final batch = txn.batch();
      for (final r in subtrees) {
        batch.insert(
          'sync_state',
          {
            'key': 'subtree_capability.$workspaceId.${r['key_id']}',
            'value': jsonEncode({
              'rootNodeId': r['root_node_id'],
              'role': r['role'],
              'hlc': {'physical': r['hlc_physical'], 'logical': r['hlc_logical']},
              'actorId': r['actor_id'],
            }),
          },
          conflictAlgorithm: ConflictAlgorithm.replace,
        );
      }
      await batch.commit(noResult: true);
    });

    await readSnapChunks(
      'SELECT id, applied_at FROM applied_envelope ORDER BY seq',
      const [],
      1000,
      (applied) => insertMappedChunk('relay_operations', applied, (r) => {
            'id': r['id'],
            'workspace_id': workspaceId,
            'actor_id': '',
            'hlc_physical': 0,
            'hlc_logical': 0,
            'affected_node_ids': '[]',
            'op_type': 'snapshot.applied',
            'payload': '{}',
            'timestamp': r['applied_at'],
            'is_local': 0,
          }, conflictAlgorithm: ConflictAlgorithm.ignore),
    );
  });
}

dynamic _canonicalize(dynamic value) {
  if (value is String) {
    final ts = _normalizeInstant(value);
    if (ts != null) return ts;
    return value;
  }
  if (value is List) return [for (final v in value) _canonicalize(v)];
  if (value is Map) {
    final keys = value.keys.map((k) => k.toString()).toList()..sort();
    return {for (final k in keys) k: _canonicalize(value[k])};
  }
  if (value is double && value == value.roundToDouble()) return value.toInt();
  return value;
}

Map<String, int>? _normalizeInstant(String value) {
  if (!_isoInstantRe.hasMatch(value)) return null;
  final parsed = DateTime.tryParse(value);
  if (parsed == null) return null;
  return {'\$ts': parsed.millisecondsSinceEpoch};
}

dynamic _normalizeCell(Object? value) {
  if (value == null || value is int) return value;
  if (value is double) return value == value.roundToDouble() ? value.toInt() : value;
  if (value is Uint8List) return {'\$blob': value.map((b) => b.toRadixString(16).padLeft(2, '0')).join()};
  if (value is String) {
    if (value.startsWith('{') || value.startsWith('[')) {
      try {
        return _canonicalize(jsonDecode(value));
      } catch (_) {
        return value;
      }
    }
    return _normalizeInstant(value) ?? value;
  }
  return value.toString();
}

/// Language-neutral SHA-256 over the canonical tables (matches `@notees/store`).
Future<String> canonicalSemanticDigest(DatabaseExecutor db) async {
  final manifest = loadCanonicalManifest();
  final tables = <String, dynamic>{};
  for (final table in manifest['tables'] as List<dynamic>) {
    final spec = table as Map<String, dynamic>;
    final name = spec['name'] as String;
    final cols = (spec['columns'] as List<dynamic>).cast<String>();
    final pk = (spec['primaryKey'] as List<dynamic>).cast<String>();
    if (name == 'quarantined_envelope') {
      tables[name] = const [];
      continue;
    }
    if (name == 'applied_envelope') {
      final rows = await db.rawQuery('SELECT id FROM applied_envelope ORDER BY id');
      tables[name] = [for (final r in rows) r['id']];
      continue;
    }
    if (name == 'app_meta') {
      final rows = await db.rawQuery('SELECT key, value FROM app_meta ORDER BY key');
      tables[name] = [
        for (final r in rows)
          if (_semanticAppMetaRe.hasMatch(r['key'] as String)) [r['key'], r['value']],
      ];
      continue;
    }
    final colSql = cols.map(quoteIdent).join(', ');
    final orderSql = pk.isNotEmpty ? ' ORDER BY ${pk.map(quoteIdent).join(', ')}' : '';
    final raw = await db.rawQuery('SELECT $colSql FROM ${quoteIdent(name)}$orderSql');
    final rows = [
      for (final row in raw) [for (final col in cols) _normalizeCell(row[col])],
    ];
    if (pk.isEmpty) {
      rows.sort((a, b) => jsonEncode(a).compareTo(jsonEncode(b)));
    }
    tables[name] = rows;
  }
  return sha256.convert(utf8.encode(jsonEncode(tables))).toString();
}

/// Language-neutral projection semantic digest for sync/replay conformance:
/// hashes the canonical manifest's SEMANTIC tables only — excluding the
/// device-local ledger/disposition tables `applied_envelope` and
/// `quarantined_envelope` (verified separately via disposition lists) and
/// non-semantic `app_meta` keys. Exact mirror of TS `computeProjectionSemanticDigest`
/// (same cell normalizer, PK sort, key-sorted JSON encoding).
Future<String> projectionSemanticDigest(DatabaseExecutor db) async {
  final manifest = loadCanonicalManifest();
  final tables = <String, dynamic>{};
  for (final table in manifest['tables'] as List<dynamic>) {
    final spec = table as Map<String, dynamic>;
    final name = spec['name'] as String;
    if (name == 'applied_envelope' || name == 'quarantined_envelope') {
      continue;
    }
    final cols = (spec['columns'] as List<dynamic>).cast<String>();
    final pk = (spec['primaryKey'] as List<dynamic>).cast<String>();
    if (name == 'app_meta') {
      final rows = await db.rawQuery('SELECT key, value FROM app_meta ORDER BY key');
      tables[name] = [
        for (final r in rows)
          if (_semanticAppMetaRe.hasMatch(r['key'] as String)) [r['key'], r['value']],
      ];
      continue;
    }
    final colSql = cols.map(quoteIdent).join(', ');
    final orderSql = pk.isNotEmpty ? ' ORDER BY ${pk.map(quoteIdent).join(', ')}' : '';
    final raw = await db.rawQuery('SELECT $colSql FROM ${quoteIdent(name)}$orderSql');
    final rows = [
      for (final row in raw) [for (final col in cols) _normalizeCell(row[col])],
    ];
    if (pk.isEmpty) {
      rows.sort((a, b) => jsonEncode(a).compareTo(jsonEncode(b)));
    }
    tables[name] = rows;
  }
  return sha256.convert(utf8.encode(jsonEncode(tables))).toString();
}
