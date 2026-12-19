import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/editor_block_snapshot.dart';
import 'package:notees/domain/services/editor_save_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'test_wire.dart';

/// Editor save path on the content grammar: titles ride object.update
/// contentAst (title-is-content — the protocol has no scalar name slot),
/// content rides contentAst, and block moves pass the previous sibling as
/// afterId (the sibling anchor).
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-000000000001';
  const pageUuid = '20000000-0000-4000-8000-000000000001';
  const blockA = '20000000-0000-4000-8000-000000000002';
  const blockB = '20000000-0000-4000-8000-000000000003';
  const blockC = '20000000-0000-4000-8000-000000000004';

  group('EditorSaveService (content grammar)', () {
    late AppDatabase database;
    late List<Map<String, dynamic>> pushed;

    Dio buildDio() {
      final dio = Dio();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/relay/v2/batch') {
              final body = options.data as Map<String, dynamic>;
              pushed.addAll(
                (body['envelopes'] as List<dynamic>)
                    .cast<Map<String, dynamic>>(),
              );
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'savedCount': pushed.length,
                  'savedIds': pushed.map((e) => e['id']).toList(),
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
            handler.resolve(Response(
              requestOptions: options,
              data: const {
                'envelopes': <Map<String, dynamic>>[],
                'nextAfterSeq': null,
                'hasMore': false,
                'restoreEpoch': 0,
                'totalRemaining': 0,
              },
              statusCode: 200,
            ));
          },
        ),
      );
      return dio;
    }

    setUp(() async {
      final ffiDb = await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      );
      database = AppDatabase.fromDatabase(ffiDb);
      await database.initializeSchema();
      pushed = [];
      final cache = NodeCacheRepository(database);
      await cache.upsertClass(uuid: 'class-1', name: 'Class');
      await cache.upsertPropertySchema(
        PropertySchemaRow(uuid: 'schema-1', workspaceId: workspaceId, name: 'P'),
      );
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    /// Opens a sealed wire envelope with the harness key — the wire always
    /// seals now (E2EE is the only mode), so payload assertions decrypt first.
    Future<Map<String, dynamic>> openPayload(Map<String, dynamic> wire) async =>
        (await decryptEnvelope(
          SecretKey(Uint8List.fromList(List.filled(32, 0x42))),
          WireEnvelope.fromJson(wire),
        ))
            .payload;

    Future<SyncV2Service> buildService() async {
      final syncService = SyncV2Service(
        database: database,
        dio: buildDio(),
        clientId: '40000000-0000-4000-8000-000000000001',
      );
      syncService.workspaceKey = SecretKey(Uint8List.fromList(List.filled(32, 0x42))); // uploads always seal — E2EE is the only mode
      await syncService.setWorkspaceId(workspaceId);
      // The page + blocks exist locally (created in an earlier sync round):
      // title updates are object.update on an existing row.
      for (final uuid in [pageUuid, blockA, blockB, blockC]) {
        await syncService.enqueue(
          type: 'create',
          nodeUuid: uuid,
          contentAst: const [
            {'type': 'text', 'text': 'seed'},
          ],
          isPage: uuid == pageUuid,
        );
      }
      await syncService.flush();
      pushed.clear();
      return syncService;
    }

    test('title rides object.update contentAst, content rides contentAst',
        () async {
      final syncService = await buildService();
      final service = EditorSaveService(syncService: syncService);

      await service.savePage(
        pageUuid: pageUuid,
        title: 'Shopping List',
        roots: [
          EditorBlockSnapshot(uuid: blockA, text: 'Apples'),
          EditorBlockSnapshot(uuid: blockB, text: '**Milk**'),
        ],
        deletedUuids: const [],
      );

      final ops = [
        for (final e in pushed) (await openTestWireEnvelope(e)).opType,
      ];
      // One title op + two content ops (no deletes, no moves: parents match).
      expect(ops, [
        'object.update',
        'object.update',
        'object.update',
      ]);

      final titlePayload = await openPayload(pushed.first);
      expect(titlePayload['objectId'], pageUuid);
      // Title-is-content: the rename is a contentAst replacement; the wire
      // has no scalar name field.
      expect(titlePayload['contentAst'], [
        {'type': 'text', 'text': 'Shopping List'},
      ]);
      expect(titlePayload.containsKey('name'), isFalse);

      final milkPayload = await openPayload(pushed.last);
      expect(milkPayload['contentAst'], [
        {'type': 'text', 'text': 'Milk', 'marks': ['bold']},
      ]);
      expect(milkPayload.containsKey('name'), isFalse);
    });

    test('block moves pass the previous sibling as afterId', () async {
      final syncService = await buildService();
      final service = EditorSaveService(syncService: syncService);

      // B changes parent and lands after A under the page: afterId = A.
      await service.savePage(
        pageUuid: pageUuid,
        title: 'Reorg',
        roots: [
          EditorBlockSnapshot(uuid: blockA, text: 'A'),
          EditorBlockSnapshot(
            uuid: blockB,
            text: 'B',
            parentUuid: '20000000-0000-4000-8000-000000000099',
          ),
        ],
        deletedUuids: const [blockC],
      );

      final opened = await Future.wait(pushed.map(openTestWireEnvelope));
      final moves = opened.where((e) => e.opType == 'object.move').toList();
      expect(moves, hasLength(1));
      final movePayload = moves.single.payload;
      expect(movePayload, {
        'objectId': blockB,
        'parentId': pageUuid,
        'afterId': blockA,
      });
      expect(jsonEncode(movePayload), contains(blockA));
    });

    test('an unchanged tree emits no operations', () async {
      final syncService = await buildService();
      final service = EditorSaveService(syncService: syncService);
      final roots = [
        EditorBlockSnapshot(uuid: blockA, text: 'A'),
        EditorBlockSnapshot(uuid: blockB, text: 'B'),
      ];

      final writes = await service.savePage(
        pageUuid: pageUuid,
        title: 'Unused',
        roots: roots,
        previousRoots: roots,
        deletedUuids: const [],
        updateTitle: false,
      );

      expect(writes, 0);
      expect(pushed, isEmpty);
    });

    test('only the edited block emits a content update', () async {
      final syncService = await buildService();
      final service = EditorSaveService(syncService: syncService);
      final previous = [
        EditorBlockSnapshot(uuid: blockA, text: 'A'),
        EditorBlockSnapshot(uuid: blockB, text: 'B'),
      ];

      final writes = await service.savePage(
        pageUuid: pageUuid,
        title: 'Unused',
        roots: [
          EditorBlockSnapshot(uuid: blockA, text: 'A'),
          EditorBlockSnapshot(uuid: blockB, text: 'B edited'),
        ],
        previousRoots: previous,
        deletedUuids: const [],
        updateTitle: false,
      );

      expect(writes, 1);
      expect(pushed, hasLength(1));
      final payload = await openPayload(pushed.single);
      expect(payload['objectId'], blockB);
      expect(payload['contentAst'], [
        {'type': 'text', 'text': 'B edited'},
      ]);
    });

    test('same-parent reorder uses beforeId for a move to first', () async {
      final syncService = await buildService();
      final service = EditorSaveService(syncService: syncService);
      final previous = [
        EditorBlockSnapshot(uuid: blockA, text: 'A'),
        EditorBlockSnapshot(uuid: blockB, text: 'B'),
        EditorBlockSnapshot(uuid: blockC, text: 'C'),
      ];

      await service.savePage(
        pageUuid: pageUuid,
        title: 'Unused',
        roots: [previous[2], previous[0], previous[1]],
        previousRoots: previous,
        deletedUuids: const [],
        updateTitle: false,
      );

      final opened = await Future.wait(pushed.map(openTestWireEnvelope));
      expect(opened, hasLength(1));
      expect(opened.single.opType, 'object.move');
      expect(opened.single.payload, {
        'objectId': blockC,
        'parentId': pageUuid,
        'beforeId': blockA,
      });
    });

    test('new blocks carry their exact sibling anchors without moving neighbors', () async {
      final syncService = await buildService();
      final service = EditorSaveService(syncService: syncService);
      final previous = [
        EditorBlockSnapshot(uuid: blockA, text: 'A'),
        EditorBlockSnapshot(uuid: blockB, text: 'B'),
      ];

      await service.savePage(
        pageUuid: pageUuid,
        title: 'Unused',
        roots: [
          EditorBlockSnapshot(uuid: '', text: 'First'),
          previous[0],
          EditorBlockSnapshot(uuid: '', text: 'Middle'),
          previous[1],
        ],
        previousRoots: previous,
        deletedUuids: const [],
        updateTitle: false,
      );

      final opened = await Future.wait(pushed.map(openTestWireEnvelope));
      expect(opened.map((e) => e.opType), ['object.create', 'object.create']);
      expect(opened[0].payload['beforeId'], blockA);
      expect(opened[1].payload['afterId'], blockA);
      expect(opened.where((e) => e.opType == 'object.move'), isEmpty);
    });
  });
}
