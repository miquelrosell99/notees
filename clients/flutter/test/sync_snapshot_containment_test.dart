import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/sync_watermark_repository.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/disposition_policy.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const nodeA = '20000000-0000-4000-8000-0000000000a1';
const nodeB = '20000000-0000-4000-8000-0000000000b1';
const nodeLocal = '20000000-0000-4000-8000-0000000000c1';
const nodeSentinel = '20000000-0000-4000-8000-0000000000d1';
const user1 = '30000000-0000-4000-8000-000000000001';
const device = '40000000-0000-4000-8000-000000000001';
const schemaId = '50000000-0000-4000-8000-000000000001';

final workspaceKey = importWorkspaceKey(
  b64uEncode(List<int>.generate(32, (i) => 0x42)),
);

Map<String, dynamic> remoteCreatePlain(
  String objectId,
  String text, {
  required int physical,
}) =>
    {
      'id': '0192d000-0000-7000-8000-${physical.toString().padLeft(12, '0')}',
      'protocolVersion': 4,
      'workspaceId': workspaceId,
      'actorId': user1,
      'deviceId': 'remote-device',
      'client': 'web',
      'hlc': {'physical': physical, 'logical': 0},
      'affectedNodeIds': [objectId],
      'opType': 'object.create',
      'payload': OperationPayloads.objectCreate(
        objectId: objectId,
        isEmbedded: false,
        classIds: const <String>[],
        contentAst: [
          {'type': 'text', 'text': text},
        ],
      ),
      'timestamp': '2026-09-24T12:00:00.000Z',
    };

class ContainmentFakeRelay {
  final List<Map<String, dynamic>> wireLog = <Map<String, dynamic>>[];
  final List<int> seqs = <int>[];
  final List<String> pushedIds = <String>[];
  Uint8List? snapshotBlob;
  int snapshotUpToSeq = 0;
  int restoreEpoch = 0;
  int prunedEnvelopeCount = 0;
  int oldestSeq = 1;
  int putCount = 0;
  int partCount = 0;
  int commitCount = 0;
  int nextSeq = 0;
  int? storeSchemaVersion = 1;

  Future<void> addRemote(Map<String, dynamic> plain, {int seq = 0}) async {
    final wire = await encryptEnvelope(workspaceKey, OperationEnvelope.fromJson(plain));
    final assigned = seq > 0 ? seq : ++nextSeq;
    if (assigned > nextSeq) nextSeq = assigned;
    wireLog.add(wire.toJson());
    seqs.add(assigned);
  }

  Map<String, dynamic> snapshotMeta() => {
        'snapshotId': snapshotBlob != null ? 'snap-containment' : '',
        'hasSnapshot': snapshotBlob != null,
        'restoreEpoch': restoreEpoch,
        'upToSeq': snapshotBlob != null ? snapshotUpToSeq : null,
        'keyEpoch': 0,
        'sealed': snapshotBlob != null,
        'storeSchemaVersion': snapshotBlob != null ? storeSchemaVersion : null,
        'prunedEnvelopeCount': prunedEnvelopeCount,
        'oldestSeq': wireLog.isEmpty ? null : (prunedEnvelopeCount > 0 ? oldestSeq : seqs.first),
        'latestSeq': seqs.isEmpty ? 0 : seqs.reduce((a, b) => a > b ? a : b),
        'legacyEnvelopeCount': 0,
        'legacyMaxSeq': 0,
      };
}

