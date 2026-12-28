import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/sync_watermark_repository.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const user1 = '30000000-0000-4000-8000-000000000001';
const device = '40000000-0000-4000-8000-000000000001';

final workspaceKey = importWorkspaceKey(
  b64uEncode(List<int>.generate(32, (i) => 0x42)),
);

class FakeRebuildRelay {
  final envelopes = <Map<String, dynamic>>[];
  Uint8List? snapshotBlob;
  bool snapshotSealed = false;
  int snapshotUpToSeq = 0;
  int? prunedEnvelopeCount;
  int? oldestSeq;
  var putCount = 0;
  var lastPutUpToSeq = 0;

  void add(int seq, String objectId, String text) {
    envelopes.add({
      'seq': seq,
      'id': '0192a000-0000-7000-8000-${seq.toString().padLeft(12, '0')}',
      'protocolVersion': 4,
      'workspaceId': workspaceId,
      'actorId': user1,
      'deviceId': device,
      'hlc': {'physical': seq, 'logical': 0},
      'affectedNodeIds': [objectId],
      'opType': 'object.create',
      'payload': {
        'objectId': objectId,
        'contentAst': [
          {'type': 'text', 'text': text},
        ],
        'isEmbedded': false,
        'classIds': <String>[],
      },
      'timestamp': '2026-09-24T12:00:00.000Z',
    });
  }

  Map<String, dynamic> snapshotMeta() => {
        'snapshotId': snapshotBlob != null ? 'snap-1' : null,
        'hasSnapshot': snapshotBlob != null,
        'restoreEpoch': 0,
        'upToSeq': snapshotBlob != null ? snapshotUpToSeq : null,
        'keyEpoch': 0,
        'sealed': snapshotSealed,
        if (snapshotBlob != null) 'storeSchemaVersion': 1,
        'prunedEnvelopeCount': ?prunedEnvelopeCount,
        'oldestSeq': ?oldestSeq,
      };
}

