import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/shared_space_local_store.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/shared_space_runtime.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'test_wire.dart';

const sourceWorkspace = '10000000-0000-4000-8000-000000000001';
const targetWorkspace = '10000000-0000-4000-8000-000000000002';
const rootNode = '20000000-0000-4000-8000-000000000001';
const childNode = '20000000-0000-4000-8000-000000000002';
const owner = '30000000-0000-4000-8000-000000000001';
const sharedSpace = '40000000-0000-4000-8000-000000000001';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test(
    'creates, bootstraps, renews, revokes, and retains an independent target',
    () async {
      resetInMemoryCustodyForTests();
      final sourceDatabase = AppDatabase.fromDatabase(
        await databaseFactoryFfi.openDatabase(
          ':memory:',
          options: OpenDatabaseOptions(singleInstance: false),
        ),
      );
      await sourceDatabase.initializeSchema();
      final tempDir = Directory.systemTemp.createTempSync(
        'shared_space_runtime',
      );
      addTearDown(() async {
        await sourceDatabase.close();
        AppDatabase.reset();
        resetInMemoryCustodyForTests();
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });
      var targetCreated = false;
      var targetId = targetWorkspace;
      var revoked = false;
      var renewals = 0;
      var releases = 0;
      var workspaceDeletions = 0;
      String? wrappedTargetKey;
      final batches = <Map<String, dynamic>>[];
      Map<String, dynamic> workspace(String id) => {
        'id': id,
        'name': id == sourceWorkspace ? 'Source' : 'Shared Root',
        'role': 'owner',
        'createdAt': 1,
        'envelopeCount': 0,
        'latestSeq': 0,
        'encrypted': true,
      };
      Map<String, dynamic> record() => {
        'id': sharedSpace,
        'sourceWorkspaceId': sourceWorkspace,
        'rootNodeId': rootNode,
        'sharedWorkspaceId': targetId,
        'ownerUserId': owner,
        'createdAt': 10,
        'revokedAt': revoked ? 20 : null,
      };
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            Response<Map<String, dynamic>> respond(dynamic data) => Response(
              requestOptions: options,
              data: data as Map<String, dynamic>,
            );
            if (options.path == '/workspaces' && options.method == 'GET') {
              handler.resolve(
                respond({
                  'workspaces': [
                    workspace(sourceWorkspace),
                    if (targetCreated) workspace(targetId),
                  ],
                }),
              );
              return;
            }
            if (options.path == '/workspaces' && options.method == 'POST') {
              final body = options.data as Map<String, dynamic>;
              targetId = body['id'] as String;
              wrappedTargetKey = body['wrappedKey'] as String;
              targetCreated = true;
              handler.resolve(respond(workspace(targetId)));
              return;
            }
            if (options.path == '/workspaces/$targetId/keys') {
              handler.resolve(respond(<String, dynamic>{}));
              return;
            }
            if (options.path == '/relay/v2/catch-up') {
              final body = options.data as Map<String, dynamic>;
              handler.resolve(
                respond({
                  'envelopes': const [],
                  'nextAfterSeq': body['afterSeq'],
                  'hasMore': false,
                  'restoreEpoch': 0,
                }),
              );
              return;
            }
            if (options.path == '/relay/v2/batch') {
              final body = Map<String, dynamic>.from(options.data as Map);
              batches.add(body);
              handler.resolve(
                respond({
                  'savedCount': (body['envelopes'] as List).length,
                  'savedIds': [
                    for (final envelope in body['envelopes'] as List)
                      envelope['id'],
                  ],
                }),
              );
              return;
            }
            if (options.path == '/shared-spaces' && options.method == 'GET') {
              handler.resolve(
                respond({
                  'sharedSpaces': [record()],
                }),
              );
              return;
            }
            if (options.path == '/shared-spaces' && options.method == 'POST') {
              handler.resolve(respond({'sharedSpace': record()}));
              return;
            }
            if (options.path.endsWith('/leader/acquire') ||
                options.path.endsWith('/leader/renew')) {
              if (options.path.endsWith('/renew')) renewals++;
              handler.resolve(
                respond({
                  'lease': {
                    'leaderId': 'leader-1',
                    'acquiredAt': 10,
                    'expiresAt': DateTime.now().millisecondsSinceEpoch + 30000,
                  },
                }),
              );
              return;
            }
            if (options.path == '/shared-spaces/$sharedSpace/leader' &&
                options.method == 'DELETE') {
              releases++;
              handler.resolve(respond({'released': true}));
              return;
            }
            if (options.path == '/shared-spaces/$sharedSpace' &&
                options.method == 'DELETE') {
              revoked = true;
              handler.resolve(respond({'sharedSpace': record()}));
              return;
            }
            if (options.path == '/workspaces/$targetWorkspace' &&
                options.method == 'DELETE') {
              workspaceDeletions++;
              handler.resolve(respond(<String, dynamic>{}));
              return;
            }
            handler.reject(
              DioException(
                requestOptions: options,
                error: 'unexpected ${options.method} ${options.path}',
              ),
            );
          },
        ),
      );
      final source = SyncV2Service(
        database: sourceDatabase,
        dio: dio,
        clientId: '50000000-0000-4000-8000-000000000001',
        serverless: true,
      );
      await source.setWorkspaceId(sourceWorkspace);
      source.actorId = owner;
      final kdfRecord = await createKdfRecord(testWireKey, 'audit-password');
      await deriveMasterKey('audit-password', kdfRecord.toJson());
      installWorkspaceKeyForTests(sourceWorkspace, testWireKey);
      source.keyringCrypto = KeyringCrypto(activeWorkspaceKeyring!);
      await LocalWorkspaceSeed(source).ensureLocalWorkspace();
      await source.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: rootNode,
          name: 'Root',
          classIds: const [],
        ),
        affectedNodeIds: const [rootNode],
      );
      await source.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: childNode,
          parentId: rootNode,
          contentAst: AstBuilder.parseInline('**Mirrored** body'),
          classIds: const [],
        ),
        affectedNodeIds: const [rootNode, childNode],
      );
      final runtime = SharedSpaceRuntime(
        source: source,
        dio: dio,
        ownerUserId: owner,
        targetDatabaseFactory: (workspaceId) async {
          final path = '${tempDir.path}/$workspaceId.db';
          final database = AppDatabase.fromDatabase(
            await databaseFactoryFfi.openDatabase(
              path,
              options: OpenDatabaseOptions(singleInstance: false),
            ),
          );
          await database.initializeSchema();
          return database;
        },
        leaderRenewInterval: const Duration(milliseconds: 20),
      );
      addTearDown(runtime.close);
      final created = await runtime.create(rootNode, 'read-write');
      expect(created.id, sharedSpace);
      expect(targetCreated, isTrue);
      expect(batches.length, greaterThanOrEqualTo(2));
      expect(
        batches.every(
          (batch) => (batch['envelopes'] as List).every(
            (envelope) => (envelope['payload'] as Map).containsKey(r'$e'),
          ),
        ),
        isTrue,
      );
      expect(runtime.status(sharedSpace)?.leader, isTrue);
      expect(
        await SharedSpaceLocalStore(
          sourceDatabase,
          sourceWorkspace,
        ).loadCreation(rootNode),
        isNull,
      );
      await Future<void>.delayed(const Duration(milliseconds: 70));
      expect(renewals, greaterThan(0));
      await runtime.revoke(sharedSpace);
      expect(revoked, isTrue);
      expect(releases, 1);
      expect(workspaceDeletions, 0);
      expect(runtime.status(sharedSpace), isNull);
      final targetDatabase = AppDatabase.fromDatabase(
        await databaseFactoryFfi.openDatabase(
          '${tempDir.path}/$targetId.db',
          options: OpenDatabaseOptions(singleInstance: false),
        ),
      );
      addTearDown(targetDatabase.close);
      expect(
        (await NodeCacheRepository(
          targetDatabase,
        ).getByUuid(rootNode))?.displayName,
        'Root',
      );
      expect(
        (await NodeCacheRepository(
          targetDatabase,
        ).getByUuid(childNode))?.displayName,
        'Mirrored body',
      );
      expect(wrappedTargetKey, isNotNull);
      expect(currentMasterKey(), isNotNull);
    },
  );
}