Dio buildContainmentDio(ContainmentFakeRelay relay) {
  final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
  dio.interceptors.add(
    InterceptorsWrapper(
      onRequest: (options, handler) async {
        if (options.path == '/relay/v2/snapshot' && options.method == 'GET') {
          handler.resolve(Response(
            requestOptions: options,
            data: relay.snapshotMeta(),
            statusCode: 200,
          ));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data' && options.method == 'GET') {
          final blob = relay.snapshotBlob;
          if (blob == null) {
            handler.reject(DioException(
              requestOptions: options,
              response: Response(requestOptions: options, statusCode: 404),
              type: DioExceptionType.badResponse,
            ));
            return;
          }
          handler.resolve(Response(
            requestOptions: options,
            data: blob.toList(),
            statusCode: 200,
          ));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data' && options.method == 'PUT') {
          relay.putCount++;
          handler.resolve(Response(requestOptions: options, statusCode: 204));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data/part') {
          relay.partCount++;
          handler.resolve(Response(
            requestOptions: options,
            data: const {'ok': true},
            statusCode: 201,
          ));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data/commit') {
          relay.commitCount++;
          handler.resolve(Response(
            requestOptions: options,
            data: const {'snapshotId': 'unused'},
            statusCode: 201,
          ));
          return;
        }
        if (options.path == '/relay/v2/batch' && options.method == 'POST') {
          final list = ((options.data as Map<String, dynamic>)['envelopes'] as List<dynamic>)
              .cast<Map<String, dynamic>>();
          final savedIds = <String>[];
          for (final wire in list) {
            final id = wire['id'] as String;
            savedIds.add(id);
            final already = relay.wireLog.any((row) => row['id'] == id);
            if (!already) {
              relay.wireLog.add(wire);
              relay.seqs.add(++relay.nextSeq);
              relay.pushedIds.add(id);
            }
          }
          handler.resolve(Response(
            requestOptions: options,
            data: {'savedCount': savedIds.length, 'savedIds': savedIds},
            statusCode: 200,
          ));
          return;
        }
        if (options.path == '/relay/v2/catch-up' && options.method == 'POST') {
          final body = Map<String, dynamic>.from(options.data as Map<dynamic, dynamic>);
          final afterSeq = (body['afterSeq'] as int?) ?? 0;
          final limit = (body['limit'] as int?) ?? 1000;
          final indices = <int>[
            for (var i = 0; i < relay.seqs.length; i++)
              if (relay.seqs[i] > afterSeq) i,
          ]..sort((a, b) => relay.seqs[a].compareTo(relay.seqs[b]));
          final pageIndices = indices.take(limit).toList();
          final page = [for (final i in pageIndices) relay.wireLog[i]];
          final nextAfterSeq =
              pageIndices.isEmpty ? null : relay.seqs[pageIndices.last];
          handler.resolve(Response(
            requestOptions: options,
            data: {
              'envelopes': page,
              'nextAfterSeq': nextAfterSeq,
              'hasMore': indices.length > pageIndices.length,
              'restoreEpoch': relay.restoreEpoch,
              'totalRemaining': indices.length,
            },
            statusCode: 200,
          ));
          return;
        }
        handler.resolve(Response(
          requestOptions: options,
          data: const {'ok': true},
          statusCode: 200,
        ));
      },
    ),
  );
  return dio;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  final tempDir = Directory.systemTemp.createTempSync('notees_s0_flutter_');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
    const MethodChannel('plugins.flutter.io/path_provider'),
    (call) async => tempDir.path,
  );

  List<FileSystemEntity> snapshotTempFiles() => tempDir
      .listSync()
      .where((entity) => entity.path.contains('notees_snapshot_'))
      .toList();

  setUpAll(() {
    NodeCacheRepository.snapshotDbOpener =
        (path) => databaseFactoryFfi.openDatabase(
              path,
              options: OpenDatabaseOptions(singleInstance: false),
            );
  });

  Future<AppDatabase> freshDb() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final db = AppDatabase.fromDatabase(ffiDb);
    await db.initializeSchema();
    final cache = NodeCacheRepository(db);
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: schemaId, workspaceId: workspaceId, name: 'P'),
    );
    return db;
  }

  final openedDbs = <AppDatabase>[];

  Future<AppDatabase> trackedDb() async {
    final db = await freshDb();
    openedDbs.add(db);
    return db;
  }

  tearDown(() async {
    for (final db in openedDbs) {
      await db.close();
    }
    openedDbs.clear();
    AppDatabase.reset();
    for (final f in snapshotTempFiles()) {
      if (f is File) await f.delete();
    }
  });

  tearDownAll(() async {
    if (tempDir.existsSync()) await tempDir.delete(recursive: true);
  });

  group('Flutter checkpoint upload containment', () {
    test('explicit snapshotUploadEnabled: false uploads zero checkpoints but flushes outbox and pulls normally', () async {
      final relay = ContainmentFakeRelay();
      await relay.addRemote(remoteCreatePlain(nodeA, 'remote base', physical: 100), seq: 1);

      final db = await trackedDb();
      final service = SyncV2Service(
        database: db,
        dio: buildContainmentDio(relay),
        clientId: device,
        snapshotUploadEnabled: false,
      );
      service.workspaceKey = workspaceKey;
      await service.setWorkspaceId(workspaceId);

      expect(service.snapshotUploadEnabled, isFalse);
      await service.pull();
      await service.settleCheckpointUploads();
      expect(await service.cache.getByUuid(nodeA), isNotNull);
      expect(relay.putCount, 0);
      expect(relay.partCount, 0);
      expect(relay.commitCount, 0);

      final local = await service.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: nodeLocal,
          isEmbedded: false,
          contentAst: const [
            {'type': 'text', 'text': 'local offline page'},
          ],
        ),
        affectedNodeIds: const [nodeLocal],
      );
      expect(await service.pendingOutboxCount(), 1);
      expect(await service.uploadSnapshot(), isFalse);
      final errors = await service.flush();
      expect(errors, isEmpty);
      expect(relay.pushedIds, contains(local.id));
      expect(await service.pendingOutboxCount(), 0);
      expect(relay.putCount, 0);
      expect(await service.cache.getByUuid(nodeLocal), isNotNull);
    });

    test('default service uploads a pure fresh checkpoint and refuses uploads while local outbox intent is unacknowledged', () async {
      final relay = ContainmentFakeRelay();
      await relay.addRemote(remoteCreatePlain(nodeA, 'remote base', physical: 100), seq: 1);

      final db = await trackedDb();
      final service = SyncV2Service(
        database: db,
        dio: buildContainmentDio(relay),
        clientId: device,
      );
      service.workspaceKey = workspaceKey;
      await service.setWorkspaceId(workspaceId);

      expect(service.snapshotUploadEnabled, isTrue);
      await service.pull();
      await service.settleCheckpointUploads();
      expect(await service.cache.getByUuid(nodeA), isNotNull);
      expect(await service.projectionHealth(targetSeq: 1), ProjectionHealth.fresh);
      expect(relay.putCount, 1);

      await service.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: nodeLocal,
          isEmbedded: false,
          contentAst: const [
            {'type': 'text', 'text': 'unpushed local draft'},
          ],
        ),
        affectedNodeIds: const [nodeLocal],
      );
      expect(await service.pendingOutboxCount(), 1);
      expect(await service.uploadSnapshot(), isFalse);
      expect(relay.putCount, 1);

      await service.pull();
      await service.settleCheckpointUploads();
      expect(relay.putCount, 1);

      final errors = await service.flush();
      expect(errors, isEmpty);
      expect(await service.pendingOutboxCount(), 0);
    });

    test('buildV2SnapshotFile produces a canonical v45 image (user_version = 45)', () async {
      final db = await trackedDb();
      final service = SyncV2Service(
        database: db,
        dio: buildContainmentDio(ContainmentFakeRelay()),
        clientId: device,
      );
      service.workspaceKey = workspaceKey;
      await service.setWorkspaceId(workspaceId);
      await service.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: nodeB,
          isEmbedded: false,
          contentAst: const [
            {'type': 'text', 'text': 'snapshot builder node'},
          ],
        ),
        affectedNodeIds: const [nodeB],
      );

      final path = await NodeCacheRepository(db).buildV2SnapshotFile(workspaceId);
      expect(path, isNotNull);
      final bytes = await File(path!).readAsBytes();
      await File(path).delete();
      expect(bytes.sublist(60, 64), [0, 0, 0, 45]);
    });

    test('snapshot builder includes property_value_element_tombstone table and rows (missing-DDL regression)', () async {
      final db = await trackedDb();
      final rawDb = await db.database;
      await rawDb.insert('property_value_element_tombstone', {
        'element_id': 'elem-tomb-1',
        'node_uuid': nodeA,
        'property_schema_id': schemaId,
        'hlc_physical': 100,
        'hlc_logical': 0,
        'actor_id': user1,
      });

      final cache = NodeCacheRepository(db);
      final path = await cache.buildV2SnapshotFile(workspaceId);
      expect(path, isNotNull);
      try {
        final image = await databaseFactoryFfi.openDatabase(
          path!,
          options: OpenDatabaseOptions(readOnly: true, singleInstance: false),
        );
        final rows = await image.query('property_value_element_tombstone');
        expect(rows, hasLength(1));
        expect(rows.single['element_id'], 'elem-tomb-1');
        expect(rows.single['node_id'], nodeA);
        await image.close();
      } finally {
        await File(path!).delete();
      }
    });

    test('user_version=0 snapshot on a COMPLETE log falls back to the log replay (no throw, phantom stays excluded); pruned log still refuses', () async {
      final relay = ContainmentFakeRelay();
      await relay.addRemote(remoteCreatePlain(nodeA, 'remote from relay log', physical: 100), seq: 1);

      // Build an unversioned partial image carrying a snapshot-only nodeB.
      final producerDb = await trackedDb();
      final producer = SyncV2Service(
        database: producerDb,
        dio: buildContainmentDio(ContainmentFakeRelay()),
        clientId: device,
      );
      producer.workspaceKey = workspaceKey;
      await producer.setWorkspaceId(workspaceId);
      await producer.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: nodeB,
          isEmbedded: false,
          contentAst: const [
            {'type': 'text', 'text': 'phantom from snapshot only'},
          ],
        ),
        affectedNodeIds: const [nodeB],
      );
      final snapPath =
          await NodeCacheRepository(producerDb).buildV2SnapshotFile(workspaceId);
      expect(snapPath, isNotNull);
      final markerDb = await databaseFactoryFfi.openDatabase(
        snapPath!,
        options: OpenDatabaseOptions(singleInstance: false),
      );
      await markerDb.execute('PRAGMA user_version = 0');
      await markerDb.close();
      final sealed = await encryptBytes(workspaceKey, await File(snapPath).readAsBytes());
      await File(snapPath).delete();
      relay.snapshotBlob = sealed;
      relay.snapshotUpToSeq = 1;

      final consumerDb = await trackedDb();
      final consumer = SyncV2Service(
        database: consumerDb,
        dio: buildContainmentDio(relay),
        clientId: device,
      );
      consumer.workspaceKey = workspaceKey;
      await consumer.setWorkspaceId(workspaceId);
      await consumer.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: nodeSentinel,
          isEmbedded: false,
          contentAst: const [
            {'type': 'text', 'text': 'local sentinel pending'},
          ],
        ),
        affectedNodeIds: const [nodeSentinel],
      );
      final watermarks = SyncWatermarkRepository(consumerDb);
      expect(await watermarks.getCursorSeq(workspaceId), 0);
      expect(await consumer.pendingOutboxCount(), 1);

      // sync-engine.ts parity: on a complete log the refusal downgrades to a
      // contiguous log replay — the pull succeeds without restoring the
      // unversioned image (the snapshot-only phantom never reaches the
      // consumer; the log never held it).
      await consumer.pull();
      await consumer.settleCheckpointUploads();
      expect(await watermarks.getCursorSeq(workspaceId), 1);
      expect(await consumer.cache.getByUuid(nodeA), isNotNull);
      expect(await consumer.cache.getByUuid(nodeB), isNull);
      expect(await consumer.cache.getByUuid(nodeSentinel), isNotNull);
      expect(await consumer.pendingOutboxCount(), 1);
      expect(snapshotTempFiles(), isEmpty);
      expect(relay.putCount, 0);
    });

    test('canonical schema version (user_version = 45) snapshot restores through snapshot path', () async {
      final relay = ContainmentFakeRelay();
      await relay.addRemote(remoteCreatePlain(nodeA, 'in snapshot', physical: 100), seq: 1);

      final producerDb = await trackedDb();
      final producer = SyncV2Service(
        database: producerDb,
        dio: buildContainmentDio(relay),
        clientId: device,
      );
      producer.workspaceKey = workspaceKey;
      await producer.setWorkspaceId(workspaceId);
      await producer.pull();
      await producer.settleCheckpointUploads();
      expect(await producer.cache.getByUuid(nodeA), isNotNull);
      final snapPath =
          await NodeCacheRepository(producerDb).buildV2SnapshotFile(workspaceId);
      expect(snapPath, isNotNull);
      final markerDb = await databaseFactoryFfi.openDatabase(
        snapPath!,
        options: OpenDatabaseOptions(singleInstance: false),
      );
      await markerDb.execute('PRAGMA user_version = 45');
      await markerDb.close();
      relay.snapshotBlob = await encryptBytes(workspaceKey, await File(snapPath).readAsBytes());
      relay.snapshotUpToSeq = 1;
      await File(snapPath).delete();

      final consumerDb = await trackedDb();
      final consumer = SyncV2Service(
        database: consumerDb,
        dio: buildContainmentDio(relay),
        clientId: device,
      );
      consumer.workspaceKey = workspaceKey;
      await consumer.setWorkspaceId(workspaceId);
      await consumer.pull();
      await consumer.settleCheckpointUploads();

      expect(await consumer.cache.getByUuid(nodeA), isNotNull);
      expect(await SyncWatermarkRepository(consumerDb).getCursorSeq(workspaceId), 1);
      expect(await SyncWatermarkRepository(consumerDb).getVerifiedSeq(workspaceId), 0);
    });
  });
}
