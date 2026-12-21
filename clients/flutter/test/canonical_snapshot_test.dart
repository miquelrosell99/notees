import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/local/canonical_snapshot.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const ws = '0192c000-0000-7000-8000-000000000001';
final corpusDir = Directory(
  '${Directory.current.parent.parent.path}/packages/protocol/conformance/snapshot',
);

Map<String, dynamic> _expected() => jsonDecode(
      File('${corpusDir.path}/rich-v1.expected.json').readAsStringSync(),
    ) as Map<String, dynamic>;

Future<AppDatabase> _freshDb() async {
  final ffiDb = await databaseFactoryFfi.openDatabase(
    ':memory:',
    options: OpenDatabaseOptions(singleInstance: false),
  );
  final db = AppDatabase.fromDatabase(ffiDb);
  await db.initializeSchema();
  return db;
}

Future<void> _replayRich(AppDatabase db, NodeCacheRepository cache) async {
  final spec = jsonDecode(
    File('${corpusDir.path}/rich-v1.ops.json').readAsStringSync(),
  ) as Map<String, dynamic>;
  final appliers = RelayAppliers(cache);
  for (final row in (spec['envelopes'] as List<dynamic>).cast<Map<String, dynamic>>()) {
    final ms = (row['hlc'] as Map<String, dynamic>)['physical'] as int;
    final envelope = OperationEnvelope.fromJson({
      'protocolVersion': 4,
      'workspaceId': spec['workspaceId'],
      'actorId': spec['actorId'],
      'deviceId': spec['deviceId'],
      'timestamp': DateTime.fromMillisecondsSinceEpoch(ms, isUtc: true).toIso8601String(),
      ...row,
    });
    await appliers.apply(envelope);
    final raw = await db.database;
    await raw.insert('relay_operations', {
      'id': envelope.id,
      'workspace_id': envelope.workspaceId,
      'actor_id': envelope.actorId,
      'hlc_physical': envelope.hlc.physical,
      'hlc_logical': envelope.hlc.logical,
      'affected_node_ids': jsonEncode(envelope.affectedNodeIds),
      'op_type': envelope.opType,
      'payload': jsonEncode(envelope.payload),
      'timestamp': envelope.timestamp,
      'is_local': 0,
    });
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  final tempDir = Directory.systemTemp.createTempSync('notees_c11_flutter_');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
    const MethodChannel('plugins.flutter.io/path_provider'),
    (call) async => tempDir.path,
  );

  setUpAll(() {
    NodeCacheRepository.snapshotDbOpener = (path) => databaseFactoryFfi.openDatabase(
          path,
          options: OpenDatabaseOptions(singleInstance: false),
        );
  });

  tearDown(() {
    AppDatabase.reset();
    for (final entity in tempDir.listSync()) {
      entity.deleteSync(recursive: true);
    }
  });

  test('embedded canonical manifest matches the monorepo manifest byte-for-byte', () {
    final canonical = File('${corpusDir.path}/manifest-v1.json').readAsStringSync();
    expect(canonicalManifestV1Json, canonical);
  });

  test('Flutter replay exports a canonical image matching the normative digest and table counts', () async {
    final db = await _freshDb();
    try {
      final cache = NodeCacheRepository(db);
      await _replayRich(db, cache);
      final raw = await db.database;
      await raw.insert('relay_outbox', {
        'envelope_json': '{}',
        'state': 'pending',
        'created_at': 1730000000000,
      });

      final bytes = await cache.buildV2SnapshotBytes(ws);
      expect(bytes, isNotNull);
      final temp = File('${Directory.systemTemp.path}/notees_c11_export_${DateTime.now().microsecondsSinceEpoch}.db');
      await temp.writeAsBytes(bytes!);
      try {
        final snap = await databaseFactoryFfi.openDatabase(temp.path, options: OpenDatabaseOptions(singleInstance: false));
        try {
          expect(await verifyCanonicalConnection(snap), isNull);
          expect(await canonicalSemanticDigest(snap), _expected()['semanticDigest']);
          final counts = (_expected()['tableCounts'] as Map<String, dynamic>);
          for (final entry in counts.entries) {
            final n = (await snap.rawQuery('SELECT COUNT(*) AS n FROM "${entry.key}"')).first['n'];
            expect(n, entry.value, reason: entry.key);
          }
        } finally {
          await snap.close();
        }
      } finally {
        await temp.delete();
      }
    } finally {
      await db.close();
    }
  });

  test('restoring the TS golden image into Flutter re-exports the identical semantic digest', () async {
    final expected = _expected();
    final golden = base64Decode(File('${corpusDir.path}/rich-v1.snapshot.b64').readAsStringSync().trim());
    final db = await _freshDb();
    try {
      final cache = NodeCacheRepository(db);
      await cache.restoreFromSnapshot(Uint8List.fromList(golden), ws);
      expect(await cache.getActiveKeyEpoch(ws), 1);
      final raw = await db.database;
      final node = (await raw.query('node_cache', where: 'uuid = ?', whereArgs: ['0192c000-0000-7000-8000-0000000000b1'])).single;
      expect(node['name'], contains('The Left Hand of Darkness'));
      expect((await cache.getByUuid('0192c000-0000-7000-8000-0000000000b1'))!.displayName, 'The Left Hand of Darkness');
      expect(node['cover_asset_id'], '0192c000-0000-7000-8000-0000000000a1');
      expect(node['tag_ids'], '["0192c000-0000-7000-8000-0000000000a9"]');

      final reexported = await cache.buildV2SnapshotBytes(ws);
      expect(reexported, isNotNull);
      final temp = File('${Directory.systemTemp.path}/notees_c11_reexport_${DateTime.now().microsecondsSinceEpoch}.db');
      await temp.writeAsBytes(reexported!);
      try {
        final snap = await databaseFactoryFfi.openDatabase(temp.path, options: OpenDatabaseOptions(singleInstance: false));
        try {
          expect(await verifyCanonicalConnection(snap), isNull);
          expect(await canonicalSemanticDigest(snap), expected['semanticDigest']);
        } finally {
          await snap.close();
        }
      } finally {
        await temp.delete();
      }
    } finally {
      await db.close();
    }
  });

  test('non-canonical images refuse without mutating local nodes or outbox', () async {
    final golden = base64Decode(File('${corpusDir.path}/rich-v1.snapshot.b64').readAsStringSync().trim());
    final db = await _freshDb();
    try {
      final cache = NodeCacheRepository(db);
      await cache.upsertClass(uuid: 'local-cls', name: 'Keep');
      for (final mutate in <Future<void> Function(Database)>[
        (s) => s.execute("ALTER TABLE property_schema ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'"),
        (s) => s.execute('PRAGMA user_version = 42'),
        (s) => s.execute("INSERT INTO app_meta (key, value) VALUES ('sync:ws:state', '{}')"),
        (s) => s.execute('DROP TABLE trash'),
      ]) {
        final temp = File('${Directory.systemTemp.path}/notees_c11_bad_${DateTime.now().microsecondsSinceEpoch}.db');
        await temp.writeAsBytes(golden);
        final opened = await databaseFactoryFfi.openDatabase(temp.path, options: OpenDatabaseOptions(singleInstance: false));
        await mutate(opened);
        await opened.close();
        final bad = await temp.readAsBytes();
        await temp.delete();

        await expectLater(cache.restoreFromSnapshot(bad, ws), throwsA(isA<StateError>()));
        final raw = await db.database;
        expect((await raw.query('class_cache', where: 'uuid = ?', whereArgs: ['local-cls'])), hasLength(1));
        expect((await raw.query('node_cache', where: 'uuid = ?', whereArgs: ['0192c000-0000-7000-8000-0000000000b1'])), isEmpty);
      }
    } finally {
      await db.close();
    }
  });
}
