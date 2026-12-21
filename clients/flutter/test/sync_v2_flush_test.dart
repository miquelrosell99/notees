import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'test_wire.dart';
import 'seed_cached_node.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-000000000001';

  group('SyncV2Service flush (server mode)', () {
    late AppDatabase database;
    late List<Map<String, dynamic>> pushed;

    /// Builds a Dio whose batch endpoint captures pushed envelopes into
    /// [pushed] and whose catch-up endpoint echoes them back, mirroring the
    /// server returning each client's own operations.
    Dio buildDio({bool failPush = false}) {
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/relay/v2/batch') {
              if (failPush) {
                handler.reject(DioException(
                  requestOptions: options,
                  type: DioExceptionType.connectionError,
                  error: 'offline',
                ));
                return;
              }
              final body = options.data as Map<String, dynamic>;
              final envelopes = (body['envelopes'] as List<dynamic>)
                  .cast<Map<String, dynamic>>();
              pushed.addAll(envelopes);
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'savedCount': envelopes.length,
                  'savedIds': envelopes.map((e) => e['id']).toList(),
                },
                statusCode: 200,
              ));
              return;
            }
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
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'envelopes': pushed,
                  'nextAfterSeq': pushed.isEmpty ? null : pushed.length,
                  'hasMore': false,
                  'restoreEpoch': 0,
                  'totalRemaining': pushed.length,
                },
                statusCode: 200,
              ));
              return;
            }
            handler.reject(DioException(
              requestOptions: options,
              type: DioExceptionType.connectionError,
              error: 'unexpected call to ${options.path}',
            ));
          },
        ),
      );
      return dio;
    }

    /// Opens a sealed wire envelope with the harness key — the wire always
    /// seals now (E2EE is the only mode), so payload assertions decrypt first.
    Future<Map<String, dynamic>> openPayload(Map<String, dynamic> wire) async =>
        (await decryptEnvelope(
          SecretKey(Uint8List.fromList(List.filled(32, 0x42))),
          WireEnvelope.fromJson(wire),
        ))
            .payload;

    Future<SyncV2Service> buildService(Dio dio) async {
      final service = SyncV2Service(
        database: database,
        dio: dio,
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      service.workspaceKey = SecretKey(Uint8List.fromList(List.filled(32, 0x42))); // uploads always seal — E2EE is the only mode
      await service.setWorkspaceId(workspaceId);
      return service;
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
      pushed = [];
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test('applies pushed envelopes to the local cache immediately', () async {
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );

      final errors = await service.flush();

      expect(errors, isEmpty);
      final node =
          await service.cache.getByUuid('20000000-0000-4000-8000-000000000001');
      expect(node, isNotNull);
      expect(node!.displayName, 'Shopping');
      expect(node.isPage, isTrue);

      // The wire stub carries only routing keys; the opened v4 envelope is object.create.
      expect(pushed, hasLength(1));
      expect(pushed.first['protocolVersion'], 4);
      expect(pushed.first.keys.toSet(), {'id', 'protocolVersion', 'workspaceId', 'keyEpoch', 'payload'});
      final openedCreate = await openTestWireEnvelope(pushed.first);
      expect(openedCreate.opType, 'object.create');
      final createPayload = openedCreate.payload;
      expect(createPayload['objectId'],
          '20000000-0000-4000-8000-000000000001');
      expect(createPayload['isEmbedded'], isFalse);
      expect(openedCreate.deviceId, '40000000-0000-4000-8000-000000000001');
      expect(openedCreate.client, 'flutter');

      final db = await database.database;
      // The outbox is drained and the op recorded as locally applied.
      expect(await db.query('relay_outbox'), isEmpty);
      final ops = await db.query('relay_operations');
      expect(ops, hasLength(1));
      expect(ops.first['is_local'], 1);
    });

    test('applies renames (update_content) to the cached page title',
        () async {
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );
      await service.flush();

      await service.enqueue(
        type: 'update_content',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Groceries'),
      );
      await service.flush();

      final node =
          await service.cache.getByUuid('20000000-0000-4000-8000-000000000001');
      expect(node!.displayName, 'Groceries');
      expect((await openTestWireEnvelope(pushed.last)).opType, 'object.update');
      expect((await openPayload(pushed.last))['contentAst'], isNotNull);
    });

    test('update_color explicit null survives the offline queue as a wire '
        'clear', () async {
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );
      await service.flush();

      await service.enqueue(
        type: 'update_color',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        propertyValue: null,
      );

      // Offline proof: the queued envelope itself carries "color": null —
      // the outbox JSON keeps the key, so the clear is not lost while
      // waiting for connectivity.
      final db = await database.database;
      final queued = await db.query('relay_outbox', where: "state = 'pending'");
      expect(queued, hasLength(1));
      final queuedEnvelope = jsonDecode(queued.single['envelope_json'] as String)
          as Map<String, dynamic>;
      final queuedPayload = queuedEnvelope['payload'] as Map<String, dynamic>;
      expect(queuedPayload.containsKey('color'), isTrue);
      expect(queuedPayload['color'], isNull);

      await service.flush();
      expect((await openTestWireEnvelope(pushed.last)).opType, 'object.update');
      final payload = await openPayload(pushed.last);
      expect(payload.containsKey('color'), isTrue);
      expect(payload['color'], isNull);
    });

    test('NodeRepository.updateNode: omitted color never touches the wire; '
        'token and explicit null pass through', () async {
      final service = await buildService(buildDio());
      final repo = NodeRepository(dio: buildDio(), syncService: service);
      const nodeUuid = '20000000-0000-4000-8000-000000000001';
      await seedCachedNode(database, uuid: nodeUuid);

      // Omitted color: only the rename lands, with no color key at all.
      await repo.updateNode(nodeUuid, name: 'Shopping');
      expect(pushed, hasLength(1));
      expect((await openTestWireEnvelope(pushed.single)).opType, 'object.update');
      expect((await openPayload(pushed.single)).containsKey('color'), isFalse);

      // Preset token: written verbatim.
      pushed.clear();
      await repo.updateNode(nodeUuid, color: 'sky');
      expect((await openPayload(pushed.single))['color'], 'sky');

      // Explicit null: the wire carries "color": null (a clear), not absence.
      pushed.clear();
      await repo.updateNode(nodeUuid, color: null);
      final payload = await openPayload(pushed.single);
      expect(payload.containsKey('color'), isTrue);
      expect(payload['color'], isNull);
    });

    test('pull echo of own ops does not clobber or duplicate', () async {
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );
      await service.enqueue(
        type: 'update_content',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Groceries'),
      );
      await service.flush();
      expect(
          (await service.cache.getByUuid('20000000-0000-4000-8000-000000000001'))!
              .displayName,
          'Groceries');

      // The server echoes both own ops back on the next pull. The create
      // echo must be a no-op (first-create-wins parity) and the update echo
      // is skipped by the content HLC guard, so the rename survives.
      await service.pull();

      final node =
          await service.cache.getByUuid('20000000-0000-4000-8000-000000000001');
      expect(node!.displayName, 'Groceries');

      final db = await database.database;
      final ops = await db.query('relay_operations');
      // One row per envelope id; the echo replaces is_local=1 with 0.
      expect(ops, hasLength(2));
      expect(ops.map((r) => r['is_local']), everyElement(0));
    });

    test('applies enqueued envelopes to the local cache immediately '
        '(local-first) and keeps them pending when the push fails', () async {
      final service = await buildService(buildDio(failPush: true));
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );

      // The enqueue-time local echo (TS `enqueue` parity): the write is
      // visible before any push attempt — offline captures and edits show
      // up in the UI right away.
      final node = await service.cache.getByUuid(
        '20000000-0000-4000-8000-000000000001',
      );
      expect(node, isNotNull);
      expect(node!.displayName, 'Shopping');

      final errors = await service.flush();

      expect(errors, isNotEmpty);
      // The local copy stays (nothing is rolled back); the outbox row stays
      // pending for a later retry.
      expect(
        (await service.cache.getByUuid(
          '20000000-0000-4000-8000-000000000001',
        ))!
            .displayName,
        'Shopping',
      );

      final db = await database.database;
      expect(await db.query('relay_outbox'), hasLength(1));
      // Recorded as locally applied by the echo.
      final ops = await db.query('relay_operations');
      expect(ops, hasLength(1));
      expect(ops.first['is_local'], 1);
    });

    test('archive maps to the v2 tombstone (object.delete permanent:false)',
        () async {
      final service = await buildService(buildDio());
      await seedCachedNode(database, uuid: '20000000-0000-4000-8000-000000000001');
      await service.enqueue(
        type: 'archive',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
      );
      await service.flush();

      expect((await openTestWireEnvelope(pushed.single)).opType, 'object.delete');
      expect(await openPayload(pushed.single), {
        'objectId': '20000000-0000-4000-8000-000000000001',
        'permanent': false,
      });
    });

    test('object.delete declares the complete pre-delete subtree', () async {
      const parent = '20000000-0000-4000-8000-000000000001';
      const child = '20000000-0000-4000-8000-000000000002';
      const grandchild = '20000000-0000-4000-8000-000000000003';
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: parent,
        contentAst: AstBuilder.parseInline('Parent'),
        isPage: true,
      );
      await service.enqueue(
        type: 'create',
        nodeUuid: child,
        parentUuid: parent,
        contentAst: AstBuilder.parseInline('Child'),
      );
      await service.enqueue(
        type: 'create',
        nodeUuid: grandchild,
        parentUuid: child,
        contentAst: AstBuilder.parseInline('Grandchild'),
      );

      await service.enqueue(type: 'archive', nodeUuid: parent);
      await service.flush();

      final opened = await Future.wait(pushed.map(openTestWireEnvelope));
      final deletion = opened.lastWhere(
        (envelope) => envelope.opType == 'object.delete',
      );
      expect(deletion.affectedNodeIds, [parent, child, grandchild]);
    });

    test('trash.empty declares every pre-empty trashed subtree id', () async {
      const parent = '20000000-0000-4000-8000-000000000001';
      const child = '20000000-0000-4000-8000-000000000002';
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: parent,
        contentAst: AstBuilder.parseInline('Parent'),
        isPage: true,
      );
      await service.enqueue(
        type: 'create',
        nodeUuid: child,
        parentUuid: parent,
        contentAst: AstBuilder.parseInline('Child'),
      );
      await service.enqueue(type: 'archive', nodeUuid: parent);

      await service.emitLocal(
        opType: 'trash.empty',
        payload: OperationPayloads.trashEmpty(),
        affectedNodeIds: const [],
      );
      await service.flush();

      final opened = await Future.wait(pushed.map(openTestWireEnvelope));
      final emptied = opened.lastWhere(
        (envelope) => envelope.opType == 'trash.empty',
      );
      expect(emptied.affectedNodeIds, [parent, child]);
    });

    test('delete and trash.empty fail loudly above the 10,000-id cap',
        () async {
      const root = '20000000-0000-4000-8000-000000010000';
      final service = await buildService(buildDio());
      final db = await database.database;
      final batch = db.batch();
      batch.insert('node_cache', {
        'uuid': root,
        'payload': jsonEncode({'uuid': root, 'content_ast': <dynamic>[]}),
        'synced_at': 0,
        'is_embedded': 0,
      });
      for (var i = 0; i < 10000; i++) {
        final id = '20000000-0000-4000-8000-${i.toString().padLeft(12, '0')}';
        batch.insert('node_cache', {
          'uuid': id,
          'parent_uuid': root,
          'payload': jsonEncode({'uuid': id, 'parent_uuid': root, 'content_ast': <dynamic>[]}),
          'synced_at': 0,
        });
      }
      await batch.commit(noResult: true);

      await expectLater(
        service.enqueue(type: 'delete', nodeUuid: root),
        throwsA(
          isA<SyncV2Exception>().having(
            (error) => error.message,
            'message',
            'Cannot delete a subtree with more than 10,000 nodes in one operation.',
          ),
        ),
      );
      await service.cache.recordTrashRoot(
        root,
        deletedAt: '2026-12-14T00:00:00.000Z',
      );
      await expectLater(
        service.emitLocal(
          opType: 'trash.empty',
          payload: OperationPayloads.trashEmpty(),
          affectedNodeIds: const [],
        ),
        throwsA(
          isA<SyncV2Exception>().having(
            (error) => error.message,
            'message',
            'Cannot empty a trash with more than 10,000 nodes in one operation.',
          ),
        ),
      );
      expect(await service.pendingOutboxCount(), 0);
      expect(pushed, isEmpty);
    });

    test('validation_failed wire error quarantines the chunk with the code',
        () async {
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            handler.reject(
              DioException(
                requestOptions: options,
                type: DioExceptionType.badResponse,
                response: Response(
                  requestOptions: options,
                  data: const {
                    'error': {
                      'code': 'validation_failed',
                      'message': 'payload invalid',
                      'status': 422,
                    },
                  },
                  statusCode: 422,
                ),
              ),
            );
          },
        ),
      );
      final service = await buildService(dio);
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );

      final errors = await service.flush();

      expect(errors, isNotEmpty);
      final db = await database.database;
      final rows = await db.query('relay_outbox');
      expect(rows, hasLength(1));
      expect(rows.single['state'], 'quarantined');
      expect(rows.single['last_error'], contains('validation_failed'));
    });

    test('idempotency_replay wire error treats the chunk as acked', () async {
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            handler.reject(
              DioException(
                requestOptions: options,
                type: DioExceptionType.badResponse,
                response: Response(
                  requestOptions: options,
                  data: const {
                    'error': {
                      'code': 'idempotency_replay',
                      'message': 'already stored',
                      'status': 409,
                    },
                  },
                  statusCode: 409,
                ),
              ),
            );
          },
        ),
      );
      final service = await buildService(dio);
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );

      final errors = await service.flush();

      expect(errors, isEmpty);
      final db = await database.database;
      expect(await db.query('relay_outbox'), isEmpty);
      // Locally applied + recorded despite the replay rejection.
      final node =
          await service.cache.getByUuid('20000000-0000-4000-8000-000000000001');
      expect(node, isNotNull);
      expect(await db.query('relay_operations'), hasLength(1));
    });

    test('unauthenticated wire error retries instead of quarantining', () async {
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            handler.reject(
              DioException(
                requestOptions: options,
                type: DioExceptionType.badResponse,
                response: Response(
                  requestOptions: options,
                  data: const {
                    'error': {
                      'code': 'unauthenticated',
                      'message': 'bad key',
                      'status': 401,
                    },
                  },
                  statusCode: 401,
                ),
              ),
            );
          },
        ),
      );
      final service = await buildService(dio);
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000001',
        contentAst: AstBuilder.parseInline('Shopping'),
        isPage: true,
      );

      final errors = await service.flush();

      expect(errors, isNotEmpty);
      final db = await database.database;
      final rows = await db.query('relay_outbox');
      expect(rows, hasLength(1));
      expect(rows.single['state'], 'failed'); // retry scheduled, not quarantined
    });

    test('legacy v1 outbox rows are quarantined, not wedged', () async {
      // A pre-port outbox row: v1 envelope without deviceId/timestamp and
      // with a v1 payload shape. Strict v2 parsing rejects it; flush must
      // quarantine the row and keep flushing the rest.
      final service = await buildService(buildDio());
      await service.enqueue(
        type: 'create',
        nodeUuid: '20000000-0000-4000-8000-000000000002',
        contentAst: AstBuilder.parseInline('Fresh'),
        isPage: true,
      );

      final db = await database.database;
      await db.insert('relay_outbox', {
        'envelope_json':
            '{"id":"0192a000-0000-7000-8000-000000000099","protocolVersion":1,'
            '"workspaceId":"10000000-0000-4000-8000-000000000001",'
            '"actorId":"40000000-0000-4000-8000-000000000001",'
            '"hlc":{"physical":1,"logical":0},'
            '"affectedNodeIds":["20000000-0000-4000-8000-000000000003"],'
            '"opType":"node.create",'
            '"payload":{"nodeId":"20000000-0000-4000-8000-000000000003","kind":"page"}}',
        'state': 'pending',
        'attempt_count': 0,
        'created_at': DateTime.now().millisecondsSinceEpoch,
      });

      final errors = await service.flush();

      expect(errors, isEmpty);
      // The valid row flushed; the legacy row was quarantined for inspection.
      expect(pushed, hasLength(1));
      expect((await openPayload(pushed.single))['objectId'],
          '20000000-0000-4000-8000-000000000002');
      final rows = await db.query('relay_outbox');
      expect(rows, hasLength(1));
      expect(rows.single['state'], 'quarantined');
    });
  });
}
