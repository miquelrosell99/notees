import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const node1 = '20000000-0000-4000-8000-000000000001';
const node2 = '20000000-0000-4000-8000-000000000002';
const user1 = '30000000-0000-4000-8000-000000000001';
const device = '40000000-0000-4000-8000-000000000001';

final workspaceKey = importWorkspaceKey(
  b64uEncode(List<int>.generate(32, (i) => 0x42)),
);

Map<String, dynamic> legacyRow({
  required int seq,
  required String id,
  required String objectId,
  required String text,
}) {
  final plain = <String, dynamic>{
    'objectId': objectId,
    'contentAst': [
      {'type': 'text', 'text': text},
    ],
    'isEmbedded': false,
    'classIds': <String>[],
  };
  return {
    'seq': seq,
    'id': id,
    'workspaceId': workspaceId,
    'keyEpoch': 0,
    'actorId': user1,
    'deviceId': device,
    'client': 'web',
    'hlc': {'physical': seq, 'logical': 0},
    'affectedNodeIds': [objectId],
    'opType': 'object.create',
    'timestamp': '2026-09-24T12:00:00.000Z',
    'payload': plain,
  };
}

/// Fake relay holding an archived `legacy_envelope_v3` log and the v4
/// checkpoint a member client publishes once it imports the archive.
class FakeLegacyRelay {
  FakeLegacyRelay({SecretKey? sealKey}) : sealKey = sealKey ?? workspaceKey;

  final SecretKey sealKey;
  final legacy = <Map<String, dynamic>>[];
  final pageSize = 2;
  var legacyCalls = 0;
  var putCount = 0;
  Uint8List? snapshotBlob;
  int snapshotUpToSeq = 0;
  Map<String, dynamic>? lastPutQuery;

  int get legacyMaxSeq =>
      legacy.isEmpty ? 0 : (legacy.last['seq'] as int);

  int? latestSeq;

  Map<String, dynamic> snapshotMeta() => {
        'snapshotId': snapshotBlob != null ? 'snap-1' : '',
        'hasSnapshot': snapshotBlob != null,
        'restoreEpoch': 0,
        'upToSeq': snapshotBlob != null ? snapshotUpToSeq : null,
        'keyEpoch': 0,
        'sealed': snapshotBlob != null,
        'storeSchemaVersion': snapshotBlob != null ? 1 : null,
        'legacyEnvelopeCount': legacy.length,
        'legacyMaxSeq': legacyMaxSeq,
        'latestSeq': latestSeq ?? legacyMaxSeq,
      };
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  final tempDir = Directory.systemTemp.createTempSync('notees_legacy_test');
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

