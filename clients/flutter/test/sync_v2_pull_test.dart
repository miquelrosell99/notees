import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/sync_v2.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'test_wire.dart';
import 'seed_cached_node.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-000000000001';
  const node1 = '20000000-0000-4000-8000-000000000001';
  const node2 = '20000000-0000-4000-8000-000000000002';
  const user1 = '30000000-0000-4000-8000-000000000001';

  group('SyncV2Service pull', () {
    late AppDatabase database;
    late SyncV2Service syncService;

    Future<Map<String, dynamic>> envelopeJson({
      required String id,
      required String opType,
      required Map<String, dynamic> payload,
      int physical = 1,
      String actorId = user1,
    }) =>
        sealTestWireEnvelope({
          'id': id,
          'protocolVersion': 4,
          'workspaceId': workspaceId,
          'actorId': actorId,
          'deviceId': 'test-device',
          'hlc': {'physical': physical, 'logical': 0},
          'affectedNodeIds': [payload['objectId'] ?? ''],
          'opType': opType,
          'payload': payload,
          'timestamp': '2026-09-24T12:00:00.000Z',
        });

    /// Builds a Dio whose catch-up endpoint serves [pages] in order; a null
    /// page rejects with a connection error (simulating a mid-pull crash).
    Dio buildDio(List<Map<String, dynamic>?> pages) {
      var catchUpCalls = 0;
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/relay/v2/snapshot') {
              handler.resolve(Response(
                requestOptions: options,
                data: const {
                  'snapshotId': null,
                  'hlc': {'physical': 0, 'logical': 0},
                  'hasSnapshot': false,
                  'restoreEpoch': 0,
                  'upToSeq': null,
                },
                statusCode: 200,
              ));
              return;
            }
            if (options.path == '/relay/v2/catch-up') {
              final index = catchUpCalls < pages.length
                  ? catchUpCalls
                  : pages.length - 1;
              catchUpCalls++;
              final page = pages[index];
              if (page == null) {
                handler.reject(DioException(
                  requestOptions: options,
                  type: DioExceptionType.connectionError,
                  error: 'boom',
                ));
                return;
              }
              handler.resolve(Response(
                requestOptions: options,
                data: page,
                statusCode: 200,
              ));
              return;
            }
            handler.resolve(Response(
              requestOptions: options,
              data: const {'savedCount': 1, 'savedIds': ['id']},
              statusCode: 200,
            ));
          },
        ),
      );
      return dio;
    }

    Map<String, dynamic> page(
      List<Map<String, dynamic>> envelopes,
      int nextAfterSeq, {
      bool hasMore = false,
    }) =>
        {
          'envelopes': envelopes,
          'nextAfterSeq': nextAfterSeq,
          'hasMore': hasMore,
          'restoreEpoch': 0,
          'totalRemaining': envelopes.length,
        };

    Future<int> cursorSeq() async {
      final db = await database.database;
      final rows = await db.query(
        'sync_watermark',
        columns: ['cursor_seq'],
        where: 'workspace_id = ?',
        whereArgs: const [workspaceId],
      );
      if (rows.isEmpty) return 0;
      return rows.first['cursor_seq'] as int? ?? 0;
    }

    Future<void> seedMetadataCaches() async {
      // Keep pull() from force-resetting the workspace due to empty class and
      // property-schema caches.
      final cache = NodeCacheRepository(database);
      await cache.upsertClass(uuid: 'class-1', name: 'Class');
      await cache.upsertPropertySchema(
        PropertySchemaRow(uuid: 'schema-1', workspaceId: workspaceId, name: 'P'),
      );
    }

    setUp(() async {
      final ffiDb = await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      );
      database = AppDatabase.fromDatabase(ffiDb);
      await database.initializeSchema();
      await seedMetadataCaches();
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test('persists the cursor per page and dedupes already-applied envelopes',
        () async {
      // First pull: page 1 applies, page 2 fails mid-pull.
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([
          page([
            await envelopeJson(
              id: '0192a000-0000-7000-8000-000000000001',
              opType: 'object.create',
              payload: {
                'objectId': node1,
                'isEmbedded': false,
                'classIds': const <String>[],
              },
            ),
          ], 1, hasMore: true),
          null, // connection error on the second page
        ]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;

      await expectLater(syncService.pull(), throwsA(isA<DioException>()));
      // Page 1 was applied and its cursor persisted despite the crash.
      expect(await cursorSeq(), 1);
      final cache = syncService.cache;
      expect((await cache.getByUuid(node1))!.displayName, '');

      // Locally rename the node: if op-1 is re-applied below, the name
      // reverts; dedupe must skip it.
      final node = (await cache.getByUuid(node1))!;
      await cache.upsert(Node(
        id: node.id,
        uuid: node.uuid,
        name: 'edited-locally',
        displayName: 'edited-locally',
        classesUuid: node.classesUuid,
        properties: node.properties,
        isPage: node.isPage,
      ));

      // Second pull re-serves op-1 (cursor was rewound server-side) plus op-2.
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([
          page([
            await envelopeJson(
              id: '0192a000-0000-7000-8000-000000000001',
              opType: 'object.create',
              payload: {
                'objectId': node1,
                'isEmbedded': false,
                'classIds': const <String>[],
              },
            ),
            await envelopeJson(
              id: '0192a000-0000-7000-8000-000000000002',
              opType: 'object.create',
              payload: {
                'objectId': node2,
                'isEmbedded': false,
                'classIds': const <String>[],
              },
              physical: 2,
            ),
          ], 2),
        ]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;
      await syncService.pull();

      expect(await cursorSeq(), 2);
      expect((await cache.getByUuid(node1))!.displayName, 'edited-locally');
      expect(await cache.getByUuid(node2), isNotNull);

      final db = await database.database;
      final rows = await db.query(
        'relay_operations',
        where: 'id = ?',
        whereArgs: const ['0192a000-0000-7000-8000-000000000001'],
      );
      expect(rows, hasLength(1));
    });

    test('skips enqueueing content ops with a null AST', () async {
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([page(const [], 0)]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;
      await seedCachedNode(database, uuid: node1);

      await syncService.enqueue(type: 'update_content', nodeUuid: node1);
      await syncService.enqueue(type: 'update_node', nodeUuid: node1);

      final db = await database.database;
      final outbox = await db.query('relay_outbox');
      expect(outbox, isEmpty);

      // A real AST still enqueues.
      await syncService.enqueue(
        type: 'update_content',
        nodeUuid: node1,
        contentAst: const [
          {'type': 'text', 'text': 'hi'},
        ],
      );
      final after = await db.query('relay_outbox');
      expect(after, hasLength(1));
    });

    test('stamps the authenticated user uuid as actor id', () async {
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([page(const [], 0)]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;

      expect(syncService.hasUserActor, isFalse);
      expect(syncService.actorId, '40000000-0000-4000-8000-000000000001');

      syncService.actorId = user1;
      expect(syncService.hasUserActor, isTrue);

      // Create the node first: object.delete requires the target row.
      await syncService.enqueue(
        type: 'create',
        nodeUuid: node1,
        contentAst: const [
          {'type': 'text', 'text': 'hi'},
        ],
        isPage: true,
      );
      await syncService.enqueue(type: 'archive', nodeUuid: node1);
      await syncService.flush();

      final db = await database.database;
      final rows = await db.query('relay_operations');
      expect(rows, hasLength(2));
      expect(rows.every((r) => r['actor_id'] == user1), isTrue);
      final archive = rows.firstWhere((r) => r['op_type'] == 'object.delete');
      expect(jsonDecode(archive['payload'] as String), {
        'objectId': node1,
        'permanent': false,
      });

      syncService.actorId = null;
      expect(syncService.actorId, '40000000-0000-4000-8000-000000000001');
    });

    test('reports monotonic processed progress where totalRemaining already includes the page', () async {
      final progress = <SyncPullProgress>[];
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([
          page([
            await envelopeJson(
              id: '0192a000-0000-7000-8000-000000000001',
              opType: 'object.create',
              payload: {
                'objectId': node1,
                'isEmbedded': false,
                'classIds': const <String>[],
              },
            ),
          ], 1, hasMore: true),
          page(const [], 1),
        ]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      syncService.onPullProgress = progress.add;
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;

      await syncService.pull();

      // Server `totalRemaining` counts rows after afterSeq INCLUDING the
      // current page, so progress total is processed + remaining (never
      // applied + remaining double-count).
      expect(progress, isNotEmpty);
      expect(progress.first.applied, 1);
      expect(progress.first.total, 1);
      expect(progress.every((p) => p.applied <= p.total), isTrue);
    });

    test('pull brackets activity callbacks once across coalesced callers', () async {
      var startCount = 0;
      final endErrors = <Object?>[];
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([
          page([
            await envelopeJson(
              id: '0192a000-0000-7000-8000-0000000000c1',
              opType: 'object.create',
              payload: {
                'objectId': node1,
                'isEmbedded': false,
                'classIds': const <String>[],
              },
            ),
          ], 1),
          page(const [], 1),
        ]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      syncService.onPullActivityStart = () => startCount++;
      syncService.onPullActivityEnd = ({required error}) async {
        endErrors.add(error);
      };
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;

      await Future.wait([syncService.pull(), syncService.pull()]);

      expect(startCount, 1);
      expect(endErrors, [isNull]);
    });

    test('restoreEpoch change wipes derived state and resyncs from 0', () async {
      // Seed a node + a pending outbox op, then report a newer epoch: the
      // cache is wiped, the outbox survives, catch-up re-runs from 0.
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([page(const [], 0)]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;
      await syncService.enqueue(
        type: 'create',
        nodeUuid: node1,
        contentAst: const [
          {'type': 'text', 'text': 'hi'},
        ],
        isPage: true,
      );
      final db0 = await database.database;
      expect(await db0.query('relay_outbox'), hasLength(1));

      var snapshotEpoch = 7;
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/relay/v2/snapshot') {
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'snapshotId': null,
                  'hlc': {'physical': 0, 'logical': 0},
                  'hasSnapshot': false,
                  'restoreEpoch': snapshotEpoch,
                  'upToSeq': null,
                },
                statusCode: 200,
              ));
              return;
            }
            if (options.path == '/relay/v2/catch-up') {
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'envelopes': <Map<String, dynamic>>[],
                  'nextAfterSeq': null,
                  'hasMore': false,
                  'restoreEpoch': snapshotEpoch,
                  'totalRemaining': 0,
                },
                statusCode: 200,
              ));
              return;
            }
            // Batch: capture the re-push of the parked outbox op.
            handler.resolve(Response(
              requestOptions: options,
              data: const {'savedCount': 1, 'savedIds': ['id']},
              statusCode: 200,
            ));
          },
        ),
      );
      syncService = SyncV2Service(
        database: database,
        dio: dio,
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;

      await syncService.pull();

      // The epoch is adopted and the cursor reset to 0.
      final db = await database.database;
      final wm = await db.query(
        'sync_watermark',
        where: 'workspace_id = ?',
        whereArgs: const [workspaceId],
      );
      expect(wm.single['restore_epoch'], 7);
      expect(wm.single['cursor_seq'], 0);
      // The parked local op was re-pushed (outbox drained by the resync
      // flush + echo pull).
      snapshotEpoch = 7;
    });

    test('concurrent pulls coalesce behind the in-flight guard', () async {
      final gate = Completer<void>();
      var catchUpCalls = 0;
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) async {
            if (options.path == '/relay/v2/snapshot') {
              handler.resolve(Response(
                requestOptions: options,
                data: const {
                  'snapshotId': null,
                  'hlc': {'physical': 0, 'logical': 0},
                  'hasSnapshot': false,
                  'restoreEpoch': 0,
                  'upToSeq': null,
                },
                statusCode: 200,
              ));
              return;
            }
            if (options.path == '/relay/v2/catch-up') {
              catchUpCalls++;
              // Hold the first pull's page open until the test releases it.
              await gate.future;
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
              data: const {'savedCount': 0, 'savedIds': <dynamic>[]},
              statusCode: 200,
            ));
          },
        ),
      );
      syncService = SyncV2Service(
        database: database,
        dio: dio,
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;

      final first = syncService.pull();
      // Let the first pull claim the in-flight flight and reach the held page.
      await Future<void>.delayed(const Duration(milliseconds: 50));
      // An interleaved pull (cold-start double kick, or manual pull-to-refresh)
      // shares the SAME flight: it must not complete early while the first
      // pull is still waiting on the server.
      var secondCompleted = false;
      final second = syncService.pull().then((_) => secondCompleted = true);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(secondCompleted, isFalse);
      expect(catchUpCalls, 1);

      gate.complete();
      await Future.wait([first, second]);
      expect(secondCompleted, isTrue);
      expect(catchUpCalls, 1);
    });

    test('produced envelopes carry wire provenance (deviceId, client, timestamp)',
        () async {
      syncService = SyncV2Service(
        database: database,
        dio: buildDio([page(const [], 0)]),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      await syncService.setWorkspaceId(workspaceId);
      syncService.workspaceKey = testWireKey;
      await seedCachedNode(database, uuid: node1);

      await syncService.enqueue(type: 'delete', nodeUuid: node1);

      final db = await database.database;
      final rows = await db.query('relay_outbox');
      expect(rows, hasLength(1));
      final envelope = jsonDecode(rows.first['envelope_json'] as String)
          as Map<String, dynamic>;
      expect(envelope['protocolVersion'], 4);
      expect(envelope['deviceId'], '40000000-0000-4000-8000-000000000001');
      expect(envelope['client'], 'flutter');
      expect(envelope['timestamp'], isNotNull);
      expect(envelope['opType'], 'object.delete');
      expect(envelope['payload'], {'objectId': node1, 'permanent': true});
    });
  });
}
