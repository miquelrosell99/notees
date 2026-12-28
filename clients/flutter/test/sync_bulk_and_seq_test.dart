import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/local/canonical_snapshot.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/relay_outbox_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/models/relay/relay_requests.dart';
import 'package:notees/domain/services/remote_deterministic_apply.dart';
import 'package:notees/domain/services/store_change_bus.dart';
import 'package:notees/domain/services/sync_metrics.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _ws = '10000000-0000-4000-8000-0000000000d1';
const _actor = '30000000-0000-4000-8000-0000000000d1';
const _device = '40000000-0000-4000-8000-0000000000d1';
final _key = importWorkspaceKey(b64uEncode(List<int>.generate(32, (i) => 255 - i)));

OperationEnvelope _env(
  String id,
  String opType,
  Map<String, dynamic> payload, {
  List<String>? affected,
  int physical = 1,
}) => OperationEnvelope(
  id: id,
  workspaceId: _ws,
  actorId: _actor,
  deviceId: _device,
  hlc: Hlc(physical: physical, logical: 0),
  affectedNodeIds: affected ?? const [],
  opType: opType,
  payload: payload,
  timestamp: '2026-12-28T11:00:00.000Z',
);

String _oid(int n) => '20000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';
String _eid(int n) => '50000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;

  setUpAll(() {
    NodeCacheRepository.snapshotDbOpener = (path) =>
        databaseFactoryFfi.openDatabase(
          path,
          options: OpenDatabaseOptions(singleInstance: false),
        );
  });

  setUp(() async {
    SyncMetrics.instance.reset();
    tempDir = await Directory.systemTemp.createTemp('notees_bulk_test');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      (call) async => tempDir.path,
    );
  });

  tearDown(() async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      null,
    );
    SyncMetrics.instance.reset();
    if (await tempDir.exists()) await tempDir.delete(recursive: true);
  });

  Future<AppDatabase> openMemDb() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final db = AppDatabase.fromDatabase(ffiDb);
    await db.initializeSchema();
    final cache = NodeCacheRepository(db);
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: 'schema-1', workspaceId: _ws, name: 'P'),
    );
    return db;
  }

  test('CatchUpResponse parses seqs, defaults empty when absent, rejects malformed seqs', () {
    final base = {
      'envelopes': <dynamic>[],
      'nextAfterSeq': null,
      'hasMore': false,
      'restoreEpoch': 0,
    };
    expect(CatchUpResponse.fromJson({...base, 'seqs': {'a': 12, 'b': 99}}).seqs, {
      'a': 12,
      'b': 99,
    });
    expect(CatchUpResponse.fromJson(base).seqs, isEmpty);
    expect(() => CatchUpResponse.fromJson({...base, 'seqs': 'bad'}), throwsFormatException);
    expect(() => CatchUpResponse.fromJson({...base, 'seqs': {'a': -1}}), throwsFormatException);
    expect(() => CatchUpResponse.fromJson({...base, 'seqs': {'a': 1.5}}), throwsFormatException);
  });

  test('pull uses exact non-contiguous relay seqs for dedupe metadata and parks', () async {
    final e1 = _env(_eid(1), 'object.create', OperationPayloads.objectCreate(
      objectId: _oid(1), isEmbedded: false, classIds: const [],
      contentAst: const [{'type': 'text', 'text': 'a'}],
    ));
    final e2 = _env(_eid(2), 'object.create', OperationPayloads.objectCreate(
      objectId: _oid(2), isEmbedded: false, classIds: const [],
      contentAst: const [{'type': 'text', 'text': 'b'}],
    ));
    final missing = _env(_eid(3), 'object.update', OperationPayloads.objectUpdate(
      objectId: _oid(999), contentAst: const [{'type': 'text', 'text': 'c'}],
    ));
    final wires = [
      await encryptEnvelope(_key, e1),
      await encryptEnvelope(_key, e2),
      await encryptEnvelope(_key, missing),
    ];

    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(InterceptorsWrapper(onRequest: (options, handler) async {
      if (options.path == '/relay/v2/snapshot') {
        handler.resolve(Response(requestOptions: options, data: {
          'snapshotId': '', 'hasSnapshot': false, 'restoreEpoch': 0,
          'upToSeq': null, 'keyEpoch': 0, 'sealed': false,
          'storeSchemaVersion': null, 'latestSeq': 90, 'prunedEnvelopeCount': 0,
          'oldestSeq': 12, 'legacyEnvelopeCount': 0, 'legacyMaxSeq': 0,
        }));
        return;
      }
      if (options.path == '/relay/v2/catch-up') {
        handler.resolve(Response(requestOptions: options, data: {
          'envelopes': wires.map((w) => w.toJson()).toList(),
          'seqs': {e1.id: 12, e2.id: 47, missing.id: 90},
          'nextAfterSeq': 90,
          'hasMore': false,
          'restoreEpoch': 0,
          'totalRemaining': 3,
        }));
        return;
      }
      handler.reject(DioException(requestOptions: options, type: DioExceptionType.connectionError));
    }));

    final db = await openMemDb();
    addTearDown(() async => db.close());
    final service = SyncV2Service(
      database: db,
      dio: dio,
      clientId: _device,
      snapshotUploadEnabled: false,
    )..workspaceKey = _key;
    await service.setWorkspaceId(_ws);

    await service.pull();

    final handle = await db.database;
    final opRows = await handle.rawQuery(
      'SELECT id, server_seq FROM relay_operations ORDER BY server_seq ASC',
    );
    final seqById = {for (final r in opRows) r['id'] as String: r['server_seq'] as int?};
    expect(seqById[e1.id], 12);
    expect(seqById[e2.id], 47);
    expect(seqById[missing.id], 90, reason: 'finalize/disposition/park uses exact seq');

    final parksOrDispositions = <int>{
      for (final r in await handle.rawQuery('SELECT seq AS s FROM pending_dependency'))
        (r['s'] as num).toInt(),
      for (final r in await handle.rawQuery('SELECT relay_seq AS s FROM quarantined_envelope'))
        (r['s'] as num?)?.toInt() ?? -1,
    };
    expect(parksOrDispositions, contains(90));
    expect(parksOrDispositions.contains(3), isFalse, reason: 'never invented cursorSeq+1+i');
  });

  test('initial pull runs inside bulk window: deferred index rebuilt once, marker cleared, pragmas restored', () async {
    const count = 250;
    final envelopes = <Map<String, dynamic>>[];
    final seqs = <String, int>{};
    for (var i = 1; i <= count; i++) {
      final plain = _env(_eid(i), 'object.create', OperationPayloads.objectCreate(
        objectId: _oid(i), isEmbedded: false, classIds: const [],
        contentAst: [
          {'type': 'text', 'text': i == 1 ? 'zephyrneedle title' : 'bulk node $i'},
        ],
      ), physical: i).toJson();
      envelopes.add(plain);
    }
    final sealed = <Map<String, dynamic>>[];
    for (var i = 0; i < envelopes.length; i++) {
      final wire = await encryptEnvelope(_key, OperationEnvelope.fromJson(envelopes[i]));
      sealed.add(wire.toJson());
      seqs[wire.id] = i + 1;
    }

    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(InterceptorsWrapper(onRequest: (options, handler) {
      if (options.path == '/relay/v2/snapshot') {
        handler.resolve(Response(requestOptions: options, data: {
          'snapshotId': '', 'hasSnapshot': false, 'restoreEpoch': 0,
          'upToSeq': null, 'keyEpoch': 0, 'sealed': false,
          'storeSchemaVersion': null, 'latestSeq': count, 'prunedEnvelopeCount': 0,
          'oldestSeq': 1, 'legacyEnvelopeCount': 0, 'legacyMaxSeq': 0,
        }));
        return;
      }
      if (options.path == '/relay/v2/catch-up') {
        handler.resolve(Response(requestOptions: options, data: {
          'envelopes': sealed,
          'seqs': seqs,
          'nextAfterSeq': count,
          'hasMore': false,
          'restoreEpoch': 0,
          'totalRemaining': count,
        }));
        return;
      }
      handler.reject(DioException(requestOptions: options, type: DioExceptionType.connectionError));
    }));

    final db = await openMemDb();
    addTearDown(() async => db.close());
    final service = SyncV2Service(
      database: db,
      dio: dio,
      clientId: _device,
      snapshotUploadEnabled: false,
    )..workspaceKey = _key;
    await service.setWorkspaceId(_ws);

    var notifications = 0;
    final sub = StoreChangeBus.instance.changes.listen((_) => notifications++);
    addTearDown(() => sub.cancel());

    await service.pull();
    await Future<void>.delayed(Duration.zero);

    expect(NodeCacheRepository.inBulkReplay, isFalse);
    expect(SyncMetrics.instance.callsOf('page.apply'), 3, reason: '250 envelopes / sub-batch 100 = 3 sub-batches');
    expect(SyncMetrics.instance.callsOf('page.decrypt'), 1);
    expect(SyncMetrics.instance.totalMicrosOf('bulk.index_rebuild') > 0, isTrue);
    expect(notifications, lessThanOrEqualTo(2), reason: 'bulk window coalesces per-sub-batch bus fan-out');

    final handle = await db.database;
    final marker = await handle.rawQuery(
      'SELECT key FROM sync_state WHERE key = ?',
      [bulkReplayMarkerKey],
    );
    expect(marker, isEmpty);
    final syncPragma = await handle.rawQuery('PRAGMA synchronous');
    expect((syncPragma.first.values.first as num).toInt(), isNot(0));

    final hits = await service.cache.searchLocal('zephyrneedle');
    expect(hits, contains(_oid(1)));
    expect(await service.cache.shouldReindexSearch(), isFalse);
  });

  test('open heal rebuilds deferred search and clears torn bulk marker', () async {
    final db = await openMemDb();
    addTearDown(() async => db.close());
    final cache = NodeCacheRepository(db);
    await cache.upsert(Node(
      id: 0, uuid: _oid(1), name: 'healtoken body', displayName: 'healtoken body',
      isPage: true, isTask: false, isDaily: false, isMonthly: false, isYearly: false,
      isTable: false, isAsset: false, isComment: false, isDeleted: false,
      classesUuid: const [],
    ));
    final handle = await db.database;
    await handle.rawDelete('DELETE FROM search_index');
    await handle.rawDelete('DELETE FROM search_index_fts');
    await handle.rawDelete('DELETE FROM search_index_fts_docid');
    await handle.insert('sync_state', {'key': bulkReplayMarkerKey, 'value': '1'});

    await NodeCacheRepository.healBulkReplayWindow(handle);

    expect(await cache.searchLocal('healtoken'), contains(_oid(1)));
    expect(await handle.rawQuery('SELECT key FROM sync_state WHERE key = ?', [bulkReplayMarkerKey]), isEmpty);
  });

  test('dependency-heavy drain initializes context once per batch and attempt count grows non-quadratically', () async {
    Future<int> runHeavy(int pairCount) async {
      SyncMetrics.instance.reset();
      final db = await openMemDb();
      try {
        final inputs = <OperationEnvelope>[];
        final seqs = <String, int>{};
        for (var i = 1; i <= pairCount; i++) {
          // Parked child update missing a target created much later in the log.
          final child = _env(_eid(10000 + i), 'object.update', OperationPayloads.objectUpdate(
            objectId: _oid(50000 + i), contentAst: const [{'type': 'text', 'text': 'child'}],
          ), physical: i * 10);
          final r1 = _env(_eid(20000 + i), 'object.create', OperationPayloads.objectCreate(
            objectId: _oid(30000 + i), isEmbedded: false, classIds: const [],
            contentAst: [{'type': 'text', 'text': 'root $i a'}],
          ), physical: i * 10 + 1);
          final r2 = _env(_eid(40000 + i), 'object.create', OperationPayloads.objectCreate(
            objectId: _oid(60000 + i), isEmbedded: false, classIds: const [],
            contentAst: [{'type': 'text', 'text': 'root $i b'}],
          ), physical: i * 10 + 2);
          for (final e in [child, r1, r2]) {
            inputs.add(e);
          }
          seqs[child.id] = i * 3 - 2;
          seqs[r1.id] = i * 3 - 1;
          seqs[r2.id] = i * 3;
        }
        for (var i = 1; i <= pairCount; i++) {
          final target = _env(_eid(70000 + i), 'object.create', OperationPayloads.objectCreate(
            objectId: _oid(50000 + i), isEmbedded: false, classIds: const [],
            contentAst: [{'type': 'text', 'text': 'target $i'}],
          ), physical: pairCount * 10 + i);
          inputs.add(target);
          seqs[target.id] = pairCount * 3 + i;
        }
        final applier = RemoteDeterministicApplier(db, NodeCacheRepository(db), AsyncMutex());
        final out = await applier.applyBatch(inputs, seqs: seqs, subBatchSize: 100);
        expect(out.parkedIds, hasLength(pairCount), reason: 'initial pass parks every early child');
        expect(out.applied.where((a) => a.fromDrain).length, pairCount, reason: 'all delayed children drain once');
        final attempts = SyncMetrics.instance.counters['drain.attempts'] ?? 0;
        final inits = SyncMetrics.instance.counters['drain.context_init'] ?? 0;
        expect(inits, 1, reason: 'one drain context per applyBatch call, never per envelope');
        return attempts;
      } finally {
        await db.close();
      }
    }

    final small = await runHeavy(40);
    final large = await runHeavy(80);
    expect(small, greaterThan(0));
    expect(large, lessThanOrEqualTo(small * 2.2), reason: 'drain attempts scale linearly (small=$small large=$large)');
  });

  test('chunked snapshot import and local search rebuild match canonical digest at scale and clear stale FTS', () async {
    final sourceDb = await openMemDb();
    final sourceCache = NodeCacheRepository(sourceDb);
    final nodes = <Node>[
      for (var i = 0; i < 1200; i++)
        Node(
          id: 0,
          uuid: _oid(i + 1),
          name: jsonEncode([{'type': 'text', 'text': i == 0 ? 'zephyrnodex page' : 'page number $i'}]),
          displayName: i == 0 ? 'zephyrnodex page' : 'page number $i',
          isPage: true, isTask: false, isDaily: false, isMonthly: false, isYearly: false,
          isTable: false, isAsset: false, isComment: false, isDeleted: false,
          classesUuid: const [],
        ),
    ];
    await sourceCache.upsertMany(nodes);
    final sourceHandle = await sourceDb.database;
    final nowIso = '2026-12-28T11:00:00.000Z';
    for (var start = 0; start < 2500; start += 500) {
      final b = sourceHandle.batch();
      for (var i = start; i < start + 500; i++) {
        b.insert('relay_operations', {
          'id': _eid(100000 + i),
          'workspace_id': _ws,
          'actor_id': _actor,
          'hlc_physical': i + 1,
          'hlc_logical': 0,
          'affected_node_ids': '[]',
          'op_type': 'object.create',
          'payload': '{}',
          'timestamp': nowIso,
          'is_local': 0,
        });
      }
      await b.commit(noResult: true);
    }
    await sourceCache.rebuildClassHierarchy();
    final snapPath = await sourceCache.buildV2SnapshotFile(_ws);
    expect(snapPath, isNotNull);
    final snapDb = await databaseFactoryFfi.openDatabase(
      snapPath!, options: OpenDatabaseOptions(singleInstance: false, readOnly: true),
    );
    final sourceDigest = await canonicalSemanticDigest(snapDb);
    await snapDb.close();

    final destDb = await openMemDb();
    addTearDown(() async {
      await sourceDb.close();
      await destDb.close();
    });
    // Pre-seed stale search rows in destination that are absent from snapshot.
    final destCache = NodeCacheRepository(destDb);
    await destCache.upsert(Node(
      id: 0, uuid: _oid(999999), name: 'staleonlytoken body', displayName: 'staleonlytoken body',
      isPage: true, isTask: false, isDaily: false, isMonthly: false, isYearly: false,
      isTable: false, isAsset: false, isComment: false, isDeleted: false,
      classesUuid: const [],
    ));
    final destHandle = await destDb.database;
    await destHandle.insert('relay_outbox', {
      'envelope_id': _eid(777777),
      'envelope_json': '{}',
      'state': 'pending',
      'attempt_count': 0,
      'created_at': 1,
    });
    await SyncWatermarkRepositoryX.setCursor(destDb, _ws, 77);

    await destCache.restoreFromSnapshotFile(snapPath, _ws);

    expect(await destCache.getByUuid(_oid(1)), isNotNull);
    expect(await destCache.getByUuid(_oid(1200)), isNotNull);
    expect(await destCache.searchLocal('zephyrnodex'), contains(_oid(1)));
    expect(await destCache.searchLocal('staleonlytoken'), isEmpty);
    final ftsDocids = await destHandle.rawQuery('SELECT COUNT(*) AS n FROM search_index_fts_docid');
    expect((ftsDocids.first['n'] as int), 1200);
    expect(await SyncWatermarkRepositoryX.getCursor(destDb, _ws), 77, reason: 'import never touches cursor');
    expect(await RelayOutboxRepository(destDb).pendingCount(), 1, reason: 'import never touches outbox');
    expect((await destHandle.rawQuery('SELECT COUNT(*) AS n FROM relay_operations')).first['n'], 2500);

    final reSnapPath = await destCache.buildV2SnapshotFile(_ws);
    final reSnapDb = await databaseFactoryFfi.openDatabase(
      reSnapPath!, options: OpenDatabaseOptions(singleInstance: false, readOnly: true),
    );
    final reDigest = await canonicalSemanticDigest(reSnapDb);
    await reSnapDb.close();
    expect(reDigest, sourceDigest);
  });
}

class SyncWatermarkRepositoryX {
  static Future<void> setCursor(AppDatabase db, String ws, int seq) async {
    final h = await db.database;
    await h.rawInsert(
      'INSERT INTO sync_watermark (workspace_id, hlc_physical, hlc_logical, restore_epoch, cursor_seq) '
      'VALUES (?, 0, 0, 0, ?) ON CONFLICT(workspace_id) DO UPDATE SET cursor_seq = excluded.cursor_seq',
      [ws, seq],
    );
  }

  static Future<int> getCursor(AppDatabase db, String ws) async {
    final h = await db.database;
    final rows = await h.rawQuery('SELECT cursor_seq FROM sync_watermark WHERE workspace_id = ?', [ws]);
    return (rows.first['cursor_seq'] as num).toInt();
  }
}