  Dio buildDio(FakeLegacyRelay relay) {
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
          if (options.path == '/relay/v2/legacy-catch-up') {
            relay.legacyCalls++;
            final afterSeq =
                (options.data as Map<String, dynamic>)['afterSeq'] as int? ?? 0;
            final pending = relay.legacy
                .where((e) => (e['seq'] as int) > afterSeq)
                .toList();
            final slice = pending.take(relay.pageSize).toList();
            final sealedPage = <Map<String, dynamic>>[];
            for (final row in slice) {
              final copy = Map<String, dynamic>.from(row);
              final payload = copy['payload'] as Map<String, dynamic>;
              if (!payload.containsKey(r'$e')) {
                copy['payload'] = await encryptPayload(
                  relay.sealKey,
                  '${copy['id']}.${copy['workspaceId']}',
                  payload,
                );
              }
              sealedPage.add(copy);
            }
            final next = slice.isEmpty ? null : slice.last['seq'] as int;
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'envelopes': sealedPage,
                'nextAfterSeq': next,
                'hasMore': slice.length < pending.length,
                'totalRemaining': pending.length,
              },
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
            relay.lastPutQuery =
                Map<String, dynamic>.from(options.queryParameters);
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
                await decryptBytes(relay.sealKey, Uint8List.fromList(bytes)));
            plain[60] = 0;
            plain[61] = 0;
            plain[62] = 0;
            plain[63] = 45;
            relay.snapshotBlob = await encryptBytes(relay.sealKey, plain);
            relay.snapshotUpToSeq =
                (options.queryParameters['upToSeq'] as int?) ?? 0;
            relay.legacy.clear();
            handler.resolve(Response(requestOptions: options, statusCode: 204));
            return;
          }
          if (options.path == '/relay/v2/catch-up') {
            handler.resolve(Response(
              requestOptions: options,
              data: const {
                'envelopes': <dynamic>[],
                'nextAfterSeq': null,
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

  Future<AppDatabase> openDb() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final db = AppDatabase.fromDatabase(ffiDb);
    await db.initializeSchema();
    final cache = NodeCacheRepository(db);
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: 'schema-1', workspaceId: workspaceId, name: 'P'),
    );
    return db;
  }

  Future<SyncV2Service> buildService(AppDatabase db, FakeLegacyRelay relay) async {
    final service = SyncV2Service(
      database: db,
      dio: buildDio(relay),
      clientId: device,
      snapshotUploadEnabled: true,
    );
    await service.setWorkspaceId(workspaceId);
    service.workspaceKey = workspaceKey;
    return service;
  }

  group('SyncV2Service pre-v4 legacy archive import', () {
    test('a new device imports all pages, persists the cursor, and publishes '
        'a v4 checkpoint that clears the archive; a second device restores it',
        () async {
      final relay = FakeLegacyRelay();
      for (var seq = 1; seq <= 5; seq++) {
        relay.legacy.add(legacyRow(
          seq: seq,
          id: '0192a000-0000-7000-8000-${seq.toString().padLeft(12, '0')}',
          objectId: seq == 1 ? node1 : '20000000-0000-4000-8000-${seq.toString().padLeft(12, '0')}',
          text: 'Pre-upgrade node $seq',
        ));
      }

      final db1 = await openDb();
      try {
        final service1 = await buildService(db1, relay);
        final progress = <int>[];
        service1.onPullProgress = (p) => progress.add(p.applied);
        await service1.pull();
        await service1.settleCheckpointUploads();

        expect(relay.legacyCalls, 3); // pages of 2 + 2 + 1
        expect(progress.take(3), [2, 4, 5]);
        expect(relay.putCount, 1);
        expect(relay.lastPutQuery?['upToSeq'], 5);
        expect(relay.legacy, isEmpty);
        expect(relay.snapshotBlob, isNotNull);
        expect(
          (await service1.cache.getByUuid(node1))?.displayName,
          'Pre-upgrade node 1',
        );
        expect(
          (await service1.cache.getByUuid(node2))?.displayName,
          'Pre-upgrade node 2',
        );
      } finally {
        await db1.close();
        AppDatabase.reset();
      }

      final callsAfterFirst = relay.legacyCalls;
      final db2 = await openDb();
      try {
        final service2 = await buildService(db2, relay);
        await service2.pull();
        await service2.settleCheckpointUploads();

        expect(relay.legacyCalls, callsAfterFirst);
        expect(relay.putCount, 1);
        expect(
          (await service2.cache.getByUuid(node1))?.displayName,
          'Pre-upgrade node 1',
        );
        expect(
          (await service2.cache.getByUuid(node2))?.displayName,
          'Pre-upgrade node 2',
        );
      } finally {
        await db2.close();
        AppDatabase.reset();
      }
    });

    test('a device whose cursor already covers legacyMaxSeq skips the archive',
        () async {
      final relay = FakeLegacyRelay()
        ..snapshotBlob = Uint8List.fromList([1])
        ..snapshotUpToSeq = 3;
      for (var seq = 1; seq <= 3; seq++) {
        relay.legacy.add(legacyRow(
          seq: seq,
          id: '0192a000-0000-7000-8000-${seq.toString().padLeft(12, '0')}',
          objectId: '20000000-0000-4000-8000-${seq.toString().padLeft(12, '0')}',
          text: 'Already synced $seq',
        ));
      }

      final db = await openDb();
      try {
        final raw = await db.database;
        await raw.insert('sync_watermark', {
          'workspace_id': workspaceId,
          'hlc_physical': 3,
          'hlc_logical': 0,
          'restore_epoch': 0,
          'cursor_seq': 3,
        });
        final service = await buildService(db, relay);
        await service.pull();
        await service.settleCheckpointUploads();
      await service.settleCheckpointUploads();

        expect(relay.legacyCalls, 0);
        expect(relay.putCount, 0);
      } finally {
        await db.close();
        AppDatabase.reset();
      }
    });

    test('a rewound relay head below the cursor without an epoch bump fails loud',
        () async {
      final relay = FakeLegacyRelay()..latestSeq = 1;
      final db = await openDb();
      try {
        final raw = await db.database;
        await raw.insert('sync_watermark', {
          'workspace_id': workspaceId,
          'hlc_physical': 5,
          'hlc_logical': 0,
          'restore_epoch': 0,
          'cursor_seq': 5,
        });
        final service = await buildService(db, relay);
        await expectLater(service.pull(), throwsA(isA<SyncV2Exception>()));
      } finally {
        await db.close();
        AppDatabase.reset();
      }
    });

    test('a keyring client opens archived rows at their keyEpoch', () async {
      final vectors = jsonDecode(
        File('../../packages/protocol/test-vectors/e2ee.json').readAsStringSync(),
      ) as Map<String, dynamic>;
      final vec = (vectors['legacyEnvelopeV3'] as List<dynamic>)
          .cast<Map<String, dynamic>>()
          .first;
      final vecKey = importWorkspaceKey(vec['keyB64u'] as String);
      final relay = FakeLegacyRelay(sealKey: vecKey);
      final legacyMap = Map<String, dynamic>.from(
        vec['legacy'] as Map<String, dynamic>,
      );
      relay.legacy.add({
        ...legacyMap,
        'seq': 1,
        'payload': {r'$e': vec['slot']},
      });

      final db = await openDb();
      try {
        await NodeCacheRepository(db).upsert(Node(
          id: 0,
          uuid: '0192a000-0000-7000-8000-0000000000b1',
          name: '[]',
          displayName: '',
        ));
        final service = await buildService(db, relay);
        service.keyringCrypto = KeyringCrypto(
          WorkspaceKeyring(activeEpoch: 0, epochKeys: {0: vecKey}),
        );
        await service.pull();
        await service.settleCheckpointUploads();
      await service.settleCheckpointUploads();

        expect(
          (await service.cache.getByUuid('0192a000-0000-7000-8000-0000000000b1'))
              ?.displayName,
          'Legacy',
        );
      } finally {
        await db.close();
        AppDatabase.reset();
      }
    });
  });
}