String nodeId(int i) => '20000000-0000-4000-8000-${i.toString().padLeft(12, '0')}';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  final tempDir = Directory.systemTemp.createTempSync('notees_rebuild_test');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
    const MethodChannel('plugins.flutter.io/path_provider'),
    (call) async => tempDir.path,
  );

  setUpAll(() {
    NodeCacheRepository.snapshotDbOpener =
        (path) => databaseFactoryFfi.openDatabase(
              path,
              options: OpenDatabaseOptions(singleInstance: false),
            );
  });

  tearDownAll(() {
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  Dio buildDio(FakeRebuildRelay relay) {
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          if (options.path == '/relay/v2/snapshot') {
            handler.resolve(Response(
              requestOptions: options,
              data: relay.snapshotMeta(),
              statusCode: 200,
            ));
            return;
          }
          if (options.path == '/relay/v2/snapshot/data' &&
              options.method == 'GET') {
            handler.resolve(Response(
              requestOptions: options,
              data: relay.snapshotBlob!.toList(),
              statusCode: 200,
            ));
            return;
          }
          if (options.path == '/relay/v2/snapshot/data' &&
              options.method == 'PUT') {
            relay.putCount++;
            relay.lastPutUpToSeq = options.queryParameters['upToSeq'] as int;
            final body = options.data;
            final List<int> bytes;
            if (body is Stream) {
              final drained = <int>[];
              await for (final chunk in body.cast<List<int>>()) {
                drained.addAll(chunk);
              }
              bytes = drained;
            } else {
              bytes = (body as List<int>?) ?? const <int>[];
            }
            final plain = Uint8List.fromList(
                await decryptBytes(workspaceKey, Uint8List.fromList(bytes)));
            // Mark synthetic fixture image with a non-zero store schema version
            // so snapshot-restore tests exercise the restore path.
            plain[60] = 0;
            plain[61] = 0;
            plain[62] = 0;
            plain[63] = 45;
            relay.snapshotBlob =
                await encryptBytes(workspaceKey, plain);
            relay.snapshotSealed = true;
            relay.snapshotUpToSeq = relay.lastPutUpToSeq;
            handler.resolve(Response(requestOptions: options, statusCode: 204));
            return;
          }
          if (options.path == '/relay/v2/catch-up') {
            final afterSeq =
                (options.data as Map<String, dynamic>)['afterSeq'] as int? ?? 0;
            final pending = relay.envelopes
                .where((e) => (e['seq'] as int) > afterSeq)
                .toList();
            final page = <Map<String, dynamic>>[];
            for (final e in pending) {
              final plain = Map<String, dynamic>.from(e)..remove('seq');
              final sealed =
                  await encryptEnvelope(workspaceKey, OperationEnvelope.fromJson(plain));
              page.add(sealed.toJson());
            }
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'envelopes': page,
                'nextAfterSeq': pending.isEmpty ? null : pending.last['seq'],
                'hasMore': false,
                'restoreEpoch': 0,
                'totalRemaining': 0,
              },
              statusCode: 200,
            ));
            return;
          }
          handler.resolve(Response(
            requestOptions: options,
            data: const {'savedCount': 0, 'savedIds': <String>[]},
            statusCode: 200,
          ));
        },
      ),
    );
    return dio;
  }

  late FakeRebuildRelay relay;

  Future<AppDatabase> openMemoryDb() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final db = AppDatabase.fromDatabase(ffiDb);
    await db.initializeSchema();
    return db;
  }

  setUp(() async {
    relay = FakeRebuildRelay();
    for (var i = 1; i <= 42; i++) {
      relay.add(i, nodeId(i), 'head $i');
    }
    final producerDb = await openMemoryDb();
    final producer = SyncV2Service(
      database: producerDb,
      dio: buildDio(relay),
      clientId: device,
      snapshotUploadEnabled: true,
    );
    await producer.setWorkspaceId(workspaceId);
    producer.workspaceKey = workspaceKey;
    await producer.pull();
    await producer.settleCheckpointUploads();
    await producer.settleCheckpointUploads();
    await producerDb.close();
    AppDatabase.reset();
    expect(relay.snapshotUpToSeq, 42);
    for (var i = 43; i <= 45; i++) {
      relay.add(i, nodeId(i), 'tail $i');
    }
  });

  Future<({AppDatabase db, SyncV2Service service, SyncWatermarkRepository watermarks})>
      openConsumer({int selfHealBehindOps = 10000}) async {
    final db = await openMemoryDb();
    final cache = NodeCacheRepository(db);
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: 'schema-1', workspaceId: workspaceId, name: 'P'),
    );
    final service = SyncV2Service(
      database: db,
      dio: buildDio(relay),
      clientId: device,
      snapshotSelfHealBehindOps: selfHealBehindOps,
      snapshotUploadEnabled: true,
    );
    await service.setWorkspaceId(workspaceId);
    service.workspaceKey = workspaceKey;
    return (db: db, service: service, watermarks: SyncWatermarkRepository(db));
  }

  test('snapshot restore pins verifiedSeq at 0 and blocks re-upload below the threshold', () async {
    final consumer = await openConsumer();
    try {
      final putsBefore = relay.putCount;
      await consumer.service.pull();
      await consumer.service.settleCheckpointUploads();
      expect(await consumer.watermarks.getCursorSeq(workspaceId), 45);
      expect(await consumer.watermarks.getVerifiedSeq(workspaceId), 0);
      expect(relay.putCount, putsBefore);
      expect(await consumer.service.cache.getByUuid(nodeId(45)), isNotNull);
    } finally {
      await consumer.db.close();
      AppDatabase.reset();
    }
  });

  test('verified-rebuild self-heal refreshes the stale checkpoint with the full log', () async {
    final consumer = await openConsumer(selfHealBehindOps: 2);
    try {
      final putsBefore = relay.putCount;
      await consumer.service.pull();
      await consumer.service.settleCheckpointUploads();
      expect(await consumer.watermarks.getVerifiedSeq(workspaceId), 45);
      expect(await consumer.watermarks.getRebuildPending(workspaceId), isFalse);
      expect(relay.putCount, putsBefore + 1);
      expect(relay.lastPutUpToSeq, 45);

      final fresh = await openConsumer();
      try {
        await fresh.service.pull();
      await fresh.service.settleCheckpointUploads();
        expect(await fresh.service.cache.getByUuid(nodeId(45)), isNotNull);
      } finally {
        await fresh.db.close();
        AppDatabase.reset();
      }
    } finally {
      await consumer.db.close();
      AppDatabase.reset();
    }
  });

  test('pruned log refuses the destructive rebuild and keeps the restored snapshot', () async {
    relay.prunedEnvelopeCount = 5;
    relay.oldestSeq = 6;
    final consumer = await openConsumer(selfHealBehindOps: 2);
    final diagnostics = <Exception>[];
    consumer.service.onDiagnostic = diagnostics.add;
    try {
      final putsBefore = relay.putCount;
      await consumer.service.pull();
      await consumer.service.settleCheckpointUploads();
      expect(await consumer.watermarks.getCursorSeq(workspaceId), 45);
      expect(await consumer.service.cache.getByUuid(nodeId(1)), isNotNull);
      expect(relay.putCount, putsBefore);
      expect(diagnostics, hasLength(1));
      expect(diagnostics.single, isA<PrunedRebuildSkippedException>());
      await expectLater(
        consumer.service.rebuildFromServer(),
        throwsA(isA<PrunedRebuildSkippedException>()),
      );
      expect(await consumer.service.cache.getByUuid(nodeId(1)), isNotNull);
    } finally {
      await consumer.db.close();
      AppDatabase.reset();
    }
  });
}
